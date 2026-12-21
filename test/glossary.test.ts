import { describe, expect, it } from 'vitest'
import { maskGlossary, resolveGlossaryExact, unmaskGlossary } from '../src/core/glossary.js'
import type { GlossaryValue } from '../src/types.js'

describe('resolveGlossaryExact', () => {
  it('resolves plain string entries and guards against prototype keys', () => {
    const glossary: Record<string, GlossaryValue> = {
      LingoWeave: 'LingoWeave',
      Acme: 'Acme Corp',
    }

    expect(resolveGlossaryExact(glossary, 'LingoWeave', 'es')).toBe('LingoWeave')
    expect(resolveGlossaryExact(glossary, 'Acme', 'ja')).toBe('Acme Corp')
    expect(resolveGlossaryExact(glossary, 'Missing', 'es')).toBeUndefined()

    // Prototype-chain keys must never resolve to native Function values.
    expect(resolveGlossaryExact(glossary, 'toString', 'es')).toBeUndefined()
    expect(resolveGlossaryExact(glossary, 'constructor', 'es')).toBeUndefined()
    expect(resolveGlossaryExact(glossary, 'valueOf', 'es')).toBeUndefined()
    expect(resolveGlossaryExact(glossary, 'hasOwnProperty', 'es')).toBeUndefined()
    expect(resolveGlossaryExact(glossary, '__proto__', 'es')).toBeUndefined()
    expect(resolveGlossaryExact(undefined, 'LingoWeave', 'es')).toBeUndefined()
  })

  it('resolves per-language glossary maps with exact and base-language fallback', () => {
    const glossary: Record<string, GlossaryValue> = {
      Dashboard: {
        es: 'Panel',
        pt: 'Painel PT',
        'pt-BR': 'Painel BR',
      },
    }

    expect(resolveGlossaryExact(glossary, 'Dashboard', 'es')).toBe('Panel')
    expect(resolveGlossaryExact(glossary, 'Dashboard', 'es-MX')).toBe('Panel')
    expect(resolveGlossaryExact(glossary, 'Dashboard', 'pt-BR')).toBe('Painel BR')
    expect(resolveGlossaryExact(glossary, 'Dashboard', 'pt-br')).toBe('Painel BR')
    expect(resolveGlossaryExact(glossary, 'Dashboard', 'pt-PT')).toBe('Painel PT')
    expect(resolveGlossaryExact(glossary, 'Dashboard', 'fr')).toBeUndefined()
    expect(resolveGlossaryExact(glossary, 'Dashboard', 'toString')).toBeUndefined()
  })

  it('works with null-prototype glossary objects', () => {
    const glossary = Object.create(null) as Record<string, GlossaryValue>
    glossary.Acme = 'Acme'
    expect(resolveGlossaryExact(glossary, 'Acme', 'es')).toBe('Acme')
    expect(resolveGlossaryExact(glossary, 'toString', 'es')).toBeUndefined()
  })
})

