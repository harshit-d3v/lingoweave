export interface QueueOptions {
  /** Sends one batch. Must return one result per input, in order. */
  translate: (texts: string[]) => Promise<string[]>
  maxBatchChars?: number
  maxBatchSize?: number
  /** Batches in flight at once. */
  concurrency?: number
  /** Retry attempts after the first failure. */
  retries?: number
  /** How long to collect strings before dispatching a normal-priority batch. */
  debounce?: number
  onError?: (error: Error, texts: string[]) => void
  /** Invoked after a batch succeeds with the number of source characters billed. */
  onBatchSuccess?: (chars: number) => void
}

interface Job {
  text: string
  resolve: (translated: string) => void
  reject: (error: Error) => void
}

/**
 * Batches, de-duplicates and rate-limits work heading for a provider.
 *
 * Three things earn their keep here:
 *
 * - **De-duplication.** A nav label repeated in a desktop menu, a mobile menu
 *   and a footer is one billed string, not three. Repeats that arrive while a
 *   request is in flight share its promise.
 * - **Priority.** Text in the viewport jumps ahead of text below the fold, so
 *   what the visitor is looking at settles first.
 * - **Backoff.** Free and shared endpoints answer 429 under load. Retrying with
 *   jitter turns a burst failure into a slow success instead of blank text.
 */
export class TranslationQueue {
  /** High-priority jobs. */
  private readonly h: Job[] = []
  /** Normal-priority jobs. */
  private readonly n: Job[] = []
  /** Active/queued promises keyed by text for de-duplication. */
  private readonly m = new Map<string, Promise<string>>()
  /** Resolvers waiting for the queue to go idle. */
  private readonly w: Array<() => void> = []
  private readonly o: QueueOptions

  /** Active batches in flight. */
  private a = 0
  /** Active strings in flight. */
  private s = 0
  private g = 0
  private t: ReturnType<typeof setTimeout> | null = null
  private d = false

  /** Max batch chars / size / concurrency / retries / debounce. */
  private readonly c: number
  private readonly z: number
  private readonly l: number
  private readonly r: number
  private readonly b: number

  /** Characters handed to the provider, the billable number. */
  chars = 0
  requests = 0
  errors = 0

  constructor(options: QueueOptions) {
    this.o = options
    this.c = options.maxBatchChars ?? 5000
    this.z = options.maxBatchSize ?? 100
    this.l = options.concurrency ?? 4
    this.r = options.retries ?? 2
    this.b = options.debounce ?? 12
  }

  get pending(): number {
    return this.h.length + this.n.length
  }

  get inFlight(): number {
    return this.s
  }

  get idle(): boolean {
    return this.a === 0 && this.pending === 0
  }

  /**
   * Queue a string. Identical strings already queued or in flight return the
   * same promise, so callers never need to de-duplicate themselves.
   */
  request(text: string, priority = false): Promise<string> {
    const existing = this.m.get(text)
    if (existing) return existing

    if (this.d) return Promise.reject(new Error('lingoweave: queue destroyed'))

    const promise = new Promise<string>((resolve, reject) => {
      ;(priority ? this.h : this.n).push({ text, resolve, reject })
    })

    this.m.set(text, promise)
    // Settle the bookkeeping either way, and swallow here so an ignored
    // rejection upstream never surfaces as an unhandled rejection. Only clear
    // the map entry if it still points to this promise (a reset may have
    // replaced it with a fresh request for a new language).
    const cleanup = (): void => {
      if (this.m.get(text) === promise) this.m.delete(text)
    }
    void promise.then(cleanup, cleanup)

    this.e(priority)
    return promise
  }

  /** Dispatch everything queued and resolve once the queue is empty. */
  async flush(): Promise<void> {
    this.u()
    this.p()
    if (!this.idle) await new Promise<void>((resolve) => this.w.push(resolve))
  }

  /**
   * Drop pending work and invalidate in-flight deduplication without shutting
   * the queue down. Called on language switches so queued strings for the old
   * language are abandoned and fresh requests never reuse stale promises.
   */
  reset(): void {
    this.k('reset')
  }

  destroy(): void {
    this.d = true
    this.k('destroyed')
  }

  private k(reason: string): void {
    this.g++
    this.a = this.s = 0
    this.u()
    this.m.clear()
    const abandoned = [...this.h, ...this.n]
    this.h.length = this.n.length = 0
    const error = new Error(`lingoweave: queue ${reason}`)
    for (const job of abandoned) job.reject(error)
    this.v()
  }

  private u(): void {
    if (this.t !== null) {
      clearTimeout(this.t)
      this.t = null
    }
  }

  private e(priority: boolean): void {
    // Priority work should not sit behind the collection window.
    if (priority) {
      this.u()
      queueMicrotask(() => this.p())
    } else if (this.t === null) {
      this.t = setTimeout(() => {
        this.t = null
        this.p()
      }, this.b)
    }
  }

  private p(): void {
    if (this.d) return

    while (this.a < this.l && this.pending > 0) {
      const batch = this.q()
      if (batch.length === 0) break

      const gen = this.g
      const count = batch.length
      this.a++
      this.s += count
      const done = (): void => this.f(gen, count)
      void this.x(batch, gen).then(done, done)
    }

    if (this.idle) this.v()
  }

  private f(gen: number, count: number): void {
    if (gen !== this.g) return
    this.a--
    this.s -= count
    if (this.d) return
    if (this.pending > 0) this.p()
    else if (this.idle) this.v()
  }

  private v(): void {
    for (const resolve of this.w.splice(0)) resolve()
  }

  /** Drain priority work first, then top the batch up with normal work. */
  private q(): Job[] {
    const batch: Job[] = []
    let chars = 0

    for (const source of [this.h, this.n]) {
      while (source.length > 0) {
        const next = source[0]!
        if (batch.length >= this.z || (batch.length > 0 && chars + next.text.length > this.c)) {
          return batch
        }
        batch.push(source.shift()!)
        chars += next.text.length
      }
    }

    return batch
  }

  private async x(batch: Job[], gen: number): Promise<void> {
    const texts = batch.map((job) => job.text)
    const batchChars = texts.reduce((sum, text) => sum + text.length, 0)
    let lastError: Error | null = null

    for (let attempt = 0; attempt <= this.r; attempt++) {
      if (attempt > 0) {
        // Exponential backoff with jitter, so retries from many tabs don't align.
        const base = Math.min(250 * 2 ** (attempt - 1), 4000)
        await new Promise((r) => setTimeout(r, base * (1 + Math.random() * 0.3)))
      }
      if (this.d || gen !== this.g) break

      let results: string[]
      try {
        this.requests++
        results = await this.o.translate(texts)

        if (results.length !== texts.length) {
          throw new Error(
            `lingoweave: provider returned ${results.length} results for ${texts.length} inputs`,
          )
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        continue
      }

      this.chars += batchChars
      this.o.onBatchSuccess?.(batchChars)
      batch.forEach((job, index) => job.resolve(results[index]!))
      return
    }

    const aborted = this.d || gen !== this.g
    const error = aborted
      ? new Error('lingoweave: queue reset')
      : (lastError ?? new Error('lingoweave: translation failed'))
    if (!aborted) {
      this.errors++
      this.o.onError?.(error, texts)
    }
    for (const job of batch) job.reject(error)
  }
}
