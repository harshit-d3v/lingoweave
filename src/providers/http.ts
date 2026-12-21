import type { Provider } from '../types.js'

/**
 * Cloud translation providers.
 *
 * ## About API keys in a browser
 *
 * Anything passed as `key` here ships to every visitor and is readable in
 * DevTools. There is no way around that: it is client-side code. Treat a key
 * used this way as public.
 *
 * That is fine for a metered key you have restricted by HTTP referrer, and for
 * self-hosted LibreTranslate where there is nothing to steal. It is not fine for
 * an unrestricted paid key.
 *
 * The safe pattern is to point `endpoint` at a small route on your own server
 * that holds the real key and forwards the request. Every provider below accepts
 * `endpoint` for exactly this, and {@link proxy} wires up the common case in one
 * line.
 */

export interface HttpProviderOptions {
  /** Replace the upstream URL, normally your own proxy route. */
  endpoint?: string
  /** Extra headers, e.g. a session cookie or CSRF token for your proxy. */
  headers?: Record<string, string>
  /** Passed to `fetch`. Default `'omit'`, so cookies are not sent upstream. */
  credentials?: RequestCredentials
  /** Request timeout in milliseconds. Default `15000`. Set `0` to disable. */
  timeout?: number
  /** Optional abort signal to cancel in-flight requests. */
  signal?: AbortSignal
}

const DEFAULT_TIMEOUT_MS = 15_000
const BASE_FALLBACK = 'http://localhost'
const REASONING_MODEL = /^(o\d|gpt-5)/i

const DEEPL_REGIONAL_TARGETS = new Set([
  'EN-US',
  'EN-GB',
  'PT-BR',
  'PT-PT',
  'ES-419',
  'ZH-HANS',
  'ZH-HANT',
])

function endpointBase(): string {
  const href = globalThis.location?.href
  return href && /^https?:/i.test(href) ? href : BASE_FALLBACK
}

/** Resolve absolute or relative endpoint URLs without failing on relative paths. */
function resolveEndpoint(endpoint: string): { url: URL; relative: boolean } {
  const hasScheme = /^[a-z][a-z\d+\-.]*:/i.test(endpoint)
  const relative = !hasScheme && !endpoint.startsWith('//')
  const url = hasScheme ? new URL(endpoint) : new URL(endpoint, endpointBase())
  return { url, relative }
}

function formatEndpoint({ url, relative }: { url: URL; relative: boolean }): string {
  return relative ? `${url.pathname}${url.search}${url.hash}` : url.toString()
}

function normalizeDeepLTarget(tag: string): string {
  const upper = tag.trim().replace(/_/g, '-').toUpperCase()
  if (DEEPL_REGIONAL_TARGETS.has(upper)) return upper
  const parts = upper.split('-')
  const base = parts[0] ?? upper
  if (base === 'ZH') {
    if (parts.includes('HANT') || parts.includes('TW') || parts.includes('HK') || parts.includes('MO')) {
      return 'ZH-HANT'
    }
    if (parts.includes('HANS') || parts.includes('CN') || parts.includes('SG')) {
      return 'ZH-HANS'
    }
    return 'ZH'
  }
  if (parts.length >= 2) {
    const pair = `${base}-${parts[parts.length - 1]}`
    if (DEEPL_REGIONAL_TARGETS.has(pair)) return pair
  }
  return base
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  credentials: RequestCredentials = 'omit',
  timeout = DEFAULT_TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<unknown> {
  const controller = timeout > 0 || externalSignal ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | null = null
  const onExternalAbort = (): void => controller?.abort(externalSignal?.reason)

  if (controller) {
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason)
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    if (timeout > 0) {
      timer = setTimeout(
        () => controller.abort(new Error('lingoweave: request timed out')),
        timeout,
      )
    }
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      credentials,
      signal: controller?.signal,
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(
        `lingoweave: ${response.status} ${response.statusText}${detail ? `: ${detail.slice(0, 200)}` : ''}`,
      )
    }

    return await response.json()
  } finally {
    if (timer !== null) clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}

