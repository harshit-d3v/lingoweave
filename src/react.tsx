/**
 * React bindings for lingoweave.
 *
 * ```tsx
 * import { LingoweaveProvider, useLingoweave } from 'lingoweave/react'
 *
 * function App() {
 *   return (
 *     <LingoweaveProvider to="es">
 *       <Page />
 *     </LingoweaveProvider>
 *   )
 * }
 *
 * function LanguagePicker() {
 *   const { language, setLanguage } = useLingoweave()
 *   return (
 *     <select value={language} onChange={(e) => setLanguage(e.target.value)}>
 *       <option value="en">English</option>
 *       <option value="es">Español</option>
 *     </select>
 *   )
 * }
 * ```
 *
 * lingoweave never replaces, wraps or moves a DOM node, so it does not trip
 * React's `removeChild` error the way `<font>`-based translators do. The
 * provider just owns the {@link LingoWeave} lifecycle: it starts on mount,
 * follows the `to` prop, and destroys on unmount.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createWeaver } from './index.js'
import type { LingoWeave } from './core/engine.js'
import type { LanguageCode, Stats, WeaveOptions } from './types.js'

export interface LingoweaveContextValue {
  /** The live instance, or `null` before it has started. */
  weaver: LingoWeave | null
  /** Current target language. Empty string until the weaver has started. */
  language: LanguageCode
  /** Resolved source language, or empty string before start. */
  sourceLanguage: LanguageCode
  /** `true` once the first translation pass has run. */
  ready: boolean
  /** Switch language, reusing everything already cached. */
  setLanguage: (to: LanguageCode) => Promise<void>
  /** Translate a string programmatically using the active weaver's cache, glossary, and provider. */
  translate: (text: string) => Promise<string>
  /** Current cost and coverage, or `null` before start. */
  stats: () => Stats | null
}

const LingoweaveContext = createContext<LingoweaveContextValue | null>(null)

export type LingoweaveProviderProps =
  | (WeaveOptions & {
      children?: ReactNode
      /**
       * Use an instance you started yourself instead of letting the provider own
       * one. A supplied weaver is never destroyed by the provider.
       */
      weaver?: LingoWeave
    })
  | (Partial<WeaveOptions> & {
      children?: ReactNode
      /**
       * Use an instance you started yourself instead of letting the provider own
       * one. A supplied weaver is never destroyed by the provider.
       */
      weaver: LingoWeave
    })

