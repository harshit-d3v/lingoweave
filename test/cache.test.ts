import { beforeEach, describe, expect, it } from 'vitest'
import { TranslationCache } from '../src/core/cache.js'

describe('TranslationCache', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('stores and reads back synchronously', () => {
    const cache = new TranslationCache('memory')
    cache.set('es:abc', 'Hola')
    // Synchronous reads are the whole point, they let the engine apply a
    // known translation in the same frame the node is discovered.
    expect(cache.get('es:abc')).toBe('Hola')
    expect(cache.has('es:abc')).toBe(true)
    expect(cache.size).toBe(1)
  })

  it('returns undefined for a miss', () => {
    const cache = new TranslationCache('memory')
    expect(cache.get('es:nope')).toBeUndefined()
  })

  it('counts hits and misses', () => {
    const cache = new TranslationCache('memory')
    cache.set('es:a', 'Hola')
    cache.get('es:a')
    cache.get('es:a')
    cache.get('es:b')
    expect(cache.hits).toBe(2)
    expect(cache.misses).toBe(1)
  })

  it('serves seeded dictionary entries', () => {
    const cache = new TranslationCache('memory')
    cache.seed({ 'es:greeting': 'Hola', 'es:farewell': 'Adiós' })
    expect(cache.get('es:greeting')).toBe('Hola')
    expect(cache.size).toBe(2)
  })

  it('excludes seeded entries from export so dictionaries do not duplicate', () => {
    const cache = new TranslationCache('memory')
    cache.seed({ 'es:seeded': 'Hola' })
    cache.set('es:learned', 'Adiós')

    expect(cache.export()).toEqual({ 'es:learned': 'Adiós' })
  })

  it('lets a runtime write shadow a seeded entry in memory', () => {
    const cache = new TranslationCache('memory')
    cache.seed({ 'es:a': 'Hola' })
    cache.set('es:a', 'Buenas')
    expect(cache.get('es:a')).toBe('Buenas')
  })

  it('clears everything including counters', async () => {
    const cache = new TranslationCache('memory')
    cache.set('es:a', 'Hola')
    cache.seed({ 'es:b': 'Adiós' })
    cache.get('es:a')

    await cache.clear()

    expect(cache.size).toBe(0)
    expect(cache.hits).toBe(0)
    expect(cache.misses).toBe(0)
    expect(cache.export()).toEqual({})
  })

  it('never persists in memory mode', async () => {
    const cache = new TranslationCache('memory')
    cache.set('es:a', 'Hola')
    await cache.flush()
    expect(localStorage.getItem('lingoweave:cache')).toBeNull()
  })

  it('does not cache or persist runtime writes when caching is disabled', async () => {
    const cache = new TranslationCache(false)
    cache.set('es:a', 'Hola')
    await cache.flush()
    expect(cache.get('es:a')).toBeUndefined()
    expect(cache.has('es:a')).toBe(false)
    expect(cache.size).toBe(0)
    expect(localStorage.getItem('lingoweave:cache')).toBeNull()
  })

  it('still serves seeded dictionary entries when caching is disabled', async () => {
    const cache = new TranslationCache(false)
    cache.seed({ 'es:a': 'Hola' })
    cache.set('es:a', 'Runtime')
    cache.set('es:b', 'Adiós')
    await cache.flush()

    expect(cache.get('es:a')).toBe('Hola')
    expect(cache.get('es:b')).toBeUndefined()
    expect(cache.export()).toEqual({})
    expect(localStorage.getItem('lingoweave:cache')).toBeNull()
  })

  describe('without IndexedDB', () => {
    // happy-dom has no IndexedDB, which exercises the localStorage fallback
    // that real private-browsing sessions hit.
    it('opens without throwing and falls back to localStorage', async () => {
      const cache = new TranslationCache('indexeddb')
      await expect(cache.open()).resolves.toBeUndefined()

      cache.set('es:a', 'Hola')
      await cache.flush()

      const raw = localStorage.getItem('lingoweave:cache')
      expect(raw).not.toBeNull()
      expect(JSON.parse(raw as string)).toEqual({ 'es:a': 'Hola' })
    })

    it('reloads persisted entries on the next visit', async () => {
      const first = new TranslationCache('indexeddb')
      await first.open()
      first.set('es:a', 'Hola')
      await first.flush()

      const second = new TranslationCache('indexeddb')
      await second.open()
      expect(second.get('es:a')).toBe('Hola')
    })

    it('lets dictionary seeds win over stale storage', async () => {
      const first = new TranslationCache('indexeddb')
      await first.open()
      first.set('es:a', 'stale')
      await first.flush()

      const second = new TranslationCache('indexeddb')
      second.seed({ 'es:a': 'fresh' })
      await second.open()

      expect(second.get('es:a')).toBe('fresh')
    })

    it('trims oldest non-seeded keys in a loop until under the localStorage cap and evicts from memory', async () => {
      const cache = new TranslationCache('indexeddb')
      cache.seed({ 'es:seed': 'Semilla' })
      await cache.open()

      // Many tiny oldest keys followed by 4 huge keys: a single 50% trim only
      // drops tiny keys and still exceeds 1.5M chars, so trimming must loop.
      for (let i = 0; i < 60; i++) cache.set(`es:small:${i}`, 'x')
      const chunk = 'a'.repeat(500_000)
      cache.set('es:big:0', chunk)
      cache.set('es:big:1', chunk)
      cache.set('es:big:2', chunk)
      cache.set('es:big:3', chunk)

      await cache.flush()

      const raw = localStorage.getItem('lingoweave:cache')
      expect(raw).not.toBeNull()
      expect((raw as string).length).toBeLessThanOrEqual(1_500_000)

      const stored = JSON.parse(raw as string) as Record<string, string>
      expect(stored['es:small:0']).toBeUndefined()
      expect(stored['es:big:3']).toBe(chunk)
      // Evicted keys are also removed from memory, while seeds stay intact.
      expect(cache.get('es:small:0')).toBeUndefined()
      expect(cache.get('es:big:3')).toBe(chunk)
      expect(cache.get('es:seed')).toBe('Semilla')
    })
  })

  it('survives a corrupt localStorage payload', async () => {
    localStorage.setItem('lingoweave:cache', '{not json')
    const cache = new TranslationCache('indexeddb')
    await expect(cache.open()).resolves.toBeUndefined()
    expect(cache.size).toBe(0)

    // Subsequent writes should still persist cleanly over the corrupt value.
    cache.set('es:a', 'Hola')
    await cache.flush()
    expect(JSON.parse(localStorage.getItem('lingoweave:cache') as string)).toEqual({
      'es:a': 'Hola',
    })
  })

  it('ignores null, array, primitive, and non-string localStorage payloads', async () => {
    for (const payload of ['null', '[1,2,3]', '42', '"hello"', 'true']) {
      localStorage.setItem('lingoweave:cache', payload)
      const cache = new TranslationCache('indexeddb')
      await expect(cache.open()).resolves.toBeUndefined()
      expect(cache.size).toBe(0)
    }

    localStorage.setItem(
      'lingoweave:cache',
      JSON.stringify({ 'es:ok': 'Hola', 'es:num': 123, 'es:nil': null, 'es:obj': {} }),
    )
    const cache = new TranslationCache('indexeddb')
    await cache.open()
    expect(cache.size).toBe(1)
    expect(cache.get('es:ok')).toBe('Hola')
    expect(cache.has('es:num')).toBe(false)
    expect(cache.has('es:nil')).toBe(false)
    expect(cache.has('es:obj')).toBe(false)
  })

  it('handles aborted IndexedDB read and clear transactions without hanging', async () => {
    const original = globalThis.indexedDB
    const abortReadDb = {
      objectStoreNames: { contains: () => true },
      transaction: () => {
        const tx: Record<string, unknown> = {
          error: new Error('aborted'),
          objectStore: () => ({
            openCursor: () => {
              queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.())
              return {}
            },
            clear: () => {
              queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.())
            },
          }),
        }
        return tx
      },
      close: () => {},
    }

    try {
      Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        value: {
          open: () => {
            const req: Record<string, unknown> = { result: abortReadDb }
            queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.())
            return req
          },
        },
      })

      // readAll abort causes open() to fall back to localStorage cleanly.
      localStorage.setItem('lingoweave:cache', JSON.stringify({ 'es:fallback': 'Hola' }))
      const readCache = new TranslationCache('indexeddb')
      await readCache.open()
      expect(readCache.get('es:fallback')).toBe('Hola')

      // clearStore abort resolves clear() cleanly instead of hanging.
      const clearDb = {
        objectStoreNames: { contains: () => true },
        transaction: (_store: string, mode: string) => {
          const tx: Record<string, unknown> = {
            error: new Error('clear aborted'),
            objectStore: () => ({
              openCursor: () => {
                const cursor: Record<string, unknown> = { result: null }
                queueMicrotask(() => (cursor.onsuccess as (() => void) | undefined)?.())
                return cursor
              },
              clear: () => {
                if (mode === 'readwrite') {
                  queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.())
                }
              },
            }),
          }
          return tx
        },
        close: () => {},
      }
      Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        value: {
          open: () => {
            const req: Record<string, unknown> = { result: clearDb }
            queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.())
            return req
          },
        },
      })

      const clearCache = new TranslationCache('indexeddb')
      await clearCache.open()
      await expect(clearCache.clear()).resolves.toBeUndefined()
      clearCache.close()
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        value: original,
      })
    }
  })
})
