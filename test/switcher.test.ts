import { describe, expect, it, vi } from 'vitest'
import { LingoSwitcher } from '../src/switcher.js'

describe('lingo-switcher', () => {
  it('auto-registers on import and renders one option per language, current one selected', () => {
    expect(customElements.get('lingo-switcher')).toBe(LingoSwitcher)
    document.documentElement.lang = 'es'
    document.body.innerHTML = '<lingo-switcher languages="en, es,ja"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher
    const options = [...el.shadowRoot!.querySelectorAll('option')]
    expect(options.map((o) => o.value)).toEqual(['en', 'es', 'ja'])
    expect(options.map((o) => o.textContent)).toEqual(['English', 'Español', '日本語'])
    expect(el.value).toBe('es')
    expect(el.getAttribute('translate')).toBe('no')
  })

  it('syncs selection when weaver is assigned after mount', () => {
    document.documentElement.lang = 'en'
    document.body.innerHTML = '<lingo-switcher languages="en,es,ja"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher
    expect(el.value).toBe('en')

    el.weaver = { setLanguage: vi.fn(async () => {}), language: 'ja' } as never
    expect(el.value).toBe('ja')
  })

  it('preserves programmatic value across languages updates', () => {
    document.documentElement.lang = 'en'
    document.body.innerHTML = '<lingo-switcher languages="en,es,ja"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher
    el.value = 'ja'
    el.setAttribute('languages', 'en,es,ja,fr')
    expect(el.value).toBe('ja')
  })

  it('dispatches lingo-change and calls the weaver', async () => {
    document.body.innerHTML = '<lingo-switcher languages="en,fr"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher
    const setLanguage = vi.fn(async () => {})
    el.weaver = { setLanguage, language: 'en' } as never
    const seen: string[] = []
    document.addEventListener('lingo-change', (e) => seen.push((e as CustomEvent).detail.language))

    const select = el.shadowRoot!.querySelector('select')!
    select.value = 'fr'
    select.dispatchEvent(new Event('change'))
    await Promise.resolve()

    expect(seen).toEqual(['fr'])
    expect(setLanguage).toHaveBeenCalledWith('fr')
  })

  it('skips the weaver and reverts selection when the event is cancelled', async () => {
    document.documentElement.lang = 'en'
    document.body.innerHTML = '<lingo-switcher languages="en,fr"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher
    const setLanguage = vi.fn(async () => {})
    el.weaver = { setLanguage, language: 'en' } as never
    el.addEventListener('lingo-change', (e) => e.preventDefault())

    const select = el.shadowRoot!.querySelector('select')!
    select.value = 'fr'
    select.dispatchEvent(new Event('change'))
    await Promise.resolve()

    expect(setLanguage).not.toHaveBeenCalled()
    expect(select.value).toBe('en')
    expect(el.value).toBe('en')
  })

  it('respects explicit value override inside a cancelled lingo-change handler', async () => {
    document.documentElement.lang = 'en'
    document.body.innerHTML = '<lingo-switcher languages="en,fr,ja"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher
    el.addEventListener('lingo-change', (e) => {
      e.preventDefault()
      el.value = 'ja'
    })

    const select = el.shadowRoot!.querySelector('select')!
    select.value = 'fr'
    select.dispatchEvent(new Event('change'))
    await Promise.resolve()

    expect(el.value).toBe('ja')
    expect(select.value).toBe('ja')
  })

  it('falls back to the first option when html lang is empty and matches regional tags', () => {
    document.documentElement.lang = ''
    document.body.innerHTML = '<lingo-switcher languages="es,fr,ja"></lingo-switcher>'
    const emptyEl = document.querySelector('lingo-switcher') as LingoSwitcher
    expect(emptyEl.value).toBe('es')

    document.documentElement.lang = 'en-US'
    document.body.innerHTML = '<lingo-switcher languages="fr,en,es"></lingo-switcher>'
    const regionalEl = document.querySelector('lingo-switcher') as LingoSwitcher
    expect(regionalEl.value).toBe('en')
  })

  it('renders native autonyms via Intl.DisplayNames and stays prototype-safe', () => {
    document.documentElement.lang = 'en'
    document.body.innerHTML =
      '<lingo-switcher languages="en,es,ja,pt-BR,zh-TW,nl,tr,uk,toString,constructor"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher
    const labels = [...el.shadowRoot!.querySelectorAll('option')].map((o) => o.textContent)

    expect(labels[0]).toBe('English')
    expect(labels[1]).toBe('Español')
    expect(labels[2]).toBe('日本語')
    expect(labels[3]).toMatch(/^Português/)
    expect(labels[4]).toContain('中文')
    expect(labels[5]).toBe('Nederlands')
    expect(labels[6]).toBe('Türkçe')
    expect(labels[7]).toBe('Українська')
    expect(labels[8]).toBe('toString')
    expect(labels[9]).toBe('constructor')
  })

  it('syncs on weaver languagechange and unsubscribes on reassignment or disconnect', () => {
    document.documentElement.lang = 'en'
    document.body.innerHTML = '<lingo-switcher languages="en,es,ja"></lingo-switcher>'
    const el = document.querySelector('lingo-switcher') as LingoSwitcher

    type Listener = (detail: { language: string; previous: string }) => void
    const makeWeaver = (initial: string) => {
      const listeners = new Set<Listener>()
      const unsubSpy = vi.fn()
      const mock = {
        language: initial,
        setLanguage: vi.fn(async (next: string) => {
          const previous = mock.language
          mock.language = next
          for (const fn of listeners) fn({ language: next, previous })
        }),
        on: vi.fn((event: string, fn: Listener) => {
          if (event === 'languagechange') listeners.add(fn)
          return () => {
            listeners.delete(fn)
            unsubSpy()
          }
        }),
        emit(next: string) {
          const previous = mock.language
          mock.language = next
          for (const fn of listeners) fn({ language: next, previous })
        },
        listeners,
        unsubSpy,
      }
      return mock
    }

    const first = makeWeaver('en')
    el.weaver = first as never
    expect(first.listeners.size).toBe(1)

    first.emit('ja')
    expect(el.value).toBe('ja')

    const second = makeWeaver('es')
    el.weaver = second as never
    expect(first.unsubSpy).toHaveBeenCalledTimes(1)
    expect(first.listeners.size).toBe(0)
    expect(el.value).toBe('es')

    el.remove()
    expect(second.unsubSpy).toHaveBeenCalledTimes(1)
    expect(second.listeners.size).toBe(0)

    // External change while disconnected syncs on reconnect.
    second.emit('ja')
    document.body.append(el)
    expect(second.listeners.size).toBe(1)
    expect(el.value).toBe('ja')
  })
})
