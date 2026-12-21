import type { LanguageCode, Provider } from '../types.js'
import { chromeBuiltIn, hasChromeBuiltIn } from './chrome-builtin.js'

/**
 * Whether this looks like a development machine.
 *
 * Used to decide if the free public endpoint is allowed. Deliberately
 * conservative: anything it cannot positively identify as local is treated as
 * production, because the failure mode of guessing wrong is a real site quietly
 * depending on an endpoint that will rate-limit it.
 */
export function isDevHost(hostname = globalThis.location?.hostname ?? ''): boolean {
  return /^(|localhost|127\.0\.0\.1|\[::1]|0\.0\.0\.0)$|^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\.|\.(local|localhost|test)$/.test(
    hostname,
  )
}

export interface FreeDevOptions {
  /** Override the endpoint, e.g. to point at a LibreTranslate instance. */
  endpoint?: string
  /** Allow this in production too. Not recommended, see the warning below. */
  allowInProduction?: boolean
  /** Request timeout in milliseconds. Default `15000`. Set `0` to disable. */
  timeout?: number
  onWarning?: (message: string) => void
}

/**
 * A keyless public endpoint, for development only.
 *
 * This exists so that `npm install lingoweave` followed by one line of setup
 * visibly works on any browser, immediately, with no account. That first-run
 * experience is the whole point of the library, and on Safari, Firefox and every
 * mobile browser the on-device translator is not there to provide it.
 *
 * It refuses to run on a non-local hostname. Unofficial endpoints answer 429
 * under load and can change without notice, so a real site depending on one
 * would break in front of its visitors and put the terms-of-service risk on the
 * site owner. In production the chain warns and leaves the page in its source
 * language instead, a page in the wrong language is recoverable, a page of
 * failed requests is not.
 */
export function freeDev(options: FreeDevOptions = {}): Provider {
  const endpoint = options.endpoint ?? 'https://translate.googleapis.com/translate_a/single'
  const relative = !/^([a-z][a-z\d+\-.]*:|\/\/)/i.test(endpoint)
  const timeout = options.timeout ?? 15_000
  let warned = false

  return {
    id: 'free-dev',
    costPerMillionChars: 0,
    // One string per request: this endpoint has no batch form, and keeping
    // requests small makes rate limiting less likely to bite.
    maxBatchSize: 1,
    maxBatchChars: 1800,

    async available() {
      if (options.allowInProduction || isDevHost()) return true
      if (!warned) {
        warned = true
        options.onWarning?.(
          'lingoweave: freeDev is localhost-only; configure a provider for production',
        )
      }
      return false
    },

    async translate(texts, from, to) {
      const out: string[] = []

      for (const text of texts) {
        const href = globalThis.location?.href
        const url = new URL(
          endpoint,
          href && /^https?:/i.test(href) ? href : 'http://localhost',
        )
        const p = url.searchParams
        p.set('client', 'gtx')
        p.set('sl', from)
        p.set('tl', to)
        p.set('dt', 't')
        p.set('q', text)

        const controller = timeout > 0 ? new AbortController() : null
        const timer = controller
          ? setTimeout(() => controller.abort(new Error('lingoweave: timed out')), timeout)
          : undefined

        try {
          const response = await fetch(
            relative ? url.href.slice(url.origin.length) : url.href,
            { signal: controller?.signal },
          )
          if (!response.ok) throw new Error(`lingoweave: dev endpoint ${response.status}`)

          // Shape: [[[translated, original, ...], ...], ...]
          const payload = (await response.json()) as unknown
          let joined = ''
          if (Array.isArray(payload) && Array.isArray(payload[0])) {
            for (const segment of payload[0]) {
              if (Array.isArray(segment) && typeof segment[0] === 'string') joined += segment[0]
            }
          }
          if (!joined) throw new Error('lingoweave: unexpected dev endpoint response')
          out.push(joined)
        } finally {
          clearTimeout(timer)
        }
      }

      return out
    },
  }
}

export interface ChainOptions {
  /** Consecutive failures before skipping a provider for the session. Default `3`. */
  maxConsecutiveFailures?: number
  onWarning?: (message: string) => void
  onFallback?: (providerId: string, to: string, error: Error) => void
}

/** A composite provider that tracks which child most recently served or failed a call. */
export interface ChainProvider extends Provider {
  readonly lastProviderId: string
}

