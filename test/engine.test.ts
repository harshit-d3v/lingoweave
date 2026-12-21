import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWeaver, weave } from '../src/index.js'
import type { LingoWeave } from '../src/core/engine.js'
import { custom } from '../src/providers/http.js'
import type { WeaveOptions } from '../src/types.js'

/**
 * A provider that prefixes each string, and records every call.
 *
 * `sent` is a function, not a getter: destructuring a getter would snapshot it
 * before any translation had happened.
 */
function fakeProvider(render: (text: string) => string = (t) => `[${t}]`) {
  const calls: string[][] = []
  const provider = custom(async (texts) => {
    calls.push([...texts])
    return texts.map(render)
  })
  return { calls, provider, sent: () => calls.flat() }
}

function page(html: string): void {
  document.documentElement.lang = 'en'
  document.body.innerHTML = html
}

let live: LingoWeave | null = null

async function start(options: WeaveOptions): Promise<LingoWeave> {
  const instance = await weave(options)
  live = instance
  await instance.whenIdle()
  return instance
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  localStorage.clear()
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('dir')
})

afterEach(async () => {
  await live?.destroy()
  live = null
})

describe('weave, translating a page', () => {
  it('translates text, attributes and options in one pass', async () => {
    page(`
      <h1>Welcome</h1>
      <input placeholder="Search products">
      <img alt="A red bicycle" src="x">
      <button aria-label="Close dialog"></button>
      <select><option>Spain</option><option>France</option></select>`)

    const { provider } = fakeProvider()
    await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')
    expect(document.querySelector('input')?.placeholder).toBe('[Search products]')
    expect(document.querySelector('img')?.alt).toBe('[A red bicycle]')
    expect(document.querySelector('button')?.getAttribute('aria-label')).toBe('[Close dialog]')
    expect([...document.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      '[Spain]',
      '[France]',
    ])
  })

  it('translates a closed dropdown nobody has opened yet', async () => {
    page(`
      <nav>
        <button>Products</button>
        <ul style="display:none"><li>Laptops</li><li>Phones</li></ul>
      </nav>`)

    const { provider, sent } = fakeProvider()
    await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    expect(document.querySelectorAll('li')[0]?.textContent).toBe('[Laptops]')
    expect(sent()).toContain('Phones')
  })

  it('translates a submenu injected after the first pass', async () => {
    page('<nav><button>More</button></nav>')
    const { provider } = fakeProvider()
    const instance = await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    // Exactly what a dropdown does when the user clicks it.
    const submenu = document.createElement('ul')
    submenu.innerHTML = '<li>Settings</li><li>Sign out</li>'
    document.querySelector('nav')?.append(submenu)

    await settle()
    await instance.whenIdle()

    expect([...document.querySelectorAll('li')].map((l) => l.textContent)).toEqual([
      '[Settings]',
      '[Sign out]',
    ])
  })

  it('sends a sentence as one string instead of three fragments', async () => {
    page('<p>Only <b>signed-in</b> users can post</p>')
    const { provider, sent } = fakeProvider((text) => text.toUpperCase())
    await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    expect(sent()).toEqual(['Only <0>signed-in</0> users can post'])
    expect(document.querySelector('p')?.textContent).toBe('ONLY SIGNED-IN USERS CAN POST')
    expect(document.querySelector('b')?.textContent).toBe('SIGNED-IN')
  })

  it('falls back to per-node when a provider mangles the placeholders', async () => {
    page('<p>Only <b>signed-in</b> users can post</p>')
    // Drops the placeholders entirely, which is a real machine-translation
    // failure mode. Markup must survive it.
    const { provider } = fakeProvider((text) => text.replace(/<\/?\d+\/?>/g, ''))
    await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    expect(document.querySelector('b')).not.toBeNull()
    expect(document.querySelector('p')?.textContent).toContain('signed-in')
  })

  it('leaves the page in its source language when every provider fails', async () => {
    page('<h1>Welcome</h1>')
    const onError = vi.fn()
    const failing = custom(async () => {
      throw new Error('provider down')
    })

    await start({
      to: 'es',
      from: 'en',
      providers: [failing],
      cache: 'memory',
      onError,
      debug: false,
    })

    expect(document.querySelector('h1')?.textContent).toBe('Welcome')
    expect(onError).toHaveBeenCalled()
  })
})

describe('weave, cost control', () => {
  it('asks for each distinct string once, however often it appears', async () => {
    page(`
      <nav><a>Home</a><a>About</a></nav>
      <div class="mobile"><a>Home</a><a>About</a></div>
      <footer><a>Home</a></footer>`)

    const { provider, sent } = fakeProvider()
    await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    expect(sent().filter((t) => t === 'Home')).toHaveLength(1)
    expect(document.querySelectorAll('a')).toHaveLength(5)
  })

  it('costs nothing when a dictionary already covers the page', async () => {
    page('<h1>Welcome</h1><p>Sign in to continue</p>')
    const { provider, calls } = fakeProvider()

    await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      dictionaries: {
        es: { Welcome: 'Bienvenido', 'Sign in to continue': 'Inicia sesión para continuar' },
      },
    })

    expect(calls).toHaveLength(0)
    expect(document.querySelector('h1')?.textContent).toBe('Bienvenido')
    expect(document.querySelector('p')?.textContent).toBe('Inicia sesión para continuar')
  })

  it('applies dictionary text synchronously, before anything can paint', async () => {
    page('<h1>Welcome</h1>')
    const { provider } = fakeProvider()

    // No await between construction and the assertion: this is the no-flash path.
    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      dictionaries: { es: { Welcome: 'Bienvenido' } },
    })
    live = instance
    await instance.start()

    expect(document.querySelector('h1')?.textContent).toBe('Bienvenido')
  })

  it('reports what it spent and what it saved', async () => {
    page('<h1>Welcome</h1><p>Welcome</p>')
    const { provider } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    const stats = instance.stats()
    expect(stats.chars).toBe('Welcome'.length)
    expect(stats.requests).toBe(1)
    expect(stats.translated).toBe(2)
    expect(stats.charsSaved).toBeGreaterThan(0)
    expect(stats.errors).toBe(0)
  })

  it('exports what it learned as a dictionary that round-trips into dictionaries', async () => {
    page('<h1>Welcome</h1><p>Already seeded</p>')
    const { provider } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      dictionaries: { es: { 'Already seeded': 'Ya sembrado' } },
    })

    const exported = instance.export()
    expect(exported).toEqual({ Welcome: '[Welcome]' })
    await instance.destroy()
    live = null

    // Feeding exported dictionary back in should cost zero provider calls.
    const second = fakeProvider()
    page('<h1>Welcome</h1>')
    await start({
      to: 'es',
      from: 'en',
      providers: [second.provider],
      cache: 'memory',
      dictionaries: { es: exported },
    })

    expect(second.calls).toHaveLength(0)
    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')
  })
})

