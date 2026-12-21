import type { BlockUnit } from '../types.js'
import { isTranslateYes, type TranslationFilter } from './filter.js'
import {
  collapseWhitespace,
  isInlineTag,
  isTranslatableText,
  isVoidInlineTag,
} from './surface.js'

/** Longest source string handed to a provider before it gets split. */
export const MAX_SEGMENT_CHARS = 5000

/** Matches literal placeholder-like tokens in raw source text that would collide with tags. */
const PLACEHOLDER_LIKE = /<\s*\/?\s*\d+\s*\/?\s*>/
const TAG_RE = /<(\/)?(\d+)(?:\s*(\/))?>/g

/**
 * Merges a block's inline children into one translatable sentence so the
 * provider sees whole grammar rather than fragments, while preserving DOM node
 * identity when redistributing the reply back to the original text nodes.
 */
export function serializeBlock(
  element: Element,
  filter: TranslationFilter,
): BlockUnit | null {
  const nodes: Text[] = []
  const paths: string[] = []
  const slots: number[] = []
  const sources: string[] = []
  const raws: string[] = []
  const path: number[] = []
  let source = ''
  let nextIndex = 0

  const visit = (parent: Node): boolean => {
    // Per-level placeholder count; slotState tracks 0=empty, 1=accepted, 2=non-ws unaccepted.
    let placeholdersBefore = 0
    let slotState = 0

    for (const node of parent.childNodes) {
      if (node.nodeType === 3) {
        const text = node as Text
        const raw = text.nodeValue ?? ''
        if (PLACEHOLDER_LIKE.test(raw)) return false
        source += collapseWhitespace(raw)
        if (filter.acceptsText(text)) {
          if (slotState === 2) return false
          slotState = 1
          nodes.push(text)
          paths.push(path.join('.'))
          slots.push(placeholdersBefore)
          sources.push(raw.trim())
          raws.push(raw)
        } else if (raw.trim()) {
          if (slotState === 1) return false
          slotState = 2
        }
        continue
      }

      if (node.nodeType !== 1) continue
      const child = node as Element
      if (!isInlineTag(child)) return false

      const skipChild = filter.skipsChildren(child)
      const skipped = skipChild || filter.skipsSubtree(child)
      if (
        skipped &&
        !skipChild &&
        !filter.skipsHard(child) &&
        [...child.querySelectorAll('[translate]')].some(isTranslateYes)
      ) {
        return false
      }

      const index = nextIndex++
      if (skipped || isVoidInlineTag(child) || !child.childNodes.length) {
        source += `<${index}/>`
      } else {
        source += `<${index}>`
        path.push(index)
        if (!visit(child)) return false
        path.pop()
        source += `</${index}>`
      }
      placeholdersBefore++
      slotState = 0
    }
    return true
  }

  if (!visit(element) || nodes.length < 2) return null

  const trimmed = source.trim()
  return trimmed
    ? { kind: 'block', element, nodes, paths, slots, sources, raws, source: trimmed }
    : null
}

interface ParsedChunk {
  path: string
  slot: number
  text: string
}

interface ParsedSegment {
  chunks: ParsedChunk[]
  /** Canonical pre-order tree signature (`parentPath:index,...`) for structure equality. */
  sig: string
  voids: Set<number>
  opened: Set<number>
}

function parseSegmentDetailed(
  translated: string,
  expectedIndices?: ReadonlySet<number>,
): ParsedSegment | null {
  const chunks: ParsedChunk[] = []
  const stack: number[] = []
  const opened = new Set<number>()
  const voids = new Set<number>()
  const slots: number[] = [0]
  const lastIndex: number[] = [-1]
  let sig = ''
  let cursor = 0

  const pushText = (text: string): void => {
    if (text) chunks.push({ path: stack.join('.'), slot: slots[stack.length] ?? 0, text })
  }

  for (const match of translated.matchAll(TAG_RE)) {
    const [tag, closing, digits, selfClosing] = match
    const index = Number(digits)
    if ((closing && selfClosing) || (expectedIndices && !expectedIndices.has(index))) return null

    pushText(translated.slice(cursor, match.index))
    cursor = match.index + tag.length

    if (closing) {
      if (stack.pop() !== index) return null
      continue
    }

    const depth = stack.length
    if (opened.has(index) || index <= (lastIndex[depth] ?? -1)) return null
    opened.add(index)
    lastIndex[depth] = index
    sig += `${stack.join('.')}:${index},`
    slots[depth] = (slots[depth] ?? 0) + 1

    if (selfClosing) {
      voids.add(index)
    } else {
      stack.push(index)
      slots[depth + 1] = 0
      lastIndex[depth + 1] = -1
    }
  }

  pushText(translated.slice(cursor))
  if (stack.length > 0 || (expectedIndices && opened.size !== expectedIndices.size)) return null

  return { chunks, sig, voids, opened }
}

