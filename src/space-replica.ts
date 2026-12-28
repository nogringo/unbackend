import type { Codec, Opened } from './codec.js'
import { DocumentTooLargeError, NotAnEditorError } from './errors.js'
import type { JsonObject } from './json.js'
import {
  authenticationTo, dateAfter, isMisdated, MAX_SECONDS_AHEAD, replaces, SigningDates, SPACE_KIND, tagValue, VANISH_KIND, type EventTemplate, type NostrEvent,
} from './nostr.js'
import type { Filter } from './relay.js'
import { RENEWABLE_AFTER, type Change, type StoredEvent } from './replica.js'
import { arrivalAt, type Role, type SpaceEventCodec, type SpaceInfo } from './space-event.js'
import { Clock, stampTime, type Stamp } from './stamp.js'
import {
  contentOf, covers, deleteDocument, exists, isSame, mapStamps, merge, mergeAll, parseState, serializeState, setContent, stampsOf, updateContent,
  type DocumentState, type Patch,
} from './state.js'
import type { Channel, Outgoing, Scope, SyncSource } from './sync.js'

const DAY = 24 * 60 * 60 * 1000
/** Relays limit the length of a filter. */
const MAX_VALUES_PER_FILTER = 100
const NOTHING: readonly string[] = []

interface Received {
  readonly event: NostrEvent
  readonly opened: Opened
  /** A relay that holds it, one of the space if possible. */
  readonly holder?: string | undefined
}

/** The current space event, and the last one that this seat could read. */
interface SpaceList {
  readonly event: NostrEvent
  readonly readable: NostrEvent
  readonly info: SpaceInfo
  readonly holder?: string | undefined
}

/** How the member list is kept on the device. */
export type StoredSpaceList = {
  readonly event: StoredEvent
  readonly readable?: StoredEvent
  readonly holder?: string
  /** Every content key received, even those that are not listed anymore. */
  readonly contentKeys: readonly string[]
}

/** How a document of a space is kept on the device. */
export type StoredSpaceDocument = {
  /** What the device holds as an editor. */
  readonly state?: string
  readonly heldDate?: number
  readonly events: readonly {
    readonly event: StoredEvent
    /** `ok`, unless told otherwise. */
    readonly status?: Exclude<Opened['status'], 'ok' | 'erased'>
    /** What it carries, when it is not the state above. */
    readonly state?: string
    readonly contentKey?: string
    readonly holder?: string
  }[]
}

/** What a visitor wants to read: documents by address, and whole collections. */
export interface Wants {
  readonly addresses: readonly string[]
  readonly collections: readonly string[]
}

const slotOf = (author: string, address: string): string => `${author}:${address}`

export interface SpaceReplicaOptions {
  readonly codec: Codec
  readonly spaceCodec: SpaceEventCodec
  readonly public: boolean
  /** A clock of its own: a space can turn it back (section 10.3). */
  readonly clock: Clock
  readonly now?: () => number
  /** Has to be lower than what a provider sends in one page. */
  readonly maxEventsPerSecond?: number
  /** For someone who does not read everything. */
  readonly wants?: () => Wants
  /** Answers the relays that ask who reads. The seat does, unless told otherwise. */
  readonly prove?: (template: EventTemplate) => NostrEvent
}