/**
 * Try each provider in order until one answers.
 *
 * Availability is resolved once per language pair and remembered, so the probe
 * cost, which for the on-device translator can mean a model download check,
 * is paid once rather than per batch.
 *
 * A provider that fails repeatedly is skipped for the rest of the session so
 * a dead backend cannot stall the page, while a single transient error (such
 * as a 429 burst) still gets retried by the queue rather than permanently
 * locking out the only provider.
 */
export function chain(providers: Provider[], options: ChainOptions = {}): ChainProvider {
  const resolved = new Map<string, Promise<Provider[]>>()
  const failures = new WeakMap<Provider, number>()
  const broken = new WeakSet<Provider>()
  const warnedPairs = new Set<string>()
  const maxFailures = Math.max(1, options.maxConsecutiveFailures ?? 3)
  let activeProvider: Provider | null = null
  let lastId = 'chain'

  const usableFor = (from: LanguageCode, to: LanguageCode): Promise<Provider[]> => {
    const key = `${from}->${to}`
    let existing = resolved.get(key)
    if (!existing) {
      existing = (async () => {
        const usable: Provider[] = []
        for (const provider of providers) {
          try {
            if (await provider.available(from, to)) usable.push(provider)
          } catch {
            // An unavailable provider is not an error worth surfacing.
          }
        }
        return usable
      })()
      resolved.set(key, existing)
    }
    return existing
  }

  const limit = (k: 'maxBatchSize' | 'maxBatchChars', fallback: number): number =>
    providers.length ? Math.max(...providers.map((p) => p[k] ?? fallback)) : fallback

  return {
    id: 'chain',
    maxBatchSize: limit('maxBatchSize', 100),
    maxBatchChars: limit('maxBatchChars', 5000),

    get lastProviderId() {
      return lastId
    },

    get costPerMillionChars() {
      const p =
        activeProvider && !broken.has(activeProvider)
          ? activeProvider
          : providers.find((x) => !broken.has(x))
      return p?.costPerMillionChars ?? 0
    },

    async available(from, to) {
      return (await usableFor(from, to)).some((p) => !broken.has(p))
    },

    async translate(texts, from, to) {
      const candidates = (await usableFor(from, to)).filter((p) => !broken.has(p))

      if (!candidates.length) {
        lastId = 'chain'
        const msg = `lingoweave: no provider available for ${from} → ${to}`
        if (!warnedPairs.has(msg)) {
          warnedPairs.add(msg)
          options.onWarning?.(msg)
        }
        throw new Error(msg)
      }

      let lastError: Error | undefined

      for (const provider of candidates) {
        try {
          const result = await translateInChunks(provider, texts, from, to)
          failures.set(provider, 0)
          activeProvider = provider
          lastId = provider.id
          return result
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))
          lastId = provider.id
          const count = (failures.get(provider) ?? 0) + 1
          failures.set(provider, count)
          if (candidates.length > 1 && count >= maxFailures) broken.add(provider)
          options.onFallback?.(provider.id, to, lastError)
        }
      }

      throw lastError
    },

    async destroy() {
      resolved.clear()
      activeProvider = null
      await Promise.all(
        providers.map(async (provider) => {
          try {
            await provider.destroy?.()
          } catch {
            // Ignore child teardown failures.
          }
        }),
      )
    },
  }
}

/**
 * Split a batch if the chosen provider has tighter limits than the chain's
 * outer batch size (e.g. `chromeBuiltIn` paired with `proxy` or `deepl`).
 */
async function translateInChunks(
  provider: Provider,
  texts: string[],
  from: LanguageCode,
  to: LanguageCode,
): Promise<string[]> {
  const maxSize = provider.maxBatchSize ?? 100
  const maxChars = provider.maxBatchChars ?? 5000
  const out: string[] = []
  let chunk: string[] = []
  let chars = 0

  for (const text of texts) {
    if (chunk.length >= maxSize || (chunk.length && chars + text.length > maxChars)) {
      out.push(...(await provider.translate(chunk, from, to)))
      chunk = []
      chars = 0
    }
    chunk.push(text)
    chars += text.length
  }

  if (chunk.length) out.push(...(await provider.translate(chunk, from, to)))
  return out
}

/**
 * The default chain, used when no providers are configured.
 *
 * On-device first: free, private, offline-capable. Then the dev-only keyless
 * endpoint, which refuses to run anywhere but localhost. In production with
 * nothing configured this chain has no members, warns once, and leaves the page
 * alone, which is the honest outcome, not a silent failure.
 */
export function defaultChain(options: ChainOptions = {}): ChainProvider {
  const dev = freeDev({ onWarning: options.onWarning })
  return chain(hasChromeBuiltIn() ? [chromeBuiltIn(), dev] : [dev], options)
}