describe('weave, loop safety', () => {
  it('does not spin when onProgress writes into the translated page', async () => {
    // Found by running the demo: the stats readout lived inside the translated
    // root, so translating it fired onProgress, which rewrote it, which
    // translated it again, an unbounded loop that hung the browser tab.
    page('<h1>Welcome</h1><span id="readout"></span>')
    const { provider, calls } = fakeProvider()
    let progressCalls = 0

    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      debug: false,
      onProgress: (s) => {
        progressCalls++
        const out = document.getElementById('readout')
        if (out) out.textContent = `translated ${s.translated} of ${s.discovered} units`
      },
    })

    await settle()
    await instance.whenIdle()

    expect(progressCalls).toBeLessThan(40)
    expect(calls.length).toBeLessThan(40)
  })

  it('coalesces progress reporting instead of firing per unit', async () => {
    page('<p>One</p><p>Two</p><p>Three</p><p>Four</p><p>Five</p>')
    const { provider } = fakeProvider()
    let progressCalls = 0

    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      onProgress: () => progressCalls++,
    })
    await instance.whenIdle()
    await settle()

    // Five units, but progress is batched rather than reported five times.
    expect(progressCalls).toBeGreaterThan(0)
    expect(progressCalls).toBeLessThan(5)
  })

  it('gives up on a node that will not sit still', async () => {
    page('<h1>Welcome</h1><span id="tick">Loading now</span>')
    const { provider } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      debug: false,
    })

    const tick = document.getElementById('tick') as HTMLElement
    for (let i = 0; i < 60; i++) {
      tick.textContent = `Updated ${i} times now`
      await settle()
    }
    await instance.whenIdle()

    // Far fewer requests than changes: the rate limiter stopped paying for a
    // node whose text nobody reads twice.
    expect(instance.stats().requests).toBeLessThan(30)
  })
})

describe('weave, human control over the machine', () => {
  it('lets an override beat the provider', async () => {
    page('<button>Sign in</button><button>Cancel</button>')
    const { provider, sent } = fakeProvider()

    await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      overrides: { es: { 'Sign in': 'Iniciar sesión' } },
    })

    expect(document.querySelectorAll('button')[0]?.textContent).toBe('Iniciar sesión')
    expect(document.querySelectorAll('button')[1]?.textContent).toBe('[Cancel]')
    expect(sent()).not.toContain('Sign in')
  })

  it('keeps glossary terms untouched', async () => {
    page('<span>Acme</span><span>Products</span>')
    const { provider, sent } = fakeProvider()

    await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      glossary: { Acme: 'Acme' },
    })

    expect(document.querySelectorAll('span')[0]?.textContent).toBe('Acme')
    expect(sent()).not.toContain('Acme')
  })

  it('honours translate="no" and the ignore list', async () => {
    page('<p translate="no">Acme Inc</p><pre>npm install</pre><div class="raw">Keep</div><p>Go</p>')
    const { provider, sent } = fakeProvider()

    await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      ignore: ['.raw'],
    })

    expect(sent()).toEqual(['Go'])
  })
})

describe('weave, switching language', () => {
  it('switches and restores nothing stale', async () => {
    page('<h1>Welcome</h1>')
    const { provider } = fakeProvider((text) => `[${text}]`)
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    await instance.setLanguage('fr')
    await instance.whenIdle()

    expect(instance.language).toBe('fr')
    expect(document.documentElement.lang).toBe('fr')
    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')
  })

  it('returns to the source language cleanly', async () => {
    page('<h1>Welcome</h1>')
    const { provider } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    await instance.setLanguage('en')

    expect(document.querySelector('h1')?.textContent).toBe('Welcome')
  })

  it('flips the page to right-to-left for Arabic', async () => {
    page('<h1>Welcome</h1>')
    const { provider } = fakeProvider(() => 'مرحبا')
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(document.documentElement.dir).toBe('ltr')

    await instance.setLanguage('ar')
    await instance.whenIdle()

    // Translating the words but leaving dir=ltr gives an unreadable layout.
    expect(document.documentElement.dir).toBe('rtl')
    expect(document.querySelector('h1')?.textContent).toBe('مرحبا')
  })

  it('remembers the visitor choice', async () => {
    page('<h1>Welcome</h1>')
    const { provider } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    await instance.setLanguage('fr')
    expect(localStorage.getItem('lingoweave:language')).toBe('fr')
  })

  it('does nothing when the target matches the source', async () => {
    page('<h1>Welcome</h1>')
    const { provider, calls } = fakeProvider()
    await start({ to: 'en', from: 'en', providers: [provider], cache: 'memory' })

    expect(calls).toHaveLength(0)
    expect(document.querySelector('h1')?.textContent).toBe('Welcome')
  })
})

describe('weave, surviving framework re-renders', () => {
  it('re-applies from cache with no extra provider call', async () => {
    page('<h1>Welcome</h1>')
    const { provider, calls } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(calls).toHaveLength(1)

    // React re-renders and writes its own string straight back.
    const node = (document.querySelector('h1') as HTMLElement).firstChild as Text
    node.nodeValue = 'Welcome'
    await settle()
    await instance.whenIdle()

    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')
    // The whole point: recovery is free.
    expect(calls).toHaveLength(1)
  })

  it('recovers a re-rendered sentence block', async () => {
    page('<p>Only <b>signed-in</b> users can post</p>')
    const { provider } = fakeProvider((text) => text.toUpperCase())
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    const first = (document.querySelector('p') as HTMLElement).firstChild as Text
    first.nodeValue = 'Only '
    await settle()
    await instance.whenIdle()

    expect(document.querySelector('p')?.textContent).toBe('ONLY SIGNED-IN USERS CAN POST')
  })

  it('translates genuinely new text after a re-render', async () => {
    page('<h1>Welcome</h1>')
    const { provider, sent } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    const node = (document.querySelector('h1') as HTMLElement).firstChild as Text
    node.nodeValue = 'Goodbye'
    await settle()
    await instance.whenIdle()

    expect(sent()).toContain('Goodbye')
    expect(document.querySelector('h1')?.textContent).toBe('[Goodbye]')
  })
})

describe('weave, shadow DOM', () => {
  it('translates inside an open shadow root', async () => {
    page('<my-card></my-card>')
    const host = document.body.firstElementChild as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<p>Inside shadow</p><button aria-label="Close">x</button>'

    const { provider } = fakeProvider()
    await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    expect(shadow.querySelector('p')?.textContent).toBe('[Inside shadow]')
    expect(shadow.querySelector('button')?.getAttribute('aria-label')).toBe('[Close]')
  })

  it('translates content added to a shadow root later', async () => {
    page('<my-card></my-card>')
    const host = document.body.firstElementChild as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<p>First</p>'

    const { provider } = fakeProvider()
    const instance = await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    const added = document.createElement('p')
    added.textContent = 'Second'
    shadow.append(added)
    await settle()
    await instance.whenIdle()

    expect(added.textContent).toBe('[Second]')
  })
})

