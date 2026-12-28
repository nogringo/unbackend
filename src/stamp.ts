import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'

/** Orders the edits of all devices: time in ms (12 hex), counter (4 hex), writer id (16 hex). */
export type Stamp = string

const MAX_COUNTER = 0xffff

export const isStamp = (value: unknown): value is Stamp => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
export const stampTime = (stamp: Stamp): number => parseInt(stamp.slice(0, 12), 16)
const stampCounter = (stamp: Stamp): number => parseInt(stamp.slice(12, 16), 16)

export const createWriterId = (): string => bytesToHex(randomBytes(8))

export class Clock {
  #time = 0
  #counter = 0

  /** The writer id must be new each time the local database is opened. */
  constructor(
    readonly writer: string = createWriterId(),
    private readonly now: () => number = Date.now,
  ) {
    if (!/^[0-9a-f]{16}$/.test(writer)) throw new TypeError('A writer id is 16 lowercase hex characters')
  }

  next(): Stamp {
    const now = Math.floor(this.now())
    if (now > this.#time) {
      this.#time = now
      this.#counter = 0
    } else if (this.#counter < MAX_COUNTER) {
      this.#counter++
    } else {
      this.#time++
      this.#counter = 0
    }
    return this.#time.toString(16).padStart(12, '0') + this.#counter.toString(16).padStart(4, '0') + this.writer
  }

  observe(stamp: Stamp): void {
    const time = stampTime(stamp)
    const counter = stampCounter(stamp)
    if (time > this.#time || (time === this.#time && counter > this.#counter)) {
      this.#time = time
      this.#counter = counter
    }
  }

  reset(): void {
    this.#time = 0
    this.#counter = 0
  }
}
