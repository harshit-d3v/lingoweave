# lingoweave

[![npm](https://img.shields.io/npm/v/lingoweave.svg)](https://www.npmjs.com/package/lingoweave)
[![bundle](https://img.shields.io/badge/core-11.8%20kB%20brotli-blue.svg)](https://www.npmjs.com/package/lingoweave)
[![types](https://img.shields.io/badge/types-included-blue.svg)](https://www.npmjs.com/package/lingoweave)
[![deps](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/lingoweave)
[![license](https://img.shields.io/npm/l/lingoweave.svg)](https://www.npmjs.com/package/lingoweave)

**Drop-in automatic translation for your whole website.** One line, and every string on the page is translated, including the ones every other library misses.

```bash
npm install lingoweave
```

```js
import { weave } from 'lingoweave'

await weave({ to: 'es' })
```

That's it. No account, no API key to get started, no JSON dictionaries to maintain, no wrapping your text in `<T>` components. Zero dependencies, 11.8 kB brotli.

**Live demo:** [harshit-d3v.github.io/lingoweave](https://harshit-d3v.github.io/lingoweave/), every hard case on one page with a language switcher.

---

## What it actually translates

Not just text nodes. The long tail is where "translate my site" normally falls apart:

| | |
|---|---|
| Text | every text node, at any depth |
| **Closed dropdowns** | `display: none` content is translated *before* it's opened |
| **Submenus** | including nested, including injected on click |
| Modals & toasts | unopened dialogs, portals, notifications |
| Form labels | `placeholder`, `aria-label`, `aria-description`, `label` |
| Images | `alt`, `title` |
| Selects | `<option>`, `<optgroup label>` |
| Buttons | `value` on submit/reset/button inputs |
| Browser tab | `<title>` |
| Social previews | `description`, `og:*`, `twitter:*` |
| SVG | `<text>`, `<tspan>`, `<title>`, `<desc>` |
| **Shadow DOM** | open shadow roots, nested, and **closed shadow roots** via `lingoweave/preload` |
| **Same-origin iframes** | zero-snippet translation with `iframes: true` |
| **Anything added later** | infinite scroll, route changes, async content |

And it deliberately leaves alone: `<code>`, `<pre>`, `<script>`, `<style>`, textarea contents, `contenteditable`, user-typed input values, machine-facing meta tags, `translate="no"`, `.notranslate`, and `[data-lw-ignore]`. Inline `<code>`, `<kbd>`, and `<span translate="no">` elements inside a sentence are kept opaque without splitting the surrounding sentence.

## Why this exists

Google closed its free Website Translator widget to commercial sites in 2019 and officially ended support on **October 1, 2026**. Paid drop-in SaaS widgets charge monthly per-word/pageview fees, gate exports behind enterprise tiers, and still share four core problems.

### 1. They crash React

Google Translate and every wrapper-based translator replace a text node with a `<font>` element. React still holds a reference to the original node, so its next `parent.removeChild(node)` throws `Failed to execute 'removeChild' on 'Node'`. That's [facebook/react#11538](https://github.com/facebook/react/issues/11538), open since 2017.

lingoweave never replaces, wraps, or moves a node. It assigns to `nodeValue` and calls `setAttribute`, and nothing else. Node identity survives, so every framework's stored references stay valid.

### 2. They lose to re-renders

When a framework re-renders a translated node it writes the original string straight back. Naive translators either give up (text reverts permanently) or re-translate over the network (flicker, and another charge).

lingoweave records both the source and exactly what it wrote, so it tells three cases apart:

- **its own write echoing back** → ignore it. This is what stops the translate-observe-translate loop
- **a re-render** → re-apply from cache in the same task: no network, no flicker, no second charge
- **genuinely new text** → translate it

### 3. They can't see into Shadow DOM

`TreeWalker` doesn't cross shadow boundaries, [Firefox's own translator has this open](https://bugzilla.mozilla.org/show_bug.cgi?id=1841656), and Google Translate fails too. Every Lit / Ionic / web-component UI goes untranslated.

lingoweave walks each open shadow root as its own tree, with its own observer — and with `lingoweave/preload` loaded before custom elements register, it translates **closed shadow roots** too.

### 4. They translate fragments, not sentences

`<p>Only <b>signed-in</b> users can post</p>` is three text nodes. Send three requests and you get three fragments translated with no knowledge of each other, gender, case and word order each decided blindly. In inflected languages the result is wrong, not merely clumsy.

lingoweave sends one string and puts the reply back:

```
sent:      Only <0>signed-in</0> users can post
ja reply:  <0>ログイン済み</0>のユーザーのみ投稿できます
rendered:  <b>ログイン済み</b>のユーザーのみ投稿できます
```

Note the bold moved to the front, Japanese word order differs, and it still reads correctly, because each node is pinned to a *position in the sentence*, not just to an inline container. Inline `<code>`, `<kbd>`, and `<span translate="no">` stay untouched as opaque `<0/>` placeholders inside the same sentence. If a provider mangles the placeholders, it falls back to per-node rather than corrupting your markup.

## Providers

Zero config uses **Chrome's built-in on-device translator** (Chrome 138+): free, private, works offline, costs nothing at any volume. On other browsers a keyless endpoint covers **localhost only**, so your first run works immediately.

In production with no provider configured it warns once and leaves the page in its source language, rather than quietly depending on an endpoint that will rate-limit you in front of real users.

To be clear about that keyless endpoint: it is Google's undocumented web translation endpoint, it only runs on localhost, and it can stop working any day. It exists so the first `weave()` shows something. Do not build on it.

```js
import { weave } from 'lingoweave'
import { chromeBuiltIn, proxy } from 'lingoweave/providers'

await weave({
  to: 'auto',                  // from navigator.languages
  providers: [
    chromeBuiltIn(),           // free, on-device, offline
    proxy('/api/translate'),   // your server; your key stays secret
  ],
})
```

| Provider | Notes |
|---|---|
| `chromeBuiltIn()` | Free, on-device, offline, private. Desktop Chromium only |
| `proxy(url)` | Your own route. **The right production default** |
| `microsoft({ key })` | Cheapest managed API, 2M chars/month free, permanently |
| `deepl({ key })` | Best quality for European languages |
| `google({ key })` | Widest language coverage |
| `libretranslate({ url })` | Self-hosted; nothing leaves your infrastructure |
| `llm({ key, instructions })` | Any OpenAI-compatible endpoint, for tone and brand voice |
| `custom(fn)` | Anything else |
| `chain([...])` | Compose with fallback |

> ### A key in client-side code is public
>
> Anything you pass as `key` ships to every visitor and is readable in DevTools. There is no way around that, it's client-side code.
>
> That's fine for a referrer-restricted key, or self-hosted LibreTranslate where there's nothing to steal. It is **not** fine for an unrestricted paid key. Use `proxy('/api/translate')` and keep the real key on your server. Every provider also accepts `endpoint` for this.
>
> Your proxy route receives `POST { texts, from, to }` and returns `{ translations: string[] }` in the same order.

## Cost control & UX

- **Deduplication**: a nav label in a desktop menu, a mobile menu and a footer is one billed string
- **Viewport-lazy mode (`lazy: true`)**: uses `IntersectionObserver` to translate above-the-fold content immediately and defer off-screen sections until visitors scroll near them (configurable via `{ rootMargin: '200px' }`)
- **Anti-FOUT cloaking (`cloak`)**: hide (`'hide'`) or blur (`'blur'`) the target root while cold-cache translations load, with a safety `cloakTimeout` (default `2500` ms) and zero delay on cache/dictionary hits
- **Persistent cache**: IndexedDB, loaded into memory up front so lookups are *synchronous*. A returning visitor's page is translated before first paint, with zero network requests; call `weaver.clearCache()` to reset it
- **Dictionaries**: commit translations to JSON and pay nothing, ever; load extra route dictionaries at runtime via `weaver.import(lang, dict)`
- **A cost meter**: characters sent, characters saved, cache hit rate, estimated USD

```js
const weaver = await weave({
  to: 'es',
  lazy: true,
  cloak: 'blur',
  cloakTimeout: 2000,
  dictionaries: { es: await import('./locales/es.json') },  // 0 API calls
})

weaver.import('es', await import('./locales/checkout.es.json'))
weaver.stats()
// { chars: 0, charsSaved: 4210, requests: 0, cacheHitRate: 1, estimatedCost: 0, ... }

weaver.export()   // runtime translations, ready to commit as a dictionary
```

## Human control over the machine

```js
await weave({
  to: 'es',
  overrides: { es: { 'Sign in': 'Iniciar sesión' } },       // beats the machine
  glossary: {
    'LingoWeave Cloud': 'LingoWeave Cloud',                 // kept verbatim inside sentences
    Dashboard: { es: 'Panel', de: 'Dashboard' },            // per-language term mapping
  },
  ignore: ['.chart-labels', '#code-sample'],
})
```

Glossary terms work **inline inside full sentences** as well as standalone nodes: matched terms are masked with opaque placeholders before hitting the provider and restored verbatim in the translated output. Standard `translate="no"` inline spans (`<span translate="no">Acme</span>`) are also preserved inside whole sentences.

## Closed Shadow DOM & same-origin iframes

Load `lingoweave/preload` before custom elements register to capture `mode: 'closed'` shadow roots passively in a `WeakMap` (0 B cost in core when unused):

```js
import 'lingoweave/preload' // run before customElements.define(...)
import { weave } from 'lingoweave'

await weave({ to: 'es', iframes: true })
```

For plain HTML `<script>` pages, load `preload.global.js` in `<head>`:

```html
<script src="https://unpkg.com/lingoweave/dist/preload.global.js"></script>
```

Setting `iframes: true` automatically translates and observes same-origin `<iframe>` documents (including `srcdoc` frames and iframe navigations) without adding any script inside the iframe. Cross-origin frames are safely skipped.

## Events, URL sync & programmatic translation

```js
const weaver = await weave({
  to: 'auto',
  urlParam: true, // reads & updates ?lang=es (or pass a custom param name)
  onLanguageChange: (language, previous) => {
    console.log(`${previous} -> ${language}`)
  },
})

const off = weaver.on('languagechange', ({ language, previous }) => {
  console.log('switched:', previous, '->', language)
})
weaver.on('idle', ({ stats }) => console.log('done', stats))
weaver.on('error', ({ error, provider }) => console.warn(provider, error))

// Translate non-DOM strings (alerts, canvas labels, toast notifications)
const greeting = await weaver.translate('Order confirmed')
const labels = await weaver.translate(['Revenue', 'Profit'])

off() // or weaver.off('languagechange', handler)
```

## Scripts and writing systems

Switching to Arabic, Hebrew, Persian or Urdu (or script subtags like `pa-Arab` / `az-Arab`, while keeping `ku-Latn` / `ha-Latn` LTR) sets `dir="rtl"` and `<html lang>` automatically. Translating the words but leaving the layout LTR gives you correct text that's unreadable.

CJK is a first-class case, not an afterthought. Japanese and Chinese have no spaces between words, so a sentence rebuilt from fragments must not invent any. Sentences end in `。`, which a regex looking for `.` never finds, `Intl.Segmenter` does. Full-width digits and CJK punctuation (`。` `、` `・` `￥1,200`) are skipped as non-prose, while a lone kanji like `円` is not.

## Language switcher

A dropdown that drives the weaver, shipped as a custom element. It is in the `<script>` build already; npm users import it once. Any BCP-47 language tag renders its native autonym via `Intl.DisplayNames` (e.g. `pt-BR` → `Português (Brasil)`, `nl` → `Nederlands`, `ja` → `日本語`).

```html
<lingo-switcher languages="en,es,ja,pt-BR"></lingo-switcher>
```

```js
import { weave } from 'lingoweave'
import 'lingoweave/switcher'

const switcher = document.querySelector('lingo-switcher')
switcher.weaver = await weave({ to: 'auto' })
```

Picking a language fires a cancelable `lingo-change` event with `detail.language`, then calls `weaver.setLanguage()`. Calling `preventDefault()` cancels the switch and reverts the dropdown. The switcher also subscribes to `weaver.on('languagechange')`, so external calls to `weaver.setLanguage()` or `?lang=` URL sync keep the dropdown up to date automatically.

## React

`lingoweave/react` owns the weaver's lifecycle for you: it starts on mount, follows the `to` prop, syncs with `languagechange` events, and destroys on unmount. Because lingoweave assigns to `nodeValue` and never replaces a node, it does not trip React's `removeChild` error the way `<font>`-based translators do.

```tsx
import { LingoweaveProvider, LanguageSwitcher, useLingoweave } from 'lingoweave/react'

function App() {
  return (
    <LingoweaveProvider to="es">
      <Page />
      <LanguageSwitcher languages={['en', 'es', 'ja', 'pt-BR']} />
    </LingoweaveProvider>
  )
}

function NotifyButton() {
  const { translate } = useLingoweave()
  return (
    <button onClick={async () => alert(await translate('Saved!'))}>
      Save
    </button>
  )
}
```

`useLingoweave()` returns `{ language, setLanguage, translate, sourceLanguage, stats, ready, weaver }`, and throws if used outside the provider. `useWeaver()` gives you the raw instance for advanced use, or `null` before it starts. `<LanguageSwitcher>` renders native autonyms via `Intl.DisplayNames` for bare codes while preserving custom `{ code, label }` entries verbatim. Pass `weaver={myWeaver}` (no `to` required) to hand the provider your own instance (it starts an unstarted instance and never destroys a supplied one). It is SSR-safe: translation runs in an effect, never during render. `react` is an optional peer dependency.

## How it compares

| | Model & cost | React safe (node identity) | Shadow DOM | Viewport lazy | Anti-FOUT cloak | Inline glossary | Same-origin iframes | Events, `?lang=`, `translate()` | Free on-device provider |
|---|---|---|---|---|---|---|---|---|---|
| Google Website Translator | Discontinued Oct 2026 | no (`#11538`) | no | no | no | no | no | no | no |
| Weglot / ConveyThis / Bablic | Paid SaaS ($12–$769/mo) | partial / no | partial (open) / no | no | partial | yes (paid) | snippet + double-bill | partial | no |
| LocalizeJS | Enterprise SaaS ($25k+/yr) | opt-in workaround | open only | no | events | yes | snippet required | yes | no |
| translate.js | MIT OSS (author backend) | no (replaces nodes) | no | no | no | yes | script injection | partial | no |
| **lingoweave** | **MIT OSS, 0 deps (11.8 kB)** | **yes (in-place)** | **open + closed (`preload`)** | **yes (`lazy`)** | **yes (`cloak`)** | **yes (inline)** | **yes (`iframes: true`)** | **yes** | **Chrome on-device** |

## API

```js
const weaver = await weave({ to: 'es' })

await weaver.setLanguage('ar')             // reuses everything already cached
await weaver.translate('Hello world')      // programmatic non-DOM translation
weaver.on('languagechange', handler)       // returns unsubscribe fn
weaver.off('languagechange', handler)
weaver.import('es', { Save: 'Guardar' })   // add runtime dictionary entries
await weaver.clearCache()                  // clear memory + IndexedDB cache
weaver.stats()                             // cost and coverage
weaver.export()                            // runtime translations as a dictionary
await weaver.whenIdle()                    // resolves once the page has settled
weaver.retranslate(element)                // force a re-scan
weaver.pause(); weaver.resume()
await weaver.destroy()                     // puts every original string back
```

`createWeaver(options)` builds an instance without starting it, for when you need the reference first (`weaver.ready` reports whether startup has completed).

<details>
<summary><b>All options</b></summary>

| Option | Default | |
|---|---|---|
| `to` | *required* | target language, or `'auto'` for `navigator.languages` |
| `from` | `'auto'` | source; auto reads `<html lang>`, then detects on-device |
| `providers` | `'auto'` | provider array, or the default chain |
| `root` | `documentElement` | subtree to translate |
| `cache` | `'indexeddb'` | `'memory'`, `'indexeddb'` or `false` |
| `dictionaries` | none | pre-translated strings, per language |
| `shadowDom` | `true` | walk into open shadow roots (and closed roots with `lingoweave/preload`) |
| `iframes` | `false` | translate and observe same-origin `<iframe>` documents |
| `lazy` | `false` | `true` or `{ rootMargin }` for viewport-priority `IntersectionObserver` translation |
| `cloak` | `'none'` | `'none'`, `'blur'`, or `'hide'` anti-FOUT cloaking during initial load |
| `cloakTimeout` | `2500` | safety ceiling in ms before uncloaking automatically |
| `urlParam` | `false` | `true` (`?lang=`) or custom query parameter name synced via `history.replaceState` |
| `attributes` | none | extra attributes, **added to** the defaults |
| `ignore` | none | CSS selectors to skip |
| `glossary` | none | terms preserved or mapped per language (`string \| Record<lang, string>`) inline inside sentences |
| `overrides` | none | hand-written translations that win |
| `rtl` | `true` | flip `dir` and `lang` for RTL languages / script subtags |
| `persistChoice` | `true` | remember the visitor's language |
| `onLanguageChange` | none | `(language, previous)` callback |
| `onProgress` | none | coalesced progress callback |
| `onError` | none | `(error, { provider, texts })` |
| `debug` | `true` | log warnings to the console (set `false` to silence) |

**`onProgress` and the DOM.** If your handler writes into the translated page, that write is new content, which fires progress again. lingoweave rate-limits this rather than hanging, but mark such elements `translate="no"` or keep them outside `root`.

</details>

## Plain HTML, no build step

Works on any site, including the ones the discontinued Google widget left with nothing.

```html
<script src="https://unpkg.com/lingoweave@0.3.0/dist/lingoweave.global.js"
        integrity="sha384-huw65kP6knFeZdAqWtW4ASI07EiA7q0F7DhqxyWG9N967QqjRPSXabQlKduWyFW6"
        crossorigin="anonymous"></script>
<script>lingoweave.weave({ to: 'es' })</script>
```

Copy that as-is, the hash is real and verified against what unpkg serves.

The `integrity` attribute is what makes this safe to paste into a production page. Without it the browser runs whatever the CDN hands over; with it, a substituted file is refused and the page breaks loudly instead of leaking quietly. That also means the version must be pinned: `@latest` and SRI cannot coexist, because the file changes underneath the hash.

To verify it yourself, or after any version bump:

```bash
curl -s https://unpkg.com/lingoweave@0.3.0/dist/lingoweave.global.js \
  | openssl dgst -sha384 -binary | openssl base64 -A
```

`npm install` users need none of this, npm already verifies the tarball hash from your lockfile.

Everything is exposed on `window.lingoweave`: `weave`, `createWeaver`, `providers`, `isRtl`, `LingoSwitcher`, and `<lingo-switcher>` is registered for you. For closed Shadow DOM on plain HTML pages, load `dist/preload.global.js` in `<head>` before custom elements register.

## Honest limitations

- **SEO**: this is client-side, so crawlers mostly index your source language. Server-rendered translated HTML is the only real fix; `export()` is the building block for it
- **On-device is desktop Chromium only**: no Safari, no Firefox, no mobile. Configure a provider for production
- Cross-origin iframes and CSS `::before`/`::after` content cannot be translated directly by the browser sandbox (use `weaver.translate()` for `<canvas>` labels or `postMessage` + `weaver.on('languagechange')` across origins); closed shadow roots require `lingoweave/preload` before registration
- Machine translation is machine translation. Use `overrides` and `glossary` for the strings that matter

## Status

Core, `<lingo-switcher>`, `lingoweave/react`, and `lingoweave/preload`. **344 unit tests** across 14 happy-dom suites and a Playwright run in real Chromium against the [demo page](https://harshit-d3v.github.io/lingoweave/) on every push: closed dropdowns, nested submenus, unopened modals, open & closed Shadow DOM, same-origin iframes, inline glossary & `<code>` sentences, attributes, injected content, `?lang=` URL sync, `ar` flipping to RTL, and `en` restoring the original text. Zero dependencies, 11.8 kB brotli (strictly under the 12 kB limit), typechecked with TypeScript 7.

## License

MIT