describe('maskGlossary and unmaskGlossary', () => {
  it('returns null when nothing matches or glossary is empty/inactive for target', () => {
    expect(maskGlossary('Hello world', undefined, 'es')).toBeNull()
    expect(maskGlossary('Hello world', {}, 'es')).toBeNull()
    expect(maskGlossary('Hello world', { '': 'Blank', Acme: 'Acme' }, 'es')).toBeNull()
    expect(maskGlossary('Open Dashboard', { Dashboard: { fr: 'Tableau' } }, 'es')).toBeNull()
  })

  it('matches longest keys first and is case-sensitive', () => {
    const glossary: Record<string, GlossaryValue> = {
      Acme: 'ACME_SHORT',
      'Acme Cloud': 'ACME_CLOUD',
      'Acme Cloud Pro': 'ACME_PRO',
    }
    const masked = maskGlossary(
      'Try Acme Cloud Pro, Acme Cloud, Acme, and acme today',
      glossary,
      'es',
    )
    expect(masked).not.toBeNull()
    expect(masked?.text).toBe('Try <0/>, <1/>, <2/>, and acme today')
    expect(unmaskGlossary(masked!.text, masked!.tokens)).toBe(
      'Try ACME_PRO, ACME_CLOUD, ACME_SHORT, and acme today',
    )
  })

  it('enforces Unicode word boundaries for non-CJK scripts', () => {
    const glossary: Record<string, GlossaryValue> = {
      Acme: 'Acme',
      café: 'Café Especial',
    }

    expect(maskGlossary('AcmeCorp and myAcme', glossary, 'es')).toBeNull()

    const masked = maskGlossary('Visit (Acme) and le café! Not cafés.', glossary, 'es')
    expect(masked).not.toBeNull()
    expect(masked?.text).toBe('Visit (<0/>) and le <1/>! Not cafés.')
    expect(unmaskGlossary(masked!.text, masked!.tokens)).toBe(
      'Visit (Acme) and le Café Especial! Not cafés.',
    )
  })

  it('matches punctuation/symbol keys safely', () => {
    const glossary: Record<string, GlossaryValue> = {
      'C++': 'C++',
      '.NET': '.NET',
      'Node.js': 'Node.js',
    }
    const masked = maskGlossary('Build with C++, .NET and Node.js (not AC++ or .NETWORK)', glossary, 'es')
    expect(masked).not.toBeNull()
    expect(masked?.text).toBe('Build with <0/>, <1/> and <2/> (not AC++ or .NETWORK)')
    expect(unmaskGlossary(masked!.text, masked!.tokens)).toBe(
      'Build with C++, .NET and Node.js (not AC++ or .NETWORK)',
    )
  })

  it('supports direct CJK matching without spaces and Latin brands in Japanese text', () => {
    const glossary: Record<string, GlossaryValue> = {
      東京タワー: 'Tokyo Tower',
      LingoWeave: 'LingoWeave',
    }

    const jp = maskGlossary('ここは東京タワーです', glossary, 'en')
    expect(jp).not.toBeNull()
    expect(jp?.text).toBe('ここは<0/>です')
    expect(unmaskGlossary('This is <0/>', jp!.tokens)).toBe('This is Tokyo Tower')

    const mixed = maskGlossary('私はLingoWeaveを使います', glossary, 'en')
    expect(mixed).not.toBeNull()
    expect(mixed?.text).toBe('私は<0/>を使います')
    expect(unmaskGlossary('I use <0/>', mixed!.tokens)).toBe('I use LingoWeave')
  })

  it('allocates synthetic tags strictly above existing block placeholders and never mutates tags', () => {
    const glossary: Record<string, GlossaryValue> = {
      '0': 'ZERO',
      Acme: { es: 'Acme ES' },
    }

    const masked = maskGlossary('Welcome to <0>Acme</0> with <2/> Acme!', glossary, 'es')
    expect(masked).not.toBeNull()
    expect(masked?.text).toBe('Welcome to <0><3/></0> with <2/> <4/>!')
    expect([...masked!.tokens.keys()]).toEqual([3, 4])

    const translated = 'Bienvenido a <0><3/></0> con <2/> <4/>!'
    expect(unmaskGlossary(translated, masked!.tokens)).toBe(
      'Bienvenido a <0>Acme ES</0> con <2/> Acme ES!',
    )
  })

  it('tolerates whitespace, dropped slashes and empty paired tags when unmasking', () => {
    const tokens = new Map<number, string>([
      [1, 'Acme $& Co'],
      [2, 'LingoWeave'],
      [3, 'Panel'],
    ])

    const reply = '<0>Usa <1 /> y < 2 / > en <3> o <3></3></0>'
    expect(unmaskGlossary(reply, tokens)).toBe(
      '<0>Usa Acme $& Co y LingoWeave en Panel o Panel</0>',
    )
  })
})
