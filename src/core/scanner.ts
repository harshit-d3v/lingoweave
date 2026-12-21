import type { TranslationUnit } from '../types.js'
import { isTranslateYes, type TranslationFilter } from './filter.js'
import { serializeBlock } from './segmenter.js'
import { splitWhitespace, translatableAttributes } from './surface.js'

const SHADOW_REGISTRY_KEY = Symbol.for('lingoweave.shadowRegistry')

export interface ScanOptions {
  /** Extra attribute names, appended to the built-in list. */
  attributes?: readonly string[]
  /** Collect open shadow roots (and preloaded closed shadow roots). Default `true`. */
  shadowDom?: boolean
  /** Collect `<iframe>` elements encountered on the way. Default `false`. */
  iframes?: boolean
  /** Merge a block's inline children into one sentence before translating. Default `true`. */
  segment?: boolean
}

export interface ScanResult {
  units: TranslationUnit[]
  /** Shadow roots (open, plus closed when `lingoweave/preload` is installed) found while walking. */
  shadowRoots: ShadowRoot[]
  /** `<iframe>` elements found while walking when `options.iframes` is `true`. */
  iframes: HTMLIFrameElement[]
}

/**
 * Collect every translatable thing under `root`, in document order.
 */
export function scan(
  root: Node,
  filter: TranslationFilter,
  options: ScanOptions = {},
): ScanResult {
  const units: TranslationUnit[] = []
  const shadowRoots: ShadowRoot[] = []
  const iframes: HTMLIFrameElement[] = []
  const extraAttributes = options.attributes ?? []
  const collectShadow = options.shadowDom !== false
  const collectIframes = options.iframes === true
  const useSegments = options.segment !== false
  let segmentedNodes: Set<Text> | null = null

  const start = root.nodeType === 9 ? ((root as Document).documentElement ?? root) : root
  const stack: Node[] = []
  if (start.nodeType === 1 || start.nodeType === 3) stack.push(start)
  else pushChildren(stack, start)

  while (stack.length > 0) {
    const node = stack.pop() as Node

    if (node.nodeType === 3) {
      const text = node as Text
      if (!segmentedNodes?.has(text) && filter.acceptsText(text)) {
        const { prefix, core, suffix } = splitWhitespace(text.nodeValue ?? '')
        units.push({ kind: 'text', node: text, source: core, prefix, suffix })
      }
      continue
    }

    if (node.nodeType !== 1) continue
    const el = node as Element

    if (filter.skipsSubtree(el)) {
      if (!filter.skipsHard(el) && !filter.skipsChildren(el)) {
        const candidates = el.querySelectorAll('[translate]')
        outer: for (let i = candidates.length - 1; i >= 0; i--) {
          const cand = candidates[i]!
          if (!isTranslateYes(cand)) continue
          for (let cur = cand.parentElement; cur && cur !== el; cur = cur.parentElement) {
            if (filter.skipsHard(cur) || filter.skipsChildren(cur) || isTranslateYes(cur)) {
              continue outer
            }
          }
          stack.push(cand)
        }
      }
      continue
    }

    for (const attribute of translatableAttributes(el, extraAttributes)) {
      const value = el.getAttribute(attribute)
      if (value !== null && filter.acceptsAttribute(value)) {
        units.push({ kind: 'attribute', element: el, attribute, source: value.trim() })
      }
    }

    if (collectShadow) {
      const shadow =
        el.shadowRoot ??
        (globalThis as Record<symbol, { roots: WeakMap<Element, ShadowRoot> } | undefined>)[
          SHADOW_REGISTRY_KEY
        ]?.roots.get(el)
      if (shadow) shadowRoots.push(shadow)
    }

    if (collectIframes && el.tagName.toUpperCase() === 'IFRAME') {
      iframes.push(el as HTMLIFrameElement)
    }

    if (filter.skipsChildren(el)) continue

    if (useSegments) {
      const block = serializeBlock(el, filter)
      if (block) {
        units.push(block)
        segmentedNodes ??= new Set()
        for (const text of block.nodes) segmentedNodes.add(text)
      }
    }

    pushChildren(stack, el)
  }

  return { units, shadowRoots, iframes }
}

/** Whether any ancestor (up to ShadowRoot/Document) has opted this node out. */
export function isSkippedContext(node: Node, filter: TranslationFilter): boolean {
  let current = node.parentNode
  let translateEnabled = node.nodeType === 1 && isTranslateYes(node as Element)

  while (current) {
    if (current.nodeType === 1) {
      const el = current as Element
      if (filter.skipsHard(el) || filter.skipsChildren(el)) return true
      if (!translateEnabled) {
        if (isTranslateYes(el)) translateEnabled = true
        else if (filter.skipsSubtree(el)) return true
      }
    } else if (current.nodeType === 11 || current.nodeType === 9) {
      return false
    }
    current = current.parentNode
  }
  return false
}

/** Reverse-push so the stack yields children in document order. */
function pushChildren(stack: Node[], parent: Node): void {
  const children = parent.childNodes
  for (let i = children.length - 1; i >= 0; i--) {
    stack.push(children[i]!)
  }
}
