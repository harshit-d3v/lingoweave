import { afterEach, describe, expect, it, vi } from 'vitest'
import { chain, freeDev, isDevHost } from '../src/providers/chain.js'
import { chromeBuiltIn, detectLanguageOnDevice } from '../src/providers/chrome-builtin.js'
import { custom, deepl, google, libretranslate, llm, microsoft, proxy } from '../src/providers/http.js'
import type { Provider } from '../src/types.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('chain()', () => {
  it('handles an empty provider list with finite batch limits', async () => {
    const empty = chain([])
    expect(Number.isFinite(empty.maxBatchSize)).toBe(true)
    expect(Number.isFinite(empty.maxBatchChars)).toBe(true)
    expect(empty.lastProviderId).toBe('chain')
    await expect(empty.available('en', 'es')).resolves.toBe(false)
  })

  it('uses a single provider batch limits directly', () => {
    const single = custom(async (texts) => texts, {
      id: 'single',
      maxBatchSize: 12,
      maxBatchChars: 900,
    })
    const combined = chain([single])
    expect(combined.maxBatchSize).toBe(12)
    expect(combined.maxBatchChars).toBe(900)
  })

  it('reports costPerMillionChars of the active provider when earlier ones are unavailable', async () => {
    const unavailableFree: Provider = {
      id: 'free',
      costPerMillionChars: 0,
      available: async () => false,
      translate: async (texts) => texts,
    }
    const paid = custom(async (texts) => texts.map((t) => `[${t}]`), {
      id: 'paid',
      costPerMillionChars: 20,
    })

    const combined = chain([unavailableFree, paid])
    await combined.translate(['Hello'], 'en', 'es')
    expect(combined.costPerMillionChars).toBe(20)
    expect(combined.lastProviderId).toBe('paid')
  })

  it('allows transient errors to be retried before marking a provider broken', async () => {
    let attempts = 0
    const flaky = custom(async (texts) => {
      attempts++
      if (attempts === 1) throw new Error('429 rate limited')
      return texts.map((t) => t.toUpperCase())
    })

    const combined = chain([flaky])
    await expect(combined.translate(['hi'], 'en', 'es')).rejects.toThrow('429')
    // A second attempt (e.g. from TranslationQueue retry) must still reach flaky.
    await expect(combined.translate(['hi'], 'en', 'es')).resolves.toEqual(['HI'])
    expect(attempts).toBe(2)
  })

  it('never permanently bricks a single-provider chain after repeated failures', async () => {
    let attempts = 0
    const flaky = custom(
      async (texts) => {
        attempts++
        if (attempts <= 5) throw new Error(`transient #${attempts}`)
        return texts.map((t) => `ok:${t}`)
      },
      { id: 'sole-provider' },
    )

    const combined = chain([flaky], { maxConsecutiveFailures: 2 })
    for (let i = 0; i < 5; i++) {
      await expect(combined.translate(['hi'], 'en', 'es')).rejects.toThrow(/transient/)
      expect(combined.lastProviderId).toBe('sole-provider')
    }

    await expect(combined.available('en', 'es')).resolves.toBe(true)
    await expect(combined.translate(['hi'], 'en', 'es')).resolves.toEqual(['ok:hi'])
    expect(combined.lastProviderId).toBe('sole-provider')
    expect(attempts).toBe(6)
  })

  it('skips a provider after consecutive failures exceed the threshold', async () => {
    let badCalls = 0
    const bad = custom(
      async () => {
        badCalls++
        throw new Error('dead')
      },
      { id: 'primary' },
    )
    const good = custom(async (texts) => texts.map((t) => `ok:${t}`), { id: 'backup' })

    const fallbacks: Array<[string, string, string]> = []
    const combined = chain([bad, good], {
      maxConsecutiveFailures: 2,
      onFallback: (providerId, to, error) => fallbacks.push([providerId, to, error.message]),
    })

    expect(await combined.translate(['a'], 'en', 'es')).toEqual(['ok:a'])
    expect(combined.lastProviderId).toBe('backup')
    expect(await combined.translate(['b'], 'en', 'es')).toEqual(['ok:b'])
    expect(await combined.translate(['c'], 'en', 'es')).toEqual(['ok:c'])
    expect(badCalls).toBe(2)
    expect(fallbacks).toEqual([
      ['primary', 'es', 'dead'],
      ['primary', 'es', 'dead'],
    ])
  })

  it('tracks lastProviderId across success, failure, and unavailable states', async () => {
    let failBackup = false
    const primary = custom(
      async () => {
        throw new Error('primary down')
      },
      { id: 'primary' },
    )
    const backup = custom(
      async (texts) => {
        if (failBackup) throw new Error('backup down')
        return texts.map((t) => `es:${t}`)
      },
      { id: 'backup' },
    )

    const combined = chain([primary, backup], { maxConsecutiveFailures: 5 })
    expect(combined.lastProviderId).toBe('chain')

    await expect(combined.translate(['hi'], 'en', 'es')).resolves.toEqual(['es:hi'])
    expect(combined.lastProviderId).toBe('backup')

    failBackup = true
    await expect(combined.translate(['hi'], 'en', 'es')).rejects.toThrow('backup down')
    expect(combined.lastProviderId).toBe('backup')

    const empty = chain([])
    await expect(empty.translate(['hi'], 'en', 'es')).rejects.toThrow(/no provider available/)
    expect(empty.lastProviderId).toBe('chain')
  })

  it('sub-batches for tighter providers while keeping larger outer limits', async () => {
    const batches: string[][] = []
    const smallBatch = custom(
      async (texts) => {
        batches.push([...texts])
        return texts.map((t) => t.toUpperCase())
      },
      { id: 'small', maxBatchSize: 2 },
    )
    const bigBatch = custom(async (texts) => texts, { id: 'big', maxBatchSize: 100 })

    const combined = chain([smallBatch, bigBatch])
    expect(combined.maxBatchSize).toBe(100)

    const out = await combined.translate(['a', 'b', 'c', 'd', 'e'], 'en', 'es')
    expect(out).toEqual(['A', 'B', 'C', 'D', 'E'])
    expect(batches).toEqual([['a', 'b'], ['c', 'd'], ['e']])
  })

  it('destroys every child provider on chain.destroy() even if one throws', async () => {
    const destroyed: string[] = []
    const p1: Provider = {
      id: 'p1',
      available: async () => true,
      translate: async (texts) => texts,
      destroy() {
        destroyed.push('p1')
        throw new Error('boom')
      },
    }
    const p2: Provider = {
      id: 'p2',
      available: async () => true,
      translate: async (texts) => texts,
      async destroy() {
        destroyed.push('p2')
      },
    }
    const p3 = custom(async (texts) => texts, { id: 'p3' })

    const combined = chain([p1, p2, p3])
    await expect(combined.destroy?.()).resolves.toBeUndefined()
    expect(destroyed).toEqual(['p1', 'p2'])
  })
})

