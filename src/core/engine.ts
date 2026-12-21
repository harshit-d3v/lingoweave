import { chain, defaultChain, type ChainProvider } from '../providers/chain.js'
import { detectLanguageOnDevice } from '../providers/chrome-builtin.js'
import type {
  AttributeUnit,
  BlockUnit,
  LanguageCode,
  Stats,
  TextUnit,
  TranslationUnit,
  WeaveEventMap,
  WeaveOptions,
} from '../types.js'
import { Applier } from './applier.js'
import { TranslationCache } from './cache.js'
import { TranslationFilter } from './filter.js'
import { maskGlossary, resolveGlossaryExact, unmaskGlossary } from './glossary.js'
import { cacheKey } from './hash.js'
import { DomObserver } from './observer.js'
import { TranslationQueue } from './queue.js'
import { directionFor } from './rtl.js'
import { isSkippedContext, scan } from './scanner.js'
import { redistribute, splitLongSource } from './segmenter.js'
import { splitWhitespace, translatableAttributes } from './surface.js'

const CHOICE_KEY = 'lingoweave:language'
const SHADOW_KEY = Symbol.for('lingoweave.shadowRegistry')

interface ShadowReg {
  roots: WeakMap<Element, ShadowRoot>
  listeners?: Set<(root: ShadowRoot, host: Element) => void>
}

type SavedLang = [el: Element, lang: string | null, dir: string | null]
type CloakState = [prev: string, timer: ReturnType<typeof setTimeout> | null]
type Listener<K extends keyof WeaveEventMap> = (detail: WeaveEventMap[K]) => void

/**
 * Orchestrates a translated page.
 *
 * Every unit is checked against overrides, glossary, and cache synchronously
 * first; only genuine misses reach the queue, so repeat visits and
 * dictionary-backed pages paint without flash or network cost.
 */
export class LingoWeave {
  /** Subscribe to engine lifecycle events. Returns an unsubscribe function. */
  declare on: <K extends keyof WeaveEventMap>(event: K, fn: Listener<K>) => () => void
  /** Remove a previously registered event listener. */
  declare off: <K extends keyof WeaveEventMap>(event: K, fn: Listener<K>) => void
  /** Resolve languages, seed the cache, translate what is there, then watch. */
  declare start: () => Promise<this>
  /** Switch language, reusing everything already cached. */
  declare setLanguage: (to: LanguageCode) => Promise<void>
  /** Programmatically translate a single string or array of strings. */
  declare translate: {
    (text: string): Promise<string>
    (texts: readonly string[]): Promise<string[]>
  }
  /** Seed translations for `language` and immediately apply matching untranslated DOM units. */
  declare import: (language: LanguageCode, dictionary: Record<string, string>) => void
  /** Clear cached translations, runtime export records, and deduplication state. */
  declare clearCache: () => Promise<void>
  declare stats: () => Stats
  /** Everything learned at runtime for `language`, keyed by source string. */
  declare export: (language?: LanguageCode) => Record<string, string>
  /** Resolve once every queued translation and pending mutation has settled. */
  declare whenIdle: () => Promise<void>
  /** Restore original source under `root` and re-translate cleanly. */
  declare retranslate: (root?: Node) => void
  declare pause: () => void
  declare resume: () => void

  private readonly _: readonly [
    () => LanguageCode,
    () => LanguageCode,
    () => boolean,
    () => Promise<void>,
  ]

  get language(): LanguageCode {
    return this._[0]()
  }

  get sourceLanguage(): LanguageCode {
    return this._[1]()
  }

  get ready(): boolean {
    return this._[2]()
  }

  /** Put the original text back and release everything. */
  destroy(): Promise<void> {
    return this._[3]()
  }