/**
 * Google Translate v2.
 *
 * Note the HTML unescaping: this API returns `&#39;` for an apostrophe even when
 * `format: 'text'` is requested, so replies would otherwise show entity codes on
 * the page.
 */
export function google(
  options: HttpProviderOptions & { key?: string } = {},
): Provider {
  const endpoint = options.endpoint ?? 'https://translation.googleapis.com/language/translate/v2'

  return {
    id: 'google',
    costPerMillionChars: 20,
    maxBatchChars: 5000,
    maxBatchSize: 100,

    async available() {
      return Boolean(options.key) || Boolean(options.endpoint)
    },

    async translate(texts, from, to) {
      let url = endpoint
      if (options.key) {
        const resolved = resolveEndpoint(endpoint)
        resolved.url.searchParams.set('key', options.key)
        url = formatEndpoint(resolved)
      }
      const payload = await postJson(
        url,
        { q: texts, target: to, source: from === 'auto' ? undefined : from, format: 'text' },
        options.headers ?? {},
        options.credentials,
        options.timeout,
        options.signal,
      )

      const translations = (payload as {
        data?: { translations?: Array<{ translatedText?: unknown }> }
      })?.data?.translations

      if (
        !Array.isArray(translations) ||
        translations.some((t) => typeof t?.translatedText !== 'string')
      ) {
        throw new Error('lingoweave: unexpected Google response')
      }
      return translations.map((t) => decodeHtmlEntities(t.translatedText as string))
    },
  }
}

/** DeepL. Highest quality of the cloud options for European languages. */
export function deepl(
  options: HttpProviderOptions & {
    key?: string
    free?: boolean
    formality?: 'default' | 'less' | 'more' | 'prefer_less' | 'prefer_more'
  } = {},
): Provider {
  const host = options.free === false ? 'https://api.deepl.com' : 'https://api-free.deepl.com'
  const endpoint = options.endpoint ?? `${host}/v2/translate`

  return {
    id: 'deepl',
    costPerMillionChars: 25,
    maxBatchChars: 5000,
    maxBatchSize: 50,

    async available() {
      return Boolean(options.key) || Boolean(options.endpoint)
    },

    async translate(texts, from, to) {
      const headers: Record<string, string> = { ...options.headers }
      if (options.key) headers.authorization = `DeepL-Auth-Key ${options.key}`

      // DeepL rejects regional suffixes on source_lang (e.g. "EN-US"), while
      // target_lang accepts only a specific set of regional variants.
      const sourceLang =
        from === 'auto' ? undefined : from.trim().replace(/_/g, '-').split('-')[0]?.toUpperCase()

      const payload = await postJson(
        endpoint,
        {
          text: texts,
          target_lang: normalizeDeepLTarget(to),
          source_lang: sourceLang,
          formality: options.formality,
        },
        headers,
        options.credentials,
        options.timeout,
        options.signal,
      )

      const translations = (payload as { translations?: Array<{ text?: unknown }> })?.translations
      if (
        !Array.isArray(translations) ||
        translations.some((t) => typeof t?.text !== 'string')
      ) {
        throw new Error('lingoweave: unexpected DeepL response')
      }
      return translations.map((t) => t.text as string)
    },
  }
}

/**
 * Microsoft Translator. The cheapest managed option, and its free tier , 
 * 2 million characters a month, permanently, covers a lot of real sites.
 */
