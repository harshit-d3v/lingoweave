# Changelog

## 0.4.0

### Added
- **Closed Shadow DOM support** via `lingoweave/preload` (and `dist/preload.global.js` for `<script>` pages), capturing `mode: 'closed'` shadow roots passively in a `WeakMap` with 0 B cost in core.
- **Event bus & URL sync**: `weaver.on()` / `weaver.off()` (`languagechange`, `idle`, `error`), `onLanguageChange`, and `urlParam` (`true` for `?lang=`, or a custom parameter name) synced via `history.replaceState`.
- **True inline glossary & opaque inline tags**: glossary entries (plain strings or per-language maps) now mask/unmask whole-word terms inside full sentences, and inline `<code>` / `<kbd>` / `translate="no"` elements stay opaque inside block sentences instead of fragmenting them.
- **Anti-FOUT cloaking**: `cloak: 'none' | 'blur' | 'hide'` and `cloakTimeout` (default `2500` ms), skipping cloak automatically on synchronous cache/dictionary hits.
- **Viewport-lazy translation**: `lazy: true | { rootMargin }` using `IntersectionObserver` to translate visible content immediately and defer off-screen units.
- **Same-origin iframe translation**: `iframes: true` automatically translates, observes, and syncs `lang`/`dir` on same-origin `<iframe>` documents without embedding snippets.
- **Programmatic & runtime APIs**: `weaver.translate(text | texts)`, `weaver.import(language, dictionary)`, `weaver.clearCache()`, and `weaver.ready`.
- **Native language labels**: `<lingo-switcher>` and React `<LanguageSwitcher>` render native autonyms for any BCP-47 tag via `Intl.DisplayNames` and auto-sync with `languagechange` events.
- **React context helper**: `useLingoweave().translate(text)` and optional `to` prop when `weaver` is supplied.

### Fixed
- **Core DOM & engine**: fixed dynamically appended opted-out elements and block segmentation, double-translation on `retranslate()`/`resume()`/moved nodes, `redistribute()` on whitespace/non-letter slots, out-of-order sibling placeholder rejection, bilingual `to: 'auto'` selection, BCP-47 script/region preservation (including bare `zh` vs `zh-TW`/`zh-Hant`), prototype-safe dictionary/glossary/switcher lookups, `splitLongSource()` wiring, `stats()` accuracy, `start()`/`setLanguage()` lifecycle races (including `start()` after `setLanguage()`), `cache: false` enforcement, `observer` memory/leak fixes & re-attached ShadowRoot observation, shadow-crossing `retranslate()` lazy cleanup, and HTML5 `translate="yes"` / RTL script subtag handling.
- **Providers**: fixed relative proxy `endpoint` handling in `microsoft()`/`freeDev()`, `chromeBuiltIn()` user-activation/detector availability & `destroy()` cleanup, `google()` entity decoding & query-param key appending, `deepl()` target normalization & formality options, `libretranslate()` trailing slashes, `llm()` JSON extraction & reasoning-model temperature, and `chain()` single-provider circuit breaker & callback args.
- **Switcher, React & packaging**: made `lingoweave/switcher` SSR-safe; fixed empty/regional `<html lang>` fallback and cancelled `lingo-change` revert; fixed unstarted supplied weaver startup, pre-ready `setLanguage()` queueing, and stale/unnecessary callback forwarding in `LingoweaveProvider`; enabled chunk splitting in `tsup.config.ts` to eliminate core duplication in `dist/react` and pre-cleaned `dist` in `package.json` `build` to prevent parallel clean races; hardened `scripts/serve-demo.mjs` against path traversal; fixed demo rapid-click race, stats reset on source restore, `Translator.availability` badge, and MyMemory response validation; corrected `debug` default documentation in README.

## 0.3.0

- React adapter at `lingoweave/react`: `<LingoweaveProvider>`, `useLingoweave()`, `useWeaver()`, and a `<LanguageSwitcher>`. Owns the weaver lifecycle, follows the `to` prop, SSR-safe. `react` is an optional peer dependency.

## 0.2.0

- `<lingo-switcher>` custom element, also exported as `lingoweave/switcher`. Picks a language, fires `lingo-change`, calls `setLanguage()`.
- Demo page at https://harshit-d3v.github.io/lingoweave/ with an offline `?provider=fake` mode.
- Playwright test in real Chromium runs in CI next to the unit suite.
- `vercel.json` so the repo deploys on Vercel as-is.

## 0.1.2

- Docs and comments rewritten, npm description fixed.
- Repository, homepage and bugs fields in package.json.
- Dev dependencies updated (vitest 4, happy-dom 20, size-limit 14).
- CI workflow.

## 0.1.1

- First public release.
