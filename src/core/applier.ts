import type { AttributeUnit, BlockUnit, TextUnit } from '../types.js'
import { splitWhitespace } from './surface.js'

export interface TextState {
  /** Trimmed original, as sent to the provider. */
  source: string
  prefix: string
  suffix: string
  /** The exact `nodeValue` we last wrote. Used as the recursion guard. */
  written: string
  /**
   * Set when this node's text came from a block segment. A re-render here has
   * to be recovered by re-translating the whole block, because this node holds
   * only a share of one sentence and its share alone is meaningless.
   */
  block?: Element
}

export interface AttributeState {
  source: string
  written: string
}

/**
 * Writes translations back into the DOM without disturbing its shape.
 *
 * This is the part that stops the crash every other DOM translator causes.
 * Google Translate replaces a text node with a `<font>` wrapper containing a new
 * text node. React kept a reference to the original node, so the next time it
 * tries `parent.removeChild(textNode)` or `parent.insertBefore(x, textNode)` the
 * node is no longer a child of that parent and the render throws
 * `Failed to execute 'removeChild' on 'Node'`. That is facebook/react#11538,
 * open since 2017 and still unfixed.
 *
 * So: never replace, never wrap, never insert. Only ever assign to `nodeValue`
 * and `setAttribute`. Node identity survives, every framework's stored
 * references stay valid, and reconciliation carries on none the wiser.
 *
 * Every write is recorded so the observer can tell three cases apart: our own
 * write echoing back (ignore it), a framework re-rendering the same source text
 * (re-apply from cache, no network, no flicker), and genuinely new content
 * (translate it).
 */
export class Applier {
  /** Text, attribute, and block states. */
  private readonly t = new WeakMap<Text, TextState>()
  private readonly a = new WeakMap<Element, Map<string, AttributeState>>()
  private readonly b = new WeakMap<Element, BlockUnit>()

  /**
   * Weak handles on everything touched, so `restore()` can undo the work
   * without pinning removed nodes in memory. An SPA that renders and discards
   * thousands of nodes would otherwise leak every one of them.
   */
  private readonly s = new Set<WeakRef<Node>>()
  /** One ref per node, so repeated writes don't pile up duplicates. */
  private readonly r = new WeakMap<Node, WeakRef<Node>>()
  private readonly g =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<WeakRef<Node>>((ref) => this.s.delete(ref))
      : null

  applied = 0

  /**
   * Write a translation into a text node.
   *
   * The original surrounding whitespace is restored around the translated core,
   * because a provider given `'\n   Read more\n  '` returns `'Leer más'` with the
   * indentation gone, which deletes the space between adjacent inline elements
   * and jams words together.
   */
  applyText(unit: TextUnit, translated: string): void {
    const written = unit.prefix + translated + unit.suffix
    this.t.set(unit.node, {
      source: unit.source,
      prefix: unit.prefix,
      suffix: unit.suffix,
      written,
    })
    this.k(unit.node)
    this.w(unit.node, written)
  }

  /**
   * Re-apply a known translation to a node a framework just reset.
   *
   * Kept separate from {@link applyText} because there is no unit to rebuild , 
   * the recorded state already holds the whitespace shell.
   */
  reapplyText(node: Text, translated: string): void {
    const previous = this.t.get(node)
    if (!previous) return

    // A node from a block holds a share of a sentence that already carries its
    // own spacing; re-adding the original shell would insert stray spaces.
    const written = previous.block
      ? translated
      : previous.prefix + translated + previous.suffix
    previous.written = written
    this.w(node, written)
  }

  /**
   * Write a translated block back across the nodes it came from.
   *
   * `texts` comes from {@link redistribute}, which has already decided which
   * share of the sentence belongs to which node. Some nodes legitimately receive
   * an empty string: when a translation merges a run, the words move into a
   * neighbouring node rather than disappearing.
   *
   * Whitespace is not restored here the way it is for standalone text nodes , 
   * the translated sentence carries its own spacing, and the block's own leading
   * and trailing whitespace renders as nothing at a block boundary anyway.
   */
  applyBlock(unit: BlockUnit, texts: ReadonlyMap<Text, string>): void {
    this.b.set(unit.element, unit)
    this.k(unit.element)

    unit.nodes.forEach((node, index) => {
      const translated = texts.get(node)
      if (translated === undefined) return

      // The written value is the translated share alone, the sentence carries
      // its own spacing. But prefix and suffix still record the original
      // whitespace, because restore() has to put the page back exactly, spaces
      // around inline elements included.
      const { prefix, core, suffix } = splitWhitespace(unit.raws[index] ?? '')

      this.t.set(node, {
        source: core || (unit.sources[index] ?? ''),
        prefix,
        suffix,
        written: translated,
        block: unit.element,
      })
      this.k(node)
      this.w(node, translated)
    })
  }

