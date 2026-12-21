import type { Provider } from '../types.js'

/**
 * Chrome's built-in on-device Translator API, shipped from Chrome 138.
 *
 * This is the reason lingoweave can work with no signup, no key and no bill.
 * The model runs inside the browser: nothing leaves the device, it keeps working
 * offline once the language pack is downloaded, and it costs nothing however
 * much text a site has.
 *
 * The honest limits: desktop Chromium only, no Safari, no Firefox, and no
 * mobile, and the first use of a language pair downloads a model, which takes a
 * few seconds. So this is the first link in a chain, never the only one. See
 * {@link chain} for how the fallbacks are ordered.
 */

/** Shape of the global the browser exposes. Not yet in TypeScript's DOM lib. */
interface TranslatorFactory {
  availability(options: {
    sourceLanguage: string
    targetLanguage: string
  }): Promise<'unavailable' | 'downloadable' | 'downloading' | 'available'>

  create(options: {
    sourceLanguage: string
    targetLanguage: string
    monitor?: (monitor: EventTarget) => void
  }): Promise<TranslatorInstance>
}

interface TranslatorInstance {
  translate(text: string): Promise<string>
  destroy?: () => void
}

export interface ChromeBuiltInOptions {
  /**
   * Download a language pack if it is not present yet. Default `true`.
   * Set `false` to use only pairs already installed, which keeps the first
   * paint fast at the cost of falling through to the next provider more often.
   */
  download?: boolean
  onDownloadProgress?: (loaded: number) => void
}

function factory(): TranslatorFactory | null {
  const api = (globalThis as { Translator?: Partial<TranslatorFactory> }).Translator
  return api && typeof api.availability === 'function' && typeof api.create === 'function'
    ? (api as TranslatorFactory)
    : null
}

/** Whether this browser exposes the on-device translator at all. */
export function hasChromeBuiltIn(): boolean {
  return factory() !== null
}

export function chromeBuiltIn(options: ChromeBuiltInOptions = {}): Provider {
  const allowDownload = options.download !== false

  // Instances are per language pair and expensive to build, so they are reused
  // for as long as the page keeps the same target language.
  const instances = new Map<string, Promise<TranslatorInstance>>()

  return {
    id: 'chrome-builtin',
    costPerMillionChars: 0,
    // On-device translation is per string; batching buys nothing, and a big
    // batch would only delay the first visible result.
    maxBatchSize: 1,

    async available(from, to) {
      const api = factory()
      if (!api || from === to) return false
      try {
        const state = await api.availability({ sourceLanguage: from, targetLanguage: to })
        return (
          state === 'available' ||
          (allowDownload &&
            (state === 'downloading' ||
              (state === 'downloadable' &&
                (globalThis as { navigator?: { userActivation?: { isActive?: boolean } } })
                  .navigator?.userActivation?.isActive !== false)))
        )
      } catch {
        return false
      }
    },

    async translate(texts, from, to) {
      const key = `${from}->${to}`
      let pending = instances.get(key)
      if (!pending) {
        const api = factory()
        if (!api) throw new Error('lingoweave: Translator unavailable')

        pending = api.create({
          sourceLanguage: from,
          targetLanguage: to,
          monitor:
            options.onDownloadProgress &&
            ((monitor) =>
              monitor.addEventListener('downloadprogress', (event) => {
                const loaded = (event as Event & { loaded?: number }).loaded
                if (typeof loaded === 'number') options.onDownloadProgress!(loaded)
              })),
        })

        // A failed create must not be cached, or the pair is dead for the session.
        pending.catch(() => instances.delete(key))
        instances.set(key, pending)
      }
      const instance = await pending
      const out: string[] = []
      for (const text of texts) out.push(await instance.translate(text))
      return out
    },

    async destroy() {
      const pending = [...instances.values()]
      instances.clear()
      await Promise.all(pending.map((entry) => entry.then((i) => i.destroy?.()).catch(() => {})))
    },
  }
}

/**
 * Chrome's on-device language detector, used to work out the page's source
 * language when `<html lang>` is missing or wrong.
 */
export async function detectLanguageOnDevice(sample: string): Promise<string | null> {
  const api = (
    globalThis as {
      LanguageDetector?: {
        availability?: () => Promise<string>
        create?: () => Promise<{
          detect(text: string): Promise<Array<{ detectedLanguage: string; confidence: number }>>
          destroy?: () => void
        }>
      }
    }
  ).LanguageDetector
  if (typeof api?.create !== 'function') return null

  let detector: { destroy?: () => void } | undefined
  try {
    if (typeof api.availability === 'function' && (await api.availability()) !== 'available') {
      return null
    }
    const inst = (detector = await api.create())
    const best = (await inst.detect(sample))?.[0]
    // Below this the guess is noise, and guessing wrong is worse than not
    // guessing: it would translate from the wrong language.
    return best && best.confidence > 0.5 ? best.detectedLanguage : null
  } catch {
    return null
  } finally {
    try {
      detector?.destroy?.()
    } catch {}
  }
}
