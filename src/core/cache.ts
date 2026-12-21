import type { CacheMode } from '../types.js'

const DB_NAME = 'lingoweave'
const DB_VERSION = 1
const STORE = 'translations'
const LS_KEY = 'lingoweave:cache'

/** localStorage is capped ~5 MB per origin; stay well under it. */
const LS_MAX_CHARS = 1_500_000

/**
 * Layered translation cache.
 *
 * The whole persisted cache is pulled into memory once by {@link open}, which
 * makes {@link get} synchronous. That matters more than it looks: a synchronous
 * lookup lets the engine apply known translations in the same frame the nodes
 * are discovered, so a returning visitor never sees a flash of the source
 * language. An async-only cache cannot do that.
 *
 * Read order is memory (which holds dictionary seeds, persisted entries and
 * this session's results). Writes land in memory immediately and are batched
 * out to IndexedDB, or localStorage where IndexedDB is unavailable, such as
 * some private-browsing modes.
 */
export class TranslationCache {
  /** All in-memory entries (seeded + persisted + runtime). */
  private readonly m = new Map<string, string>()
  /** Written since the last flush. */
  private readonly p = new Map<string, string>()
  /** Seeded from dictionaries, never written back to storage. */
  private readonly s = new Set<string>()
  private readonly k: CacheMode

  private d: IDBDatabase | null = null
  private l = false
  private t: ReturnType<typeof setTimeout> | null = null
  private o = false

  hits = 0
  misses = 0

  constructor(mode: CacheMode = 'indexeddb') {
    this.k = mode
  }

  get size(): number {
    return this.m.size
  }

  /**
   * Load persisted entries into memory. Safe to call more than once, and safe
   * to skip entirely, the cache degrades to memory-only rather than failing.
   */
  async open(): Promise<void> {
    if (this.o) return
    this.o = true
    if (this.k !== 'indexeddb') return

    try {
      this.d = await openDatabase()
      const stored = await idbTx<Array<[string, string]>>(
        this.d,
        'readonly',
        (store, resolve, reject) => {
          const out: Array<[string, string]> = []
          const cursor = store.openCursor()
          cursor.onsuccess = () => {
            const c = cursor.result
            if (!c) return resolve(out)
            if (typeof c.key === 'string' && typeof c.value === 'string') {
              out.push([c.key, c.value])
            }
            c.continue()
          }
          cursor.onerror = () => reject(cursor.error)
        },
      )
      for (const [key, value] of stored) {
        // Dictionary seeds are authoritative; don't let stale storage win.
        if (!this.s.has(key)) this.m.set(key, value)
      }
    } catch {
      this.d = null
      this.r()
    }
  }

  /** Synchronous by design, see the class note. */
  get(key: string): string | undefined {
    const found = this.m.get(key)
    if (found === undefined) this.misses++
    else this.hits++
    return found
  }

  has(key: string): boolean {
    return this.m.has(key)
  }

  set(key: string, value: string): void {
    if (this.k === false) return
    this.m.set(key, value)
    if (this.k === 'memory') return
    this.p.set(key, value)
    if (this.t === null) {
      this.t = setTimeout(() => {
        this.t = null
        void this.flush()
      }, 1000)
    }
  }

  /**
   * Install pre-translated strings from a dictionary file. These cost nothing,
   * apply synchronously, and are never persisted, the dictionary on disk is
   * already the source of truth.
   */
  seed(dictionary: Record<string, string>): void {
    for (const [key, value] of Object.entries(dictionary)) {
      if (value === undefined) continue
      this.m.set(key, value)
      this.s.add(key)
    }
  }

  /** Whether this key came from a dictionary seed rather than runtime translation. */
  isSeeded(key: string): boolean {
    return this.s.has(key)
  }

  /** Everything learned at runtime, ready to be committed as a dictionary. */
  export(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [key, value] of this.m) {
      if (!this.s.has(key)) out[key] = value
    }
    return out
  }

  private c(): void {
    if (this.t !== null) {
      clearTimeout(this.t)
      this.t = null
    }
  }

  /** Push pending writes to storage. Never rejects. */
  async flush(): Promise<void> {
    this.c()
    if (this.p.size === 0) return

    const batch = [...this.p]
    this.p.clear()

    try {
      if (this.d) {
        await idbTx<void>(this.d, 'readwrite', (store) => {
          for (const [key, value] of batch) store.put(value, key)
        })
      } else if (this.l) {
        this.w()
      }
    } catch {
      // Storage is a nicety. Losing a write costs one re-translation later.
    }
  }

  async clear(): Promise<void> {
    this.m.clear()
    this.p.clear()
    this.s.clear()
    this.hits = this.misses = 0
    try {
      if (this.d) await idbTx<void>(this.d, 'readwrite', (store) => store.clear())
      if (this.l) localStorage.removeItem(LS_KEY)
    } catch {
      /* ignore */
    }
  }

  close(): void {
    this.c()
    this.d?.close()
    this.d = null
  }

  private r(): void {
    let raw: string | null
    try {
      raw = localStorage.getItem(LS_KEY)
      this.l = true
    } catch {
      this.l = false
      return
    }
    if (!raw) return

    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string' && !this.s.has(key)) {
          this.m.set(key, value)
        }
      }
    } catch {
      // Corrupt payload; start empty and let the next flush overwrite it.
    }
  }

  private w(): void {
    // Insertion order gives us a cheap FIFO trim when we approach the quota.
    const payload = this.export()
    const keys = Object.keys(payload)
    let start = 0
    let serialized = JSON.stringify(payload)

    while (serialized.length > LS_MAX_CHARS && start < keys.length) {
      const next = start + Math.max(1, (keys.length - start) >> 1)
      while (start < next) {
        const key = keys[start++]!
        delete payload[key]
        this.m.delete(key)
      }
      serialized = JSON.stringify(payload)
    }

    try {
      localStorage.setItem(LS_KEY, serialized)
    } catch {
      // Quota exceeded even after trimming, give up on persistence.
      this.l = false
    }
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject()
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = req.onblocked = () => reject(req.error)
  })
}

function idbTx<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (
    store: IDBObjectStore,
    resolve: (value: T) => void,
    reject: (reason?: unknown) => void,
  ) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode)
    tx.onerror = tx.onabort = () => reject(tx.error)
    if (mode === 'readwrite') tx.oncomplete = () => resolve(undefined as T)
    run(tx.objectStore(STORE), resolve, reject)
  })
}
