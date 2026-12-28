import { ClosedError } from './errors.js'

/** Changes that come from providers arrive in groups. */
const NOTIFY_DELAY = 20

interface Watcher {
  readonly collection: string
  readonly id: string | undefined
  readonly callback: () => void
}

/** Calls the app back when documents change. */
export class Watchers {
  readonly #all = new Set<Watcher>()
  readonly #late = new Set<Watcher>()
  #timer: ReturnType<typeof setTimeout> | undefined

  add(collection: string, id: string | undefined, callback: () => void): () => void {
    const watcher = { collection, id, callback }
    this.#all.add(watcher)
    this.#late.add(watcher)
    queueMicrotask(() => this.#call())
    return () => {
      this.#all.delete(watcher)
      this.#late.delete(watcher)
    }
  }

  notify(collection: string, id: string, { isUrgent }: { isUrgent: boolean }): void {
    for (const watcher of this.#all)
      if (watcher.collection === collection && (watcher.id === undefined || watcher.id === id)) this.#late.add(watcher)
    if (this.#late.size === 0) return
    if (isUrgent) queueMicrotask(() => this.#call())
    else this.#timer ??= setTimeout(() => this.#call(), NOTIFY_DELAY)
  }

  clear(): void {
    clearTimeout(this.#timer)
    this.#all.clear()
    this.#late.clear()
  }

  #call(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    for (const watcher of this.#late) {
      this.#late.delete(watcher)
      callSafely(watcher.callback)
    }
  }
}

/** Calls back soon, then each time what `read` gives is different. */
export class Feed<T> {
  readonly #read: () => T
  readonly #describe: (value: T) => string
  /** What each one was told last. */
  readonly #callbacks = new Map<(value: T) => void, string>()
  readonly #waiting = new Set<(error: Error) => void>()

  constructor(read: () => T, describe: (value: T) => string = JSON.stringify) {
    this.#read = read
    this.#describe = describe
  }

  watch(callback: (value: T) => void): () => void {
    const own = (value: T) => callback(value)
    this.#callbacks.set(own, '')
    queueMicrotask(() => this.#tellOne(own))
    return () => void this.#callbacks.delete(own)
  }

  /** Resolves once this is true. Fails if there is nothing to watch any more. */
  until(isReached: (value: T) => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#waiting.add(reject)
      const stop = this.watch((value) => {
        if (!isReached(value)) return
        stop()
        this.#waiting.delete(reject)
        resolve()
      })
    })
  }

  /** To call when something may have changed. */
  tell(): void {
    for (const callback of [...this.#callbacks.keys()]) this.#tellOne(callback)
  }

  clear(): void {
    this.#callbacks.clear()
    for (const reject of this.#waiting) reject(new ClosedError())
    this.#waiting.clear()
  }

  #tellOne(callback: (value: T) => void): void {
    const last = this.#callbacks.get(callback)
    if (last === undefined) return
    const value = this.#read()
    const text = this.#describe(value)
    if (text === last) return
    this.#callbacks.set(callback, text)
    callSafely(() => callback(value))
  }
}

/** The mistake of one callback must not stop the others, nor the sync. */
export function callSafely(callback: () => void): void {
  try {
    callback()
  } catch (error) {
    queueMicrotask(() => {
      throw error
    })
  }
}