/** The documents of a space on the device of a member or a visitor (sections 10.3, 10.4 and 10.8). */
export class SpaceReplica implements SyncSource {
  onedit: (() => void) | undefined
  /** What `exportDocument` returns for this address is different. */
  onchange: ((address: string, change: Change) => void) | undefined
  /** The list of members, or what `exportList` returns, is different. */
  onlist: (() => void) | undefined
  /** Gets every valid space event that a provider holds, even if it is not the current one. */
  onspaceevent: ((event: NostrEvent) => void) | undefined
  /** Signs the space event again, if this is the device of the owner. Tells whether it did. */
  renewSpace: ((deletedAt?: number) => boolean) | undefined
  /** Gets the seats that someone uses, if this is the device of the owner. */
  onarrival: ((seat: string) => void) | undefined
  /** Someone who was removed may have the current content key: nothing new can be signed until the next one. */
  isWaiting = false
  /** This is a device of the owner, and the list that it has should not be sent: another one is on its way. */
  isListWrong = false
  readonly #codec: Codec
  readonly #spaceCodec: SpaceEventCodec
  readonly #isPublic: boolean
  readonly #clock: Clock
  readonly #now: () => number
  readonly #wants: (() => Wants) | undefined
  readonly #prove: ((template: EventTemplate) => NostrEvent) | undefined
  readonly #dates: SigningDates
  /** By address, then by author. */
  readonly #events = new Map<string, Map<string, Received>>()
  /** Current documents events: id, then address. */
  readonly #addresses = new Map<string, string>()
  /** By address, the `created_at` of the newest event of this seat that a provider is known to hold. */
  readonly #heldDates = new Map<string, number>()
  /** What this device holds as an editor. It is kept, unused, while the device is not one. */
  readonly #states = new Map<string, DocumentState>()
  readonly #contentKeys = new Set<string>()
  /** Where a later version of the format was seen: nothing may be replaced there (section 14). */
  readonly #newer = new Set<string>()
  /** Events of the others that a provider finds too old: this seat signs their content. */
  readonly #tooOld = new Set<string>()
  /** Addresses where something changed since the last signature. */
  readonly #unchecked = new Set<string>()
  /** Addresses whose content no provider of the space is known to hold. */
  readonly #pending = new Set<string>()
  /** Those among them that were edited here. */
  readonly #edited = new Set<string>()
  /** What replaces the events of those who leave: to send before the list that excludes them. */
  readonly #handedOver = new Set<string>()
  /** The relays of the space. Every copy counts without them. */
  #members: ReadonlySet<string> | undefined
  /** No stamp, nor date of an event of this seat, is later. */
  #latestTime = 0
  /** Stamps that a wrong clock gave, and what took their place: the device can still hold them. */
  readonly #replacements = new Map<Stamp, Stamp>()
  #list: SpaceList | undefined
  /** Relays that were seen to hold the current space event since the program started. */
  readonly #listHolders = new Set<string>()
  /** The latest list that this device saw, if it does not include this seat and there was none to read before. */
  #exclusion: { readonly event: NostrEvent; readonly holder: string | undefined } | undefined
  /** Tells the owner that this seat is used. */
  #arrival: NostrEvent | undefined

  constructor({ codec, spaceCodec, public: isPublic, clock, now = Date.now, maxEventsPerSecond, wants, prove = codec.sign }: SpaceReplicaOptions) {
    this.#codec = codec
    this.#spaceCodec = spaceCodec
    this.#isPublic = isPublic
    this.#clock = clock
    this.#now = now
    this.#dates = new SigningDates(maxEventsPerSecond)
    this.#wants = wants
    this.#prove = prove
  }

  /** The public key of the seat, if there is one. */
  get author(): string | undefined {
    return this.#codec.author
  }

  get info(): SpaceInfo | undefined {
    return this.#list?.info
  }

  get spaceEvent(): NostrEvent | undefined {
    return this.#list?.event
  }

  /** A provider of the space holds the list of members. */
  get isListHeld(): boolean {
    return this.#list?.holder !== undefined && this.#counts(this.#list.holder)
  }

  isListOn(url: string): boolean {
    return this.#listHolders.has(url)
  }

  /** The current list does not include this seat, a former one did. */
  get isExcluded(): boolean {
    return this.#list !== undefined && this.#list.event !== this.#list.readable
  }

  /** This seat is not in the list, or has no list to read. */
  get isOutside(): boolean {
    return this.#list ? this.role === undefined : this.#exclusion !== undefined
  }