describe('weave, teardown', () => {
  it('puts every original string back', async () => {
    page('<h1>Welcome</h1><input placeholder="Search">')
    const { provider } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')

    await instance.destroy()
    live = null

    expect(document.querySelector('h1')?.textContent).toBe('Welcome')
    expect(document.querySelector('input')?.placeholder).toBe('Search')
    expect(document.documentElement.lang).toBe('en')
  })

  it('stops translating new content after teardown', async () => {
    page('<h1>Welcome</h1>')
    const { provider, calls } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    await instance.destroy()
    live = null
    const before = calls.length

    const added = document.createElement('p')
    added.textContent = 'Added later'
    document.body.append(added)
    await settle()

    expect(calls).toHaveLength(before)
    expect(added.textContent).toBe('Added later')
  })

  it('restores original lang and dir attributes on teardown', async () => {
    document.documentElement.setAttribute('lang', 'ar')
    document.documentElement.setAttribute('dir', 'rtl')
    document.body.innerHTML = '<h1>مرحبا</h1>'
    const { provider } = fakeProvider(() => 'Hello')
    const instance = await start({
      to: 'en',
      from: 'ar',
      providers: [provider],
      cache: 'memory',
    })

    expect(document.documentElement.lang).toBe('en')
    expect(document.documentElement.dir).toBe('ltr')

    await instance.destroy()
    live = null

    expect(document.documentElement.getAttribute('lang')).toBe('ar')
    expect(document.documentElement.getAttribute('dir')).toBe('rtl')
  })

  it('scopes lang and dir changes when root is a subtree element', async () => {
    document.documentElement.setAttribute('lang', 'en')
    document.documentElement.removeAttribute('dir')
    document.body.innerHTML = '<div id="widget"><p>Hello</p></div>'
    const widget = document.getElementById('widget') as HTMLElement
    const { provider } = fakeProvider(() => 'مرحبا')
    const instance = await start({
      to: 'ar',
      from: 'en',
      root: widget,
      providers: [provider],
      cache: 'memory',
    })

    expect(widget.getAttribute('lang')).toBe('ar')
    expect(widget.getAttribute('dir')).toBe('rtl')
    expect(document.documentElement.getAttribute('dir')).toBeNull()

    await instance.destroy()
    live = null
    expect(widget.getAttribute('lang')).toBeNull()
    expect(widget.getAttribute('dir')).toBeNull()
  })

  it('does not attach a zombie observer if destroyed mid-start', async () => {
    page('<h1>Welcome</h1>')
    const { provider, calls } = fakeProvider()
    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })
    const starting = instance.start()
    await instance.destroy()
    await starting

    const added = document.createElement('p')
    added.textContent = 'Injected'
    document.body.append(added)
    await settle()

    expect(calls).toHaveLength(0)
    expect(added.textContent).toBe('Injected')
  })
})

describe('weave, edge-case regressions', () => {
  it('starts observing when switching away from the source language', async () => {
    page('<p>Initial</p>')
    const { provider } = fakeProvider()
    const instance = await start({
      to: 'en',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    await instance.setLanguage('es')
    await instance.whenIdle()
    expect(document.querySelector('p')?.textContent).toBe('[Initial]')

    const added = document.createElement('span')
    added.textContent = 'Dynamic'
    document.body.append(added)
    await settle()
    await instance.whenIdle()

    expect(added.textContent).toBe('[Dynamic]')
  })

  it('drops stale in-flight responses when language switches mid-request', async () => {
    page('<h1>Welcome</h1>')
    let resolveEs!: (values: string[]) => void
    const esPromise = new Promise<string[]>((resolve) => {
      resolveEs = resolve
    })

    const provider = custom(async (texts, _from, to) => {
      if (to === 'es') return esPromise
      return texts.map((t) => `${to}:${t}`)
    })

    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })
    live = instance
    await instance.start()
    await settle()

    // Switch to French while Spanish is still in flight.
    await instance.setLanguage('fr')
    await instance.whenIdle()
    expect(document.querySelector('h1')?.textContent).toBe('fr:Welcome')

    // Now the late Spanish response resolves; it must NOT overwrite French or
    // pollute the French cache/export.
    resolveEs(['es:Welcome'])
    await settle()

    expect(document.querySelector('h1')?.textContent).toBe('fr:Welcome')
    expect(instance.export('fr')).toEqual({ Welcome: 'fr:Welcome' })
  })

  it('recovers a partially reset sentence block from cache without mixed-language calls', async () => {
    page('<p>Only <b>signed-in</b> users can post</p>')
    const calls: string[][] = []
    const provider = custom(async (texts) => {
      calls.push([...texts])
      return texts.map((t) =>
        t === 'Only <0>signed-in</0> users can post'
          ? 'Solo los usuarios <0>registrados</0> pueden publicar'
          : `[${t}]`,
      )
    })

    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })
    expect(calls).toHaveLength(1)
    expect(document.querySelector('p')?.textContent).toBe(
      'Solo los usuarios registrados pueden publicar',
    )

    // Framework resets ONLY the first text node while siblings stay in Spanish.
    const first = (document.querySelector('p') as HTMLElement).firstChild as Text
    first.nodeValue = 'Only '
    await settle()
    await instance.whenIdle()

    expect(document.querySelector('p')?.textContent).toBe(
      'Solo los usuarios registrados pueden publicar',
    )
    // Must recover synchronously from cache with zero additional provider calls.
    expect(calls).toHaveLength(1)
  })

  it('translates a changed attribute without re-scanning child text nodes', async () => {
    page('<section title="Old title"><p>Hello</p></section>')
    const { provider, sent } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(document.querySelector('p')?.textContent).toBe('[Hello]')
    const section = document.querySelector('section') as HTMLElement
    section.setAttribute('title', 'New title')
    await settle()
    await instance.whenIdle()

    expect(section.getAttribute('title')).toBe('[New title]')
    // Child <p> must NOT be re-scanned and double-translated into '[[Hello]]'.
    expect(document.querySelector('p')?.textContent).toBe('[Hello]')
    expect(sent()).not.toContain('[Hello]')
  })
})