describe('freeDev()', () => {
  it('identifies local dev hostnames accurately and rejects public hosts', () => {
    for (const host of [
      '',
      'localhost',
      '127.0.0.1',
      '[::1]',
      '0.0.0.0',
      'app.local',
      'sub.localhost',
      'site.test',
      '192.168.1.42',
      '10.0.0.1',
      '172.16.0.1',
      '172.24.5.1',
      '172.31.255.254',
    ]) {
      expect(isDevHost(host), host).toBe(true)
    }

    for (const host of [
      'example.com',
      'localhost.example.com',
      '127.0.0.2',
      '100.0.0.1',
      '172.15.0.1',
      '172.32.0.1',
      '192.169.1.1',
      'local',
      'test',
    ]) {
      expect(isDevHost(host), host).toBe(false)
    }
  })

  it('supports relative endpoints without throwing Invalid URL', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url)
        return jsonResponse([[['Hola', 'Hello']]])
      }),
    )

    const provider = freeDev({ endpoint: '/api/dev', allowInProduction: true })
    const result = await provider.translate(['Hello'], 'en', 'es')

    expect(result).toEqual(['Hola'])
    expect(urls).toEqual(['/api/dev?client=gtx&sl=en&tl=es&dt=t&q=Hello'])
  })

  it('throws on malformed 200 JSON instead of returning untranslated source text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ unexpected: true })),
    )

    const provider = freeDev({ allowInProduction: true })
    await expect(provider.translate(['Hello'], 'en', 'es')).rejects.toThrow(
      /unexpected dev endpoint response/,
    )
  })
})