  constructor(options: WeaveOptions) {
    const self = this
    const applier = new Applier()
    const events = new Map<keyof WeaveEventMap, Set<Listener<never>>>()
    const learned = new Map<LanguageCode, Map<string, string>>()
    const churn = new WeakMap<Node, [number, number]>()
    const requested = new Set<string>()
    const root: Node | null =
      typeof document !== 'undefined' ? (options.root ?? document.documentElement) : null
    const targetEl: Element | null =
      root?.nodeType === 1
        ? (root as Element)
        : root?.nodeType === 9
          ? (root as Document).documentElement
          : null
    const paramKey = options.urlParam === true ? 'lang' : options.urlParam || ''
    const persist = options.persistChoice !== false

    let src: LanguageCode | null =
      options.from && options.from !== 'auto' ? normalizeTag(options.from) || null : null
    let target: LanguageCode = src ?? 'en'
    let startP: Promise<LingoWeave> | null = null
    let isReady = false
    let dead = false
    let paused = false
    let gen = 0
    let savedLang: SavedLang | null = null
    let discovered = 0
    let translated = 0
    let charsSaved = 0
    let cost = 0
    let inFlight = 0
    /** Bitmask: 1 = progress scheduled, 2 = idle scheduled, 4 = churn warned. */
    let flags = 0
    let cloak: CloakState | null = null
    let lazyIo: IntersectionObserver | null = null
    let lazyMap: Map<Element, TranslationUnit[]> | null = null
    let shadowCb: ((shadow: ShadowRoot, host: Element) => void) | null = null
    let iframes: Map<HTMLIFrameElement, [() => void, SavedLang[]]> | null = null

    const sourceLang = (): LanguageCode => src ?? 'en'
    const inactive = (): boolean => dead || sameLanguage(target, sourceLang())
    const anchorOf = (u: TranslationUnit): Element | null =>
      u.kind === 'text' ? u.node.parentElement : u.element
    const shadowReg = (): ShadowReg | undefined =>
      (globalThis as Record<symbol, unknown>)[SHADOW_KEY] as ShadowReg | undefined
    const saveLang = (el: Element): SavedLang => [
      el,
      el.getAttribute('lang'),
      el.getAttribute('dir'),
    ]
    const setAttr = (el: Element, name: string, val: string | null): void => {
      val === null ? el.removeAttribute(name) : el.setAttribute(name, val)
    }
    const warn = (msg: string): void => {
      if (options.debug !== false) console.warn(msg)
    }

    const filter = new TranslationFilter({ ignore: options.ignore, onWarning: warn })
    const cache = new TranslationCache(options.cache ?? 'indexeddb')
    const provider: ChainProvider =
      !options.providers || options.providers === 'auto'
        ? defaultChain({ onWarning: warn })
        : chain(options.providers, { onWarning: warn })

    const queue = new TranslationQueue({
      translate: (texts) => provider.translate(texts, sourceLang(), target),
      maxBatchChars: provider.maxBatchChars,
      maxBatchSize: provider.maxBatchSize,
      onBatchSuccess: (chars) => {
        cost += (chars / 1e6) * (provider.costPerMillionChars ?? 0)
      },
      onError: (error, texts) => {
        const id = provider.lastProviderId
        options.onError?.(error, { provider: id, texts })
        emit('error', { error, provider: id, texts })
      },
    })

    const observer = new DomObserver(
      applier,
      {
        onNewContent: (nodes) => {
          if (!inactive()) {
            for (const n of nodes) {
              if (!isSkippedContext(n, filter)) scanTree(n, true, true, stopElFor(n))
            }
          }
        },
        onTextReset: (node, source) => {
          if (inactive()) return
          const state = applier.textStateOf(node)
          if (state?.block) {
            const block = applier.blockStateOf(state.block)
            if (block?.nodes.every((n) => n.isConnected && state.block!.contains(n))) {
              if (!tooVolatile(block)) runUnit(block, true, true, false, true)
              return
            }
          } else {
            const known = lookup(source)
            if (known !== undefined) {
              charsSaved += source.length
              applier.reapplyText(node, known)
              return
            }
          }
          applier.forget(node)
          scanTree(node, true, true, stopElFor(node))
        },
        onAttributeReset: (element, attribute, source) => {
          if (inactive()) return
          const known = lookup(source)
          if (known === undefined) return onAttrChange(element, attribute)
          charsSaved += source.length
          applier.applyAttribute({ kind: 'attribute', element, attribute, source }, known)
        },
        onAttributeChange: onAttrChange,
      },
      { attributes: options.attributes },
    )

    function emit<K extends keyof WeaveEventMap>(event: K, detail: WeaveEventMap[K]): void {
      const set = events.get(event)
      if (set) for (const fn of [...set]) (fn as Listener<K>)(detail)
    }

    function notifyLang(next: LanguageCode, prev: LanguageCode): void {
      options.onLanguageChange?.(next, prev)
      emit('languagechange', { language: next, previous: prev })
    }

    function writeLang(el: Element, lang: string | null, dir: string | null): void {
      try {
        setAttr(el, 'lang', lang)
        if (options.rtl !== false) setAttr(el, 'dir', dir)
      } catch {
        /* ignore detached or cross-origin frames */
      }
    }

    function stats(): Stats {
      const hits = cache.hits
      const misses = cache.misses
      return {
        chars: queue.chars,
        charsSaved,
        requests: queue.requests,
        discovered,
        translated,
        pending: queue.pending + queue.inFlight,
        cacheHits: hits,
        cacheMisses: misses,
        cacheHitRate: hits + misses ? hits / (hits + misses) : 0,
        estimatedCost: cost,
        errors: queue.errors,
      }
    }

    function queueMicro(bit: number, fn: () => void): void {
      if (flags & bit || dead) return
      flags |= bit
      queueMicrotask(() => {
        flags &= ~bit
        if (!dead) fn()
      })
    }

    const queueProgress = (): void => {
      if (options.onProgress) queueMicro(1, () => options.onProgress?.(stats()))
    }

    const queueIdle = (): void => {
      queueMicro(2, () => {
        if (queue.idle && !inFlight) {
          setCloak(false)
          emit('idle', { stats: stats() })
        }
      })
    }

    function record(lang: LanguageCode, source: string, out: string): void {
      ;(learned.get(lang) ?? learned.set(lang, new Map()).get(lang)!).set(source, out)
    }

    function seedDict(lang: LanguageCode, dict: Record<string, string> | undefined): void {
      if (!dict) return
      const seeded: Record<string, string> = {}
      for (const k of Object.keys(dict)) {
        if (dict[k] !== undefined) seeded[cacheKey(k, lang)] = dict[k]!
      }
      cache.seed(seeded)
    }

    function lookup(source: string): string | undefined {
      const ov = findMap(options.overrides, target)
      if (ov && Object.prototype.hasOwnProperty.call(ov, source) && ov[source] !== undefined) {
        return ov[source]
      }
      const gl = resolveGlossaryExact(options.glossary, source, target)
      if (gl !== undefined) return gl
      const key = cacheKey(source, target)
      const cached = cache.get(key)
      if (cached !== undefined && !cache.isSeeded(key)) record(target, source, cached)
      return cached
    }

    function sendWire(wire: string, allowSplit: boolean, priority: boolean): Promise<string> {
      const limit = provider.maxBatchChars ?? 5000
      const chunks =
        allowSplit && wire.length > limit ? splitLongSource(wire, sourceLang(), limit) : []
      if (chunks.length <= 1) return queue.request(wire, priority)
      return Promise.all(
        chunks.map((c) => {
          const { prefix, core, suffix } = splitWhitespace(c)
          return core ? queue.request(core, priority).then((r) => prefix + r + suffix) : c
        }),
      ).then((p) => p.join(''))
    }

    function fetchStr(
      source: string,
      allowSplit: boolean,
      priority: boolean,
      onDone: (out: string) => boolean,
      onFail?: (err: unknown) => void,
    ): void {
      if (requested.has(source)) charsSaved += source.length
      else requested.add(source)

      const lang = target
      const curGen = gen
      const masked = maskGlossary(source, options.glossary, lang)
      inFlight++

      void sendWire(masked ? masked.text : source, allowSplit, priority).then(
        (raw) => {
          if (curGen !== gen || dead) {
            if (curGen === gen) inFlight--
            return onFail?.(new Error('aborted'))
          }
          inFlight--
          const out = masked ? unmaskGlossary(raw, masked.tokens) : raw
          if (onDone(out)) {
            cache.set(cacheKey(source, lang), out)
            record(lang, source, out)
          }
          queueIdle()
        },
        (err) => {
          if (curGen === gen) {
            inFlight--
            requested.delete(source)
            if (!dead) queueIdle()
          }
          onFail?.(err)
        },
      )
    }

    function tooVolatile(unit: TranslationUnit): boolean {
      const key: Node = unit.kind === 'text' ? (unit.node.parentNode ?? unit.node) : unit.element
      const now = Date.now()
      const rec = churn.get(key)
      if (!rec || now - rec[1] > 1000) {
        churn.set(key, [1, now])
        return false
      }
      if (++rec[0] <= 12) return false
      if (!(flags & 4)) {
        flags |= 4
        warn('lingoweave: add translate="no"')
      }
      return true
    }

    function toTextUnits(unit: BlockUnit, live: boolean): TextUnit[] {
      const subs: TextUnit[] = []
      unit.nodes.forEach((node, i) => {
        if (live && applier.wroteText(node, node.nodeValue)) return
        const { prefix, core, suffix } = splitWhitespace(
          (live ? node.nodeValue : unit.raws[i]) ?? '',
        )
        const source = core || (unit.sources[i] ?? '')
        if (source) subs.push({ kind: 'text', node, source, prefix, suffix })
      })
      return subs
    }

    function isApplied(u: TranslationUnit): boolean {
      return u.kind === 'text'
        ? applier.wroteText(u.node, u.node.nodeValue)
        : u.kind === 'attribute'
          ? applier.wroteAttribute(u.element, u.attribute, u.element.getAttribute(u.attribute))
          : u.nodes.every((n) => applier.wroteText(n, n.nodeValue))
    }

    function matchesLang(el: Element | null, stopAt: Element | null): boolean {
      for (let cur = el; cur && cur !== stopAt; cur = cur.parentElement) {
        const lang = cur.getAttribute('lang')
        if (lang) return sameLanguage(lang, target)
      }
      return false
    }

    function write(unit: TranslationUnit, out: string, live: boolean, count: boolean): boolean {
      if (unit.kind === 'text') applier.applyText(unit, out)
      else if (unit.kind === 'attribute') applier.applyAttribute(unit, out)
      else {
        const texts = redistribute(unit, out)
        if (!texts) {
          const subs = toTextUnits(unit, false)
          if (count) discovered = Math.max(0, discovered + subs.length - 1)
          for (const sub of subs) runUnit(sub, true, live, count, true)
          return false
        }
        applier.applyBlock(unit, texts)
      }
      if (count) translated++
      queueProgress()
      return true
    }

    function runUnit(
      unit: TranslationUnit,
      priority: boolean,
      live = false,
      count = true,
      skipLazy = false,
    ): void {
      const known = lookup(unit.source)
      if (known !== undefined) {
        charsSaved += unit.source.length
        write(unit, known, live, count)
        return
      }
      if (!skipLazy && deferLazy(unit)) return
      fetchStr(unit.source, unit.kind !== 'block', priority, (out) => write(unit, out, live, count))
    }

    function onAttrChange(element: Element, attribute: string): void {
      if (
        inactive() ||
        filter.skipsSubtree(element) ||
        isSkippedContext(element, filter) ||
        !translatableAttributes(element, options.attributes).includes(attribute) ||
        matchesLang(element, stopElFor(element))
      ) {
        return
      }
      const value = element.getAttribute(attribute)
      if (
        !value ||
        !filter.acceptsAttribute(value) ||
        applier.wroteAttribute(element, attribute, value)
      ) {
        return
      }
      const unit: AttributeUnit = { kind: 'attribute', element, attribute, source: value.trim() }
      if (!tooVolatile(unit)) {
        discovered++
        runUnit(unit, true, true)
      }
    }

    function isFrameEl(el: Element | null | undefined): boolean {
      if (el && iframes) {
        for (const [, docs] of iframes.values()) if (docs.some((s) => s[0] === el)) return true
      }
      return false
    }

    function stopElFor(node: Node): Element | null {
      const el = node.ownerDocument?.documentElement
      return isFrameEl(el) ? el! : targetEl
    }

    function inScope(scope: Node | null, el: Element, checkFrames = false): boolean {
      for (let cur: Element | null = el; cur && scope; ) {
        if (
          cur === scope ||
          scope.contains(cur) ||
          (checkFrames && isFrameEl(cur.ownerDocument?.documentElement))
        ) {
          return true
        }
        const r = cur.getRootNode()
        cur = r.nodeType === 11 && 'host' in r ? (r as ShadowRoot).host : null
      }
      return false
    }

    function scanTree(
      node: Node,
      priority: boolean,
      live = false,
      stopAt: Element | null = targetEl,
      cachedOnly = false,
    ): void {
      if (inactive()) return

      const res = scan(node, filter, {
        attributes: options.attributes,
        shadowDom: options.shadowDom !== false,
        iframes: options.iframes === true,
      })

      const enqueue = (u: TranslationUnit): void => {
        if (!live || !tooVolatile(u)) {
          discovered++
          runUnit(u, priority, live)
        }
      }

      for (const unit of res.units) {
        if (matchesLang(anchorOf(unit), stopAt) || isApplied(unit)) continue
        if (cachedOnly) {
          const hit = lookup(unit.source)
          if (hit !== undefined) {
            charsSaved += unit.source.length
            write(unit, hit, false, true)
            if (translated > discovered) discovered = translated
          }
        } else if (
          unit.kind === 'block' &&
          unit.nodes.some((n) => applier.wroteText(n, n.nodeValue))
        ) {
          for (const sub of toTextUnits(unit, true)) enqueue(sub)
        } else {
          enqueue(unit)
        }
      }

      for (const shadow of res.shadowRoots) {
        if (matchesLang(shadow.host, stopAt)) continue
        scanTree(shadow, priority, live, null, cachedOnly)
        if (!cachedOnly) observer.observe(shadow)
      }

      for (const iframe of res.iframes) {
        if (matchesLang(iframe, stopAt)) continue
        if (cachedOnly) {
          const doc = probeIframe(iframe)
          if (doc) scanTree(doc.documentElement, priority, live, doc.documentElement, true)
        } else {
          attachIframe(iframe, priority, live)
        }
      }
    }

    function setCloak(onFlag: boolean): void {
      const mode = options.cloak
      const el = targetEl as (Element & { style?: CSSStyleDeclaration }) | null
      if (!mode || mode === 'none' || !el?.style) return
      const blur = mode === 'blur'
      const prop = blur ? 'filter' : 'opacity'
      if (cloak) {
        if (onFlag) return
        clearTimeout(cloak[1] ?? undefined)
        setAttr(el, 'data-lw-cloaking', null)
        el.style[prop] = cloak[0]
        cloak = null
      } else if (onFlag) {
        const ms = options.cloakTimeout ?? 2500
        cloak = [el.style[prop], ms > 0 ? setTimeout(() => setCloak(false), ms) : null]
        setAttr(el, 'data-lw-cloaking', mode)
        el.style[prop] = blur ? 'blur(4px)' : '0'
      }
    }

    function deferLazy(unit: TranslationUnit): boolean {
      const opt = options.lazy
      const anchor = anchorOf(unit)
      if (!opt || !anchor || anchor.ownerDocument?.head?.contains(anchor)) return false

      try {
        if (!lazyIo) {
          const map = (lazyMap = new Map())
          const io = (lazyIo = new IntersectionObserver(
            (entries) => {
              if (inactive()) return
              for (const { isIntersecting, target: el } of entries) {
                if (!isIntersecting) continue
                io.unobserve(el)
                const q = map.get(el)
                map.delete(el)
                if (q) for (const u of q) if (!isApplied(u)) runUnit(u, true, false, true, true)
              }
            },
            { rootMargin: typeof opt === 'object' ? (opt.rootMargin ?? '200px') : '200px' },
          ))
        }
        let list = lazyMap!.get(anchor)
        if (!list) {
          lazyIo.observe(anchor)
          lazyMap!.set(anchor, (list = []))
        }
        list.push(unit)
        return true
      } catch {
        return false
      }
    }

    function clearLazy(under?: Node): void {
      if (!lazyIo || !lazyMap) return
      if (!under) {
        lazyIo.disconnect()
        lazyIo = lazyMap = null
        return
      }
      for (const el of lazyMap.keys()) {
        if (inScope(under, el)) {
          lazyIo.unobserve(el)
          lazyMap.delete(el)
        }
      }
    }

    function watchShadow(): void {
      if (options.shadowDom === false || shadowCb) return
      const listeners = shadowReg()?.listeners
      if (!listeners) return
      shadowCb = (shadow, host) => {
        if (
          inactive() ||
          !inScope(root, host, true) ||
          filter.skipsSubtree(host) ||
          isSkippedContext(host, filter) ||
          matchesLang(host, stopElFor(host))
        ) {
          return
        }
        observer.observe(shadow)
        if (!paused) scanTree(shadow, true, true, null)
      }
      listeners.add(shadowCb)
    }

    function attachIframe(iframe: HTMLIFrameElement, priority: boolean, live: boolean): void {
      iframes ??= new Map()
      let entry = iframes.get(iframe)
      const weaveDoc = (p: boolean, l: boolean): void => {
        const doc = probeIframe(iframe)
        if (!doc) return
        const docEl = doc.documentElement
        const docs = entry![1]
        if (!docs.some((s) => s[0] === docEl)) docs.push(saveLang(docEl))
        writeLang(docEl, target, directionFor(target))
        scanTree(docEl, p, l, docEl)
        observer.observe(docEl)
      }
      if (!entry) {
        const fn = (): void => {
          if (!inactive()) weaveDoc(true, true)
        }
        iframe.addEventListener('load', fn)
        iframes.set(iframe, (entry = [fn, []]))
      }
      weaveDoc(priority, live)
    }

    function restoreIframes(detach?: boolean): void {
      if (!iframes) return
      for (const [el, [fn, docs]] of iframes) {
        if (detach) el.removeEventListener('load', fn)
        for (const s of docs) writeLang(...s)
      }
      if (detach) iframes = null
    }

    function defaultTarget(source: LanguageCode): LanguageCode {
      if (!root) return (options.to !== 'auto' && normalizeTag(options.to)) || source
      try {
        const u =
          paramKey && normalizeTag(new URL(location.href).searchParams.get(paramKey) ?? '')
        if (u) return u
      } catch {
        /* ignore */
      }
      if (options.to !== 'auto') return normalizeTag(options.to) || source
      try {
        const s = persist && normalizeTag(localStorage.getItem(CHOICE_KEY) ?? '')
        if (s) return s
      } catch {
        /* ignore */
      }
      try {
        for (const c of [...(navigator.languages ?? []), navigator.language]) {
          const t = normalizeTag(c ?? '')
          if (t) return sameLanguage(t, source) ? source : t
        }
      } catch {
        /* ignore */
      }
      return source
    }

    function syncUrl(to: LanguageCode): void {
      try {
        const u = new URL(location.href)
        sameLanguage(to, src!) ? u.searchParams.delete(paramKey) : u.searchParams.set(paramKey, to)
        history.replaceState(history.state, '', u.href.slice(u.origin.length))
      } catch {
        /* opaque origin or SSR */
      }
    }

    function withPaused(fn: () => void): void {
      observer.pause()
      try {
        fn()
      } finally {
        if (!paused && !inactive()) observer.resume()
      }
    }

    async function ensureSource(curGen: number): Promise<boolean> {
      if (src !== null) return true
      if (!root) return (src = 'en'), true
      const declared = normalizeTag(
        targetEl?.getAttribute('lang') || document.documentElement?.getAttribute('lang') || '',
      )
      if (declared) return (src = declared), true
      const node = root === document || root === document.documentElement ? document.body : root
      const sample = (node?.textContent ?? '').trim().slice(0, 400)
      const detected = sample.length > 20 ? await detectLanguageOnDevice(sample) : null
      if (dead) return false
      src = (detected && normalizeTag(detected)) || 'en'
      return curGen === gen
    }

    function activateTarget(next: LanguageCode, prev: LanguageCode, fromSwitch: boolean): void {
      target = next
      seedDict(next, findMap(options.dictionaries, next))
      if (fromSwitch) {
        if (persist) {
          try {
            localStorage.setItem(CHOICE_KEY, next)
          } catch {
            /* ignore */
          }
        }
        if (paramKey) syncUrl(next)
      }
      if (targetEl) {
        savedLang ??= saveLang(targetEl)
        writeLang(targetEl, next, directionFor(next))
      }
      const active = !sameLanguage(next, src!)
      if (fromSwitch ? next !== prev : active) notifyLang(next, prev)
      if (active && root) {
        watchShadow()
        scanTree(root, true)
        observer.observe(root)
      }
      const idle = queue.idle && !inFlight
      if (active) {
        setCloak(!idle)
        if (idle) queueIdle()
      } else if (fromSwitch) {
        queueProgress()
        queueIdle()
      }
    }

    async function boot(): Promise<LingoWeave> {
      if (dead) return self
      const curGen = gen
      if (!(await ensureSource(curGen))) return self
      const next = defaultTarget(src!)
      if (!root) return (target = next), (isReady = true), self
      if (!sameLanguage(next, src!)) setCloak(true)
      await cache.open()
      if (dead || curGen !== gen) return dead && setCloak(false), self
      activateTarget(next, src!, false)
      isReady = true
      return self
    }

    async function setLanguage(to: LanguageCode): Promise<void> {
      if (dead) return
      const next = normalizeTag(to)
      if (!next || (isReady && next === target)) return

      const curGen = ++gen
      queue.reset()
      inFlight = 0
      clearLazy()
      setCloak(false)

      if (startP && !isReady) {
        await startP
        if (dead || curGen !== gen) return
      }

      if (!root) {
        const prev = target
        target = next
        isReady = true
        if (next !== prev) notifyLang(next, prev)
        return
      }

      if (!isReady) {
        if (!(await ensureSource(curGen))) return
        await cache.open()
        if (dead || curGen !== gen) return
      }

      const prev = isReady ? target : src!
      isReady = true

      withPaused(() => {
        applier.restore()
        restoreIframes()
        discovered = translated = 0
        requested.clear()
        activateTarget(next, prev, true)
      })
    }

    function translateStr(text: string): Promise<string> {
      const { prefix, core, suffix } = splitWhitespace(text)
      if (!core || inactive()) return Promise.resolve(text)
      const known = lookup(core)
      if (known !== undefined) {
        charsSaved += core.length
        return Promise.resolve(prefix + known + suffix)
      }
      return new Promise((resolve, reject) =>
        fetchStr(core, true, true, (out) => (resolve(prefix + out + suffix), true), reject),
      )
    }

    async function translate(input: string | readonly string[]): Promise<string | string[]> {
      const copy = (): string | string[] => (typeof input === 'string' ? input : [...input])
      if (dead) return copy()
      if (startP && !isReady) await startP
      if (!isReady) {
        if (!(await ensureSource(gen))) return copy()
        target = defaultTarget(src!)
        if (root) await cache.open()
        seedDict(target, findMap(options.dictionaries, target))
      }
      if (inactive()) return copy()
      return typeof input === 'string' ? translateStr(input) : Promise.all(input.map(translateStr))
    }

    async function destroy(): Promise<void> {
      if (dead) return
      dead = true
      isReady = false
      gen++
      inFlight = 0

      setCloak(false)
      clearLazy()
      if (shadowCb) {
        shadowReg()?.listeners?.delete(shadowCb)
        shadowCb = null
      }
      events.clear()
      observer.disconnect()
      queue.destroy()
      applier.restore()
      restoreIframes(true)
      if (savedLang) writeLang(...savedLang)

      try {
        await provider.destroy?.()
      } catch {
        /* ignore teardown errors */
      }
      await cache.flush()
      cache.close()
    }

    this._ = [() => target, sourceLang, () => isReady, destroy]

    Object.assign(this, {
      on: <K extends keyof WeaveEventMap>(event: K, fn: Listener<K>) => {
        const set = events.get(event) ?? events.set(event, new Set()).get(event)!
        set.add(fn as Listener<never>)
        return () => set.delete(fn as Listener<never>)
      },
      off: <K extends keyof WeaveEventMap>(event: K, fn: Listener<K>) => {
        events.get(event)?.delete(fn as Listener<never>)
      },
      start: () => (dead || isReady ? Promise.resolve(self) : (startP ??= boot())),
      setLanguage,
      translate,
      import: (language: LanguageCode, dictionary: Record<string, string>) => {
        const lang = normalizeTag(language)
        if (!lang) return
        seedDict(lang, dictionary)
        if (isReady && !inactive() && root && sameLanguage(lang, target)) {
          if (lang !== target) seedDict(target, dictionary)
          scanTree(root, true, false, targetEl, true)
        }
      },
      clearCache: async () => {
        await cache.clear()
        learned.clear()
        requested.clear()
      },
      stats,
      export: (lang = target) => {
        const out: Record<string, string> = {}
        for (const [k, v] of learned.get(normalizeTag(lang)) ?? []) out[k] = v
        return out
      },
      whenIdle: async () => {
        for (let pass = 0; pass < 10; pass++) {
          observer.flush()
          await queue.flush()
          await 0
          observer.flush()
          if (queue.idle && !inFlight) break
        }
      },
      retranslate: (targetRoot: Node | null = root) => {
        if (!targetRoot || inactive()) return
        withPaused(() => {
          clearLazy(targetRoot)
          applier.restoreSubtree(targetRoot)
          if (iframes) {
            for (const iframe of iframes.keys()) {
              if (inScope(targetRoot, iframe)) {
                const doc = probeIframe(iframe)
                if (doc) applier.restoreSubtree(doc)
              }
            }
          }
          scanTree(targetRoot, true)
        })
      },
      pause: () => {
        paused = true
        observer.pause()
      },
      resume: () => {
        paused = false
        if (!inactive()) {
          observer.resume()
          if (root) scanTree(root, false)
        }
      },
    })
  }
}

