import type { Codec } from './codec.js'
import { DocumentTooLargeError } from './errors.js'
import type { JsonObject } from './json.js'
import { authenticationTo, DATA_KIND, isMisdated, replaces, SigningDates, tagValue, VANISH_KIND, type NostrEvent } from './nostr.js'
import { PROVIDERS_ID } from './providers.js'
import type { Clock } from './stamp.js'
import {
  contentOf, deleteDocument, isSame, merge, parseState, pathOf, RESERVED_COLLECTION, serializeState, setContent, stampsOf, updateContent,
  type DocumentState, type Patch,
} from './state.js'
import type { Channel, Outgoing, Scope, SyncSource } from './sync.js'

export interface ReplicaOptions {
  /** The first one signs, the others only read. */
  readonly codecs: readonly Codec[]
  readonly clock: Clock
  readonly now?: () => number
  /** Has to be lower than what a provider sends in one page. */
  readonly maxEventsPerSecond?: number
}

export type StoredEvent = { readonly [Key in Exclude<keyof NostrEvent, symbol>]: NostrEvent[Key] }

/** How a document is kept on the device. */
export type StoredDocument = {
  readonly state: string
  /** The current event of each key. */
  readonly events: readonly {
    readonly event: StoredEvent
    /** What it carries, when it is not the state of the document. */
    readonly state?: string
    readonly heldDate: number
    /** A relay that holds it. */
    readonly holder?: string
  }[]
}

/** `edited` here, `received` from somewhere else, or only `signed` or accepted by a provider, with the same content. */
export type Change = 'edited' | 'received' | 'signed'

interface Current {
  readonly event: NostrEvent
  readonly state: DocumentState
  /** The `created_at` of the newest event that a provider is known to hold, 0 without one. */
  heldDate: number
  /** The address of a relay that holds this event, one that counts if possible. */
  holder?: string | undefined
}

const isContentKey = ({ collection, id }: DocumentState): boolean => collection === RESERVED_COLLECTION && id.startsWith('key:')
const NOTHING: readonly string[] = []
const PROVIDERS_PATH = pathOf(RESERVED_COLLECTION, PROVIDERS_ID)
/** In seconds. Common relays refuse events older than three years. */
export const RENEWABLE_AFTER = 30 * 24 * 60 * 60

/** The user's own documents on one device (sections 6, 7 and 11). It never touches the network. */
export class Replica implements SyncSource {
  onedit: (() => void) | undefined
  /** What `export` returns for this document is different. */
  onchange: ((state: DocumentState, change: Change) => void) | undefined
  /** The data of this author had already been erased when this device got the key. */
  onstalekey: ((author: string) => void) | undefined
  /** When this device got its keys, in seconds. */
  adoptedAt = 0
  readonly #states = new Map<string, DocumentState>()
  /** By author, then by path. */
  readonly #current = new Map<string, Map<string, Current>>()
  /** Current events: id, then path. */
  readonly #paths = new Map<string, string>()
  readonly #newer = new Set<string>()
  /** The relays whose copies count. All of them, unless told otherwise. */
  #members: ReadonlySet<string> | undefined
  /** The same for the list of providers: a new device does not know the others. */
  #entryPoints: ReadonlySet<string> | undefined
  /** Paths whose state is in no event that a provider is known to hold. */
  readonly #pending = new Set<string>()
  /** Those among them that were edited here. The others only need two events to be merged into one. */
  readonly #edited = new Set<string>()
  readonly #dates: SigningDates
  readonly #clock: Clock
  readonly #now: () => number
  #codecs: readonly Codec[]

  constructor({ codecs, clock, now = Date.now, maxEventsPerSecond }: ReplicaOptions) {
    this.#dates = new SigningDates(maxEventsPerSecond)
    this.#codecs = codecs
    this.#clock = clock
    this.#now = now
  }

