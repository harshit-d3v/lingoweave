import type { GlossaryValue, LanguageCode } from '../types.js'
import { collectIndices } from './segmenter.js'

export interface MaskedGlossary {
  text: string
  tokens: Map<number, string>
}

const NON_CJK = '(?![\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}])[\\p{L}\\p{N}_]'
const NON_CJK_CHAR = new RegExp(`^${NON_CJK}$`, 'u')
const LEFT_B = `(?<!${NON_CJK})`
const RIGHT_B = `(?!${NON_CJK})`

const TAG_SPLIT = /(<\/?\d+(?:\s*\/)?>)/g
const UNMASK_PATTERN = /(?:<\s*(\d+)\s*(?:\/\s*)?>)(?:\s*<\s*\/\s*\1\s*>)?/g

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key)

function resolveValue(value: GlossaryValue | undefined, target: LanguageCode): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return undefined

  const t = target.toLowerCase()
  const base = t.split(/[-_]/)[0]
  let fallback: string | undefined

  for (const lang of Object.keys(value)) {
    const resolved = value[lang]
    if (typeof resolved !== 'string') continue
    const lower = lang.toLowerCase()
    if (lower === t) return resolved
    if (base && lower === base && fallback === undefined) fallback = resolved
  }

  return fallback
}

/**
 * Resolve an exact whole-string glossary hit, guarded against prototype keys
 * (`toString`, `constructor`, etc.). Supports both plain strings and per-language
 * maps (exact target match or base-language fallback).
 */
export function resolveGlossaryExact(
  glossary: Record<string, GlossaryValue> | undefined,
  source: string,
  target: LanguageCode,
): string | undefined {
  return glossary && hasOwn(glossary, source) ? resolveValue(glossary[source], target) : undefined
}

/**
 * Replace glossary terms inside `text` with synthetic numeric void tags `<k/>`
 * allocated strictly above any existing `<N>` block placeholder index.
 *
 * Returns `null` when no glossary entry matches `text`.
 */
export function maskGlossary(
  text: string,
  glossary: Record<string, GlossaryValue> | undefined,
  target: LanguageCode,
): MaskedGlossary | null {
  if (!glossary || !text) return null

  const active = new Map<string, string>()
  for (const key of Object.keys(glossary)) {
    if (!key) continue
    const replacement = resolveValue(glossary[key], target)
    if (replacement !== undefined) active.set(key, replacement)
  }
  if (!active.size) return null

  const keys = [...active.keys()].sort((a, b) => b.length - a.length)
  const matcher = new RegExp(
    keys
      .map((key) => {
        const chars = [...key]
        return (
          (NON_CJK_CHAR.test(chars[0]!) ? LEFT_B : '') +
          key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
          (NON_CJK_CHAR.test(chars[chars.length - 1]!) ? RIGHT_B : '')
        )
      })
      .join('|'),
    'gu',
  )

  let nextToken = Math.max(-1, ...collectIndices(text)) + 1
  const tokens = new Map<number, string>()

  // Split around existing <N> / </N> / <N/> placeholders so tags are never mutated.
  const parts = text.split(TAG_SPLIT)
  for (let i = 0; i < parts.length; i += 2) {
    const part = parts[i]!
    if (!part) continue
    parts[i] = part.replace(matcher, (matched) => {
      const id = nextToken++
      tokens.set(id, active.get(matched)!)
      return `<${id}/>`
    })
  }

  return tokens.size ? { text: parts.join(''), tokens } : null
}

/**
 * Restore synthetic `<k/>` glossary placeholders (tolerating spaces, dropped
 * slashes `<k>`, or empty paired `<k></k>` emitted by machine translators).
 */
export function unmaskGlossary(
  translated: string,
  tokens: ReadonlyMap<number, string>,
): string {
  if (!tokens.size) return translated
  return translated.replace(UNMASK_PATTERN, (match, digits: string) => {
    const value = tokens.get(Number(digits))
    return value !== undefined ? value : match
  })
}
