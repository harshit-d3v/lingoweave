/**
 * Right-to-left language handling.
 *
 * Translating the words but leaving `dir="ltr"` produces a page that is
 * technically correct and unreadable: punctuation lands on the wrong side,
 * mixed Latin and Arabic runs reorder wrongly, and every margin sits on the
 * wrong edge. Nobody else does this automatically, and it is one line of DOM.
 */

const RTL_LANG = /^(ar|arc|ckb|dv|fa|ha|he|iw|ji|khw|ks|ku|ps|sd|ug|ur|yi)$/
const RTL_SCRIPT = /^(arab|hebr|syrc|thaa|nkoo|adlm)$/
const LTR_SCRIPT = /^(latn|cyrl|grek)$/

/** Whether a BCP-47 tag is written right-to-left. */
export function isRtl(language: string): boolean {
  const parts = language.toLowerCase().split(/[-_]/)
  const primary = parts[0]
  if (!primary) return false

  for (let i = 1; i < parts.length; i++) {
    const subtag = parts[i]!
    // Stop at BCP-47 singleton extensions (-u-, -t-, -x-).
    if (subtag.length === 1) break
    if (subtag.length === 4) {
      if (RTL_SCRIPT.test(subtag)) return true
      if (LTR_SCRIPT.test(subtag)) return false
    }
  }

  return RTL_LANG.test(primary)
}

/** `'rtl'` or `'ltr'` for a language tag. */
export function directionFor(language: string): 'rtl' | 'ltr' {
  return isRtl(language) ? 'rtl' : 'ltr'
}
