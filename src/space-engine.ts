import { hexToBytes } from '@noble/hashes/utils.js'
import { generateSecretKey } from 'nostr-tools/pure'
import type { Fetch } from './blossom.js'
import type { Codec } from './codec.js'
import type { DocumentHost } from './collection.js'
import { eraseFrom, type EraseOptions, type Erasure } from './erasure.js'
import { ClosedError, NoProviderError, NotAnEditorError } from './errors.js'
import { FileUses, filesInValue } from './file.js'
import { Files, fileSigner, type FileSigner } from './files.js'
import type { Json, JsonObject } from './json.js'
import { isHexKey } from './keys.js'
import { SPACE_KIND } from './nostr.js'
import { GIVE_UP_AFTER, planRelays, type KnownRelays } from './providers.js'
import type { Filter } from './relay.js'
import type { Change, Replica } from './replica.js'
import { Saver } from './saver.js'
import { describeSpace, type SpaceEventCodec } from './space-event.js'
import { SpaceOwner } from './space-owner.js'
import { SpaceReplica, type SpaceReplicaOptions, type StoredSpaceDocument, type StoredSpaceList } from './space-replica.js'
import { Clock } from './stamp.js'
import { pathOf, RESERVED_COLLECTION } from './state.js'
import type { Changes, Entries } from './storage.js'
import { MEMBER, type ProviderStatus, type RelayUse, type Sync, type SyncOptions, type SyncStatus } from './sync.js'
import { isFileServerUrl, isProviderUrl, isRelayUrl, normalizeProviderUrl } from './url.js'
import type { Watchers } from './watchers.js'

/** What a space takes from the database it belongs to. */
export interface SpaceHost {
  /** The user's own documents. */
  readonly replica: Replica
  /** Whether they are up to date, as far as the providers within reach can tell. */
  readonly isSynced: () => boolean
  /** Whether every provider was read. */
  readonly isComplete: () => boolean
  readonly createKey: () => Uint8Array
  readonly createCodec: (secretKey: Uint8Array) => Codec
  readonly createSpaceCodec: (options: SpaceCodecOptions) => Codec
  readonly createSpaceEventCodec: (owner: string, secretKey?: Uint8Array) => SpaceEventCodec
  readonly createSpaceReplica: (options: SpaceReplicaOptions) => SpaceReplica
  readonly createSync: (options: Omit<SyncOptions, 'webSocket' | 'random'>) => Sync
  readonly eraseOptions: () => EraseOptions
  /** Changes entries in one transaction. Fails if the account left the device. */
  readonly update: (keys: readonly string[], change: (current: Entries) => Changes) => Promise<void>
  readonly read: (keys?: readonly string[]) => Promise<Entries>
  readonly readBlob: (key: string) => Promise<Uint8Array | undefined>
  readonly lock: (name: string, work: () => Promise<void>) => Promise<unknown>
  readonly fetch: Fetch
  readonly cacheSize?: number | undefined
  readonly now: () => number
  readonly random: () => number
}

export interface SpaceCodecOptions {
  readonly public: boolean
  readonly addressKey: () => Uint8Array | undefined
  readonly seat: Uint8Array | undefined
}

/** What the user has to know to be in a space (section 10.5). */
export interface Membership {
  /** Public key. */
  readonly owner: string
  readonly public: boolean
  readonly providers: readonly string[]
  /** Secret key, in hex. A visitor has none. */
  readonly seat?: string | undefined
  /** Secret key, in hex, on the devices of the owner. */
  readonly ownerSecret?: string | undefined
}

export const cleanProviders = (urls: readonly unknown[]): string[] => [
  ...new Set(urls.filter((url) => typeof url === 'string').filter(isProviderUrl).map(normalizeProviderUrl)),
]