  applyAttribute(unit: AttributeUnit, translated: string): void {
    let states = this.a.get(unit.element)
    if (!states) this.a.set(unit.element, (states = new Map()))
    states.set(unit.attribute, { source: unit.source, written: translated })
    this.k(unit.element)

    if (unit.element.getAttribute(unit.attribute) !== translated) {
      unit.element.setAttribute(unit.attribute, translated)
      this.applied++
    }
  }

  /** Whether this exact value is one we wrote, the recursion guard. */
  wroteText(node: Text, value: string | null): boolean {
    return this.t.get(node)?.written === value
  }

  wroteAttribute(element: Element, attribute: string, value: string | null): boolean {
    return this.a.get(element)?.get(attribute)?.written === value
  }

  textStateOf(node: Text): TextState | undefined {
    return this.t.get(node)
  }

  attributeStateOf(element: Element, attribute: string): AttributeState | undefined {
    return this.a.get(element)?.get(attribute)
  }

  blockStateOf(element: Element): BlockUnit | undefined {
    return this.b.get(element)
  }

  /** Forget a single attribute on an element without losing its siblings. */
  forgetAttribute(element: Element, attribute: string): void {
    const states = this.a.get(element)
    if (!states) return
    states.delete(attribute)
    if (!states.size) this.a.delete(element)
  }

  /** Forget a node so the next scan treats it as fresh content. */
  forget(node: Node): void {
    if (node.nodeType === 3) {
      const text = node as Text
      const block = this.t.get(text)?.block
      if (block) this.b.delete(block)
      this.t.delete(text)
    } else if (node.nodeType === 1) {
      this.a.delete(node as Element)
      this.b.delete(node as Element)
    }
  }

  /** Put every original string back, then drop all state. */
  restore(root?: Node): void {
    for (const ref of this.s) {
      const node = ref.deref()
      if (!node) {
        this.s.delete(ref)
        continue
      }
      if (root && !isWithinRoot(root, node)) continue

      if (node.nodeType === 3) {
        const text = node as Text
        const state = this.t.get(text)
        if (state) {
          if (text.nodeValue === state.written) {
            text.nodeValue = state.prefix + state.source + state.suffix
          }
          if (state.block) this.b.delete(state.block)
        }
        this.t.delete(text)
      } else if (node.nodeType === 1) {
        const element = node as Element
        const states = this.a.get(element)
        if (states) {
          for (const [attribute, state] of states) {
            if (element.getAttribute(attribute) === state.written) {
              element.setAttribute(attribute, state.source)
            }
          }
        }
        this.a.delete(element)
        this.b.delete(element)
      }

      // Allow a later re-weave to track this node again.
      this.r.delete(node)
      this.s.delete(ref)
      this.g?.unregister(ref)
    }

    if (!root) this.applied = 0
  }

  /**
   * Put original strings back for every tracked node inside `root`, then drop
   * their state so a subsequent scan re-translates from source rather than
   * double-translating already-translated text.
   */
  restoreSubtree(root: Node): void {
    this.restore(root)
  }

  private w(node: Text, value: string): void {
    if (node.nodeValue !== value) {
      node.nodeValue = value
      this.applied++
    }
  }

  private k(node: Node): void {
    if (this.r.has(node)) return
    const ref = new WeakRef(node)
    this.r.set(node, ref)
    this.s.add(ref)
    this.g?.register(node, ref, ref)
  }
}

function isWithinRoot(root: Node, node: Node): boolean {
  for (let cur: Node | undefined = node; cur; ) {
    if (cur === root || root.contains(cur)) return true
    const r = cur.getRootNode()
    cur = r.nodeType === 11 ? (r as ShadowRoot).host : undefined
  }
  return false
}