describe('weave, events and lifecycle', () => {
  it('tracks ready state and emits languagechange, idle, and onLanguageChange', async () => {
    page('<h1>Welcome</h1>')
    const { provider } = fakeProvider()
    const onLanguageChange = vi.fn()
    const onEvent = vi.fn()
    const onIdle = vi.fn()

    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      onLanguageChange,
    })
    live = instance

    expect(instance.ready).toBe(false)
    const unsub = instance.on('languagechange', onEvent)
    instance.on('idle', onIdle)

    await instance.start()
    expect(instance.ready).toBe(true)
    await instance.whenIdle()

    expect(onLanguageChange).toHaveBeenCalledWith('es', 'en')
    expect(onEvent).toHaveBeenCalledWith({ language: 'es', previous: 'en' })
    expect(onIdle).toHaveBeenCalled()
    expect(onIdle.mock.calls[0]?.[0]?.stats.translated).toBe(1)

    await instance.setLanguage('fr')
    await instance.whenIdle()
    expect(onLanguageChange).toHaveBeenCalledWith('fr', 'es')
    expect(onEvent).toHaveBeenCalledWith({ language: 'fr', previous: 'es' })

    // No-op when switching to current language.
    onEvent.mockClear()
    await instance.setLanguage('fr')
    expect(onEvent).not.toHaveBeenCalled()

    // Unsubscribing stops further events.
    unsub()
    await instance.setLanguage('de')
    expect(onEvent).not.toHaveBeenCalled()

    await instance.destroy()
    live = null
    expect(instance.ready).toBe(false)
  })

  it('emits error event with the real provider id instead of chain', async () => {
    page('<h1>Welcome</h1>')
    const onError = vi.fn()
    const onErrorEvent = vi.fn()
    const failing = custom(
      async () => {
        throw new Error('upstream 500')
      },
      { id: 'my-backend' },
    )

    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [failing],
      cache: 'memory',
      onError,
      debug: false,
    })
    live = instance
    instance.on('error', onErrorEvent)

    await instance.start()
    await instance.whenIdle()

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[1]?.provider).toBe('my-backend')
    expect(onErrorEvent).toHaveBeenCalledTimes(1)
    expect(onErrorEvent.mock.calls[0]?.[0]).toMatchObject({
      provider: 'my-backend',
      texts: ['Welcome'],
    })
    // Single error count (not double-counted).
    expect(instance.stats().errors).toBe(1)
  })

  it('deduplicates concurrent start() calls and prevents setLanguage() mid-start clobbering', async () => {
    page('<h1>Welcome</h1>')
    const { provider, calls } = fakeProvider((t) => `t:${t}`)
    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })
    live = instance

    const [a, b] = await Promise.all([instance.start(), instance.start()])
    expect(a).toBe(instance)
    expect(b).toBe(instance)
    await instance.whenIdle()
    expect(calls).toHaveLength(1)

    await instance.destroy()
    live = null

    // Now race setLanguage('fr') against an in-flight start({ to: 'es' }).
    page('<h1>Welcome</h1>')
    const langs: string[] = []
    const langProvider = custom(async (texts, _from, to) => {
      langs.push(to)
      return texts.map((t) => `${to}:${t}`)
    })
    const raced = createWeaver({
      to: 'es',
      from: 'en',
      providers: [langProvider],
      cache: 'memory',
    })
    live = raced

    const pStart = raced.start()
    const pSwitch = raced.setLanguage('fr')
    await Promise.all([pStart, pSwitch])
    await raced.whenIdle()

    expect(raced.language).toBe('fr')
    expect(document.querySelector('h1')?.textContent).toBe('fr:Welcome')
    expect(langs).toEqual(['fr'])
  })

  it('supports setLanguage() called before start() and preserves initial lang on destroy', async () => {
    document.documentElement.setAttribute('lang', 'en')
    document.body.innerHTML = '<h1>Hello</h1>'
    const { provider } = fakeProvider()
    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })
    live = instance

    await instance.setLanguage('fr')
    await instance.whenIdle()
    expect(document.querySelector('h1')?.textContent).toBe('[Hello]')
    expect(document.documentElement.getAttribute('lang')).toBe('fr')

    await instance.destroy()
    live = null
    expect(document.documentElement.getAttribute('lang')).toBe('en')
    expect(document.querySelector('h1')?.textContent).toBe('Hello')
  })

  it('keeps observer paused across setLanguage() when user-paused, and never double-translates on resume() or retranslate()', async () => {
    page('<h1>Welcome</h1><p>Only <b>bold</b> text</p>')
    const { provider, sent } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')

    // retranslate() must restore original source before re-scanning (no '[[Welcome]]').
    instance.retranslate()
    await instance.whenIdle()
    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')
    expect(sent()).not.toContain('[Welcome]')

    // pause() must survive setLanguage().
    instance.pause()
    await instance.setLanguage('fr')
    await instance.whenIdle()
    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')

    const added = document.createElement('div')
    added.textContent = 'Added while paused'
    document.body.append(added)
    await settle()
    expect(added.textContent).toBe('Added while paused')

    // resume() translates the newly added node without double-translating existing ones.
    instance.resume()
    await instance.whenIdle()
    expect(added.textContent).toBe('[Added while paused]')
    expect(document.querySelector('h1')?.textContent).toBe('[Welcome]')
    expect(sent()).not.toContain('[Welcome]')
  })
})