export function readMembership(owner: string, content: JsonObject | null): Membership | undefined {
  if (!content || !isHexKey(owner) || !isHexKey(content.seat) || !Array.isArray(content.providers)) return undefined
  return {
    owner,
    public: content.public === true,
    providers: cleanProviders(content.providers),
    seat: content.seat,
    ...(isHexKey(content.owner) && { ownerSecret: content.owner }),
  }
}

/** `removed`: the owner took the seat away. `closed`: the owner erased the space. The device keeps its copy in both cases. */
export type SpaceState = 'open' | 'removed' | 'closed'

const LIST = ''
const SAVE_DELAY = 100
/** Another device of the owner that sees the same difference may already be publishing the list. */
const MIN_LIST_DELAY = 2_000
const MAX_LIST_DELAY = 10_000
/** The members need some time to hear about a new list: they would send again what is deleted. */
const FIRST_TIDY_DELAY = 30_000
const TIDY_DELAY = 5 * 60_000
/** How long a visitor waits for the other providers once one has answered. */
const LATE_ANSWER_DELAY = 3_000
/** How long a visitor stays connected, in case something else is read. */
const LINGER_DELAY = 30_000
const GUIDE: RelayUse = { read: 'guide', write: 'guide' }

export interface SpaceEngineOptions {
  readonly host: SpaceHost
  readonly membership: Membership
  readonly scope: string
  /** Those of this space, by full name. */
  readonly entries: Entries
  readonly watchers: Watchers
  /** The status, the members, the name or the state may have changed. */
  readonly onchange: () => void
}

/** A space at work on this device: its documents, its files, and their sync (section 10). */
export class SpaceEngine {
  readonly replica: SpaceReplica
  readonly files: Files
  readonly documents: DocumentHost
  /** On the devices of the owner. */
  readonly tools: SpaceOwner | undefined
  readonly scope: string
  readonly #host: SpaceHost
  readonly #sync: Sync
  readonly #uses = new FileUses()
  readonly #watchers: Watchers
  readonly #onchange: () => void
  readonly #saver = new Saver((addresses) => this.#write(addresses))
  readonly #stopping = new AbortController()
  #membership: Membership
  #relays: KnownRelays
  /** Every file server used so far. */
  #servers: readonly string[]
  #isClosed: boolean
  #isStarted = false
  /** Editors, role and the rest, to know what a new list changes. */
  #shownList = ''
  #lastEvent: string | undefined
  #connections: readonly ProviderStatus[] = []

  /** The owner changed something on this device: nobody else is about to publish it. */
  #isListEdited = false
  #isListLate = false
  #isPublishing = false
  #listTimer: ReturnType<typeof setTimeout> | undefined
  /** When to do it next. */
  #tidyAt = 0
  #tidyTimer: ReturnType<typeof setTimeout> | undefined
  #isTidying = false
  #signers: { readonly keys: string; readonly all: readonly FileSigner[] } | undefined

  /** What a visitor reads now, and how many times. */
  readonly #wants = new Map<string, number>()
  /** What each relay gave completely, and follows. */
  readonly #loaded = new Map<string, Set<string>>()
  readonly #waiting = new Set<() => void>()
  readonly #lingering = new Set<ReturnType<typeof setTimeout>>()