describe('chromeBuiltIn() and detectLanguageOnDevice()', () => {
  it('gates downloadable models on userActivation when present, while allowing undefined userActivation', async () => {
    vi.stubGlobal('Translator', {
      availability: vi.fn(async () => 'downloadable'),
      create: vi.fn(),
    })

    // Headless / happy-dom where navigator.userActivation is undefined -> allowed
    const provider = chromeBuiltIn()
    await expect(provider.available('en', 'es')).resolves.toBe(true)

    // Inactive user activation -> returns false instead of triggering NotAllowedError
    const origNav = globalThis.navigator
    vi.stubGlobal('navigator', { ...origNav, userActivation: { isActive: false } })
    await expect(provider.available('en', 'es')).resolves.toBe(false)

    // Active user activation -> allowed
    vi.stubGlobal('navigator', { ...origNav, userActivation: { isActive: true } })
    await expect(provider.available('en', 'es')).resolves.toBe(true)

    // Already available model -> allowed even without user activation
    vi.stubGlobal('Translator', {
      availability: vi.fn(async () => 'available'),
      create: vi.fn(),
    })
    vi.stubGlobal('navigator', { ...origNav, userActivation: { isActive: false } })
    await expect(provider.available('en', 'es')).resolves.toBe(true)
  })

  it('destroys cached Translator instances on destroy() and clears the cache', async () => {
    const destroySpies: Array<ReturnType<typeof vi.fn>> = []
    const createSpy = vi.fn(async ({ targetLanguage }: { targetLanguage: string }) => {
      const destroy = vi.fn()
      destroySpies.push(destroy)
      return {
        translate: async (text: string) => `${targetLanguage}:${text}`,
        destroy,
      }
    })

    vi.stubGlobal('Translator', {
      availability: vi.fn(async () => 'available'),
      create: createSpy,
    })

    const provider = chromeBuiltIn()
    expect(await provider.translate(['Hello'], 'en', 'es')).toEqual(['es:Hello'])
    expect(await provider.translate(['Hello'], 'en', 'fr')).toEqual(['fr:Hello'])
    expect(createSpy).toHaveBeenCalledTimes(2)

    await provider.destroy?.()
    expect(destroySpies).toHaveLength(2)
    expect(destroySpies[0]).toHaveBeenCalledTimes(1)
    expect(destroySpies[1]).toHaveBeenCalledTimes(1)

    // After destroy, the pair is re-created cleanly on next use.
    expect(await provider.translate(['Again'], 'en', 'es')).toEqual(['es:Again'])
    expect(createSpy).toHaveBeenCalledTimes(3)
  })

  it('checks LanguageDetector.availability() and destroys the detector in finally', async () => {
    const createSpy = vi.fn()
    vi.stubGlobal('LanguageDetector', {
      availability: vi.fn(async () => 'downloadable'),
      create: createSpy,
    })

    expect(await detectLanguageOnDevice('Bonjour le monde')).toBeNull()
    expect(createSpy).not.toHaveBeenCalled()

    const destroySpy = vi.fn()
    vi.stubGlobal('LanguageDetector', {
      availability: vi.fn(async () => 'available'),
      create: vi.fn(async () => ({
        detect: async () => [{ detectedLanguage: 'fr', confidence: 0.95 }],
        destroy: destroySpy,
      })),
    })

    expect(await detectLanguageOnDevice('Bonjour le monde')).toBe('fr')
    expect(destroySpy).toHaveBeenCalledTimes(1)

    // Still calls destroy() even when detect() throws.
    const destroyOnErr = vi.fn()
    vi.stubGlobal('LanguageDetector', {
      availability: vi.fn(async () => 'available'),
      create: vi.fn(async () => ({
        detect: async () => {
          throw new Error('native crash')
        },
        destroy: destroyOnErr,
      })),
    })

    expect(await detectLanguageOnDevice('Bonjour')).toBeNull()
    expect(destroyOnErr).toHaveBeenCalledTimes(1)

    // Falls back cleanly when availability() is absent.
    const destroyFallback = vi.fn()
    vi.stubGlobal('LanguageDetector', {
      create: vi.fn(async () => ({
        detect: async () => [{ detectedLanguage: 'de', confidence: 0.9 }],
        destroy: destroyFallback,
      })),
    })

    expect(await detectLanguageOnDevice('Hallo Welt')).toBe('de')
    expect(destroyFallback).toHaveBeenCalledTimes(1)
  })
})

