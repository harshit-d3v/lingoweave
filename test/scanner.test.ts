import { beforeEach, describe, expect, it } from 'vitest'
import { TranslationFilter } from '../src/core/filter.js'
import { directionFor, isRtl } from '../src/core/rtl.js'
import { isSkippedContext, scan } from '../src/core/scanner.js'
import type { AttributeUnit, TextUnit } from '../src/types.js'

function mount(html: string): HTMLElement {
  document.body.innerHTML = html
  return document.body
}

function run(html: string, options?: Parameters<typeof scan>[2], ignore?: string[]) {
  const root = mount(html)
  const filter = new TranslationFilter(ignore ? { ignore } : {})
  return scan(root, filter, options)
}

function texts(html: string, ignore?: string[]): string[] {
  return run(html, {}, ignore)
    .units.filter((u): u is TextUnit => u.kind === 'text')
    .map((u) => u.source)
}

function attributes(html: string): Array<[string, string]> {
  return run(html)
    .units.filter((u): u is AttributeUnit => u.kind === 'attribute')
    .map((u) => [u.attribute, u.source])
}

describe('scan, text', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('finds text in document order', () => {
    expect(texts('<h1>First</h1><p>Second</p><span>Third</span>')).toEqual([
      'First',
      'Second',
      'Third',
    ])
  })

  it('finds deeply nested text', () => {
    expect(texts('<div><div><div><em>Deep</em></div></div></div>')).toEqual(['Deep'])
  })

  it('separates whitespace from content so indentation is not translated', () => {
    const [unit] = run('<p>\n      Read more\n    </p>').units as TextUnit[]
    expect(unit?.source).toBe('Read more')
    expect(unit?.prefix).toBe('\n      ')
    expect(unit?.suffix).toBe('\n    ')
  })

  it('skips whitespace-only nodes', () => {
    expect(texts('<p>  </p><p>\n\t</p><p>Real</p>')).toEqual(['Real'])
  })

  it('skips text with no letters, which is most of a page by node count', () => {
    expect(texts('<span>•</span><span>→</span><span>123</span><span>, </span><span>$</span><span>19:45</span><b>Yes</b>')).toEqual(
      ['Yes'],
    )
  })

  it('keeps text in non-latin scripts', () => {
    expect(texts('<p>مرحبا</p><p>你好</p><p>नमस्ते</p>')).toEqual(['مرحبا', '你好', 'नमस्ते'])
  })
})

describe('scan, content the visitor cannot see yet', () => {
  // The single most common complaint about every existing translator.
  it('translates a closed dropdown', () => {
    expect(
      texts(`
        <nav>
          <button>Products</button>
          <ul style="display:none">
            <li>Laptops</li>
            <li>Phones</li>
          </ul>
        </nav>`),
    ).toEqual(['Products', 'Laptops', 'Phones'])
  })

  it('translates a nested submenu', () => {
    expect(
      texts(`
        <ul hidden>
          <li>More
            <ul hidden><li>Even more</li></ul>
          </li>
        </ul>`),
    ).toEqual(['More', 'Even more'])
  })

  it('translates an unopened modal', () => {
    expect(texts('<div role="dialog" aria-hidden="true"><h2>Confirm</h2></div>')).toEqual([
      'Confirm',
    ])
  })

  it('translates select options and their groups', () => {
    const html = `
      <select>
        <optgroup label="Europe">
          <option>Spain</option>
          <option>France</option>
        </optgroup>
      </select>`
    expect(texts(html)).toEqual(['Spain', 'France'])
    expect(attributes(html)).toEqual([['label', 'Europe']])
  })
})

describe('scan, attributes', () => {
  it('finds the common label-bearing attributes', () => {
    expect(
      attributes(`
        <input placeholder="Search products">
        <img alt="A red bicycle" src="x">
        <button aria-label="Close dialog"></button>
        <abbr title="World Health Organization">WHO</abbr>`),
    ).toEqual([
      ['placeholder', 'Search products'],
      ['alt', 'A red bicycle'],
      ['aria-label', 'Close dialog'],
      ['title', 'World Health Organization'],
    ])
  })

  it('translates value only where it is a label, never user data', () => {
    expect(attributes('<input type="submit" value="Send message">')).toEqual([
      ['value', 'Send message'],
    ])
    expect(attributes('<input type="text" value="typed by the user">')).toEqual([])
    expect(attributes('<input type="email" value="me@example.com">')).toEqual([])
  })

  it('reads attributes on elements whose contents are skipped', () => {
    // The regression this guards: skipping textarea text must not also skip
    // its placeholder, which is one of the most visible strings on a form.
    expect(attributes('<textarea placeholder="Write a review">draft text</textarea>')).toEqual([
      ['placeholder', 'Write a review'],
    ])
    expect(texts('<textarea placeholder="Write a review">draft text</textarea>')).toEqual([])
  })

  it('ignores attributes that hold no prose', () => {
    expect(attributes('<img alt="" src="x"><button aria-label="   "></button>')).toEqual([])
    expect(attributes('<img alt="123" src="x">')).toEqual([])
  })

  it('reads attributes on the root element it was given', () => {
    const root = mount('<div></div>').firstElementChild as HTMLElement
    root.setAttribute('aria-label', 'Root label')
    const result = scan(root, new TranslationFilter())
    expect(result.units).toEqual([
      { kind: 'attribute', element: root, attribute: 'aria-label', source: 'Root label' },
    ])
  })
})

