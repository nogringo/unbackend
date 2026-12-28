import type { EventTemplate, NostrEvent } from 'nostr-tools/pure'

export type { EventTemplate, NostrEvent }

/** NIP-78, served by relays to its author only. */
export const DATA_KIND = 30078
/** Asks a relay to erase everything (NIP-62). */
export const VANISH_KIND = 62
export const DELETION_KIND = 5
const AUTHENTICATION_KIND = 22242
/** Provisional, see section 10.2 of the specification. */
export const SPACE_KIND = 30079
export const MAX_MESSAGE_BYTES = 65_536
/** Common relays refuse events dated further ahead than this. */
export const MAX_SECONDS_AHEAD = 900

export const tagValue = (event: NostrEvent, name: string): string | undefined => event.tags.find((tag) => tag[0] === name)?.[1]

/** Proves to a relay who the author is (NIP-42). */
export const authenticationTo = (url: string, challenge: string, now: number): EventTemplate => ({
  kind: AUTHENTICATION_KIND,
  created_at: Math.floor(now / 1000),
  tags: [['relay', url], ['challenge', challenge]],
  content: '',
})

/** Whether a relay that holds `other` would replace it by `event` (NIP-01). */
export const replaces = (event: NostrEvent, other: NostrEvent | undefined): boolean =>
  other === undefined || event.created_at > other.created_at || (event.created_at === other.created_at && event.id < other.id)

/** A date that makes relays keep the new event instead of the previous one. */
export const dateAfter = (previous: number, now: number): number => Math.max(Math.floor(now / 1000), previous + 1)

/** Half of the smallest pages of common relays, for two devices that sign at the same time. */
export const MAX_EVENTS_PER_SECOND = 50

/** Spreads the events signed at once: a relay cannot page through more events in one second than its page size (section 7). */
export class SigningDates {
  readonly #counts = new Map<number, number>()

  constructor(private readonly maxPerSecond = MAX_EVENTS_PER_SECOND) {}

  next(previous: number, now: number): number {
    const latest = dateAfter(previous, now)
    let date = latest
    while (this.#isFull(date) && date > previous + 1) date--
    if (this.#isFull(date)) for (date = latest; this.#isFull(date); ) date++
    this.#counts.set(date, (this.#counts.get(date) ?? 0) + 1)
    return date
  }

  #isFull(date: number): boolean {
    return (this.#counts.get(date) ?? 0) >= this.maxPerSecond
  }
}

/**
 * Whether the clock was wrong when this device signed an event that no provider accepted. `heldDate` is the date of the newest
 * one that a provider holds: a late clock must not lead to sign again with an earlier date, some relays would accept it and drop it.
 */
export const isMisdated = (event: NostrEvent, heldDate: number, now: number): boolean =>
  event.created_at > Math.max(now / 1000, heldDate) + MAX_SECONDS_AHEAD
