import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TranslationFilter } from '../src/core/filter.js'
import { scan } from '../src/core/scanner.js'
import {
  SHADOW_REGISTRY_KEY,
  getShadowRegistry,
  getShadowRoot,
  installShadowHook,
  uninstallShadowHook,
} from '../src/preload.js'

describe('lingoweave/preload (closed Shadow DOM hook)', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    installShadowHook()
  })

  afterEach(() => {
    const reg = getShadowRegistry()
    reg?.listeners.clear()
    installShadowHook()
  })

  it('exposes the shared registry key and auto-installs on load', () => {
    expect(SHADOW_REGISTRY_KEY).toBe(Symbol.for('lingoweave.shadowRegistry'))
    const registry = getShadowRegistry()
    expect(registry).not.toBeNull()
    expect(registry?.roots).toBeInstanceOf(WeakMap)
    expect(registry?.listeners).toBeInstanceOf(Set)
  })

  it('captures closed shadow roots and exposes them via getShadowRoot()', () => {
    const host = document.createElement('closed-card')
    document.body.append(host)

    const closed = host.attachShadow({ mode: 'closed' })
    closed.innerHTML = '<p>Inside closed shadow</p>'

    expect(host.shadowRoot).toBeNull()
    expect(getShadowRoot(host)).toBe(closed)
  })

  it('returns open shadow roots and null when no shadow root exists', () => {
    const openHost = document.createElement('open-card')
    const open = openHost.attachShadow({ mode: 'open' })
    expect(getShadowRoot(openHost)).toBe(open)

    const plain = document.createElement('div')
    expect(getShadowRoot(plain)).toBeNull()
  })

  it('notifies registered listeners and isolates listener errors', () => {
    const registry = getShadowRegistry()!
    const received: Array<{ root: ShadowRoot; host: Element }> = []

    const badListener = vi.fn(() => {
      throw new Error('boom')
    })
    const goodListener = (root: ShadowRoot, host: Element) => {
      received.push({ root, host })
    }

    registry.listeners.add(badListener)
    registry.listeners.add(goodListener)

    const host = document.createElement('notified-card')
    const root = host.attachShadow({ mode: 'closed' })

    expect(badListener).toHaveBeenCalledTimes(1)
    expect(received).toEqual([{ root, host }])
  })

  it('is idempotent when installShadowHook() is called repeatedly', () => {
    installShadowHook()
    installShadowHook()

    const listener = vi.fn()
    getShadowRegistry()!.listeners.add(listener)

    const host = document.createElement('idempotent-card')
    host.attachShadow({ mode: 'closed' })

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('uninstallShadowHook() restores native attachShadow and can be re-installed', () => {
    uninstallShadowHook()

    const uncaptured = document.createElement('unhooked-card')
    uncaptured.attachShadow({ mode: 'closed' })
    expect(getShadowRoot(uncaptured)).toBeNull()

    installShadowHook()
    const captured = document.createElement('rehooked-card')
    const root = captured.attachShadow({ mode: 'closed' })
    expect(getShadowRoot(captured)).toBe(root)
  })

  it('is SSR-safe when Element is undefined', () => {
    const originalElement = globalThis.Element
    try {
      Object.defineProperty(globalThis, 'Element', {
        value: undefined,
        configurable: true,
        writable: true,
      })
      expect(() => installShadowHook()).not.toThrow()
      expect(() => uninstallShadowHook()).not.toThrow()
    } finally {
      Object.defineProperty(globalThis, 'Element', {
        value: originalElement,
        configurable: true,
        writable: true,
      })
    }
  })

  it('integrates with scan() to discover closed shadow roots while honoring options and opt-outs', () => {
    const host = document.createElement('secret-widget')
    const closed = host.attachShadow({ mode: 'closed' })
    closed.innerHTML = '<p>Closed text</p>'

    const skippedHost = document.createElement('ignored-widget')
    skippedHost.setAttribute('translate', 'no')
    skippedHost.attachShadow({ mode: 'closed' }).innerHTML = '<p>Ignored</p>'

    document.body.append(host, skippedHost)

    const result = scan(document.body, new TranslationFilter())
    expect(result.shadowRoots).toEqual([closed])

    const disabled = scan(document.body, new TranslationFilter(), { shadowDom: false })
    expect(disabled.shadowRoots).toEqual([])
  })
})
