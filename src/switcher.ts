/**
 * `<lingo-switcher>`: a language dropdown that drives a {@link LingoWeave}.
 *
 * ```html
 * <lingo-switcher languages="en,es,ja"></lingo-switcher>
 * <script type="module">
 *   import { weave } from 'lingoweave'
 *   import 'lingoweave/switcher'
 *   document.querySelector('lingo-switcher').weaver = await weave({ to: 'auto' })
 * </script>
 * ```
 *
 * Picking a language dispatches a cancelable `lingo-change` event with
 * `detail.language`, then calls `weaver.setLanguage()` if a weaver is attached.
 */

import type { LingoWeave } from './core/engine.js'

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

function matchOption(codes: string[], candidate: string | null | undefined): string | undefined {
  if (!candidate) return undefined
  if (codes.includes(candidate)) return candidate
  const lower = candidate.toLowerCase()
  const exactCi = codes.find((c) => c.toLowerCase() === lower)
  if (exactCi) return exactCi
  const base = lower.split('-')[0]
  if (!base) return undefined
  return codes.find((c) => c.toLowerCase() === base)
}

const BaseElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement

export class LingoSwitcher extends BaseElement {
  static observedAttributes = ['languages', 'value']

  private _weaver: LingoWeave | null = null
  private _unsub: (() => void) | null = null
  private _value: string | null = null
  private _current = ''
  private _rev = 0
  private select: HTMLSelectElement

  constructor() {
    super()
    const root = this.attachShadow({ mode: 'open' })
    root.innerHTML = '<style>select{font:inherit}</style><select aria-label="Language"></select>'
    this.select = root.querySelector('select')!
    this.select.addEventListener('change', () => void this.choose(this.select.value))
  }

  connectedCallback(): void {
    this.setAttribute('translate', 'no')
    this.subscribe()
    this.render()
  }

  disconnectedCallback(): void {
    this.unsubscribe()
    if (this._weaver && this.getAttribute('value') === null) {
      this._value = null
    }
  }

  attributeChangedCallback(name: string): void {
    if (name === 'value') {
      this._value = this.getAttribute('value')
      this._rev++
    }
    this.render()
  }

  get weaver(): LingoWeave | null {
    return this._weaver
  }

  set weaver(instance: LingoWeave | null) {
    this.unsubscribe()
    this._weaver = instance
    if (this.getAttribute('value') === null) this._value = null
    this._rev++
    if (this.isConnected) {
      this.subscribe()
      this.render()
    }
  }

  get value(): string {
    return this.select.value
  }

  set value(code: string) {
    this._value = code
    this._rev++
    const codes = Array.from(this.select.options, (option) => option.value)
    const matched = matchOption(codes, code)
    this.select.value = matched ?? code
    this._current = this.select.value
  }

  private unsubscribe(): void {
    this._unsub?.()
    this._unsub = null
  }

  private subscribe(): void {
    this.unsubscribe()
    if (!this._weaver || !this.isConnected) return
    this._unsub =
      this._weaver.on?.('languagechange', ({ language }) => {
        this._value = language
        this._rev++
        this.render()
      }) ?? null
  }

  private render(): void {
    if (typeof document === 'undefined' || !this.select) return
    const codes = (this.getAttribute('languages') ?? Object.keys(NAMES).join(','))
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean)
    const docLang = document.documentElement?.lang || ''
    const raw =
      this._value ||
      this.getAttribute('value') ||
      this._weaver?.language ||
      docLang ||
      codes[0]
    const current = matchOption(codes, raw) ?? codes[0]
    this.select.replaceChildren(
      ...codes.map((code) => {
        const option = document.createElement('option')
        option.value = code
        option.textContent = languageLabel(code)
        option.selected = code === current
        return option
      }),
    )
    if (current && codes.includes(current)) {
      this.select.value = current
    }
    this._current = this.select.value
  }

  private async choose(language: string): Promise<void> {
    const previousValue = this._value
    const previousSelected = this._current
    this._value = language
    const revBefore = this._rev
    const event = new CustomEvent('lingo-change', { detail: { language }, bubbles: true, cancelable: true })
    if (!this.dispatchEvent(event)) {
      if (this._rev === revBefore) {
        this._value = previousValue
        if (previousSelected) {
          this.select.value = previousSelected
          this._current = previousSelected
        } else {
          this.render()
        }
      }
      return
    }
    this._current = this.select.value
    await this._weaver?.setLanguage(language)
  }
}

export function defineSwitcher(tag = 'lingo-switcher'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tag)) {
    customElements.define(tag, LingoSwitcher)
  }
}

defineSwitcher()