export function microsoft(
  options: HttpProviderOptions & { key?: string; region?: string } = {},
): Provider {
  const endpoint =
    options.endpoint ?? 'https://api.cognitive.microsofttranslator.com/translate?api-version=3.0'

  return {
    id: 'microsoft',
    costPerMillionChars: 10,
    maxBatchChars: 10_000,
    maxBatchSize: 100,

    async available() {
      return Boolean(options.key) || Boolean(options.endpoint)
    },

    async translate(texts, from, to) {
      const headers: Record<string, string> = { ...options.headers }
      if (options.key) headers['ocp-apim-subscription-key'] = options.key
      if (options.region) headers['ocp-apim-subscription-region'] = options.region

      const resolved = resolveEndpoint(endpoint)
      resolved.url.searchParams.set('to', to)
      if (from !== 'auto') resolved.url.searchParams.set('from', from)

      const payload = await postJson(
        formatEndpoint(resolved),
        texts.map((text) => ({ Text: text })),
        headers,
        options.credentials,
        options.timeout,
        options.signal,
      )

      const results = payload as Array<{ translations?: Array<{ text?: unknown }> }>
      if (
        !Array.isArray(results) ||
        results.some((r) => typeof r?.translations?.[0]?.text !== 'string')
      ) {
        throw new Error('lingoweave: unexpected Microsoft response')
      }
      return results.map((r) => r.translations![0]!.text as string)
    },
  }
}

/**
 * LibreTranslate, self-hosted or a public instance.
 *
 * The right choice when text must not leave your infrastructure, or when volume
 * makes per-character pricing untenable.
 */
export function libretranslate(
  options: HttpProviderOptions & { url?: string; key?: string } = {},
): Provider {
  const baseUrl = (options.url ?? 'http://localhost:5000').replace(/\/+$/, '')
  const endpoint = options.endpoint ?? `${baseUrl}/translate`

  return {
    id: 'libretranslate',
    costPerMillionChars: 0,
    maxBatchChars: 5000,
    maxBatchSize: 50,

    async available() {
      return true
    },

    async translate(texts, from, to) {
      const payload = await postJson(
        endpoint,
        {
          q: texts,
          source: from === 'auto' ? 'auto' : from,
          target: to,
          format: 'text',
          api_key: options.key,
        },
        options.headers ?? {},
        options.credentials,
        options.timeout,
        options.signal,
      )

      const result = (payload as { translatedText?: unknown })?.translatedText
      if (Array.isArray(result) && result.every((item) => typeof item === 'string')) return result
      // A single-item request comes back unwrapped.
      if (typeof result === 'string' && texts.length === 1) return [result]
      throw new Error('lingoweave: unexpected LibreTranslate response')
    },
  }
}

/**
 * Any OpenAI-compatible chat endpoint, including Anthropic-compatible gateways.
 *
 * Worth the extra latency when tone matters: `instructions` can hold brand
 * voice, formality, or "keep these product names in English", which no
 * conventional translation API accepts.
 */
export function llm(
  options: HttpProviderOptions & {
    key?: string
    model?: string
    /** Sampling temperature. Default `0`; omitted for reasoning models (`o*`, `gpt-5*`). */
    temperature?: number
    /** Extra guidance appended to the system prompt. */
    instructions?: string
  } = {},
): Provider {
  const endpoint = options.endpoint ?? 'https://api.openai.com/v1/chat/completions'
  const model = options.model ?? 'gpt-4o-mini'
  const temperature =
    'temperature' in options
      ? options.temperature
      : REASONING_MODEL.test(model)
        ? undefined
        : 0

  return {
    id: 'llm',
    costPerMillionChars: 1,
    maxBatchChars: 4000,
    maxBatchSize: 40,

    async available() {
      return Boolean(options.key) || Boolean(options.endpoint)
    },

    async translate(texts, from, to) {
      const headers: Record<string, string> = { ...options.headers }
      if (options.key) headers.authorization = `Bearer ${options.key}`

      const system = [
        `Translate each string from ${from === 'auto' ? 'its source language' : from} to ${to}.`,
        'Return ONLY a JSON array of strings, the same length and order as the input.',
        'Preserve placeholders like <0>, </0> and <0/> exactly as they appear.',
        'Do not add explanation, notes or extra punctuation.',
        options.instructions ?? '',
      ]
        .filter(Boolean)
        .join(' ')

      const body: Record<string, unknown> = {
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: JSON.stringify(texts) },
        ],
      }
      if (temperature !== undefined) body.temperature = temperature

      const payload = await postJson(
        endpoint,
        body,
        headers,
        options.credentials,
        options.timeout,
        options.signal,
      )

      const content = (payload as {
        choices?: Array<{ message?: { content?: string } }>
      })?.choices?.[0]?.message?.content

      if (typeof content !== 'string') throw new Error('lingoweave: unexpected LLM response')

      return parseLlmTranslations(content)
    },
  }
}