describe('HTTP providers', () => {
  describe('google()', () => {
    it('appends key using URL searchParams when endpoint already has query params', async () => {
      const urls: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          urls.push(url)
          return jsonResponse({ data: { translations: [{ translatedText: 'Hola' }] } })
        }),
      )

      const absProvider = google({ endpoint: 'https://proxy.example.com/translate?v=2', key: 'k 1' })
      expect(await absProvider.translate(['Hello'], 'en', 'es')).toEqual(['Hola'])
      expect(urls[0]).toBe('https://proxy.example.com/translate?v=2&key=k+1')

      const relProvider = google({ endpoint: '/api/google?v=2', key: 'secret' })
      expect(await relProvider.translate(['Hello'], 'en', 'es')).toEqual(['Hola'])
      expect(urls[1]).toBe('/api/google?v=2&key=secret')
    })

    it('decodes named, decimal, and hex HTML entities safely', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse({
            data: {
              translations: [
                {
                  translatedText:
                    'It&apos;s &#34;a&#x2F;b&#34; &amp; &lt;tag&gt; &#39;ok&#x27; &#128512; &#x1F680; &amp;lt; &#99999999; &#xD800;',
                },
              ],
            },
          }),
        ),
      )

      const provider = google({ key: 'test-key' })
      const [out] = await provider.translate(['test'], 'en', 'es')
      expect(out).toBe('It\'s "a/b" & <tag> \'ok\' 😀 🚀 &lt; &#99999999; &#xD800;')
    })

    it('throws when translatedText is missing or not a string', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ data: { translations: [{}] } })),
      )

      const provider = google({ key: 'test-key' })
      await expect(provider.translate(['Hello'], 'en', 'es')).rejects.toThrow(
        /unexpected Google response/,
      )
    })
  })

  describe('deepl()', () => {
    it('strips regional suffix from DeepL source_lang while keeping valid regional target_lang', async () => {
      let capturedBody: Record<string, unknown> | null = null
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
          return jsonResponse({ translations: [{ text: 'Olá' }] })
        }),
      )

      const provider = deepl({ key: 'test-key', formality: 'prefer_more' })
      const result = await provider.translate(['Hello'], 'en-US', 'pt-BR')

      expect(result).toEqual(['Olá'])
      expect(capturedBody).toMatchObject({
        source_lang: 'EN',
        target_lang: 'PT-BR',
        formality: 'prefer_more',
      })
    })

    it('normalizes DeepL target_lang variants accurately', async () => {
      const sentTargets: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { target_lang: string }
          sentTargets.push(body.target_lang)
          return jsonResponse({ translations: [{ text: 'ok' }] })
        }),
      )

      const provider = deepl({ key: 'test-key' })
      const cases: Array<[string, string]> = [
        ['zh-cn', 'ZH-HANS'],
        ['zh-hans', 'ZH-HANS'],
        ['zh-Hans-CN', 'ZH-HANS'],
        ['zh-tw', 'ZH-HANT'],
        ['zh-hant', 'ZH-HANT'],
        ['en-US', 'EN-US'],
        ['en-gb', 'EN-GB'],
        ['pt-BR', 'PT-BR'],
        ['pt-PT', 'PT-PT'],
        ['es-419', 'ES-419'],
        ['fr-FR', 'FR'],
        ['de-DE', 'DE'],
        ['es-MX', 'ES'],
      ]

      for (const [input] of cases) {
        await provider.translate(['Hello'], 'en', input)
      }

      expect(sentTargets).toEqual(cases.map(([, expected]) => expected))
    })

    it('throws when any translation text field is missing', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ translations: [{ text: 'ok' }, {}] })),
      )

      const provider = deepl({ key: 'test-key' })
      await expect(provider.translate(['a', 'b'], 'en', 'fr')).rejects.toThrow(
        /unexpected DeepL response/,
      )
    })
  })

  describe('microsoft()', () => {
    it('supports relative endpoints without throwing Invalid URL', async () => {
      const urls: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          urls.push(url)
          return jsonResponse([{ translations: [{ text: 'Hola' }] }])
        }),
      )

      const provider = microsoft({ endpoint: '/api/ms' })
      expect(await provider.translate(['Hello'], 'en', 'es')).toEqual(['Hola'])
      expect(urls[0]).toBe('/api/ms?to=es&from=en')

      const withQuery = microsoft({ endpoint: '/api/ms?api-version=3.0' })
      expect(await withQuery.translate(['Hello'], 'auto', 'es')).toEqual(['Hola'])
      expect(urls[1]).toBe('/api/ms?api-version=3.0&to=es')
    })

    it('throws when translation text is missing instead of coercing to empty string', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse([{ translations: [] }])),
      )

      const provider = microsoft({ endpoint: '/api/ms' })
      await expect(provider.translate(['Hello'], 'en', 'es')).rejects.toThrow(
        /unexpected Microsoft response/,
      )
    })
  })

  describe('libretranslate()', () => {
    it('strips trailing slashes from url before appending /translate', async () => {
      const urls: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          urls.push(url)
          return jsonResponse({ translatedText: 'Hola' })
        }),
      )

      const provider = libretranslate({ url: 'https://lt.example.com///' })
      expect(await provider.translate(['Hello'], 'en', 'es')).toEqual(['Hola'])
      expect(urls).toEqual(['https://lt.example.com/translate'])
    })
  })

  describe('llm()', () => {
    it('handles temperature defaults, explicit undefined, and reasoning models', async () => {
      const bodies: Array<Record<string, unknown>> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
          return jsonResponse({ choices: [{ message: { content: '["Hola"]' } }] })
        }),
      )

      await llm({ key: 'k' }).translate(['Hello'], 'en', 'es')
      await llm({ key: 'k', temperature: 0.3 }).translate(['Hello'], 'en', 'es')
      await llm({ key: 'k', temperature: undefined }).translate(['Hello'], 'en', 'es')
      await llm({ key: 'k', model: 'o3-mini' }).translate(['Hello'], 'en', 'es')
      await llm({ key: 'k', model: 'gpt-5-mini' }).translate(['Hello'], 'en', 'es')

      expect(bodies[0]?.temperature).toBe(0)
      expect(bodies[1]?.temperature).toBe(0.3)
      expect('temperature' in (bodies[2] ?? {})).toBe(false)
      expect('temperature' in (bodies[3] ?? {})).toBe(false)
      expect('temperature' in (bodies[4] ?? {})).toBe(false)
    })

    it('extracts JSON arrays from code fences, surrounding prose, and object wrappers', async () => {
      const replies = [
        '```javascript\n["Hola", "Mundo"]\n```',
        'Sure! Note [1]: here is the "translation": ["Hola [amigo]", "Adiós"] — hope it helps.',
        '{"translations": ["Bonjour", "Monde"]}',
        'Result:\n```json5\n{"translations": ["Ciao", "Mondo"]}\n```\nDone!',
      ]
      let i = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse({ choices: [{ message: { content: replies[i++] } }] }),
        ),
      )

      const provider = llm({ key: 'k' })
      expect(await provider.translate(['a', 'b'], 'en', 'es')).toEqual(['Hola', 'Mundo'])
      expect(await provider.translate(['a', 'b'], 'en', 'es')).toEqual(['Hola [amigo]', 'Adiós'])
      expect(await provider.translate(['a', 'b'], 'en', 'fr')).toEqual(['Bonjour', 'Monde'])
      expect(await provider.translate(['a', 'b'], 'en', 'it')).toEqual(['Ciao', 'Mondo'])
    })

    it('throws when LLM reply does not contain a valid string array', async () => {
      const badReplies = ['Sorry, I cannot do that.', '{"translations": [1, 2]}']
      let i = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse({ choices: [{ message: { content: badReplies[i++] } }] }),
        ),
      )

      const provider = llm({ key: 'k' })
      await expect(provider.translate(['Hello'], 'en', 'es')).rejects.toThrow(
        /LLM did not return an array of strings/,
      )
      await expect(provider.translate(['Hello'], 'en', 'es')).rejects.toThrow(
        /LLM did not return an array of strings/,
      )
    })
  })

  it('aborts hung requests when timeout expires', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'))
            })
          }),
      ),
    )

    const provider = proxy('/api/translate', { timeout: 15 })
    await expect(provider.translate(['Hello'], 'en', 'es')).rejects.toThrow(/timed out|abort/i)
  })

  it('aborts requests when an external AbortSignal is triggered', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(init.signal.reason ?? new Error('aborted'))
              return
            }
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'))
            })
          }),
      ),
    )

    const ac = new AbortController()
    const provider = google({ key: 'k', signal: ac.signal, timeout: 0 })
    const pending = provider.translate(['Hello'], 'en', 'es')
    ac.abort(new Error('user cancelled'))
    await expect(pending).rejects.toThrow(/user cancelled|abort/i)
  })
})