  constructor({ host, membership, scope, entries, watchers, onchange }: SpaceEngineOptions) {
    const { now } = host
    const { owner, public: isPublic, seat, ownerSecret } = membership
    this.scope = scope
    this.#host = host
    this.#membership = membership
    this.#watchers = watchers
    this.#onchange = onchange
    this.#relays = (entries.get(this.#name('relays')) ?? {}) as KnownRelays
    this.#servers = (entries.get(this.#name('servers')) ?? []) as readonly string[]
    this.#isClosed = entries.get(this.#name('closed')) === true
    const seatKey = seat === undefined ? undefined : hexToBytes(seat)
    this.tools = ownerSecret === undefined
      ? undefined
      : new SpaceOwner({ replica: host.replica, codec: host.createSpaceEventCodec(owner, hexToBytes(ownerSecret)), now })

    let addressKey: Uint8Array | undefined
    this.replica = host.createSpaceReplica({
      codec: host.createSpaceCodec({
        public: isPublic,
        addressKey: () => (addressKey ??= this.replica.info?.addressKey === undefined ? undefined : hexToBytes(this.replica.info.addressKey)),
        seat: seatKey,
      }),
      spaceCodec: host.createSpaceEventCodec(owner, seatKey),
      public: isPublic,
      clock: new Clock(undefined, now),
      now,
      ...(!seatKey && { wants: () => this.#wanted(), prove: host.createCodec(generateSecretKey()).sign! }),
    })
    this.#absorb(entries, { isStart: true })
    this.#shownList = this.#describeList()
    this.#lastEvent = this.replica.spaceEvent?.id
    this.replica.onspaceevent = (event) => {
      this.tools?.receive(event)
      // Even an older list can show that the one of this device should not be sent.
      queueMicrotask(() => this.checkList())
    }
    this.replica.onlist = () => this.#listChanged()
    this.replica.onchange = (address, change) => this.#documentChanged(address, change)
    if (this.tools) {
      this.replica.onarrival = (seat) => this.tools!.noteArrival(seat)
      this.replica.renewSpace = (deletedAt) => {
        const event = this.tools!.renew(deletedAt)
        if (event) this.replica.receiveSpace(event)
        return event !== undefined
      }
    }
    this.documents = {
      state: (collection, id) => this.#opened().state(collection, id),
      states: (collection) => this.#opened().states(collection),
      set: (collection, id, content) => (this.#editable(content).set(collection, id, content), this.#saver.save()),
      update: (collection, id, patch) => (this.#editable(patch).update(collection, id, patch), this.#saver.save()),
      delete: (collection, id) => (this.#editable({}).delete(collection, id), this.#saver.save()),
      load: (collection, id) => this.#load(collection, id),
      watch: (collection, id, callback) => this.#watch(collection, id, callback),
    }
    this.files = new Files({
      scope: `${scope}:`,
      canWrite: () => this.role === 'editor',
      uses: this.#uses,
      entries,
      update: host.update,
      readBlob: host.readBlob,
      lock: host.lock,
      fetch: host.fetch,
      signers: () => this.#fileSigners,
      isSynced: () => this.isSynced,
      onstatus: () => this.#onchange(),
      cacheSize: host.cacheSize,
      now,
      random: host.random,
    })
    this.#sync = host.createSync({
      source: this.replica,
      relays: [],
      onstatus: ({ providers }) => this.#syncChanged(providers),
      onfinished: (url) => {
        this.#relays = { ...this.#relays, [url]: 'left' }
        void this.#store('relays', this.#relays)
        this.#plan()
      },
      onread: (url, filter) => this.#noteLoaded(url, filter),
      onerased: () => this.#close(),
    })
    this.#plan()
  }

  get id(): string {
    return this.#membership.owner
  }

  /** Its public key. */
  get seat(): string | undefined {
    return this.replica.author
  }

  get membership(): Membership {
    return this.#membership
  }

  get isVisitor(): boolean {
    return this.#membership.seat === undefined
  }

  /** The role of the seat, if it still has one. */
  get role(): 'editor' | 'viewer' | undefined {
    return this.#isClosed ? undefined : this.replica.role
  }

  get state(): SpaceState {
    if (this.#isClosed) return 'closed'
    return !this.isVisitor && this.replica.isOutside ? 'removed' : 'open'
  }

  /** The user's own document knows them before the list is read. */
  get providers(): readonly string[] {
    return cleanProviders(this.replica.info?.providers ?? this.#membership.providers)
  }

  /** Everything was read from a relay, and the others were tried. */
  get isSynced(): boolean {
    const all = this.#connections
    return all.some(({ state }) => state === 'connected') && all.every(({ state, reason }) => state === 'connected' || reason !== undefined)
  }

  /** On the devices of the owner: no provider holds the list of members that their documents describe. */
  get isListLate(): boolean {
    return this.state === 'open' && this.#isListLate
  }

  get status(): SyncStatus {
    const pending = this.state === 'open' ? this.replica.pending + this.files.pending + (this.#isListLate ? 1 : 0) : 0
    const { connection, providers } = this.#sync.status
    return { pending, connection, providers: this.#isClosed ? [] : [...providers, ...this.files.status] }
  }

  /** A visitor only connects to read something. */
  start(): void {
    this.#isStarted = true
    this.#tidyAt = this.#host.now() + FIRST_TIDY_DELAY
    if (!this.isVisitor && !this.#isClosed) this.#sync.start()
    this.checkList()
  }

  wake(): void {
    this.#sync.wake()
    this.files.wake()
  }

  save(): Promise<void> {
    return this.#saver.save()
  }

  /** Stops talking to the providers. What is on the device can still be saved. */
  pause(): void {
    this.#isStarted = false
    this.#sync.stop()
    this.files.stop()
    clearTimeout(this.#listTimer)
    clearTimeout(this.#tidyTimer)
    this.#listTimer = this.#tidyTimer = undefined
  }

  stop(): void {
    this.#stopping.abort(new ClosedError())
    this.pause()
    this.#saver.stop()
    for (const timer of this.#lingering) clearTimeout(timer)
    for (const check of [...this.#waiting]) check()
    this.replica.onchange = this.replica.onlist = undefined
  }

  /** What `entries` takes in the constructor. */
  export(): Map<string, Json> {
    const list = this.replica.exportList()
    return new Map<string, Json>([
      ...(list ? [[this.scope, list as Json] as const] : []),
      ...this.replica.addresses().map((address) => [this.#documentName(address), this.replica.exportDocument(address) as Json] as const),
      [this.#name('relays'), this.#relays],
      [this.#name('servers'), this.#servers],
      ...this.files.export(),
    ])
  }

  /** To call when all of it comes from an engine that was stopped, and may not have stored everything. */
  saveAll(): void {
    for (const address of [LIST, ...this.replica.addresses()]) this.#saver.add(address, SAVE_DELAY)
  }

  /** Takes what another tab stored: names that changed, and their entries. */
  async follow(names: readonly string[], entries: Entries): Promise<void> {
    if (this.#stopping.signal.aborted) return
    if (entries.get(this.#name('closed')) === true) this.#close()
    this.#absorb(entries, { isStart: false })
    this.#sync.repair()
    await this.files.follow(names)
  }

  /** The document of the user about this space changed. */
  useMembership(membership: Membership): void {
    this.#membership = membership
    this.#plan()
  }

  /** A document of the owner about this space changed, or was accepted by a provider. */
  ownChanged(change: Change): void {
    if (!this.tools) return
    if (change === 'edited') this.#isListEdited = true
    this.checkList()
    this.#onchange()
  }

  /** The owner publishes the list of members each time it differs from the documents it comes from. */
  checkList(): void {
    if (!this.tools || !this.#isStarted || this.#isClosed || this.#stopping.signal.aborted) return
    const { info } = this.replica
    const isRight = this.tools.matches(info)
    const wasWaiting = this.replica.isWaiting || this.replica.isListWrong
    this.replica.isListWrong = !isRight
    this.replica.isWaiting = info !== undefined && !this.tools.isSafe(info)
    if (wasWaiting && !this.replica.isWaiting && isRight) this.replica.onedit?.()
    const isLate = !isRight || !this.replica.isListHeld
    if (isLate !== this.#isListLate) {
      this.#isListLate = isLate
      this.#onchange()
    }
    if (isRight) {
      clearTimeout(this.#listTimer)
      this.#listTimer = undefined
      this.#isListEdited = false
      void this.#tidy()
    } else if (this.#isListEdited) this.#publishList()
    else
      this.#listTimer ??= setTimeout(() => {
        this.#listTimer = undefined
        this.#publishList()
      }, MIN_LIST_DELAY + this.#host.random() * (MAX_LIST_DELAY - MIN_LIST_DELAY))
  }

  /** Nobody else knows a space that was just created: it can be used at once. */
  begin(): void {
    this.#publishList({ isNew: true })
  }

  /** What has to disappear from the providers when the owner erases the space. */
  erasure(since: number): Erasure {
    const providers = [...new Set([...this.providers, ...this.#usedProviders, ...Object.keys(this.#relays), ...this.#servers])]
    const all = [...this.files.all()]
    const files = (isRight: boolean) => all.flatMap(([hash, isPublic]) => (isPublic === isRight ? [hash] : []))
    return {
      kind: SPACE_KIND,
      keys: [this.#membership.ownerSecret!, ...this.#seatSecrets],
      relays: providers.filter(isRelayUrl),
      servers: all.length > 0 ? providers.filter(isFileServerUrl) : [],
      files: files(false),
      publicFiles: files(true),
      since,
    }
  }

  #name(part: string): string {
    return `${this.scope}:${part}`
  }

  #documentName(address: string): string {
    return this.#name(`document:${address}`)
  }

  #opened(): SpaceReplica {
    this.#stopping.signal.throwIfAborted()
    return this.replica
  }

  #editable(content: unknown): SpaceReplica {
    this.#opened()
    if (this.role !== 'editor') throw new NotAnEditorError()
    if (this.#membership.public)
      for (const { key } of filesInValue(content))
        if (key !== undefined) throw new TypeError('This file is encrypted, and everyone could read its key: add it with the files of the space')
    return this.replica
  }

  /** Tells the app what differs. The list comes first: it says how to read the rest. */
  #absorb(entries: Entries, { isStart }: { isStart: boolean }): void {
    const list = entries.get(this.scope) as StoredSpaceList | undefined
    if (list) {
      this.tools?.receive(list.event, { isHeld: list.holder !== undefined })
      this.replica.absorbList(list)
    }
    const prefix = this.#documentName('')
    for (const [name, entry] of entries) {
      if (!name.startsWith(prefix)) continue
      const address = name.slice(prefix.length)
      const hasChanged = this.replica.absorbDocument(address, entry as unknown as StoredSpaceDocument, { isStart })
      if (isStart) this.#noteUses(address)
      else if (hasChanged) this.#show(address, { isUrgent: false })
    }
  }

  async #store(part: string, value: Json): Promise<void> {
    const name = this.#name(part)
    await this.#host.update([], () => new Map([[name, value]])).catch(() => {})
  }

  async #write(addresses: readonly string[]): Promise<void> {
    const names = new Map(addresses.map((address) => [address, address === LIST ? this.scope : this.#documentName(address)]))
    const { signal } = this.#stopping
    let isStopped = false
    await this.#host.update([...names.values()], (current) => {
      isStopped = signal.aborted
      if (isStopped) return new Map()
      this.#absorb(current, { isStart: false })
      return new Map([...names].map(([address, name]) => [name, (address === LIST ? this.replica.exportList() : this.replica.exportDocument(address)) as Json]))
    })
    if (isStopped) signal.throwIfAborted()
  }

  #documentChanged(address: string, change: Change): void {
    this.#saver.add(address, change === 'edited' ? undefined : SAVE_DELAY)
    if (change !== 'signed') this.#show(address, { isUrgent: change === 'edited' })
    this.#onchange()
  }

  #noteUses(address: string): boolean {
    const state = this.replica.stateAt(address)
    return state !== undefined && this.#uses.set(address, state)
  }

  #show(address: string, options: { isUrgent: boolean }): void {
    if (this.#noteUses(address)) this.files.look()
    const state = this.replica.stateAt(address)
    if (state) this.#watchers.notify(state.collection, state.id, options)
  }

  #describeList(): string {
    const { info, role } = this.replica
    return `${role} ${info && describeSpace(info)}`
  }

  #listChanged(): void {
    this.#saver.add(LIST, SAVE_DELAY)
    const { spaceEvent, info } = this.replica
    const list = this.#describeList()
    const isDifferent = list !== this.#shownList
    this.#shownList = list
    if (isDifferent) this.#tidyAt = Math.max(this.#tidyAt, this.#host.now() + FIRST_TIDY_DELAY)
    // Decides whether the list can be sent, before the rest does.
    this.checkList()
    if (isDifferent) {
      for (const address of this.replica.addresses()) this.#show(address, { isUrgent: false })
      this.#plan()
      this.#sync.refresh()
      this.files.look()
    }
    const isNew = spaceEvent?.id !== this.#lastEvent
    this.#lastEvent = spaceEvent?.id
    if (isNew && info && !this.tools && !this.isVisitor) this.#noteProviders(cleanProviders(info.providers))
    // The providers that count may be different.
    this.checkList()
    this.#onchange()
  }

  /** The other devices of the member start there. */
  #noteProviders(providers: readonly string[]): void {
    const known = this.#membership.providers
    if (providers.length === known.length && providers.every((url) => known.includes(url))) return
    this.#host.replica.update(RESERVED_COLLECTION, `space:${this.id}`, { providers })
  }

  #plan(): void {
    const { providers } = this
    const relays = providers.filter(isRelayUrl)
    const hints = this.#membership.providers.filter((url) => isRelayUrl(url) && !relays.includes(url))
    this.replica.useProviders(new Set(relays))
    // The list that this visitor kept can be older than the address.
    if (this.isVisitor) this.#sync.setRelays(new Map([...hints, ...relays].map((url) => [url, MEMBER])))
    else {
      // The document of the user can name relays that this device does not know yet, where the current list is.
      const before = { ...Object.fromEntries(hints.map((url) => [url, 'used' as const])), ...this.#relays }
      const { uses, known } = planRelays(undefined, relays, before, Math.floor(this.#host.now() / 1000))
      this.#sync.setRelays(new Map([...this.#formerRelays.map((url) => [url, GUIDE] as const), ...uses]))
      if (JSON.stringify(known) !== JSON.stringify(this.#relays)) void this.#store('relays', known)
      this.#relays = known
    }
    const servers = this.#isClosed ? [] : providers.filter(isFileServerUrl)
    const all = [...new Set([...this.#servers, ...providers.filter(isFileServerUrl)])]
    if (all.length > this.#servers.length) void this.#store('servers', all)
    this.#servers = all
    this.files.setServers({ members: servers, others: all.filter((url) => !servers.includes(url)), hasRelays: true })
  }

  get #usedProviders(): string[] {
    return cleanProviders(this.tools?.usedProviders().urls ?? [])
  }

  /** An invite that was sent before a change leads there, so the owner keeps the list up to date for a while. */
  get #formerRelays(): string[] {
    const isOver = this.#host.now() - (this.tools?.usedProviders().chosenAt ?? 0) > GIVE_UP_AFTER * 1000
    return isOver ? [] : this.#usedProviders.filter(isRelayUrl)
  }

  #syncChanged(providers: readonly ProviderStatus[]): void {
    this.#connections = providers
    for (const url of [...this.#loaded.keys()])
      if (!providers.some((provider) => provider.url === url && provider.state === 'connected')) this.#loaded.delete(url)
    for (const check of [...this.#waiting]) check()
    if (this.isSynced) {
      this.files.look()
      this.checkList()
      void this.#tidy()
    }
    this.#onchange()
  }

  /** The local copy stays until the member leaves. */
  #close(): void {
    if (this.#isClosed) return
    this.#isClosed = true
    this.#sync.stop()
    clearTimeout(this.#listTimer)
    void this.#store('closed', true)
    this.#plan()
    this.#onchange()
  }

  #publishList({ isNew = false } = {}): void {
    const { tools, replica } = this
    if (!tools || this.#isClosed || this.#stopping.signal.aborted) return
    // A relay of the space may have a list that says more than the documents of this device.
    if (this.#isPublishing || (!isNew && !(this.#host.isSynced() && this.isSynced))) return
    // This can add a content key, which is a change to publish.
    this.#isPublishing = true
    const event = tools.event({ isUpToDate: this.#host.isComplete() })
    this.#isPublishing = false
    // Another device of the owner would not know what this list comes from.
    if (!event || (!isNew && tools.documents().some((state) => this.#host.replica.isPending(state)))) return
    const members = tools.members()
    replica.handOver(replica.editors.filter((seat) => members.get(seat)?.role !== 'editor'))
    replica.receiveSpace(event)
    replica.onedit?.()
  }

  /** Asks the relays to delete what the seats that left had sent, once it was published again. */
  async #tidy(): Promise<void> {
    const { now, eraseOptions } = this.#host
    const isSettled = this.isSynced && !this.#isListLate && this.replica.pending === 0
    if (!this.#isStarted || !isSettled || this.#isTidying || !this.#hasRemains) return
    if (now() < this.#tidyAt) return this.#tidyLater()
    this.#isTidying = true
    this.#tidyAt = now() + TIDY_DELAY
    const options = { ...eraseOptions(), signal: this.#stopping.signal }
    for (const { seat, secret, clean } of this.tools!.former()) {
      const isReachable = (url: string) => this.replica.isListOn(url) && this.#connections.some((relay) => relay.url === url && relay.state === 'connected')
      const relays = this.providers.filter((url) => isRelayUrl(url) && !clean.includes(url) && isReachable(url))
      if (relays.length === 0 || this.#stopping.signal.aborted) continue
      const erasure = { kind: SPACE_KIND, keys: [], formerKeys: [secret], relays, since: 0 }
      const results = await Promise.allSettled(relays.map((url) => eraseFrom(url, erasure, options)))
      const done = relays.filter((_, i) => results[i]!.status === 'fulfilled')
      if (!this.#stopping.signal.aborted && done.length > 0) this.tools!.noteClean(seat, [...clean, ...done])
    }
    this.#isTidying = false
    if (this.#hasRemains) this.#tidyLater()
  }

  /** A relay may still have what a removed seat sent. */
  get #hasRemains(): boolean {
    const relays = this.providers.filter(isRelayUrl)
    return this.tools?.former().some(({ clean }) => relays.some((url) => !clean.includes(url))) ?? false
  }

  #tidyLater(): void {
    if (this.#isStarted)
      this.#tidyTimer ??= setTimeout(() => {
        this.#tidyTimer = undefined
        void this.#tidy()
      }, Math.max(0, this.#tidyAt - this.#host.now()))
  }

  /** Those that the owner gave, even if they were taken back. */
  get #seatSecrets(): string[] {
    return this.tools ? [...this.tools.secrets().values(), ...this.tools.former().map(({ secret }) => secret)] : []
  }

  get #fileSigners(): readonly FileSigner[] {
    const { seat } = this.#membership
    const others = this.#seatSecrets.filter((secret) => secret !== seat)
    const keys = [...(seat === undefined ? [] : [seat]), ...others]
    if (!this.#signers || this.#signers.keys !== keys.join()) {
      const secretKeys = keys.length > 0 ? keys.map(hexToBytes) : [generateSecretKey()]
      this.#signers = { keys: keys.join(), all: secretKeys.map((key) => fileSigner(key, this.#host.createCodec)) }
    }
    return this.#signers.all
  }

  #wanted(): { addresses: string[]; collections: string[] } {
    const names = [...this.#wants.keys()].sort()
    const [addresses, collections] = ['d', 'c'].map((type) => names.filter((name) => name.startsWith(`${type}:`)).map((name) => name.slice(2)))
    return { addresses: addresses!, collections: collections! }
  }

  #want(name: string): () => void {
    this.#wants.set(name, (this.#wants.get(name) ?? 0) + 1)
    this.#sync.start()
    this.#sync.refresh()
    let isOver = false
    return () => {
      if (isOver) return
      isOver = true
      const count = this.#wants.get(name)! - 1
      if (count > 0) return void this.#wants.set(name, count)
      this.#wants.delete(name)
      for (const loaded of this.#loaded.values()) loaded.delete(name)
      if (this.#wants.size === 0) this.#sync.stop()
      else this.#sync.refresh()
    }
  }

  #noteLoaded(url: string, filter: Filter): void {
    if (!this.#loaded.has(url)) this.#loaded.set(url, new Set())
    for (const type of ['d', 'c'] as const) for (const value of filter[`#${type}`] ?? []) this.#loaded.get(url)!.add(`${type}:${value}`)
    for (const check of [...this.#waiting]) check()
  }

  /** Resolves once the relays gave everything, or those that are not too late. Fails if none did. */
  #waitFor(name: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const settle = (action: () => void) => {
        clearTimeout(timer)
        this.#waiting.delete(check)
        action()
      }
      const check = () => {
        if (this.#stopping.signal.aborted) return settle(() => reject(this.#stopping.signal.reason))
        const { providers } = this.#sync.status
        const isLoaded = ({ url }: ProviderStatus) => this.#loaded.get(url)?.has(name) ?? false
        const isOver = providers.every((provider) => isLoaded(provider) || (provider.state !== 'connected' && provider.reason !== undefined))
        if (isOver) settle(() => (providers.some(isLoaded) ? resolve() : reject(new NoProviderError(providers))))
        // The address can name a former provider, where nothing is up to date.
        else if (providers.some((provider) => isLoaded(provider) && this.providers.includes(provider.url))) timer ??= setTimeout(() => settle(resolve), LATE_ANSWER_DELAY)
      }
      this.#waiting.add(check)
      check()
    })
  }

  async #load(collection: string, id: string | undefined): Promise<void> {
    this.#opened()
    if (!this.isVisitor || this.#isClosed) return
    const name = id === undefined ? `c:${collection}` : `d:${pathOf(collection, id)}`
    const release = this.#want(name)
    try {
      await this.#waitFor(name)
    } catch (error) {
      this.#opened()
      if (!this.#isCached(collection, id)) throw error
    } finally {
      if (this.#stopping.signal.aborted) release()
      else {
        const timer = setTimeout(() => {
          this.#lingering.delete(timer)
          release()
        }, LINGER_DELAY)
        this.#lingering.add(timer)
      }
    }
  }

  #isCached(collection: string, id: string | undefined): boolean {
    return id === undefined ? this.replica.states(collection).length > 0 : this.replica.state(collection, id) !== undefined
  }

  /** A visitor who has nothing yet is not told that there is nothing. */
  #watch(collection: string, id: string | undefined, callback: () => void): () => void {
    this.#opened()
    if (!this.isVisitor || this.#isClosed) return this.#watchers.add(collection, id, callback)
    const name = id === undefined ? `c:${collection}` : `d:${pathOf(collection, id)}`
    const release = this.#want(name)
    let isOver = false
    let stop = () => {}
    const begin = () => {
      if (!isOver) stop = this.#watchers.add(collection, id, callback)
    }
    if (this.#isCached(collection, id)) begin()
    else this.#waitFor(name).then(begin, () => this.#stopping.signal.aborted || begin())
    return () => {
      if (isOver) return
      isOver = true
      stop()
      release()
    }
  }
}

