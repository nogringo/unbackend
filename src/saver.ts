import { ClosedError } from './errors.js'

const RETRY_DELAY = 5_000

/** Groups what has to be stored on the device, one transaction at a time, and tries again after a failure. */
export class Saver {
  readonly #write: (names: readonly string[]) => Promise<void>
  readonly #unsaved = new Set<string>()
  #timer: ReturnType<typeof setTimeout> | undefined
  #last: Promise<void> = Promise.resolve()
  #next: Promise<void> | undefined
  #isStopped = false

  constructor(write: (names: readonly string[]) => Promise<void>) {
    this.#write = write
  }

  /** With a delay, this is a change that nobody waits for. */
  add(name: string, delay?: number): void {
    this.#unsaved.add(name)
    if (delay !== undefined) this.#saveLater(delay)
  }

  /** Resolves once every change made until now is safe on the device. */
  save(): Promise<void> {
    if (this.#unsaved.size === 0) return this.#next ?? this.#last
    this.#next ??= this.#last
      .catch(() => {})
      .then(() => {
        this.#next = undefined
        return (this.#last = this.#store())
      })
    return this.#next
  }

  /** What was not stored is forgotten, and those who wait for it are told so. */
  stop(): void {
    this.#isStopped = true
    clearTimeout(this.#timer)
    this.#unsaved.clear()
  }

  #saveLater(delay: number): void {
    if (this.#isStopped) return
    this.#timer ??= setTimeout(() => this.save().catch(() => {}), delay)
  }

  async #store(): Promise<void> {
    if (this.#isStopped) throw new ClosedError()
    clearTimeout(this.#timer)
    this.#timer = undefined
    const names = [...this.#unsaved]
    this.#unsaved.clear()
    if (names.length === 0) return
    try {
      await this.#write(names)
    } catch (error) {
      if (!this.#isStopped) for (const name of names) this.#unsaved.add(name)
      this.#saveLater(RETRY_DELAY)
      throw error
    }
  }
}