describe('weave, language resolution, BCP-47, urlParam, and sub-element lang', () => {
  const originalLanguages = Object.getOwnPropertyDescriptor(navigator, 'languages')

  afterEach(() => {
    if (originalLanguages) {
      Object.defineProperty(navigator, 'languages', originalLanguages)
    }
    try {
      history.replaceState(null, '', '/')
    } catch {
      /* ignore */
    }
  })

  it('does not translate into a bilingual visitor secondary language when primary matches source', async () => {
    page('<h1>Welcome</h1>')
    Object.defineProperty(navigator, 'languages', {
      value: ['en-US', 'es', 'fr'],
      configurable: true,
    })

    const { provider, calls } = fakeProvider()
    const instance = await start({
      to: 'auto',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(instance.language).toBe('en')
    expect(calls).toHaveLength(0)
    expect(document.querySelector('h1')?.textContent).toBe('Welcome')
  })

  it('preserves BCP-47 script/region subtags and distinguishes zh-CN vs zh-TW and pt-BR vs pt-PT', async () => {
    // Bare vs regional matches -> no translation.
    document.documentElement.setAttribute('lang', 'en-US')
    document.body.innerHTML = '<h1>Hello</h1>'
    const noop = fakeProvider()
    const sameInst = await start({
      to: 'en',
      from: 'auto',
      providers: [noop.provider],
      cache: 'memory',
    })
    expect(sameInst.sourceLanguage).toBe('en-US')
    expect(noop.calls).toHaveLength(0)
    await sameInst.destroy()
    live = null

    // Distinct script/region variants DO translate and preserve canonical casing.
    document.documentElement.setAttribute('lang', 'zh-cn')
    document.body.innerHTML = '<h1>你好</h1>'
    const seenPairs: Array<[string, string]> = []
    const variantProvider = custom(async (texts, from, to) => {
      seenPairs.push([from, to])
      return texts.map((t) => `${to}:${t}`)
    })
    const zhInst = await start({
      to: 'zh-tw',
      from: 'auto',
      providers: [variantProvider],
      cache: 'memory',
    })
    expect(zhInst.sourceLanguage).toBe('zh-CN')
    expect(zhInst.language).toBe('zh-TW')
    expect(seenPairs).toEqual([['zh-CN', 'zh-TW']])
    expect(document.querySelector('h1')?.textContent).toBe('zh-TW:你好')
    await zhInst.destroy()
    live = null

    // pt-BR vs pt-PT stay distinct; subtree root lang overrides <html lang>.
    document.documentElement.setAttribute('lang', 'en')
    document.body.innerHTML = '<section id="box" lang="pt-br"><p>Olá</p></section>'
    const box = document.getElementById('box') as HTMLElement
    seenPairs.length = 0
    const ptInst = await start({
      to: 'pt-PT',
      from: 'auto',
      root: box,
      providers: [variantProvider],
      cache: 'memory',
    })
    expect(ptInst.sourceLanguage).toBe('pt-BR')
    expect(ptInst.language).toBe('pt-PT')
    expect(seenPairs).toEqual([['pt-BR', 'pt-PT']])
  })

  it('supports urlParam precedence on start() and syncs URL via history.replaceState on setLanguage()', async () => {
    page('<h1>Welcome</h1>')
    localStorage.setItem('lingoweave:language', 'de')
    history.replaceState(null, '', '/docs?tab=2&lang=ja#intro')

    const { provider } = fakeProvider((t) => `ja:${t}`)
    const instance = await start({
      to: 'es',
      from: 'en',
      urlParam: true,
      providers: [provider],
      cache: 'memory',
    })

    // URL param beats explicit `to` and persisted localStorage.
    expect(instance.language).toBe('ja')

    await instance.setLanguage('fr')
    await instance.whenIdle()
    expect(new URLSearchParams(location.search).get('lang')).toBe('fr')
    expect(new URLSearchParams(location.search).get('tab')).toBe('2')
    expect(location.hash).toBe('#intro')

    // Returning to source deletes the query param cleanly.
    await instance.setLanguage('en')
    expect(new URLSearchParams(location.search).has('lang')).toBe(false)
    expect(new URLSearchParams(location.search).get('tab')).toBe('2')

    await instance.destroy()
    live = null

    // Custom query param name.
    history.replaceState(null, '', '/?locale=pt-br')
    const customInst = await start({
      to: 'auto',
      from: 'en',
      urlParam: 'locale',
      providers: [provider],
      cache: 'memory',
    })
    expect(customInst.language).toBe('pt-BR')
  })

  it('skips sub-elements whose nearest lang attribute already matches target language', async () => {
    page(`
      <p>Translate me</p>
      <div lang="es">
        <p id="already-es">Hola mundo</p>
        <span id="nested-en" lang="en">English inside Spanish</span>
      </div>
      <p id="regional" lang="es-MX">Buenos días</p>
    `)
    const { provider, sent } = fakeProvider()
    await start({ to: 'es', from: 'en', providers: [provider], cache: 'memory' })

    expect(sent()).toEqual(['Translate me', 'English inside Spanish'])
    expect(document.getElementById('already-es')?.textContent).toBe('Hola mundo')
    expect(document.getElementById('nested-en')?.textContent).toBe('[English inside Spanish]')
    expect(document.getElementById('regional')?.textContent).toBe('Buenos días')
  })
})

describe('weave, glossary, prototype safety, long strings, and block caching', () => {
  it('guards overrides and glossary against prototype keys like toString and constructor', async () => {
    page('<p>toString</p><p>constructor</p><p>valueOf</p>')
    const { provider } = fakeProvider()
    await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      overrides: { es: { Hello: 'Hola' } },
      glossary: { Acme: 'Acme' },
    })

    expect([...document.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      '[toString]',
      '[constructor]',
      '[valueOf]',
    ])
  })

  it('protects inline glossary terms inside sentences and blocks with per-language maps', async () => {
    page(`
      <p id="exact">Dashboard</p>
      <p id="sent">Welcome to Acme Cloud today</p>
      <p id="blk">Open <b>your</b> Dashboard in Acme Cloud</p>
    `)
    const { provider, sent } = fakeProvider((text) => text.toUpperCase())
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      glossary: {
        'Acme Cloud': 'Acme Cloud',
        Dashboard: { es: 'Panel', fr: 'Tableau de bord' },
      },
    })

    // Exact glossary hit costs zero provider calls.
    expect(document.getElementById('exact')?.textContent).toBe('Panel')
    expect(sent()).not.toContain('Dashboard')

    // Inline sentence was masked on the wire and unmasked cleanly.
    expect(sent()).toContain('Welcome to <0/> today')
    expect(document.getElementById('sent')?.textContent).toBe('WELCOME TO Acme Cloud TODAY')

    // Block sentence allocated synthetic glossary tags strictly above <0> and redistributed cleanly.
    expect(sent()).toContain('Open <0>your</0> <1/> in <2/>')
    expect(document.getElementById('blk')?.textContent).toBe('OPEN YOUR Panel IN Acme Cloud')
    expect(document.querySelector('#blk b')?.textContent).toBe('YOUR')

    // Exported learned dictionary stores the unmasked translation.
    expect(instance.export('es')['Welcome to Acme Cloud today']).toBe('WELCOME TO Acme Cloud TODAY')
  })

  it('splits over-long plain text and attributes via splitLongSource to respect maxBatchChars', async () => {
    const longSentence = 'First long sentence about translation quality. Second long sentence about speed. Third sentence.'
    page(`<p id="long">${longSentence}</p><input id="inp" placeholder="${longSentence}">`)

    const calls: string[][] = []
    const smallLimitProvider = {
      id: 'small-limit',
      maxBatchChars: 55,
      maxBatchSize: 10,
      async available() {
        return true
      },
      async translate(texts: string[]) {
        calls.push([...texts])
        return texts.map((t) => t.toUpperCase())
      },
    }

    await start({
      to: 'es',
      from: 'en',
      providers: [smallLimitProvider],
      cache: 'memory',
    })

    const sentStrings = calls.flat()
    expect(sentStrings.length).toBeGreaterThan(1)
    for (const s of sentStrings) {
      expect(s.length).toBeLessThanOrEqual(55)
    }
    expect(document.getElementById('long')?.textContent).toBe(longSentence.toUpperCase())
    expect((document.getElementById('inp') as HTMLInputElement).placeholder).toBe(
      longSentence.toUpperCase(),
    )
  })

  it('does not cache or export mangled block outputs and uses unit.raws on fallback with accurate discovered stats', async () => {
    page('<p>Only <b>signed-in</b> users can post</p>')
    const { provider } = fakeProvider((text) =>
      text.includes('<0>') ? 'Mangled output without placeholders' : `[${text}]`,
    )

    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    const exported = instance.export('es')
    expect(exported['Only <0>signed-in</0> users can post']).toBeUndefined()
    expect(exported.Only).toBe('[Only]')
    expect(exported['signed-in']).toBe('[signed-in]')
    expect(exported['users can post']).toBe('[users can post]')
    expect(document.querySelector('p')?.textContent).toBe('[Only] [signed-in] [users can post]')

    const s = instance.stats()
    expect(s.translated).toBe(3)
    expect(s.discovered).toBe(3)
    expect(s.translated).toBeLessThanOrEqual(s.discovered)
  })
})