/**
 * Your own server route, holding the real key.
 *
 * The recommended production setup. Expects `POST { texts, from, to }` and a
 * reply of `{ translations: string[] }` in the same order.
 */
export function proxy(url: string, options: HttpProviderOptions = {}): Provider {
  return {
    id: 'proxy',
    costPerMillionChars: 0,
    maxBatchChars: 8000,
    maxBatchSize: 100,

    async available() {
      return true
    },

    async translate(texts, from, to) {
      const payload = await postJson(
        url,
        { texts, from, to },
        options.headers ?? {},
        options.credentials ?? 'same-origin',
        options.timeout,
        options.signal,
      )

      const translations = (payload as { translations?: unknown })?.translations
      if (!Array.isArray(translations) || translations.some((t) => typeof t !== 'string')) {
        throw new Error('lingoweave: proxy must return { translations: string[] }')
      }
      return translations as string[]
    },
  }
}

/** Wrap any async function as a provider. The escape hatch for anything else. */
export function custom(
  translate: (texts: string[], from: string, to: string) => Promise<string[]>,
  meta: {
    id?: string
    costPerMillionChars?: number
    maxBatchSize?: number
    maxBatchChars?: number
  } = {},
): Provider {
  return {
    id: meta.id ?? 'custom',
    costPerMillionChars: meta.costPerMillionChars ?? 0,
    maxBatchSize: meta.maxBatchSize,
    maxBatchChars: meta.maxBatchChars,
    async available() {
      return true
    },
    translate,
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
}

/** Google returns entity-encoded text even in text mode. */
function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(
    /&(?:(amp|lt|gt|quot|apos|nbsp)|#(\d+)|#[xX]([0-9a-fA-F]+));/g,
    (match, named?: string, dec?: string, hex?: string) => {
      if (named) return ENTITIES[named] ?? match
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match
      if (code >= 0xd800 && code <= 0xdfff) return match
      return String.fromCodePoint(code)
    },
  )
}

function unwrapTranslations(value: unknown): string[] | null {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const candidate = (value as Record<string, unknown>).translations
    if (Array.isArray(candidate) && candidate.every((item) => typeof item === 'string')) {
      return candidate
    }
  }
  return null
}

function tryParseTranslations(raw: string): string[] | null {
  try {
    return unwrapTranslations(JSON.parse(raw))
  } catch {
    return null
  }
}

function findBalancedEnd(text: string, start: number, open: string, close: string): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Extract a string array (or `{ translations: string[] }`) from an LLM reply,
 * tolerating markdown code fences with any language label and surrounding prose.
 */
function parseLlmTranslations(content: string): string[] {
  const direct = tryParseTranslations(content.trim())
  if (direct) return direct

  const fencePattern = /```[a-zA-Z0-9_+-]*\s*([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fencePattern.exec(content)) !== null) {
    const inside = match[1]?.trim()
    if (!inside) continue
    const parsed = tryParseTranslations(inside)
    if (parsed) return parsed
  }

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]
    if (ch !== '[' && ch !== '{') continue
    const end = findBalancedEnd(content, i, ch, ch === '[' ? ']' : '}')
    if (end === -1) continue
    const parsed = tryParseTranslations(content.slice(i, end + 1))
    if (parsed) return parsed
  }

  throw new Error('lingoweave: LLM did not return an array of strings')
}