describe('scan, head and metadata', () => {
  it('picks up the tab title and social descriptions', () => {
    document.head.innerHTML = `
      <title>My shop</title>
      <meta name="description" content="The best shop">
      <meta property="og:title" content="My shop online">
      <meta name="viewport" content="width=device-width">
      <meta charset="utf-8">`

    const result = scan(document, new TranslationFilter())
    const sources = result.units.map((u) => u.source)

    expect(sources).toContain('My shop') // the browser tab title
    expect(sources).toContain('The best shop')
    expect(sources).toContain('My shop online')
    // Machine-facing metadata must be left alone or the page breaks.
    expect(sources).not.toContain('width=device-width')
    expect(sources).not.toContain('utf-8')
    document.head.innerHTML = ''
  })

  it('updates document.title when the title text node is written', () => {
    document.head.innerHTML = '<title>My shop</title>'
    const titleNode = document.querySelector('title')?.firstChild as Text
    titleNode.nodeValue = 'Mi tienda'
    // Confirms the tab title needs no special case, assigning to the text
    // node is enough, which keeps it on the same code path as everything else.
    expect(document.title).toBe('Mi tienda')
    document.head.innerHTML = ''
  })
})

describe('scan, exclusions', () => {
  it('never translates code, scripts or styles', () => {
    expect(
      texts(`
        <p>Prose</p>
        <script>const greeting = "Hello"</script>
        <style>.a { color: red }</style>
        <code>npm install</code>
        <pre>indented block</pre>
        <kbd>Ctrl</kbd>`),
    ).toEqual(['Prose'])
  })

  it('honours the standard translate="no" opt-out', () => {
    expect(texts('<p translate="no">Brand name</p><p>Translate me</p>')).toEqual([
      'Translate me',
    ])
  })

  it('honours the notranslate class convention', () => {
    expect(texts('<p class="notranslate">Brand name</p><p>Translate me</p>')).toEqual([
      'Translate me',
    ])
  })

  it('honours its own data attribute', () => {
    expect(texts('<p data-lw-ignore>Leave</p><p>Take</p>')).toEqual(['Take'])
  })

  it('leaves editable regions to the user', () => {
    expect(texts('<div contenteditable="true">My draft</div><p>Chrome</p>')).toEqual(['Chrome'])
    expect(texts('<div contenteditable="false">Not editable</div>')).toEqual(['Not editable'])
  })

  it('honours user-supplied ignore selectors', () => {
    expect(texts('<div class="skip"><p>Inside</p></div><p>Outside</p>', ['.skip'])).toEqual([
      'Outside',
    ])
  })

  it('skips attributes too when the author opted the element out', () => {
    const root = mount('<img translate="no" alt="Brand logo" src="x">')
    const result = scan(root, new TranslationFilter())
    expect(result.units).toEqual([])
  })

  it('survives an invalid ignore selector without dropping the scan', () => {
    const warnings: string[] = []
    const root = mount('<p>Still translated</p>')
    const filter = new TranslationFilter({
      ignore: ['['],
      onWarning: (m) => warnings.push(m),
    })
    const result = scan(root, filter)
    expect(result.units).toHaveLength(1)
    expect(warnings).toHaveLength(1)
  })

  it('leaves template contents inert until they are cloned in', () => {
    expect(texts('<template><p>Row</p></template><p>Live</p>')).toEqual(['Live'])
  })
})