describe('weave, accurate stats accounting', () => {
  it('tracks incremental per-provider cost, resets coverage on setLanguage(), and reports string pending count', async () => {
    page('<h1>Alpha</h1><p>Beta</p>')

    let failFree = false
    let releaseSecondBatch!: () => void
    const freeProvider = {
      id: 'free',
      costPerMillionChars: 0,
      async available() {
        return true
      },
      async translate(texts: string[]) {
        if (failFree) throw new Error('free exhausted')
        return texts.map((t) => `free:${t}`)
      },
    }
    const paidProvider = {
      id: 'paid',
      costPerMillionChars: 20,
      async available() {
        return true
      },
      async translate(texts: string[]) {
        await new Promise<void>((r) => {
          releaseSecondBatch = r
        })
        return texts.map((t) => `paid:${t}`)
      },
    }

    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [freeProvider, paidProvider],
      cache: 'memory',
    })

    expect(instance.stats().estimatedCost).toBe(0)
    expect(instance.stats().discovered).toBe(2)
    expect(instance.stats().translated).toBe(2)

    // Switch language with free failing -> falls back to paid ($20 / 1M chars).
    failFree = true
    const switching = instance.setLanguage('fr')
    await switching
    // Wait a tick for microtask pump so batch is in flight.
    await settle()

    // Pending reports string count (2 strings), not batch count (1).
    expect(instance.stats().pending).toBe(2)

    releaseSecondBatch()
    await instance.whenIdle()

    const s = instance.stats()
    const billedChars = 'Alpha'.length + 'Beta'.length
    expect(s.discovered).toBe(2)
    expect(s.translated).toBe(2)
    expect(s.pending).toBe(0)
    // Only the French batch (not the earlier free Spanish batch) is billed at $20/1M.
    expect(s.estimatedCost).toBeCloseTo((billedChars / 1_000_000) * 20, 10)
  })

  it('removes failed sources from requestedSources so retries do not inflate charsSaved and calls provider.destroy()', async () => {
    page('<h1>Retry me</h1>')
    let shouldFail = true
    const destroySpy = vi.fn()
    const flakyProvider = {
      id: 'flaky',
      async available() {
        return true
      },
      async translate(texts: string[]) {
        if (shouldFail) throw new Error('temporary outage')
        return texts.map((t) => `[${t}]`)
      },
      destroy: destroySpy,
    }

    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [flakyProvider],
      cache: 'memory',
      debug: false,
    })

    expect(instance.stats().errors).toBe(1)
    expect(instance.stats().charsSaved).toBe(0)

    // Retry once provider recovers: must NOT count as charsSaved since the first try failed.
    shouldFail = false
    instance.retranslate()
    await instance.whenIdle()

    expect(document.querySelector('h1')?.textContent).toBe('[Retry me]')
    expect(instance.stats().charsSaved).toBe(0)

    await instance.destroy()
    live = null
    expect(destroySpy).toHaveBeenCalledTimes(1)
  })
})