export function LingoweaveProvider(props: LingoweaveProviderProps): ReactNode {
  const { children, weaver: supplied, ...options } = props

  const [weaver, setWeaver] = useState<LingoWeave | null>(supplied ?? null)
  const [language, setLanguageState] = useState<LanguageCode>(
    supplied?.language || (options.to && options.to !== 'auto' ? options.to : ''),
  )
  const [ready, setReady] = useState<boolean>(Boolean(supplied?.ready))

  // Latest options without re-running the start effect on every render.
  const optionsRef = useRef<Partial<WeaveOptions>>(options)
  optionsRef.current = options

  const weaverRef = useRef<LingoWeave | null>(weaver)
  weaverRef.current = weaver
  const readyRef = useRef<boolean>(ready)
  readyRef.current = ready

  const appliedToRef = useRef<LanguageCode | 'auto' | undefined>(supplied ? undefined : options.to)
  const pendingLanguageRef = useRef<LanguageCode | null>(null)
  const pendingResolversRef = useRef<Array<{ resolve: () => void; reject: (err: unknown) => void }>>([])

  // Start on mount. Runs only on the client, so it is SSR-safe: nothing here
  // touches the DOM during render.
  useEffect(() => {
    let active = true

    const flushPending = async (instance: LingoWeave): Promise<boolean> => {
      let flushed = false
      while (pendingLanguageRef.current !== null && active) {
        flushed = true
        const next = pendingLanguageRef.current
        const resolvers = pendingResolversRef.current
        pendingLanguageRef.current = null
        pendingResolversRef.current = []
        try {
          await instance.setLanguage(next)
          for (const { resolve } of resolvers) resolve()
        } catch (err) {
          for (const { reject } of resolvers) reject(err)
        }
      }
      return flushed
    }

    const finishReady = async (instance: LingoWeave): Promise<void> => {
      const flushed = await flushPending(instance)
      if (!active) return
      if (flushed) {
        // Keep the `to` prop effect from clobbering a pre-ready imperative switch.
        appliedToRef.current = optionsRef.current.to
      }
      weaverRef.current = instance
      readyRef.current = true
      setWeaver(instance)
      setLanguageState(instance.language)
      setReady(true)
    }

    if (supplied) {
      appliedToRef.current = undefined
      weaverRef.current = supplied
      setWeaver(supplied)
      if (supplied.ready) {
        readyRef.current = true
        setLanguageState(supplied.language)
        setReady(true)
        if (pendingLanguageRef.current !== null) {
          void finishReady(supplied)
        }
      } else {
        readyRef.current = false
        setReady(false)
        void supplied.start().then(() => {
          if (active) void finishReady(supplied)
        })
      }
      return () => {
        active = false
        const resolvers = pendingResolversRef.current
        pendingResolversRef.current = []
        pendingLanguageRef.current = null
        for (const { resolve } of resolvers) resolve()
      }
    }

    const initial = optionsRef.current
    const startTo = initial.to ?? 'auto'
    appliedToRef.current = startTo
    const forwardProgress = (s: Stats): void => {
      optionsRef.current.onProgress?.(s)
    }
    const forwardError: NonNullable<WeaveOptions['onError']> = (err, ctx) => {
      optionsRef.current.onError?.(err, ctx)
    }
    const forwardLanguageChange: NonNullable<WeaveOptions['onLanguageChange']> = (lang, prev) => {
      optionsRef.current.onLanguageChange?.(lang, prev)
    }
    const instance = createWeaver({
      ...initial,
      to: startTo,
      get onProgress() {
        return optionsRef.current.onProgress ? forwardProgress : undefined
      },
      get onError() {
        return optionsRef.current.onError ? forwardError : undefined
      },
      get onLanguageChange() {
        return optionsRef.current.onLanguageChange ? forwardLanguageChange : undefined
      },
    })
    void instance.start().then(() => {
      if (active) void finishReady(instance)
    })
    return () => {
      active = false
      weaverRef.current = null
      readyRef.current = false
      const resolvers = pendingResolversRef.current
      pendingResolversRef.current = []
      pendingLanguageRef.current = null
      for (const { resolve } of resolvers) resolve()
      void instance.destroy()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supplied])

  // Stay synced when language changes externally (e.g. weaver.setLanguage() or urlParam).
  useEffect(() => {
    if (!weaver || typeof weaver.on !== 'function') return
    return weaver.on('languagechange', ({ language: next }) => {
      setLanguageState((prev) => (prev === next ? prev : next))
    })
  }, [weaver])

  // Follow the `to` prop after the first pass.
  const to = options.to
  useEffect(() => {
    if (!weaver || !ready || !to || to === 'auto' || to === appliedToRef.current) return
    appliedToRef.current = to
    if (to === weaver.language) return
    let cancelled = false
    void weaver.setLanguage(to).then(() => {
      if (!cancelled) setLanguageState(weaver.language)
    })
    return () => {
      cancelled = true
    }
  }, [weaver, ready, to])

  const setLanguage = useCallback(async (next: LanguageCode) => {
    const activeWeaver = weaverRef.current
    if (!activeWeaver || !readyRef.current) {
      pendingLanguageRef.current = next
      setLanguageState(next)
      return new Promise<void>((resolve, reject) => {
        pendingResolversRef.current.push({ resolve, reject })
      })
    }
    await activeWeaver.setLanguage(next)
    setLanguageState(activeWeaver.language)
  }, [])

  const translate = useCallback(
    (text: string): Promise<string> => weaver?.translate(text) ?? Promise.resolve(text),
    [weaver],
  )

  const stats = useCallback(() => weaver?.stats() ?? null, [weaver])

  const value = useMemo<LingoweaveContextValue>(
    () => ({
      weaver,
      language,
      sourceLanguage: weaver?.sourceLanguage ?? '',
      ready,
      setLanguage,
      translate,
      stats,
    }),
    [weaver, language, ready, setLanguage, translate, stats],
  )

  return (
    <LingoweaveContext.Provider value={value}>
      {children}
    </LingoweaveContext.Provider>
  )
}

/** Read the lingoweave context. Throws if used outside a provider. */
export function useLingoweave(): LingoweaveContextValue {
  const value = useContext(LingoweaveContext)
  if (!value) {
    throw new Error('useLingoweave must be used inside a <LingoweaveProvider>')
  }
  return value
}

/** The raw {@link LingoWeave} instance, or `null` before it has started. */
export function useWeaver(): LingoWeave | null {
  return useLingoweave().weaver
}

const NAMES: Record<string, string> = {
  en: 'English',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  it: 'Italiano',
  pt: 'Português',
  ja: '日本語',
  ko: '한국어',
  zh: '中文',
  ar: 'العربية',
  hi: 'हिन्दी',
  ru: 'Русский',
}

function languageLabel(code: string): string {
  if (Object.prototype.hasOwnProperty.call(NAMES, code)) return NAMES[code]!
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    try {
      const label = new Intl.DisplayNames([code], { type: 'language' }).of(code)
      if (label && label.toLowerCase() !== code.toLowerCase()) {
        const chars = [...label]
        chars[0] = chars[0]!.toLocaleUpperCase(code)
        return chars.join('')
      }
    } catch {
      // Invalid BCP-47 tag: fall back to the raw code.
    }
  }
  return code
}

export interface LanguageSwitcherProps {
  /** Language codes to offer. Bare codes render their native autonym via `Intl.DisplayNames`. */
  languages: Array<LanguageCode | { code: LanguageCode; label: string }>
  className?: string
}

/**
 * A plain `<select>` wired to the provider. Marked `translate="no"` so its own
 * options are not translated.
 */
export function LanguageSwitcher(props: LanguageSwitcherProps): ReactNode {
  const { language, setLanguage } = useLingoweave()
  const options = props.languages.map((entry) =>
    typeof entry === 'string' ? { code: entry, label: languageLabel(entry) } : entry,
  )
  const lower = language.toLowerCase()
  const selected =
    options.find((o) => o.code === language)?.code ??
    options.find((o) => o.code.toLowerCase() === lower)?.code ??
    options.find((o) => o.code.toLowerCase() === lower.split('-')[0])?.code ??
    language
  return (
    <select
      translate="no"
      className={props.className}
      value={selected}
      onChange={(event) => void setLanguage(event.target.value)}
      aria-label="Language"
    >
      {options.map((option) => (
        <option key={option.code} value={option.code}>
          {option.label}
        </option>
      ))}
    </select>
  )
}