// ------------------------------------------------------------------- helpers

function findMap<T>(
  record: Partial<Record<LanguageCode, T>> | undefined,
  lang: LanguageCode,
): T | undefined {
  if (!record) return
  const low = lang.toLowerCase()
  for (const k of Object.keys(record)) if (k.toLowerCase() === low) return record[k]
}

function probeIframe(iframe: HTMLIFrameElement): Document | null {
  try {
    const doc = iframe.contentDocument
    return (doc?.documentElement && (doc.documentElement.childNodes, doc)) || null
  } catch {
    return null
  }
}

function parseTag(tag: string): [norm: string, lang: string, script: string, region: string] {
  const parts = tag.toLowerCase().match(/[a-z\d]+/g) ?? []
  const lang = parts[0] ?? ''
  let script = ''
  let region = ''
  let ext = 0
  const norm = parts
    .map((p, i) =>
      !i || ext
        ? p
        : p.length === 1
          ? ((ext = 1), p)
          : /^[a-z]{4}$/.test(p)
            ? (script || (script = p), p[0]!.toUpperCase() + p.slice(1))
            : /^([a-z]{2}|\d{3})$/.test(p)
              ? (region || (region = p), p.toUpperCase())
              : p,
    )
    .join('-')
  if (lang === 'zh' && !script) script = /tw|hk|mo/.test(region) ? 'hant' : 'hans'
  return [norm, lang, script, region]
}

const normalizeTag = (tag: string): LanguageCode => parseTag(tag)[0]

function sameLanguage(a: string, b: string): boolean {
  const x = parseTag(a)
  const y = parseTag(b)
  return Boolean(
    x[1] && x[1] === y[1] && (!x[2] || !y[2] || x[2] === y[2]) && (!x[3] || !y[3] || x[3] === y[3]),
  )
}