describe('weave, anti-FOUT cloaking and viewport lazy mode', () => {
  it('cloaks with hide/blur while translating, skips cloak on cache hits, and uncloaks on settle, timeout, or destroy', async () => {
    page('<h1>Welcome</h1>')
    document.documentElement.style.opacity = '0.9'

    let resolveReq!: (v: string[]) => void
    const deferred = new Promise<string[]>((resolve) => {
      resolveReq = resolve
    })
    const slowProvider = custom(() => deferred)

    const instance = createWeaver({
      to: 'es',
      from: 'en',
      cloak: 'hide',
      cloakTimeout: 2000,
      providers: [slowProvider],
      cache: 'memory',
    })
    live = instance
    await instance.start()

    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBe('hide')
    expect(document.documentElement.style.opacity).toBe('0')

    resolveReq(['Hola'])
    await instance.whenIdle()

    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBeNull()
    expect(document.documentElement.style.opacity).toBe('0.9')

    // setLanguage() to an uncached language also cloaks briefly and uncloaks on destroy().
    let resolveFr!: (v: string[]) => void
    const frDeferred = new Promise<string[]>((resolve) => {
      resolveFr = resolve
    })
    await instance.destroy()
    live = null

    page('<h1>Welcome</h1>')
    document.documentElement.style.opacity = '0.8'
    const switchInst = await start({
      to: 'es',
      from: 'en',
      cloak: 'hide',
      dictionaries: { es: { Welcome: 'Hola' } },
      providers: [custom(() => frDeferred)],
      cache: 'memory',
    })
    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBeNull()
    await switchInst.setLanguage('fr')
    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBe('hide')
    expect(document.documentElement.style.opacity).toBe('0')
    await switchInst.destroy()
    live = null
    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBeNull()
    expect(document.documentElement.style.opacity).toBe('0.8')
    resolveFr(['Bonjour'])

    // Synchronous dictionary hit leaves page uncloaked immediately.
    document.documentElement.style.opacity = ''
    page('<h1>Welcome</h1>')
    const instant = await weave({
      to: 'es',
      from: 'en',
      cloak: 'hide',
      dictionaries: { es: { Welcome: 'Bienvenido' } },
      providers: [fakeProvider().provider],
      cache: 'memory',
    })
    live = instant
    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBeNull()
    expect(document.documentElement.style.opacity).toBe('')
    await instant.destroy()
    live = null

    // Blur mode + cloakTimeout safety ceiling restores previous inline filter.
    page('<h1>Welcome</h1>')
    document.documentElement.style.filter = 'contrast(1.1)'
    const hanging = custom(() => new Promise<string[]>(() => {}))
    const timed = await weave({
      to: 'es',
      from: 'en',
      cloak: 'blur',
      cloakTimeout: 30,
      providers: [hanging],
      cache: 'memory',
    })
    live = timed
    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBe('blur')
    expect(document.documentElement.style.filter).toBe('blur(4px)')

    await new Promise((r) => setTimeout(r, 60))
    expect(document.documentElement.getAttribute('data-lw-cloaking')).toBeNull()
    expect(document.documentElement.style.filter).toBe('contrast(1.1)')
    document.documentElement.style.filter = ''
  })

  it('defers uncached body units with lazy IntersectionObserver while translating head and cached hits immediately', async () => {
    const originalIO = globalThis.IntersectionObserver
    let ioCallback!: IntersectionObserverCallback
    let ioOptions: IntersectionObserverInit | undefined
    const observed = new Set<Element>()
    const disconnect = vi.fn(() => observed.clear())

    class MockIO {
      constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        ioCallback = cb
        ioOptions = opts
      }
      observe(el: Element) {
        observed.add(el)
      }
      unobserve(el: Element) {
        observed.delete(el)
      }
      disconnect() {
        disconnect()
      }
      takeRecords() {
        return []
      }
    }

    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver

    try {
      document.title = 'Page title'
      page('<p id="cached">Cached</p><p id="below">Below fold</p>')
      const { provider, sent } = fakeProvider()

      const instance = await start({
        to: 'es',
        from: 'en',
        lazy: { rootMargin: '50px' },
        dictionaries: { es: { Cached: 'En caché' } },
        providers: [provider],
        cache: 'memory',
      })

      expect(ioOptions?.rootMargin).toBe('50px')
      // Head title and cached hit applied immediately; below-fold body unit waited.
      expect(document.title).toBe('[Page title]')
      expect(document.getElementById('cached')?.textContent).toBe('En caché')
      expect(document.getElementById('below')?.textContent).toBe('Below fold')
      expect(sent()).not.toContain('Below fold')

      const below = document.getElementById('below') as Element
      expect(observed.has(below)).toBe(true)

      // Trigger intersection -> translates immediately and unobserves.
      ioCallback(
        [{ isIntersecting: true, target: below } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await instance.whenIdle()

      expect(document.getElementById('below')?.textContent).toBe('[Below fold]')
      expect(observed.has(below)).toBe(false)

      await instance.destroy()
      live = null
      expect(disconnect).toHaveBeenCalled()
    } finally {
      globalThis.IntersectionObserver = originalIO
      document.title = ''
    }
  })
})

describe('weave, closed shadow DOM hook and same-origin iframes', () => {
  it('translates pre-existing and dynamically attached closed shadow roots when preload hook is active', async () => {
    const { installShadowHook, uninstallShadowHook, getShadowRegistry } = await import(
      '../src/preload.js'
    )
    installShadowHook()

    try {
      page('<closed-a></closed-a><closed-b></closed-b>')
      const hostA = document.querySelector('closed-a') as HTMLElement
      const shadowA = hostA.attachShadow({ mode: 'closed' })
      shadowA.innerHTML = '<p>Existing closed</p>'

      const { provider } = fakeProvider()
      const instance = await start({
        to: 'es',
        from: 'en',
        providers: [provider],
        cache: 'memory',
      })

      expect(shadowA.querySelector('p')?.textContent).toBe('[Existing closed]')

      // Dynamically attach a closed shadow root after start().
      const hostB = document.querySelector('closed-b') as HTMLElement
      const shadowB = hostB.attachShadow({ mode: 'closed' })
      shadowB.innerHTML = '<p>Dynamic closed</p>'
      await settle()
      await instance.whenIdle()

      expect(shadowB.querySelector('p')?.textContent).toBe('[Dynamic closed]')

      const listenersBefore = getShadowRegistry()?.listeners.size ?? 0
      await instance.destroy()
      live = null
      expect(getShadowRegistry()?.listeners.size ?? 0).toBeLessThan(listenersBefore)
      expect(shadowA.querySelector('p')?.textContent).toBe('Existing closed')
    } finally {
      uninstallShadowHook()
    }
  })

  it('translates same-origin iframes, syncs lang/dir, handles load, and ignores cross-origin iframes', async () => {
    page('<iframe id="same"></iframe><iframe id="cross"></iframe>')

    // Build an isolated same-origin Document for the first iframe.
    const sameIframe = document.getElementById('same') as HTMLIFrameElement
    const innerDoc = document.implementation.createHTMLDocument('Inner')
    innerDoc.documentElement.setAttribute('lang', 'en')
    innerDoc.body.innerHTML = '<p>Inside frame</p>'
    Object.defineProperty(sameIframe, 'contentDocument', {
      value: innerDoc,
      configurable: true,
    })

    // Simulate a cross-origin iframe whose contentDocument throws SecurityError.
    const crossIframe = document.getElementById('cross') as HTMLIFrameElement
    Object.defineProperty(crossIframe, 'contentDocument', {
      get() {
        throw new DOMException('Blocked a frame with origin', 'SecurityError')
      },
      configurable: true,
    })

    const { provider } = fakeProvider()
    const instance = await start({
      to: 'ar',
      from: 'en',
      iframes: true,
      providers: [provider],
      cache: 'memory',
    })

    expect(innerDoc.querySelector('p')?.textContent).toBe('[Inside frame]')
    expect(innerDoc.documentElement.getAttribute('lang')).toBe('ar')
    expect(innerDoc.documentElement.getAttribute('dir')).toBe('rtl')

    // Simulate late navigation / load event replacing iframe document.
    const nextDoc = document.implementation.createHTMLDocument('Navigated')
    nextDoc.body.innerHTML = '<h2>After reload</h2>'
    Object.defineProperty(sameIframe, 'contentDocument', {
      value: nextDoc,
      configurable: true,
    })
    sameIframe.dispatchEvent(new Event('load'))
    await instance.whenIdle()

    expect(nextDoc.querySelector('h2')?.textContent).toBe('[After reload]')
    expect(nextDoc.documentElement.getAttribute('lang')).toBe('ar')

    await instance.destroy()
    live = null

    expect(innerDoc.querySelector('p')?.textContent).toBe('Inside frame')
    expect(innerDoc.documentElement.getAttribute('lang')).toBe('en')
    expect(innerDoc.documentElement.getAttribute('dir')).toBeNull()
  })
})

describe('weave, programmatic translate(), import(), clearCache(), and SSR safety', () => {
  it('programmatically translates single strings and arrays with overrides, glossary, cache, and source passthrough', async () => {
    page('<h1>Welcome</h1>')
    const { provider, sent } = fakeProvider((t) => t.toUpperCase())
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
      overrides: { es: { Save: 'Guardar' } },
      glossary: { Acme: 'Acme' },
    })

    expect(await instance.translate('Save')).toBe('Guardar')
    expect(await instance.translate('Hello Acme')).toBe('HELLO Acme')
    expect(await instance.translate(['One', 'Two', 'One'])).toEqual(['ONE', 'TWO', 'ONE'])
    // Deduplicated across array and cached on repeat.
    expect(sent().filter((s) => s === 'One')).toHaveLength(1)
    expect(instance.export('es')['Hello Acme']).toBe('HELLO Acme')

    // Returns input unchanged when target matches source.
    await instance.setLanguage('en')
    expect(await instance.translate('Untouched')).toBe('Untouched')
    expect(await instance.translate(['A', 'B'])).toEqual(['A', 'B'])
  })

  it('imports runtime dictionaries into cache and updates matching untranslated DOM units without billing unmatched ones', async () => {
    page('<p id="a">Known later</p><p id="b">Still unseen</p>')
    let allowProvider = false
    const calls: string[][] = []
    const gated = custom(async (texts) => {
      calls.push([...texts])
      if (!allowProvider) throw new Error('offline')
      return texts.map((t) => `[${t}]`)
    })

    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [gated],
      cache: 'memory',
      debug: false,
    })

    expect(document.getElementById('a')?.textContent).toBe('Known later')
    const callsBeforeImport = calls.length

    // Import updates matching untranslated unit immediately with 0 extra network calls.
    instance.import('es', { 'Known later': 'Conocido luego' })
    expect(document.getElementById('a')?.textContent).toBe('Conocido luego')
    expect(document.getElementById('b')?.textContent).toBe('Still unseen')
    expect(calls.length).toBe(callsBeforeImport)

    // Pre-importing another language avoids network calls on setLanguage().
    allowProvider = true
    instance.import('fr', { 'Known later': 'Connu', 'Still unseen': 'Inconnu' })
    await instance.setLanguage('fr')
    await instance.whenIdle()
    expect(document.getElementById('a')?.textContent).toBe('Connu')
    expect(document.getElementById('b')?.textContent).toBe('Inconnu')
    expect(calls.length).toBe(callsBeforeImport)
  })

  it('clears cache, learned export, and requestedSources via clearCache()', async () => {
    page('<h1>Welcome</h1>')
    let count = 0
    const { provider } = fakeProvider((t) => `${++count}:${t}`)
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(document.querySelector('h1')?.textContent).toBe('1:Welcome')
    expect(instance.export('es')).toEqual({ Welcome: '1:Welcome' })

    await instance.clearCache()
    expect(instance.export('es')).toEqual({})

    instance.retranslate()
    await instance.whenIdle()
    expect(document.querySelector('h1')?.textContent).toBe('2:Welcome')
  })

  it('is safe to construct, start, switch, and destroy in SSR without document', async () => {
    const origDoc = globalThis.document
    // @ts-expect-error simulating SSR environment without document
    globalThis.document = undefined
    try {
      const instance = createWeaver({
        to: 'es',
        from: 'en',
        providers: [fakeProvider().provider],
        cache: 'memory',
      })
      expect(await instance.start()).toBe(instance)
      expect(instance.ready).toBe(true)
      expect(instance.language).toBe('es')
      await instance.setLanguage('fr')
      expect(instance.language).toBe('fr')
      await instance.destroy()
    } finally {
      globalThis.document = origDoc
    }
  })
})

