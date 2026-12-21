import type { Applier } from './applier.js'
import { DEFAULT_ATTRIBUTES, splitWhitespace } from './surface.js'

/** Attributes worth watching, the translatable set plus the two conditionals. */
export const OBSERVED_ATTRIBUTES: readonly string[] = [
  ...DEFAULT_ATTRIBUTES,
  'value',
  'content',
]

export interface ObserverCallbacks {
  /** Content that has never been seen and needs translating. */
  onNewContent: (nodes: Node[]) => void

  /**
   * A framework wrote the source text back over our translation. The engine
   * should re-apply from cache, synchronously, so nothing flickers.
   */
  onTextReset: (node: Text, source: string) => void

  onAttributeReset: (element: Element, attribute: string, source: string) => void

  /**
   * An attribute changed to a genuinely new value. When supplied, the engine
   * translates just this attribute instead of re-scanning the entire subtree.
   */
  onAttributeChange?: (element: Element, attribute: string) => void
}

export interface ObserverOptions {
  attributes?: readonly string[]
}

/**
 * Watches every observed root and keeps translations applied over time.
 *
 * Two jobs, and the second is the one nobody else does.
 *
 * **Catching new content.** Dropdown items, submenu panels, modal bodies, toast
 * messages, infinite-scroll rows and route changes all arrive after the first
 * pass. Without this they stay in the source language, which is the single most
 * common complaint about every existing translator.
 *
 * **Surviving re-renders.** A framework that re-renders a translated node writes
 * the original string straight back over it. Naive translators either give up
 * (text reverts and stays reverted) or re-translate over the network (flicker,
 * and a bill). Because {@link Applier} recorded both the source and exactly what
 * it wrote, three cases can be told apart:
 *
 * - the value is ours → our own echo, ignore it, which is what stops the
 *   translate-observe-translate loop other libraries fall into
 * - the value is the recorded source → a re-render, re-apply from cache
 * - anything else → genuinely new text, translate it
 */
export class DomObserver {
  private o: MutationObserver | null = null
  private readonly r = new Set<Node>()
  private readonly c: MutationObserverInit
  private readonly a: Applier
  private readonly b: ObserverCallbacks
  private p = false

  constructor(applier: Applier, callbacks: ObserverCallbacks, options: ObserverOptions = {}) {
    this.a = applier
    this.b = callbacks
    this.c = {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      // Filtering here rather than in the callback keeps the browser from
      // manufacturing a record for every class and style change on the page.
      attributeFilter: [...new Set([...OBSERVED_ATTRIBUTES, ...(options.attributes ?? [])])],
    }
  }

  get rootCount(): number {
    return this.r.size
  }

  /** Start watching a root. Each shadow root and iframe document needs its own. */
  observe(root: Node): void {
    const pruned = this.d()
    const added = isRootConnected(root) && !this.r.has(root)
    if (added) this.r.add(root)
    if (this.p) return
    if (pruned && this.o) this.k()
    else if (added) this.e().observe(root, this.c)
  }

  unobserve(root: Node): void {
    if (!this.r.delete(root)) return
    // MutationObserver cannot detach one target, so rebuild from what is left.
    this.k()
  }

  /** Drop roots that have been removed from the document so they cannot leak. */
  prune(): void {
    if (this.d() && !this.p && this.o) this.k()
  }

  /** Stop reacting. Pending records are dropped rather than queued up. */
  pause(): void {
    if (this.p) return
    this.p = true
    this.s()
  }

  resume(): void {
    if (!this.p) return
    this.p = false
    this.k()
  }

  disconnect(): void {
    this.s()
    this.o = null
    this.r.clear()
  }

  /** Process anything already pending, without waiting for the microtask. */
  flush(): void {
    const records = this.o?.takeRecords()
    if (records?.length) this.h(records)
  }

  private s(): void {
    this.o?.takeRecords()
    this.o?.disconnect()
  }

  private e(): MutationObserver {
    return (this.o ??= new MutationObserver((records) => this.h(records)))
  }

  private d(): boolean {
    let removed = false
    for (const root of this.r) {
      if (!isRootConnected(root)) {
        this.r.delete(root)
        removed = true
      }
    }
    return removed
  }

  private k(): void {
    this.s()
    this.d()
    if (this.p || !this.r.size) return
    const observer = this.e()
    for (const root of this.r) observer.observe(root, this.c)
  }

  private h(records: MutationRecord[]): void {
    if (this.p) return

    const added: Node[] = []
    let hadRemovals = false

    for (const record of records) {
      if (record.type === 'childList') {
        if (record.removedNodes.length) hadRemovals = true
        for (const node of record.addedNodes) {
          if ((node.nodeType === 1 || node.nodeType === 3) && node.isConnected) added.push(node)
        }
      } else if (record.target.isConnected) {
        if (record.type === 'characterData') this.t(record.target as Text, added)
        else this.u(record, added)
      }
    }

    if (hadRemovals) this.prune()
    if (added.length) this.b.onNewContent(dropNested(added))
  }

  private t(node: Text, added: Node[]): void {
    const current = node.nodeValue

    // Our own write coming back. Ignoring it is what breaks the feedback loop.
    if (this.a.wroteText(node, current)) return

    const state = this.a.textStateOf(node)
    if (state) {
      if (splitWhitespace(current ?? '').core === state.source) {
        this.b.onTextReset(node, state.source)
        return
      }
      // Genuinely different text now lives here; the old record is stale.
      this.a.forget(node)
    }

    added.push(node)
  }

  private u(record: MutationRecord, added: Node[]): void {
    const element = record.target as Element
    const attribute = record.attributeName
    if (attribute === null) return

    const current = element.getAttribute(attribute)
    if (this.a.wroteAttribute(element, attribute, current)) return

    const state = this.a.attributeStateOf(element, attribute)
    if (state) {
      if (current !== null && current.trim() === state.source) {
        this.b.onAttributeReset(element, attribute, state.source)
        return
      }
      // Genuinely different value (or attribute removed); drop the stale record.
      this.a.forgetAttribute(element, attribute)
    }

    if (current === null) return

    if (this.b.onAttributeChange) this.b.onAttributeChange(element, attribute)
    else added.push(element)
  }
}

function isRootConnected(root: Node): boolean {
  return root.nodeType === 1
    ? (root as Element).isConnected
    : root.nodeType !== 11 || Boolean((root as ShadowRoot).host?.isConnected)
}

/**
 * Drop nodes already covered by another node in the batch.
 *
 * A route change can report a container plus hundreds of its descendants;
 * scanning the container alone covers all of them. Walking `parentNode` up
 * against a Set is O(N * depth) with no cap needed.
 */
function dropNested(nodes: Node[]): Node[] {
  const seen = new Set(nodes)
  const out: Node[] = []
  for (const node of seen) {
    let p = node.parentNode
    while (p && !seen.has(p) && p.nodeType !== 9 && p.nodeType !== 11) p = p.parentNode
    if (!p || !seen.has(p)) out.push(node)
  }
  return out
}