/**
 * Take a translated segment apart, returning `null` on structural errors,
 * unknown/missing/duplicate indices, or reordered sibling placeholders.
 */
export function parseSegment(
  translated: string,
  expectedIndices: ReadonlySet<number>,
): ParsedChunk[] | null {
  return parseSegmentDetailed(translated, expectedIndices)?.chunks ?? null
}

/**
 * Map a translated segment back to its original text nodes, or return `null`
 * to fall back to per-node translation.
 */
export function redistribute(
  unit: BlockUnit,
  translated: string,
): Map<Text, string> | null {
  const original = parseSegmentDetailed(unit.source)
  const parsed = original && parseSegmentDetailed(translated, original.opened)
  if (!original || !parsed || original.sig !== parsed.sig) return null

  const originalKeys = unit.nodes.map((_, i) => `${unit.paths[i]}#${unit.slots[i]}`)
  const originalKeySet = new Set(originalKeys)
  const sourceKeySet = new Set(original.chunks.map((c) => `${c.path}#${c.slot}`))

  const byKey = new Map<string, string[]>()
  for (const chunk of parsed.chunks) {
    if (chunk.path && original.voids.has(Number(chunk.path.split('.').pop()))) {
      if (chunk.text.trim()) return null
      continue
    }
    const key = `${chunk.path}#${chunk.slot}`
    const bucket = byKey.get(key)
    if (bucket) bucket.push(chunk.text)
    else byKey.set(key, [chunk.text])
  }

  for (const [key, texts] of byKey) {
    if (originalKeySet.has(key)) continue
    const joined = texts.join('')
    if (joined.trim() && (!sourceKeySet.has(key) || isTranslatableText(joined))) return null
  }

  const result = new Map<Text, string>()
  for (const key of originalKeySet) {
    const nodes = unit.nodes.filter((_, i) => originalKeys[i] === key)
    const texts = byKey.get(key) ?? []
    const exact = texts.length === nodes.length
    nodes.forEach((node, i) => result.set(node, exact ? (texts[i] as string) : i === 0 ? texts.join('') : ''))
  }

  return result
}

/** Placeholder indices present in a serialized source string. */
export function collectIndices(source: string): Set<number> {
  const indices = new Set<number>()
  for (const match of source.matchAll(TAG_RE)) {
    indices.add(Number(match[2]))
  }
  return indices
}

/**
 * Split an over-long segment at sentence boundaries via `Intl.Segmenter`,
 * falling back to surrogate-pair-safe length chunking.
 */
export function splitLongSource(
  source: string,
  locale: string,
  limit = MAX_SEGMENT_CHARS,
): string[] {
  if (source.length <= limit) return [source]

  let sentences: string[]
  try {
    sentences = [...new Intl.Segmenter(locale, { granularity: 'sentence' }).segment(source)].map(
      (s) => s.segment,
    )
  } catch {
    return chunkByLength(source, limit)
  }

  const parts: string[] = []
  let current = ''
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > limit) {
      parts.push(current)
      current = ''
    }
    current += sentence
  }
  if (current) parts.push(current)

  return parts.flatMap((part) => (part.length > limit ? chunkByLength(part, limit) : part))
}

function chunkByLength(source: string, limit: number): string[] {
  const step = Math.max(1, limit)
  const parts: string[] = []
  for (let i = 0; i < source.length; ) {
    let end = Math.min(i + step, source.length)
    // Avoid splitting a UTF-16 surrogate pair (e.g. emoji) across chunk bounds.
    if (
      end < source.length &&
      (source.charCodeAt(end - 1) & 0xfc00) === 0xd800 &&
      (source.charCodeAt(end) & 0xfc00) === 0xdc00
    ) {
      end = end - 1 > i ? end - 1 : end + 1
    }
    parts.push(source.slice(i, end))
    i = end
  }
  return parts
}
