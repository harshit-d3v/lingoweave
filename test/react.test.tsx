import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { createWeaver, LingoWeave } from '../src/index.js'
import { custom } from '../src/providers/http.js'
import {
  LanguageSwitcher,
  LingoweaveProvider,
  useLingoweave,
} from '../src/react.js'

// A provider that wraps each string in markers so a translated pass is visible.
function fakeProvider(mark = '*') {
  return custom(async (texts) => texts.map((t) => `${mark}${t}${mark}`))
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  document.body.innerHTML = ''
  document.documentElement.lang = 'en'
  document.documentElement.removeAttribute('dir')
})

describe('LingoweaveProvider', () => {
  it('translates children on mount', async () => {
    document.documentElement.lang = 'en'
    render(
      <LingoweaveProvider to="es" from="en" providers={[fakeProvider()]} cache="memory">
        <p>Welcome</p>
      </LingoweaveProvider>,
    )
    await waitFor(() => {
      expect(document.querySelector('p')?.textContent).toBe('*Welcome*')
    })
  })

  it('works cleanly under React StrictMode double-mount', async () => {
    document.documentElement.lang = 'en'
    const { unmount } = render(
      <StrictMode>
        <LingoweaveProvider to="es" from="en" providers={[fakeProvider()]} cache="memory">
          <p>Welcome</p>
        </LingoweaveProvider>
      </StrictMode>,
    )
    await waitFor(() => {
      expect(document.querySelector('p')?.textContent).toBe('*Welcome*')
    })
    unmount()
    expect(document.documentElement.lang).toBe('en')
  })

  it('keeps context value stable across unrelated provider re-renders', async () => {
    document.documentElement.lang = 'en'
    const provider = fakeProvider()
    const seen: Array<ReturnType<typeof useLingoweave>> = []
    function Probe() {
      seen.push(useLingoweave())
      return <p>Welcome</p>
    }
    const { rerender } = render(
      <LingoweaveProvider to="es" from="en" providers={[provider]} cache="memory">
        <Probe />
      </LingoweaveProvider>,
    )
    await waitFor(() => expect(seen[seen.length - 1]?.ready).toBe(true))
    const before = seen[seen.length - 1]

    rerender(
      <LingoweaveProvider to="es" from="en" providers={[provider]} cache="memory">
        <Probe />
      </LingoweaveProvider>,
    )
    expect(seen[seen.length - 1]).toBe(before)
  })

  it('useLingoweave().setLanguage switches language', async () => {
    document.documentElement.lang = 'en'
    let api: ReturnType<typeof useLingoweave> | undefined
    function Probe() {
      api = useLingoweave()
      return <p>Welcome</p>
    }
    // start on the source language, so nothing is translated yet
    render(
      <LingoweaveProvider to="en" from="en" providers={[fakeProvider('#')]} cache="memory">
        <Probe />
      </LingoweaveProvider>,
    )
    await waitFor(() => expect(api?.ready).toBe(true))
    expect(document.querySelector('p')?.textContent).toBe('Welcome')

    await act(async () => {
      await api!.setLanguage('es')
    })
    expect(document.querySelector('p')?.textContent).toBe('#Welcome#')
    expect(api!.language).toBe('es')
  })

  it('destroys the weaver on unmount', async () => {
    document.documentElement.lang = 'en'
    const destroy = vi.spyOn(LingoWeave.prototype, 'destroy')
    const { unmount } = render(
      <LingoweaveProvider to="es" from="en" providers={[fakeProvider()]} cache="memory">
        <p>Welcome</p>
      </LingoweaveProvider>,
    )
    await waitFor(() => expect(document.querySelector('p')?.textContent).toBe('*Welcome*'))
    unmount()
    expect(destroy).toHaveBeenCalled()
    destroy.mockRestore()
  })

  it('does not destroy a supplied weaver', async () => {
    const weaver = createWeaver({ to: 'es', from: 'en', providers: [fakeProvider()], cache: 'memory' })
    const spy = vi.spyOn(weaver, 'destroy')
    const { unmount } = render(
      <LingoweaveProvider to="es" weaver={weaver}>
        <p>hi</p>
      </LingoweaveProvider>,
    )
    unmount()
    expect(spy).not.toHaveBeenCalled()
    await weaver.destroy()
  })

  it('accepts a started supplied weaver without a to prop and syncs external languagechange', async () => {
    document.documentElement.lang = 'en'
    const weaver = createWeaver({ to: 'es', from: 'en', providers: [fakeProvider()], cache: 'memory' })
    await weaver.start()

    let api: ReturnType<typeof useLingoweave> | undefined
    function Probe() {
      api = useLingoweave()
      return <p>Welcome</p>
    }

    const { unmount } = render(
      <LingoweaveProvider weaver={weaver}>
        <Probe />
      </LingoweaveProvider>,
    )

    expect(api?.ready).toBe(true)
    expect(api?.language).toBe('es')

    await act(async () => {
      await weaver.setLanguage('fr')
    })
    await waitFor(() => expect(api?.language).toBe('fr'))

    const destroySpy = vi.spyOn(weaver, 'destroy')
    unmount()
    expect(destroySpy).not.toHaveBeenCalled()
    await weaver.destroy()
  })

  it('starts an unstarted supplied weaver before reporting ready', async () => {
    document.documentElement.lang = 'en'
    const weaver = createWeaver({ to: 'es', from: 'en', providers: [fakeProvider()], cache: 'memory' })
    expect(weaver.ready).toBe(false)

    const states: boolean[] = []
    function Probe() {
      const ctx = useLingoweave()
      states.push(ctx.ready)
      return <p>Welcome</p>
    }

    const { unmount } = render(
      <LingoweaveProvider weaver={weaver}>
        <Probe />
      </LingoweaveProvider>,
    )

    expect(states[0]).toBe(false)
    await waitFor(() => {
      expect(states[states.length - 1]).toBe(true)
      expect(document.querySelector('p')?.textContent).toBe('*Welcome*')
    })

    const destroySpy = vi.spyOn(weaver, 'destroy')
    unmount()
    expect(destroySpy).not.toHaveBeenCalled()
    await weaver.destroy()
  })

  it('queues setLanguage calls made before ready and applies them once started', async () => {
    document.documentElement.lang = 'en'
    const tagged = custom(async (texts, _from, to) => texts.map((t) => `[${to}]${t}`))
    let api: ReturnType<typeof useLingoweave> | undefined
    function Probe() {
      api = useLingoweave()
      return <p>Welcome</p>
    }

    render(
      <LingoweaveProvider to="es" from="en" providers={[tagged]} cache="memory">
        <Probe />
      </LingoweaveProvider>,
    )

    expect(api?.ready).toBe(false)
    const pendingSwitch = api!.setLanguage('fr')

    await act(async () => {
      await pendingSwitch
    })

    await waitFor(() => {
      expect(api?.ready).toBe(true)
      expect(api?.language).toBe('fr')
      expect(document.querySelector('p')?.textContent).toBe('[fr]Welcome')
    })
  })

  it('keeps onProgress callback fresh across rerenders and exposes translate()', async () => {
    document.documentElement.lang = 'en'
    const provider = fakeProvider()
    const first = vi.fn()
    const second = vi.fn()
    let api: ReturnType<typeof useLingoweave> | undefined
    function Probe() {
      api = useLingoweave()
      return <p>Welcome</p>
    }

    const { rerender } = render(
      <LingoweaveProvider to="es" from="en" providers={[provider]} cache="memory" onProgress={first}>
        <Probe />
      </LingoweaveProvider>,
    )
    await waitFor(() => expect(api?.ready).toBe(true))
    await waitFor(() => expect(document.querySelector('p')?.textContent).toBe('*Welcome*'))
    await act(async () => {
      await api!.weaver!.whenIdle()
    })
    first.mockClear()

    rerender(
      <LingoweaveProvider to="es" from="en" providers={[provider]} cache="memory" onProgress={second}>
        <Probe />
      </LingoweaveProvider>,
    )

    await act(async () => {
      await api!.setLanguage('fr')
      await api!.weaver!.whenIdle()
    })

    expect(second).toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()

    const translated = await api!.translate('Hello')
    expect(translated).toBe('*Hello*')
  })
})

describe('useLingoweave outside a provider', () => {
  it('throws a clear error', () => {
    function Bad() {
      useLingoweave()
      return null
    }
    // swallow React's error logging for this expected throw
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Bad />)).toThrow(/inside a <LingoweaveProvider>/)
    spy.mockRestore()
  })
})

describe('LanguageSwitcher', () => {
  it('renders native autonyms for bare codes while preserving custom labels', async () => {
    document.documentElement.lang = 'en'
    const { container } = render(
      <LingoweaveProvider to="es" from="en" providers={[fakeProvider()]} cache="memory">
        <LanguageSwitcher languages={['en', { code: 'es', label: 'Spanish' }, 'ja', 'nl', 'pt-BR']} />
      </LingoweaveProvider>,
    )
    await waitFor(() => {
      const options = [...container.querySelectorAll('option')].map((o) => o.textContent)
      expect(options).toHaveLength(5)
      expect(options[0]).toBe('English')
      expect(options[1]).toBe('Spanish')
      expect(options[2]).toBe('日本語')
      expect(options[3]).toBe('Nederlands')
      expect(options[4]).toMatch(/^Português/)
    })
  })
})