describe('weave, Wave 3 edge-case regressions', () => {
  it('start() after setLanguage() does not overwrite language or double-translate', async () => {
    page('<h1>Hello</h1>')
    const seen: Array<[string, string[]]> = []
    const provider = custom(async (texts, _from, to) => {
      seen.push([to, [...texts]])
      return texts.map((t) => `${to}:${t}`)
    })

    const instance = createWeaver({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })
    live = instance

    await instance.setLanguage('fr')
    await instance.whenIdle()
    expect(instance.language).toBe('fr')
    expect(document.querySelector('h1')?.textContent).toBe('fr:Hello')

    // Subsequent start() must be a no-op (no overwrite to 'es', no double-translation).
    expect(await instance.start()).toBe(instance)
    await instance.whenIdle()
    expect(instance.language).toBe('fr')
    expect(document.querySelector('h1')?.textContent).toBe('fr:Hello')
    expect(seen).toEqual([['fr', ['Hello']]])
  })

  it('re-observes a shadow root after its host is detached and re-attached', async () => {
    page('<reattach-host></reattach-host>')
    const host = document.querySelector('reattach-host') as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<p>First</p>'

    const { provider } = fakeProvider()
    const instance = await start({
      to: 'es',
      from: 'en',
      providers: [provider],
      cache: 'memory',
    })

    expect(shadow.querySelector('p')?.textContent).toBe('[First]')

    // Detach host so DomObserver.prune() drops the disconnected shadow root.
    host.remove()
    await settle()

    // Re-attach host and add fresh content inside its shadow root.
    document.body.append(host)
    await settle()
    const later = document.createElement('span')
    later.textContent = 'After reattach'
    shadow.append(later)
    await settle()
    await instance.whenIdle()

    expect(shadow.querySelector('p')?.textContent).toBe('[First]')
    expect(later.textContent).toBe('[After reattach]')
  })

  it('treats bare zh as Simplified so zh -> zh-TW/zh-Hant translates while zh -> zh-CN/zh-Hans stays skipped', async () => {
    document.documentElement.setAttribute('lang', 'zh')
    document.body.innerHTML = '<h1>简体</h1>'

    const noop = fakeProvider()
    const sameCn = await start({
      to: 'zh-CN',
      from: 'auto',
      providers: [noop.provider],
      cache: 'memory',
    })
    expect(noop.calls).toHaveLength(0)
    await sameCn.destroy()
    live = null

    const diffTw = fakeProvider((t) => `TW:${t}`)
    const twInst = await start({
      to: 'zh-TW',
      from: 'auto',
      providers: [diffTw.provider],
      cache: 'memory',
    })
    expect(diffTw.calls).toHaveLength(1)
    expect(document.querySelector('h1')?.textContent).toBe('TW:简体')
    await twInst.destroy()
    live = null

    const diffHant = fakeProvider((t) => `Hant:${t}`)
    await start({
      to: 'zh-Hant',
      from: 'auto',
      providers: [diffHant.provider],
      cache: 'memory',
    })
    expect(diffHant.calls).toHaveLength(1)
    expect(document.querySelector('h1')?.textContent).toBe('Hant:简体')
  })

  it('clearLazy() crosses shadow boundaries when retranslate(host) runs in lazy mode', async () => {
    const originalIO = globalThis.IntersectionObserver
    const observed = new Set<Element>()
    const unobserved: Element[] = []

    class MockIO {
      observe(el: Element) {
        observed.add(el)
      }
      unobserve(el: Element) {
        observed.delete(el)
        unobserved.push(el)
      }
      disconnect() {
        observed.clear()
      }
      takeRecords() {
        return []
      }
    }

    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver

    try {
      page('<lazy-shadow></lazy-shadow>')
      const host = document.querySelector('lazy-shadow') as HTMLElement
      const shadow = host.attachShadow({ mode: 'open' })
      shadow.innerHTML = '<p id="inner">Deferred inside shadow</p>'
      const inner = shadow.getElementById('inner') as Element

      const { provider } = fakeProvider()
      const instance = await start({
        to: 'es',
        from: 'en',
        lazy: true,
        providers: [provider],
        cache: 'memory',
      })

      expect(observed.has(inner)).toBe(true)

      // retranslate(host) must unobserve the stale shadow-root lazy entry before re-scanning.
      unobserved.length = 0
      instance.retranslate(host)
      expect(unobserved).toContain(inner)
    } finally {
      globalThis.IntersectionObserver = originalIO
    }
  })
})