describe('scan, shadow roots', () => {
  it('reports open shadow roots for the caller to handle', () => {
    const root = mount('<my-card></my-card>')
    const host = root.firstElementChild as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<p>Inside shadow</p>'

    const result = scan(root, new TranslationFilter())
    expect(result.shadowRoots).toEqual([shadow])
    // The host's own tree holds no text, so nothing is found in this pass.
    expect(result.units).toEqual([])
  })

  it('finds text when handed a shadow root directly', () => {
    const root = mount('<my-card></my-card>')
    const host = root.firstElementChild as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<p>Inside shadow</p>'

    const result = scan(shadow, new TranslationFilter())
    expect(result.units.map((u) => u.source)).toEqual(['Inside shadow'])
  })

  it('can be told to leave shadow roots alone', () => {
    const root = mount('<my-card></my-card>')
    const host = root.firstElementChild as HTMLElement
    host.attachShadow({ mode: 'open' }).innerHTML = '<p>Inside</p>'

    const result = scan(root, new TranslationFilter(), { shadowDom: false })
    expect(result.shadowRoots).toEqual([])
  })
})

describe('scan, root element handling (P0.1)', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('returns empty when an opted-out element is passed directly as root', () => {
    for (const html of [
      '<div translate="no" aria-label="Skip"><p>Secret</p></div>',
      '<div class="notranslate"><p>Secret</p></div>',
      '<div data-lw-ignore><p>Secret</p></div>',
      '<div contenteditable="true"><p>User draft</p></div>',
    ]) {
      const el = mount(html).firstElementChild as Element
      const result = scan(el, new TranslationFilter())
      expect(result).toEqual({ units: [], shadowRoots: [], iframes: [] })
    }
  })

  it('respects ignore selectors on the root element itself', () => {
    const el = mount('<div class="skip"><p>Ignored</p></div>').firstElementChild as Element
    const result = scan(el, new TranslationFilter({ ignore: ['.skip'] }))
    expect(result).toEqual({ units: [], shadowRoots: [], iframes: [] })
  })

  it('skips children but keeps attributes when a skip-content element is passed as root', () => {
    const textarea = mount('<textarea placeholder="Write here">User draft</textarea>')
      .firstElementChild as Element
    const taResult = scan(textarea, new TranslationFilter())
    expect(taResult.units).toEqual([
      { kind: 'attribute', element: textarea, attribute: 'placeholder', source: 'Write here' },
    ])

    const code = mount('<code>const greeting = "Hello"</code>').firstElementChild as Element
    expect(scan(code, new TranslationFilter()).units).toEqual([])
  })

  it('segments a block element passed directly as root', () => {
    const p = mount('<p>Only <b>bold</b> text</p>').firstElementChild as Element
    const result = scan(p, new TranslationFilter())
    expect(result.units).toHaveLength(1)
    expect(result.units[0]?.kind).toBe('block')
    expect(result.units[0]?.source).toBe('Only <0>bold</0> text')
  })
})

