import type { Codec } from '../../src/codec.js'
import { DATA_KIND, MAX_SECONDS_AHEAD, replaces, SPACE_KIND, tagValue, VANISH_KIND, type NostrEvent } from '../../src/nostr.js'
import type { SpaceEventCodec, SpaceInfo } from '../../src/space-event.js'
import { parseState, pathOf, serializeState } from '../../src/state.js'

export const RUNS = Number(process.env.SIM_RUNS ?? 1000)
/** To replay the scenario of a failure, or to go through others. */
const FIRST_SEED = Number(process.env.SIM_SEED ?? 1)
/** A broken rule shows up early: its test needs fewer runs. */
export const BROKEN_RUNS = Math.min(RUNS, 400)

export class Random {
  constructor(private seed: number) {}

  /** mulberry32 */
  next(): number {
    this.seed = (this.seed + 0x6d2b79f5) | 0
    let t = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  int(limit: number): number {
    return Math.floor(this.next() * limit)
  }

  chance(probability: number): boolean {
    return this.next() < probability
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!
  }

  hex(length: number): string {
    return Array.from({ length }, () => this.int(16).toString(16)).join('')
  }
}

/** Keeps one event per author and address, as in NIP-01. */
export class Relay {
  isUp = true
  readonly #events = new Map<string, NostrEvent>()

  constructor(private readonly now: () => number) {}

  send(event: NostrEvent): boolean {
    if (event.created_at > this.now() / 1000 + MAX_SECONDS_AHEAD) return false
    const slot = `${event.kind}:${event.pubkey}:${tagValue(event, 'd')}`
    const known = this.#events.get(slot)
    if (known?.id === event.id) return true
    if (!replaces(event, known)) return false
    this.#events.set(slot, event)
    return true
  }

  read(kind: number, authors: readonly string[]): NostrEvent[] {
    return [...this.#events.values()].filter((event) => event.kind === kind && authors.includes(event.pubkey))
  }

  clear(): void {
    this.#events.clear()
  }
}

export class World {
  now = Date.UTC(2026, 0, 1)
  signed = 0
  readonly random: Random
  readonly relays: readonly Relay[]
  readonly #spaces = new Map<string, SpaceInfo>()

  constructor(seed: number, relays?: number) {
    this.random = new Random(seed)
    this.relays = Array.from({ length: relays ?? 1 + this.random.int(3) }, () => new Relay(() => this.now))
  }

  /** The time as read on a device whose clock is wrong by up to that many seconds. */
  wallClock(seconds: number): () => number {
    const skew = (this.random.int(2 * seconds) - seconds) * 1000
    return () => this.now + skew
  }

  /** Same rules as the real codecs, without the cryptography, which would take most of the time. */
  dataCodec(author: string): Codec {
    return {
      author,
      address: pathOf,
      fits: () => true,
      sign: ({ kind, created_at, tags, content }) => ({ ...this.#sign(author, kind, created_at, '', content), tags }),
      seal: (state, createdAt) => this.#sign(author, DATA_KIND, createdAt, pathOf(state.collection, state.id), serializeState(state)),
      open: (event) => {
        if (event.kind === VANISH_KIND) return { status: 'erased' }
        const state = parseState(event.content)
        return typeof state === 'object' ? { status: 'ok', state } : { status: 'invalid' }
      },
    }
  }

  spaceCodec(author: string | undefined, isPublic: boolean): Codec {
    return {
      author,
      address: pathOf,
      fits: () => true,
      seal: (state, createdAt, contentKey) => {
        const event = this.#sign(author!, SPACE_KIND, createdAt, pathOf(state.collection, state.id), `${contentKey ?? ''}|${serializeState(state)}`)
        return isPublic ? { ...event, tags: [...event.tags, ['c', state.collection]] } : event
      },
      ...(author !== undefined && { sign: this.dataCodec(author).sign! }),
      open: (event, contentKeys = []) => {
        const separator = event.content.indexOf('|')
        const contentKey = isPublic ? undefined : event.content.slice(0, separator)
        if (contentKey !== undefined && !contentKeys.includes(contentKey)) return { status: 'locked' }
        const state = parseState(event.content.slice(separator + 1))
        return typeof state === 'object' ? { status: 'ok', state, contentKey } : { status: 'invalid' }
      },
    }
  }

  spaceEventCodec(owner: string, reader?: string): SpaceEventCodec {
    return {
      owner,
      seal: (info, createdAt) => {
        const event = this.#sign(owner, SPACE_KIND, createdAt, '', '')
        this.#spaces.set(event.id, info)
        return event
      },
      open: (event) => {
        if (event.kind === VANISH_KIND) return { status: 'erased' }
        const info = this.#spaces.get(event.id)
        if (!info) return { status: 'invalid' }
        const isReadable = info.public || reader === owner || (reader !== undefined && info.members.has(reader))
        return isReadable ? { status: 'ok', info } : { status: 'excluded' }
      },
      isArrival: ({ content, tags }) => content === '' && tags[0]![1] === '',
    }
  }

  #sign(pubkey: string, kind: number, createdAt: number, d: string, content: string): NostrEvent {
    this.signed++
    return { id: this.random.hex(16).padEnd(64, '0'), pubkey, kind, created_at: createdAt, tags: [['d', d]], content, sig: '' }
  }
}

export interface Report {
  /** Broken promises, with the seed of the first run that shows each of them. */
  readonly failures: Record<string, { count: number; firstSeed: number }>
  /** What the runs went through, to check that they test something. */
  readonly counts: Record<string, number>
}

export interface Run {
  readonly seed: number
  fail(what: string): void
  count(what: string, times?: number): void
}

/** The app is told what goes wrong, but a mistake of the library is never expected. */
export const isMistake = (error: unknown): boolean => error instanceof TypeError || error instanceof ReferenceError

export function simulate(runs: number, run: (context: Run) => void): Report {
  const report: Report = { failures: {}, counts: {} }
  for (let seed = FIRST_SEED; seed < FIRST_SEED + runs; seed++)
    run({
      seed,
      fail: (what) => void (report.failures[what] ??= { count: 0, firstSeed: seed }).count++,
      count: (what, times = 1) => void (report.counts[what] = (report.counts[what] ?? 0) + times),
    })
  return report
}

export async function simulateAsync(runs: number, run: (context: Run) => Promise<void>): Promise<Report> {
  const contexts: Run[] = []
  const report = simulate(runs, (context) => contexts.push(context))
  for (const context of contexts) await run(context).catch((error) => context.fail(String(error)))
  return report
}
