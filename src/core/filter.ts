import { isTranslatableText, skipsContent } from './surface.js'

export interface FilterOptions {
  /** CSS selectors whose subtrees are left alone. */
  ignore?: readonly string[]
  /** Called when a supplied selector is invalid. */
  onWarning?: (message: string) => void
}

const attr = (el: Element, name: string): string | null =>
  el.getAttribute(name)?.toLowerCase() ?? null

/**
 * Decides what the scanner is allowed to touch.
 *
 * Deliberately does **not** skip hidden elements so closed dropdowns, collapsed
 * submenus and unopened modals are translated before they open.
 */
export class TranslationFilter {
  private readonly ignoreSelector: string | null

  constructor(options: FilterOptions = {}) {
    this.ignoreSelector = compileSelector(options.ignore, options.onWarning)
  }

  /** Explicit opt-outs that cannot be overridden by a descendant's `translate="yes"`. */
  skipsHard(element: Element): boolean {
    if (element.classList?.contains('notranslate')) return true

    const ig = attr(element, 'data-lw-ignore')
    if (ig !== null && ig !== 'false') return true

    const ed = attr(element, 'contenteditable')
    if (ed !== null && ed !== 'false') return true

    if (this.ignoreSelector !== null) {
      try {
        if (element.matches(this.ignoreSelector)) return true
      } catch {
        /* already warned at construction */
      }
    }

    return false
  }

  /** Whether to ignore this element completely, attributes included. */
  skipsSubtree(element: Element): boolean {
    return attr(element, 'translate') === 'no' || this.skipsHard(element)
  }

  /** Whether to stop descending, having already read this element's attributes. */
  skipsChildren(element: Element): boolean {
    return skipsContent(element)
  }

  /** Whether a text node carries prose worth sending to a provider. */
  acceptsText(node: Text): boolean {
    const raw = node.nodeValue
    return raw !== null && isTranslatableText(raw)
  }

  /** Whether an attribute value is worth sending. */
  acceptsAttribute(value: string): boolean {
    return isTranslatableText(value)
  }
}

/** Whether the element explicitly re-enables translation (`translate="yes"` or `translate=""`). */
export function isTranslateYes(element: Element): boolean {
  const value = attr(element, 'translate')
  return value === '' || value === 'yes'
}

function compileSelector(
  selectors: readonly string[] | undefined,
  onWarning?: (message: string) => void,
): string | null {
  if (!selectors?.length) return null
  if (typeof document === 'undefined') {
    return selectors.filter((s) => s.trim()).join(',') || null
  }

  const probe = document.createDocumentFragment()
  const valid: string[] = []
  for (const selector of selectors) {
    try {
      probe.querySelector(selector)
      valid.push(selector)
    } catch {
      onWarning?.(`lingoweave: invalid selector ${JSON.stringify(selector)}`)
    }
  }
  return valid.join(',') || null
}