describe('scan, case-insensitive filters, translate="yes" and SSR', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('handles translate="NO" and contenteditable="FALSE" case-insensitively', () => {
    expect(texts('<p translate="NO">Skip</p><p>Keep</p>')).toEqual(['Keep'])
    expect(texts('<div contenteditable="FALSE">Keep</div>')).toEqual(['Keep'])
    expect(texts('<div contenteditable="TRUE">Skip</div>')).toEqual([])
  })

  it('does not skip when data-lw-ignore="false" (case-insensitive)', () => {
    expect(texts('<p data-lw-ignore="false">Keep</p>')).toEqual(['Keep'])
    expect(texts('<p data-lw-ignore="FALSE">Keep</p>')).toEqual(['Keep'])
    expect(texts('<p data-lw-ignore="true">Skip</p>')).toEqual([])
  })

  it('supports translate="yes" inside translate="no" without overriding hard opt-outs', () => {
    expect(
      texts('<div translate="no"><p>Brand</p><span translate="yes">Tagline</span></div>'),
    ).toEqual(['Tagline'])
    expect(
      texts('<div translate="no"><span translate="">Enabled</span></div>'),
    ).toEqual(['Enabled'])
    // Nested re-opt-out and re-opt-in
    expect(
      texts(
        '<div translate="no"><div translate="yes"><p>One</p><b translate="no">Two</b><i translate="yes">Three</i></div></div>',
      ),
    ).toEqual(['One', 'Three'])
    // Hard opt-outs cannot be bypassed by translate="yes"
    expect(
      texts('<div data-lw-ignore><span translate="yes">Blocked</span></div>'),
    ).toEqual([])
    expect(
      texts('<div class="notranslate"><span translate="yes">Blocked</span></div>'),
    ).toEqual([])
    expect(
      texts('<code><span translate="yes">Blocked</span></code>'),
    ).toEqual([])
  })

  it('handles translate="yes" inside translate="no" in isSkippedContext()', () => {
    const filter = new TranslationFilter()
    mount(`
      <div translate="no">
        <p id="no">No</p>
        <span translate="yes"><em id="yes">Yes</em></span>
      </div>
      <div data-lw-ignore><span translate="yes"><em id="hard">Hard</em></span></div>
    `)
    expect(isSkippedContext(document.getElementById('no')!, filter)).toBe(true)
    expect(isSkippedContext(document.getElementById('yes')!, filter)).toBe(false)
    expect(isSkippedContext(document.getElementById('yes')!.parentElement!, filter)).toBe(false)
    expect(isSkippedContext(document.getElementById('hard')!, filter)).toBe(true)
  })

  it('constructs TranslationFilter safely in SSR when document is undefined', () => {
    const originalDocument = globalThis.document
    try {
      Object.defineProperty(globalThis, 'document', {
        value: undefined,
        configurable: true,
        writable: true,
      })
      expect(() => new TranslationFilter({ ignore: ['.skip', '#ads'] })).not.toThrow()
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe('scan, surface updates and iframes', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('does not translate aria-keyshortcuts', () => {
    expect(
      attributes('<button aria-keyshortcuts="Control+Shift+S" aria-label="Save">Save</button>'),
    ).toEqual([['aria-label', 'Save']])
  })

  it('skips SVG metadata and treats SVG tspan as inline', () => {
    const html = '<svg><metadata>Author info</metadata><text>Total <tspan>sales</tspan> today</text></svg>'
    const result = run(html)
    const sources = result.units.map((u) => u.source)
    expect(sources).not.toContain('Author info')
    expect(result.units).toHaveLength(1)
    expect(result.units[0]?.kind).toBe('block')
    expect(result.units[0]?.source).toBe('Total <0>sales</0> today')
  })

  it('collects iframes only when iframes option is true and respects exclusions', () => {
    const html = `
      <iframe id="a" title="Payment form">Fallback text</iframe>
      <iframe id="b" translate="no" title="Ignored"></iframe>
    `
    const off = run(html)
    expect(off.iframes).toEqual([])
    expect(off.units.map((u) => u.source)).toEqual(['Payment form'])

    const on = run(html, { iframes: true })
    expect(on.iframes.map((f) => f.id)).toEqual(['a'])
    expect(on.units.map((u) => u.source)).toEqual(['Payment form'])

    // Direct iframe root
    const frame = document.getElementById('a') as HTMLIFrameElement
    const direct = scan(frame, new TranslationFilter(), { iframes: true })
    expect(direct.iframes).toEqual([frame])
    expect(direct.units.map((u) => u.source)).toEqual(['Payment form'])
  })
})

describe('rtl, BCP-47 scripts and legacy codes', () => {
  it('handles RTL and LTR script subtag overrides and legacy codes', () => {
    // RTL script subtags override LTR defaults
    expect(isRtl('pa-Arab')).toBe(true)
    expect(isRtl('pa-Arab-PK')).toBe(true)
    expect(isRtl('az-Arab')).toBe(true)
    expect(isRtl('ff-Adlm')).toBe(true)
    expect(isRtl('syr-Syrc')).toBe(true)
    expect(isRtl('dv-Thaa')).toBe(true)
    expect(isRtl('nqo-Nkoo')).toBe(true)
    expect(isRtl('en-Hebr')).toBe(true)

    // LTR script subtags override RTL defaults
    expect(isRtl('ku-Latn')).toBe(false)
    expect(isRtl('ku-Latn-TR')).toBe(false)
    expect(isRtl('ha-Latn')).toBe(false)
    expect(isRtl('ar-Latn')).toBe(false)
    expect(isRtl('ug-Cyrl')).toBe(false)
    expect(isRtl('ar-Grek')).toBe(false)

    // Bare RTL primary defaults remain intact
    expect(isRtl('ku')).toBe(true)
    expect(isRtl('ha')).toBe(true)
    expect(isRtl('ar-SA')).toBe(true)

    // Legacy ISO 639-1 codes
    expect(isRtl('iw')).toBe(true)
    expect(isRtl('iw-IL')).toBe(true)
    expect(isRtl('ji')).toBe(true)
    expect(directionFor('pa-Arab')).toBe('rtl')
    expect(directionFor('ku-Latn')).toBe('ltr')

    // Private-use subtags after singleton -x- are not mistaken for scripts
    expect(isRtl('en-x-arab')).toBe(false)
  })
})