  /** Moves the documents to other keys. Nothing is lost: they are signed again when needed. */
  useCodecs(codecs: readonly Codec[]): void {
    const hasMoved = codecs[0]!.author !== this.#codecs[0]!.author
    this.#codecs = codecs
    if (hasMoved) this.#updateAll({ isEdit: true })
  }

  /**
   * Devices only look for documents at the members, and for the list of providers at the entry points: what others hold is not
   * safe. `isEdit` if the change was made here.
   */
  useProviders(members: ReadonlySet<string>, entryPoints: ReadonlySet<string>, options: { isEdit: boolean }): void {
    this.#members = members
    this.#entryPoints = entryPoints
    this.#updateAll(options)
  }

  state(collection: string, id: string): DocumentState | undefined {
    return this.#states.get(pathOf(collection, id))
  }

  /** Every state of a collection, or of all, deleted documents included. */
  states(collection?: string): DocumentState[] {
    return [...this.#states.values()].filter((state) => collection === undefined || state.collection === collection)
  }

  get(collection: string, id: string): JsonObject | null {
    return contentOf(this.state(collection, id))
  }

  set(collection: string, id: string, content: JsonObject): void {
    this.#write(setContent(this.state(collection, id), collection, id, content, this.#clock))
  }

  update(collection: string, id: string, patch: Patch): void {
    this.#write(updateContent(this.state(collection, id), collection, id, patch, this.#clock))
  }

  delete(collection: string, id: string): void {
    const state = this.state(collection, id)
    if (state) this.#write(deleteDocument(state, this.#clock))
  }

  channels(scope: Scope): Channel[] {
    return this.#codecs.map((codec) => {
      const authors = [codec.author!]
      const isGuide = scope === 'guide'
      return {
        filters: [
          { kinds: [DATA_KIND], authors, ...(isGuide && { '#d': [codec.address(RESERVED_COLLECTION, PROVIDERS_ID)] }) },
          { kinds: [VANISH_KIND], authors },
        ],
        authenticate: (url, challenge) => codec.sign!(authenticationTo(url, challenge, this.#now())),
        known: () => {
          const current = this.#currentOf(codec.author!)
          const events = isGuide ? [current.get(PROVIDERS_PATH)] : [...current.values()]
          return events.flatMap((one) => (one ? [one.event] : []))
        },
      }
    })
  }

  isCurrent(id: string): boolean {
    return this.#paths.has(id)
  }

  get pending(): number {
    return this.#pending.size
  }

  /** Those documents. */
  pendingStates(): DocumentState[] {
    return [...this.#pending].flatMap((path) => this.#states.get(path) ?? [])
  }

  isPending({ collection, id }: DocumentState): boolean {
    return this.#pending.has(pathOf(collection, id))
  }

  /** To call for each event that a provider sends. */
  receive(event: NostrEvent, holder = ''): 'erased' | void {
    if (this.#paths.has(event.id)) return this.confirm(event, holder)
    const codec = this.#codecs.find(({ author }) => author === event.pubkey)
    if (!codec) return
    const opened = codec.open(event)
    if (opened.status === 'erased') return event.created_at < this.adoptedAt ? this.onstalekey?.(event.pubkey) : this.#erase()
    if (opened.status === 'newer') this.#newer.add(tagValue(event, 'd')!)
    if (opened.status !== 'ok') return
    const { state } = opened
    const path = pathOf(state.collection, state.id)
    const hasChanged = this.#combine(path, state)
    const current = this.#currentOf(event.pubkey).get(path)
    if (replaces(event, current?.event)) this.#setCurrent(path, { event, state, heldDate: event.created_at, holder })
    else current!.heldDate = Math.max(current!.heldDate, event.created_at)
    this.#updatePending(path)
    this.onchange?.(this.#states.get(path)!, hasChanged ? 'received' : 'signed')
  }

  /** To call when a provider accepted an event of this replica. */
  confirm(event: NostrEvent, holder = ''): void {
    const path = this.#paths.get(event.id)
    if (path === undefined) return
    const current = this.#currentOf(event.pubkey).get(path)!
    if (current.holder !== undefined && (this.#isHeld(path, current) || !this.#counts(path, holder))) return
    current.holder = holder
    current.heldDate = Math.max(current.heldDate, event.created_at)
    this.#updatePending(path)
    this.onchange?.(this.#states.get(path)!, 'signed')
  }

  /** What to keep on the device, to give back to `absorb` later or in another tab. */
  export(collection: string, id: string): StoredDocument {
    const path = pathOf(collection, id)
    const state = this.#states.get(path)!
    const events = this.#codecs.flatMap(({ author }) => {
      const current = this.#currentOf(author!).get(path)
      if (!current) return []
      const { event, heldDate, holder } = current
      return [
        {
          event: { ...event },
          heldDate,
          ...(holder !== undefined && { holder }),
          ...(!isSame(current.state, state) && { state: serializeState(current.state) }),
        },
      ]
    })
    return { state: serializeState(state), events }
  }

  /**
   * Merges a document kept on the device, and tells whether its content changed. Edits that nobody sent count as made here if
   * this is the start of the program: otherwise the tab that made them is about to send them.
   */
  absorb(stored: StoredDocument, { isStart = false } = {}): boolean {
    const state = parseState(stored.state)
    if (!state || state === 'newer') return false
    const path = pathOf(state.collection, state.id)
    const hasChanged = this.#combine(path, state)
    for (const { event, state: text, heldDate, holder } of stored.events) {
      if (!this.#codecs.some(({ author }) => author === event.pubkey)) continue
      const carried = text === undefined ? state : parseState(text)
      if (!carried || carried === 'newer') continue
      const current = this.#currentOf(event.pubkey).get(path)
      if (current && !replaces(event, current.event)) {
        current.heldDate = Math.max(current.heldDate, heldDate)
        if (event.id === current.event.id && holder !== undefined && !this.#isHeld(path, current)) current.holder = holder
        continue
      }
      this.#setCurrent(path, { event, state: carried, heldDate: Math.max(heldDate, current?.heldDate ?? 0), holder })
    }
    this.#updatePending(path)
    if (isStart && this.#pending.has(path)) this.#edited.add(path)
    return hasChanged
  }

  renew(event: NostrEvent, deletedAt?: number): boolean {
    const codec = this.#codecs[0]!
    const now = this.#now()
    if (!this.isCurrent(event.id) || (deletedAt === undefined && event.created_at > now / 1000 - RENEWABLE_AFTER)) return false
    const opened = codec.open(event)
    if (opened.status !== 'ok') return false
    const path = pathOf(opened.state.collection, opened.state.id)
    const current = this.#currentOf(codec.author!).get(path)!
    this.#setSigned(path, { ...current, event: codec.seal(current.state, this.#dates.next(Math.max(event.created_at, deletedAt ?? 0), now)), holder: undefined })
    return true
  }

  /**
   * The events every provider should hold. Those that do not carry the merged state are signed again.
   *
   * With `onlyEdited`, only those that carry edits made here and that no provider holds.
   */
  outgoing({ onlyEdited = false, scope = 'all' }: { onlyEdited?: boolean; scope?: Scope } = {}): Outgoing[] {
    if (scope === 'guide') {
      const providers = this.#states.get(PROVIDERS_PATH)
      return this.#sign(providers ? [providers] : []).map((event) => ({ event, needs: NOTHING }))
    }
    const edited = [...this.#edited].map((path) => this.#states.get(path)!)
    if (onlyEdited && !edited.some(isContentKey)) return this.#sign(edited).map((event) => ({ event, needs: NOTHING }))
    const states = [...this.#states.values()]
    const reserved = this.#sign(states.filter((state) => state.collection === RESERVED_COLLECTION && !isContentKey(state)))
    const others = this.#sign(states.filter((state) => state.collection !== RESERVED_COLLECTION))
    // A content key must not arrive before the removals it takes into account (section 10.5).
    const needs = reserved.map(({ id }) => id)
    return [
      ...[...reserved, ...others].map((event) => ({ event, needs: NOTHING })),
      ...this.#sign(states.filter(isContentKey)).map((event) => ({ event, needs })),
    ]
  }

  /** The events every provider should hold, to send in this order. */
  events(): NostrEvent[] {
    return this.outgoing().map(({ event }) => event)
  }

  /** Documents that cannot be sent: too large once merged, or written by a later version. */
  blocked(): DocumentState[] {
    return [...this.#states.values()].filter((state) => this.#isBlocked(state))
  }

  protected combine(known: DocumentState, received: DocumentState): DocumentState {
    return merge(known, received)
  }

  /** Tells whether this device learned something. */
  #combine(path: string, state: DocumentState): boolean {
    for (const stamp of stampsOf(state)) this.#clock.observe(stamp)
    const known = this.#states.get(path)
    const combined = known ? this.combine(known, state) : state
    if (known && isSame(known, combined)) return false
    this.#states.set(path, combined)
    return true
  }

  #sign(states: readonly DocumentState[]): NostrEvent[] {
    const codec = this.#codecs[0]!
    const events: NostrEvent[] = []
    for (const state of states) {
      if (this.#isBlocked(state)) continue
      const path = pathOf(state.collection, state.id)
      let last = this.#currentOf(codec.author!).get(path)
      if (this.#pending.has(path)) {
        const heldDate = last?.heldDate ?? 0
        if (last && last.holder === undefined && isMisdated(last.event, heldDate, this.#now())) last = undefined
        if (!last || !isSame(last.state, state)) {
          last = { event: codec.seal(state, this.#dates.next(last?.event.created_at ?? heldDate, this.#now())), state, heldDate }
          this.#setSigned(path, last)
        }
      }
      events.push(last!.event)
    }
    return events
  }

  #setSigned(path: string, current: Current): void {
    this.#setCurrent(path, current)
    this.#updatePending(path)
    this.onchange?.(this.#states.get(path)!, 'signed')
  }

  #setCurrent(path: string, current: Current): void {
    const events = this.#currentOf(current.event.pubkey)
    const previous = events.get(path)
    if (previous) this.#paths.delete(previous.event.id)
    this.#paths.set(current.event.id, path)
    events.set(path, current)
  }

  #counts(path: string, url: string): boolean {
    return (path === PROVIDERS_PATH ? this.#entryPoints : this.#members)?.has(url) ?? true
  }

  #isHeld(path: string, { holder }: Current): boolean {
    return holder !== undefined && this.#counts(path, holder)
  }

  #updateAll({ isEdit }: { isEdit: boolean }): void {
    for (const path of this.#states.keys()) {
      this.#updatePending(path)
      if (isEdit && this.#pending.has(path)) this.#edited.add(path)
    }
  }

  #updatePending(path: string): void {
    const current = this.#currentOf(this.#codecs[0]!.author!).get(path)
    if (current && this.#isHeld(path, current) && isSame(current.state, this.#states.get(path)!)) {
      this.#pending.delete(path)
      this.#edited.delete(path)
    } else this.#pending.add(path)
  }

  #isBlocked(state: DocumentState): boolean {
    const codec = this.#codecs[0]!
    return !codec.fits(state) || (this.#newer.size > 0 && this.#newer.has(codec.address(state.collection, state.id)))
  }

  #write(state: DocumentState): void {
    if (!this.#codecs[0]!.fits(state)) throw new DocumentTooLargeError(state.collection, state.id)
    const path = pathOf(state.collection, state.id)
    if (this.#states.get(path) === state) return
    this.#states.set(path, state)
    this.#pending.add(path)
    this.#edited.add(path)
    this.onchange?.(state, 'edited')
    this.onedit?.()
  }

  #erase(): 'erased' {
    for (const part of [this.#states, this.#current, this.#paths, this.#newer, this.#pending, this.#edited]) part.clear()
    return 'erased'
  }

  #currentOf(author: string): Map<string, Current> {
    let current = this.#current.get(author)
    if (!current) this.#current.set(author, (current = new Map()))
    return current
  }
}