  get role(): Role | undefined {
    if (!this.#list || this.isExcluded || this.#codec.author === undefined) return undefined
    return this.#list.info.members.get(this.#codec.author)?.role
  }

  /** The seats whose documents count. */
  get editors(): string[] {
    return [...(this.#list?.info.members ?? [])].filter(([, { role }]) => role === 'editor').map(([seat]) => seat)
  }

  get pending(): number {
    return this.#pending.size
  }

  /** What other providers hold is not safe: the members do not look there. */
  useProviders(members: ReadonlySet<string>): void {
    this.#members = members
    for (const address of this.#states.keys()) this.#updatePending(address)
  }

  receiveSpace(event: NostrEvent, holder?: string): void {
    if (event.id === this.#list?.event.id) return this.#holdList(holder)
    const opened = this.#spaceCodec.open(event)
    if (opened.status === 'invalid' || opened.status === 'erased') return
    if (holder !== undefined) this.onspaceevent?.(event)
    const isReadable = opened.status === 'ok' && opened.info.public === this.#isPublic
    if (!replaces(event, this.#list?.event ?? this.#exclusion?.event)) {
      // It comes from a provider that is late: it only says how to read what this seat could read.
      if (!this.#list && isReadable) this.#useList({ ...this.#exclusion!, readable: event, info: opened.info })
      return
    }
    if (opened.status !== 'newer') this.#holdOnly(holder)
    if (opened.status === 'excluded') {
      if (this.#list) this.#list = { ...this.#list, event, holder }
      else this.#exclusion = { event, holder }
      this.#listChanged()
    }
    if (isReadable) this.#useList({ event, readable: event, info: opened.info, holder })
  }

  receive(event: NostrEvent, holder = ''): 'erased' | void {
    if (event.pubkey === this.#spaceCodec.owner) {
      if (event.kind === VANISH_KIND) return this.#spaceCodec.open(event).status === 'erased' ? 'erased' : undefined
      return this.receiveSpace(event, holder)
    }
    const address = tagValue(event, 'd')
    if (address === '') return this.#receiveArrival(event)
    if (!address || !this.#isEditor(event.pubkey)) return
    const known = this.#events.get(address)?.get(event.pubkey)
    if (known?.event.id === event.id) return this.confirm(event, holder)
    const opened = this.#codec.open(event, [...this.#contentKeys])
    if (opened.status === 'invalid' || this.#isRefused(event, opened)) return
    if (opened.status === 'newer') this.#newer.add(slotOf(event.pubkey, address))
    this.#noteHeld(address, event)
    // An older event is merged too: a device that did not see the current one wrote it, and sending the current one erases it.
    if (replaces(event, known?.event)) this.#store(address, { event, opened, holder })
    if (opened.status === 'ok') this.#accept(address, opened.state)
    this.#changed(address, 'received')
  }

  /** To call when a provider accepted an event of this replica, or was seen to hold it. */
  confirm(event: NostrEvent, holder = ''): void {
    if (event.id === this.#list?.event.id) return this.#holdList(holder)
    const address = this.#addresses.get(event.id)
    if (address === undefined) return
    const known = this.#events.get(address)!.get(event.pubkey)!
    this.#noteHeld(address, event)
    if (known.holder !== undefined && (this.#counts(known.holder) || !this.#counts(holder))) return
    this.#events.get(address)!.set(event.pubkey, { ...known, holder })
    this.#changed(address, 'signed')
  }

  isCurrent(id: string): boolean {
    return this.#addresses.has(id) || id === this.#list?.event.id || id === this.#arrival?.id
  }

  channels(scope: Scope): Channel[] {
    const replica = this
    return [
      {
        get filters() {
          return replica.#filters(scope)
        },
        authenticate: (url, challenge) => this.#prove?.(authenticationTo(url, challenge, this.#now())),
        known: () => this.#knownEvents(),
      },
    ]
  }

  /** Those of every document that this device has something about. */
  addresses(): string[] {
    return [...new Set([...this.#states.keys(), ...this.#events.keys()])]
  }

  state(collection: string, id: string): DocumentState | undefined {
    return this.stateAt(this.#codec.address(collection, id))
  }

  stateAt(address: string): DocumentState | undefined {
    if (this.role === 'editor') return this.#states.get(address)
    return (this.isExcluded ? this.#states.get(address) : undefined) ?? this.#shared(address)
  }

  /** Every state of a collection, or of all, deleted documents included. */
  states(collection?: string): DocumentState[] {
    return this.addresses()
      .map((address) => this.stateAt(address))
      .filter((state) => state !== undefined)
      .filter((state) => collection === undefined || state.collection === collection)
  }

  get(collection: string, id: string): JsonObject | null {
    return contentOf(this.state(collection, id))
  }

  set(collection: string, id: string, content: JsonObject): void {
    this.#write(collection, id, (state) => setContent(state, collection, id, content, this.#clock))
  }

  update(collection: string, id: string, patch: Patch): void {
    this.#write(collection, id, (state) => updateContent(state, collection, id, patch, this.#clock))
  }

  delete(collection: string, id: string): void {
    this.#write(collection, id, (state) => state && deleteDocument(state, this.#clock))
  }

  /**
   * The events every provider should hold, to send in this order: the space event, without which the rest may not be readable,
   * then what says that this seat is used, its documents, and those of the other editors, whose devices may be gone.
   * An edit already published by an editor is not signed again.
   */
  outgoing({ onlyEdited = false, scope = 'all' }: { onlyEdited?: boolean; scope?: Scope } = {}): Outgoing[] {
    if (!this.#list || this.role === undefined) return []
    const list = this.isListWrong ? [] : [{ event: this.#list.event, needs: NOTHING, isOptional: !this.#isOwner }]
    if (scope === 'guide') return list
    if (!this.#isOwner) list.push({ event: (this.#arrival ??= this.#arrive()), needs: NOTHING, isOptional: true })
    if (this.role === 'viewer') return list
    if (!this.isWaiting) this.#sign()
    const first: Outgoing[] = []
    const own: Outgoing[] = []
    const others: Outgoing[] = []
    for (const address of onlyEdited ? new Set([...this.#handedOver, ...this.#edited]) : this.#events.keys())
      for (const [author, { event }] of this.#events.get(address) ?? []) {
        if (!this.#isEditor(author) || this.#newer.has(slotOf(author, address))) continue
        if (author !== this.#codec.author) others.push({ event, needs: NOTHING, isOptional: true })
        else (this.#handedOver.has(address) ? first : own).push({ event, needs: NOTHING })
      }
    return [...first, ...list, ...own, ...(onlyEdited ? [] : others)]
  }

  /** What `outgoing` gives, without the details. */
  events(): NostrEvent[] {
    return this.outgoing().map(({ event }) => event)
  }

  /**
   * To call before a list that excludes these seats is published: this seat signs what only they published, so that it stays
   * readable. They can read it, so it only has what the keys of the current list already opened.
   */
  handOver(leaving: readonly string[]): void {
    if (this.role !== 'editor' || leaving.includes(this.#codec.author!)) return
    for (const [address, authors] of this.#events) {
      if (!leaving.some((seat) => authors.has(seat))) continue
      const published = this.#shared(address, (_event, contentKey) => this.isListed(contentKey))
      if (!published || this.#isBlocked(address, published)) continue
      const left = this.#shared(
        address,
        ({ id, pubkey }, contentKey) => this.isListed(contentKey) && !leaving.includes(pubkey) && !this.#tooOld.has(id),
      )
      if (left && covers(left, published)) continue
      this.#seal(address, published, this.#ownDate(address))
      this.#handedOver.add(address)
    }
  }

  renew(event: NostrEvent, deletedAt?: number): boolean {
    if (!this.isCurrent(event.id) || (deletedAt === undefined && event.created_at > this.#now() / 1000 - RENEWABLE_AFTER)) return false
    if (event.id === this.#arrival?.id) {
      this.#arrival = this.#arrive(Math.max(event.created_at, deletedAt ?? 0))
      return true
    }
    const address = this.#addresses.get(event.id)
    if (address === undefined) return this.renewSpace?.(deletedAt) ?? false
    if (this.role !== 'editor') return false
    const { opened } = this.#events.get(address)!.get(event.pubkey)!
    if (event.pubkey !== this.#codec.author) {
      if (this.#tooOld.has(event.id)) return false
      this.#tooOld.add(event.id)
      this.#unchecked.add(address)
      return true
    }
    if (opened.status !== 'ok') return false
    this.#seal(address, opened.state, Math.max(event.created_at, deletedAt ?? 0))
    return true
  }

  /** Documents that cannot be sent: too large once merged, or written by a later version. */
  blocked(): DocumentState[] {
    return [...this.#states].filter(([address, state]) => this.#isBlocked(address, state)).map(([, state]) => state)
  }

  /** What to keep on the device, to give back to `absorbList` later or in another tab. */
  exportList(): StoredSpaceList | undefined {
    if (!this.#list) return undefined
    const { event, readable, holder } = this.#list
    return {
      event: { ...event }, ...(event !== readable && { readable: { ...readable } }), ...(holder !== undefined && { holder }), contentKeys: [...this.#contentKeys],
    }
  }

  /** To call before the documents are absorbed. */
  absorbList({ event, readable = event, holder, contentKeys }: StoredSpaceList): void {
    if (contentKeys.some((key) => !this.#contentKeys.has(key))) {
      for (const key of contentKeys) this.#contentKeys.add(key)
      this.#retryLocked()
    }
    if (event.id === this.#list?.event.id) return this.#holdList(holder)
    if (!replaces(event, this.#list?.event)) return
    const opened = this.#spaceCodec.open(readable)
    if (opened.status !== 'ok' || opened.info.public !== this.#isPublic) return
    this.#holdOnly(holder)
    this.#useList({ event, readable, info: opened.info, holder })
  }

  exportDocument(address: string): StoredSpaceDocument {
    const state = this.#states.get(address)
    const heldDate = this.#heldDates.get(address)
    const events = [...(this.#events.get(address)?.values() ?? [])].map(({ event, opened, holder }) => ({
      event: { ...event },
      ...(holder !== undefined && { holder }),
      ...(opened.status !== 'ok' ? { status: opened.status as 'locked' } : {
        ...((!state || !isSame(opened.state, state)) && { state: serializeState(opened.state) }),
        ...(opened.contentKey !== undefined && { contentKey: opened.contentKey }),
      }),
    }))
    return { ...(state && { state: serializeState(state) }), ...(heldDate !== undefined && { heldDate }), events }
  }

  /**
   * Merges a document kept on the device, and tells whether what it shows can have changed. Edits that nobody sent count as made
   * here if this is the start of the program: otherwise the tab that made them is about to send them.
   */
  absorbDocument(address: string, { state: text, heldDate = 0, events }: StoredSpaceDocument, { isStart = false } = {}): boolean {
    const before = this.stateAt(address)
    const stored = readState(text)
    const state = stored && this.#withRightStamps(stored)
    if (heldDate > (this.#heldDates.get(address) ?? 0)) this.#heldDates.set(address, heldDate)
    if (state) {
      for (const stamp of stampsOf(state)) this.#clock.observe(stamp)
      this.#keep(address, state)
    }
    for (const { event, status, state: other, contentKey, holder } of events) {
      const known = this.#events.get(address)?.get(event.pubkey)
      if (known?.event.id === event.id) {
        if (holder !== undefined && !this.#isHeld(known)) this.#events.get(address)!.set(event.pubkey, { ...known, holder })
        continue
      }
      if (!replaces(event, known?.event)) continue
      const carried = other === undefined ? stored : readState(other)
      const opened: Opened = status || !carried ? { status: status ?? 'invalid' } : { status: 'ok', state: carried, contentKey }
      if (status === 'newer') this.#newer.add(slotOf(event.pubkey, address))
      this.#store(address, { event, opened, holder })
      if (opened.status === 'ok') this.#accept(address, opened.state)
    }
    this.#updatePending(address)
    if (isStart && this.#pending.has(address)) this.#edited.add(address)
    const after = this.stateAt(address)
    return after !== before && !(after && before && isSame(after, before))
  }

  /** New members only get the listed keys: an event under an older one does not count as published. */
  protected isListed(contentKey: string | undefined): boolean {
    return this.#isPublic || (contentKey !== undefined && this.#list!.info.contentKeys.includes(contentKey))
  }

  /** Whether the event of this seat still shows what was deleted. */
  protected leavesContentBehind(own: Opened | undefined, state: DocumentState): boolean {
    if (own?.status !== 'ok' || exists(state)) return false
    return [...own.state.fields.values()].some((entry) => entry.length === 2 && entry[0] < state.deleted!)
  }

  #useList(list: SpaceList): void {
    this.#list = list
    for (const key of list.info.contentKeys) this.#contentKeys.add(key)
    this.#retryLocked()
    if (this.role === 'editor') for (const address of this.#events.keys()) this.#keep(address, this.#shared(address))
    this.#listChanged()
  }

  #listChanged(): void {
    for (const address of this.#states.keys()) {
      this.#unchecked.add(address)
      this.#updatePending(address)
    }
    this.onlist?.()
  }

  get #isOwner(): boolean {
    return this.renewSpace !== undefined
  }

  #arrive(previousDate = 0): NostrEvent {
    return this.#codec.sign!(arrivalAt(dateAfter(previousDate, this.#now())))
  }

  #receiveArrival(event: NostrEvent): void {
    const { pubkey } = event
    if (!this.#list?.info.members.has(pubkey) || !this.#spaceCodec.isArrival(event)) return
    if (pubkey !== this.#codec.author) this.onarrival?.(pubkey)
    else if (replaces(event, this.#arrival)) this.#arrival = event
  }

  #holdOnly(holder: string | undefined): void {
    this.#listHolders.clear()
    if (holder !== undefined) this.#listHolders.add(holder)
  }

  #holdList(holder: string | undefined): void {
    if (holder !== undefined) this.#listHolders.add(holder)
    if (!this.#list || holder === undefined || holder === this.#list.holder || this.isListHeld) return
    this.#list = { ...this.#list, holder }
    this.onspaceevent?.(this.#list.event)
    this.onlist?.()
  }

  #filters(scope: Scope): Filter[] {
    const { owner } = this.#spaceCodec
    const filters: Filter[] = [{ kinds: [SPACE_KIND], authors: [owner] }, { kinds: [VANISH_KIND], authors: [owner] }]
    const authors = this.editors.sort()
    if (scope === 'guide' || this.isExcluded || authors.length === 0) return filters
    const documents = { kinds: [SPACE_KIND], authors }
    // The filter of the documents gives those of the editors.
    const viewers = [...this.#list!.info.members.keys()].filter((seat) => !authors.includes(seat) && (this.#isOwner || seat === this.author)).sort()
    if (viewers.length > 0) filters.push({ kinds: [SPACE_KIND], authors: viewers, '#d': [''] })
    if (!this.#wants) return [...filters, documents]
    const { addresses, collections } = this.#wants()
    for (const [tag, values] of [['#d', addresses], ['#c', collections]] as const)
      for (let i = 0; i < values.length; i += MAX_VALUES_PER_FILTER) filters.push({ ...documents, [tag]: values.slice(i, i + MAX_VALUES_PER_FILTER) })
    return filters
  }

  *#knownEvents(): Generator<NostrEvent> {
    if (this.#list) yield this.#list.event
    if (this.#arrival) yield this.#arrival
    for (const authors of this.#events.values()) for (const { event } of authors.values()) yield event
  }

  #sign(): void {
    this.#replaceFutureStamps()
    for (const address of this.#unchecked) {
      const state = this.#states.get(address)
      if (!state || this.#isBlocked(address, state)) continue
      const own = this.#events.get(address)?.get(this.#codec.author!)
      const published = this.#shared(address, ({ id }, contentKey) => this.isListed(contentKey) && !this.#tooOld.has(id))
      if (published && covers(published, state) && !this.leavesContentBehind(own?.opened, state)) continue
      this.#seal(address, state, this.#ownDate(address))
    }
    this.#unchecked.clear()
  }

  /** The date of the last event of this seat there. */
  #ownDate(address: string): number {
    return this.#events.get(address)?.get(this.#codec.author!)?.event.created_at ?? this.#heldDates.get(address) ?? 0
  }

  #seal(address: string, state: DocumentState, previousDate: number): void {
    const contentKey = this.#list!.info.contentKeys.at(-1)
    const event = this.#codec.seal(state, this.#dates.next(previousDate, this.#now()), contentKey)
    this.#store(address, { event, opened: { status: 'ok', state, contentKey } })
    this.#changed(address, 'signed')
  }

  #isEditor(seat: string): boolean {
    return this.#list?.info.members.get(seat)?.role === 'editor'
  }

  #counts(holder: string): boolean {
    return this.#members?.has(holder) ?? true
  }

  #isHeld({ holder }: Received): boolean {
    return holder !== undefined && this.#counts(holder)
  }

  #shared(address: string, accepts: (event: NostrEvent, contentKey: string | undefined, received: Received) => boolean = () => true): DocumentState | undefined {
    const states: DocumentState[] = []
    for (const [author, received] of this.#events.get(address) ?? []) {
      const { event, opened } = received
      if (opened.status === 'ok' && this.#isEditor(author) && accepts(event, opened.contentKey, received)) states.push(opened.state)
    }
    return mergeAll(states)
  }

  #accept(address: string, state: DocumentState): void {
    for (const stamp of stampsOf(state)) this.#clock.observe(stamp)
    if (this.role === 'editor') this.#keep(address, state)
  }

  #keep(address: string, state: DocumentState | undefined): void {
    if (!state) return
    const known = this.#states.get(address)
    this.#setState(address, known ? merge(known, state) : state)
  }

  #setState(address: string, state: DocumentState): void {
    this.#states.set(address, state)
    this.#unchecked.add(address)
    this.#noteTime(state)
  }

  #store(address: string, received: Received): void {
    const { event } = received
    let authors = this.#events.get(address)
    if (!authors) this.#events.set(address, (authors = new Map()))
    const previous = authors.get(event.pubkey)
    if (previous) this.#addresses.delete(previous.event.id)
    authors.set(event.pubkey, received)
    this.#addresses.set(event.id, address)
    this.#unchecked.add(address)
    if (event.pubkey === this.#codec.author) this.#latestTime = Math.max(this.#latestTime, event.created_at * 1000)
  }

  #changed(address: string, change: Change): void {
    this.#updatePending(address)
    this.onchange?.(address, change)
  }

  #updatePending(address: string): void {
    const state = this.role === 'editor' ? this.#states.get(address) : undefined
    const held = state && this.#shared(address, (_event, _contentKey, received) => this.#isHeld(received))
    if (state && !(held && covers(held, state))) return void this.#pending.add(address)
    this.#pending.delete(address)
    this.#edited.delete(address)
  }

  #noteHeld(address: string, event: NostrEvent): void {
    if (event.pubkey === this.#codec.author) this.#heldDates.set(address, Math.max(this.#heldDates.get(address) ?? 0, event.created_at))
  }

  #retryLocked(): void {
    for (const [address, authors] of this.#events)
      for (const received of authors.values()) {
        if (received.opened.status !== 'locked') continue
        const opened = this.#codec.open(received.event, [...this.#contentKeys])
        if (opened.status === 'locked') continue
        if (opened.status === 'invalid' || this.#isRefused(received.event, opened)) this.#forget(address, received.event)
        else {
          if (opened.status === 'newer') this.#newer.add(slotOf(received.event.pubkey, address))
          this.#store(address, { ...received, opened })
          if (opened.status === 'ok') this.#accept(address, opened.state)
        }
        this.#changed(address, 'received')
      }
  }

  #forget(address: string, event: NostrEvent): void {
    this.#events.get(address)!.delete(event.pubkey)
    this.#addresses.delete(event.id)
    this.#unchecked.add(address)
  }

  #isBlocked(address: string, state: DocumentState): boolean {
    if (!this.#codec.fits(state)) return true
    return this.#newer.size > 0 && this.editors.some((editor) => this.#newer.has(slotOf(editor, address)))
  }

  #write(collection: string, id: string, change: (state: DocumentState | undefined) => DocumentState | undefined): void {
    if (this.role !== 'editor') throw new NotAnEditorError()
    const address = this.#codec.address(collection, id)
    const known = this.#states.get(address)
    const state = change(known)
    if (!state || state === known) return
    if (!this.#codec.fits(state)) throw new DocumentTooLargeError(collection, id)
    this.#setState(address, state)
    this.#edited.add(address)
    this.#changed(address, 'edited')
    this.onedit?.()
  }

  /** Another member could block a document with stamps from the future. This seat only has to date them again. */
  #isRefused(event: NostrEvent, opened: Opened): boolean {
    return opened.status === 'ok' && event.pubkey !== this.#codec.author && this.#isAhead(opened.state)
  }

  #isAhead(state: DocumentState, now = this.#now()): boolean {
    return [...stampsOf(state)].some((stamp) => stampTime(stamp) > now + DAY)
  }

  /** The time of this device, unless its clock is late: providers refuse events from the future, so those they hold tell. */
  #likelyTime(): number {
    let seconds = this.#list!.event.created_at
    for (const date of this.#heldDates.values()) seconds = Math.max(seconds, date)
    for (const authors of this.#events.values())
      for (const { event, holder } of authors.values()) if (holder !== undefined) seconds = Math.max(seconds, event.created_at)
    return Math.max(this.#now(), seconds * 1000)
  }

  *#knownStates(): Generator<DocumentState> {
    yield* this.#states.values()
    for (const authors of this.#events.values()) for (const { opened } of authors.values()) if (opened.status === 'ok') yield opened.state
  }

  /** The others ignore edits dated by a clock that was far ahead: date them again once it is right. */
  #replaceFutureStamps(): void {
    if (this.#latestTime <= this.#now() + MAX_SECONDS_AHEAD * 1000) return
    const now = this.#likelyTime()
    for (const [address, authors] of this.#events) {
      const own = authors.get(this.#codec.author!)
      if (!own) continue
      const isAhead = own.opened.status === 'ok' && this.#isAhead(own.opened.state, now)
      if (own.holder === undefined && (isAhead || isMisdated(own.event, 0, now))) this.#forget(address, own.event)
      else if (isAhead) this.#store(address, { ...own, opened: { status: 'invalid' } })
    }
    const ahead = [...this.#states].filter(([, state]) => this.#isAhead(state, now))
    if (ahead.length === 0) return
    const late = new Set<Stamp>()
    this.#clock.reset()
    for (const state of this.#knownStates())
      for (const stamp of stampsOf(state)) {
        if (stampTime(stamp) > now + DAY) late.add(stamp)
        else this.#clock.observe(stamp)
      }
    for (const stamp of [...late].sort()) this.#replacements.set(stamp, this.#clock.next())
    for (const [address, state] of ahead) {
      this.#setState(address, this.#withRightStamps(state))
      this.#keep(address, this.#shared(address))
      this.#changed(address, 'signed')
    }
    this.#latestTime = 0
    for (const state of this.#states.values()) this.#noteTime(state)
  }

  #withRightStamps(state: DocumentState): DocumentState {
    return this.#replacements.size === 0 ? state : mapStamps(state, (stamp) => this.#replacements.get(stamp) ?? stamp)
  }

  #noteTime(state: DocumentState): void {
    for (const stamp of stampsOf(state)) this.#latestTime = Math.max(this.#latestTime, stampTime(stamp))
  }
}

function readState(text: string | undefined): DocumentState | undefined {
  const state = text === undefined ? undefined : parseState(text)
  return state === 'newer' ? undefined : state
}
