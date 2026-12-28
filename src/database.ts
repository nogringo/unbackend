import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { generateSecretKey } from 'nostr-tools/pure'
import { createAccount, moveTo, parseAccount, serializeAccount, withoutKey, writingKey, type Account } from './account.js'
import { dataCodec, publicSpaceCodec, spaceCodec, type Codec } from './codec.js'
import { Collection, type DocumentHost, type Unsubscribe } from './collection.js'
import type { Fetch } from './blossom.js'
import { eraseFilesFrom, eraseFrom, findErasedKeys, type EraseOptions, type Erasure, type ErasureReport } from './erasure.js'
import { ClosedError, PendingChangesError, SignerNeededError } from './errors.js'
import { FileUses, type FileValue } from './file.js'
import { Files, fileSigner, type FileSigner } from './files.js'
import { connectIdentity, IdentityKeys, signDeletion, type Signer, type StoredIdentity } from './identity.js'
import type { Json, JsonObject } from './json.js'
import { mergeKeyLists, orderKeys, serializeKeyList } from './key-list.js'
import { decodeRecoveryCode, encodeRecoveryCode } from './keys.js'
import {
  chooseProviders, GIVE_UP_AFTER, planRelays, PROVIDERS_ID, readAgain, removedProviders, type KnownRelays,
} from './providers.js'
import type { WebSocketConstructor } from './relay.js'
import { Replica, type ReplicaOptions, type StoredDocument } from './replica.js'
import { Saver } from './saver.js'
import type { SpaceCodecOptions } from './space-engine.js'
import { spaceEventCodec, type SpaceEventCodec } from './space-event.js'
import { SpaceReplica, type SpaceReplicaOptions } from './space-replica.js'
import type { Space } from './space.js'
import { isSpaceEntry, Spaces, type CreateSpaceOptions } from './spaces.js'
import { Clock } from './stamp.js'
import { isDocumentId, parseState, pathOf, RESERVED_COLLECTION, splitPath, type DocumentState } from './state.js'
import { IndexedDbStorage, type Changes, type DeviceStorage, type Entries } from './storage.js'
import { bestOf, Sync, type ProviderStatus, type RelayUse, type SyncOptions, type SyncStatus } from './sync.js'
import { isFileServerUrl, isRelayUrl, normalizeProviderUrl } from './url.js'
import { Feed, Watchers } from './watchers.js'

/** `erased`: this device or another one asked the providers to delete everything. */
export type CloseReason = 'signed-out' | 'erased'

export interface OpenOptions {
  /** Identifies the app on the device and in the identities of its users, for instance `com.example.notes`. */
  readonly app: string
  /** Addresses of relays (`wss://`) and of file servers (`https://`). */
  readonly providers: readonly string[]
  /** Kept in IndexedDB unless another storage is given. */
  readonly storage?: DeviceStorage
  /** The data left this device, from this tab or another place. This database is closed: open it again to start over. */
  readonly onclose?: (reason: CloseReason) => void
}

export interface Status extends SyncStatus {
  /** The identity has something to read or to sign: connect it again. */
  readonly needsSigner: boolean
}

/** What tests replace. */
export interface Environment {
  readonly now?: () => number
  readonly random?: () => number
  readonly webSocket?: WebSocketConstructor
  readonly fetch?: Fetch
  /** Runs `work` unless someone else holds this name. */
  readonly lock?: (name: string, work: () => Promise<void>) => Promise<unknown>
  /** How many bytes of files are kept on the device, besides those that are nowhere else. */
  readonly cacheSize?: number
  readonly createKey?: () => Uint8Array
  readonly createCodec?: (secretKey: Uint8Array) => Codec
  readonly createReplica?: (options: ReplicaOptions) => Replica
  readonly createSpaceCodec?: (options: SpaceCodecOptions) => Codec
  readonly createSpaceEventCodec?: (owner: string, secretKey?: Uint8Array) => SpaceEventCodec
  readonly createSpaceReplica?: (options: SpaceReplicaOptions) => SpaceReplica
}

/** Entries of the storage, besides the documents. */
const ACCOUNT = 'account'
const RELAYS = 'relays'
const SERVERS = 'servers'
/** What is left to erase from the providers. It outlives the account. */
const ERASURES = 'erasures'
/** The id of the last account that was erased, for the other tabs to know why it is not there anymore. */
const ERASED_ACCOUNT = 'erased'
const erasuresOf = (entries: Entries): readonly Erasure[] => (entries.get(ERASURES) ?? []) as readonly Erasure[]
const entryOf = (path: string): string => `document:${path}`
const PROVIDERS_PATH = pathOf(RESERVED_COLLECTION, PROVIDERS_ID)

/** Nobody waits for the changes that come from providers to be stored. */
const SAVE_DELAY = 100
const ERASE_RETRY_DELAY = 5 * 60_000

const ONCE: RelayUse = { read: 'all', write: 'all', isLast: true }

export async function open(options: OpenOptions, environment: Environment = {}): Promise<Database> {
  const { app } = options
  if (!isDocumentId(app)) throw new TypeError('An app needs an identifier')
  const providers = [...new Set(options.providers.map(normalizeProviderUrl))]
  const { now = Date.now, createKey = generateSecretKey } = environment
  const { storage = new IndexedDbStorage(`unbackend/${app}`) } = options
  try {
    let entries: Entries
    // Another tab can sign out in between.
    do {
      const created = serializeAccount(createAccount(createKey(), Math.floor(now() / 1000)))
      await storage.update([ACCOUNT], (current) => (current.has(ACCOUNT) ? new Map() : new Map([[ACCOUNT, created]])))
      entries = await storage.read()
    } while (!entries.has(ACCOUNT))
    return new Database(entries, storage, { ...options, providers }, environment)
  } catch (error) {
    storage.close()
    throw error
  }
}

/** Tabs that upload the same file at the same time would waste the network of the user. */
async function lockTabs(name: string, work: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks
  if (!locks) return work()
  await locks.request(name, { ifAvailable: true }, (lock) => (lock ? work() : undefined))
}

interface ConnectedIdentity {
  readonly keys: IdentityKeys
  readonly sync: Sync
}

export class Database {
  readonly account = {
    /** Gives access to everything, on any device. To keep in a safe place: nobody can create it again. */
    recoveryCode: (): Promise<string> => this.#recoveryCode(),
    /** Moves this device to the data of another one. What it holds is merged. */
    restore: (code: string): Promise<void> => this.#restore(code),
    /** Keeps the keys under a Nostr identity, or takes those that it already has. What this device holds is merged. */
    connect: (signer: Signer): Promise<void> => this.#connect(signer),
    /** The public key of the connected identity, in hex. */
    identity: (): string | null => this.#account.identity?.pubkey ?? null,
    /** Clears this device. Refuses while changes are on no provider, unless they can be lost. */
    signOut: (options?: { readonly force?: boolean }): Promise<void> => this.#signOut(options),
    /**
     * Clears this device, then asks every provider to delete everything. The other devices are cleared too. A connected identity
     * has to sign: give its signer, or `force` to leave a trace of the app there.
     */
    erase: (options?: { readonly signer?: Signer; readonly force?: boolean }): Promise<ErasureReport> => this.#erase(options),
  }
  readonly providers = {
    get: (): string[] => chooseProviders(this.#choice, this.#defaults),
    /** Replaces the providers, on all the devices of the user. Without any relay, or file server, those of the app are used. */
    set: (urls: readonly string[]): Promise<void> => this.#setProviders(urls),
  }
  readonly files = {
    /** Keeps a file on the device, and gives what to put in a document. It is sent to the providers once a document uses it. */
    add: async (file: Blob, options?: { readonly public?: boolean }): Promise<FileValue> => (this.#opened(), this.#files.add(file, options)),
    /** From the device, or from a provider the first time. */
    get: async (file: FileValue): Promise<Blob> => (this.#opened(), this.#files.get(file)),
    /** The address of a public file. */
    url: (file: FileValue): string => (this.#opened(), this.#files.url(file)),
  }
  readonly spaces = {
    /** A space of the user, that others can be invited to. */
    create: async (options: CreateSpaceOptions): Promise<Space> => this.#spaces.create(options),
    /** Takes the seat that an invite gives. The space then follows the user on all their devices. */
    join: async (invite: string): Promise<Space> => this.#spaces.join(invite),
    /** A public space, by its address. */
    open: async (address: string): Promise<Space> => this.#spaces.open(address),
    /** Those that the user created or joined, on any device. */
    all: async (): Promise<Space[]> => this.#spaces.all(),
    get: async (id: string): Promise<Space | null> => this.#spaces.get(id),
    watch: (callback: (spaces: Space[]) => void): Unsubscribe => this.#spaces.watch(callback),
  }
  readonly status = {
    get: (): Status => this.#status,
    watch: (callback: (status: Status) => void): Unsubscribe => (this.#opened(), this.#statusFeed.watch(callback)),
    /** Resolves once a provider holds every change, those of the spaces included. */
    whenSent: async (): Promise<void> => (this.#opened(), this.#statusFeed.until(({ pending }) => pending === 0)),
  }
  readonly #app: string
  readonly #defaults: readonly string[]
  readonly #storage: DeviceStorage
  readonly #replica: Replica
  readonly #sync: Sync
  readonly #uses = new FileUses()
  readonly #files: Files
  readonly #spaces: Spaces
  readonly #environment: Environment
  readonly #createCodec: (secretKey: Uint8Array) => Codec
  readonly #createKey: () => Uint8Array
  readonly #onclose: OpenOptions['onclose']
  readonly #now: () => number
  readonly #host: DocumentHost
  readonly #stopListening: () => void
  readonly #closing = new AbortController()
  #account: Account
  #relays: KnownRelays
  /** Every file server used so far. */
  #servers: readonly string[]
  #signers: { readonly keys: string; readonly all: readonly FileSigner[] } | undefined
  #isSynced = false
  #identity: ConnectedIdentity | undefined
  /** With its signer, until the account says that it is connected. */
  #newIdentity: ConnectedIdentity | undefined
  #isClosed = false
  #eraseTimer: ReturnType<typeof setTimeout> | undefined

  readonly #saver = new Saver((paths) => this.#write(paths))
  #following: Promise<void> = Promise.resolve()
  /** To store with the next documents. */
  #newErasures: readonly Erasure[] = []

  readonly #watchers = new Watchers()
  readonly #statusFeed = new Feed<Status>(() => this.#status)

  /** @internal */
  constructor(entries: Entries, storage: DeviceStorage, { app, providers, onclose }: OpenOptions, environment: Environment) {
    const { now = Date.now, createKey = generateSecretKey, createCodec = dataCodec, createReplica = (options) => new Replica(options) } = environment
    this.#app = app
    this.#defaults = providers
    this.#storage = storage
    this.#environment = environment
    this.#now = now
    this.#onclose = onclose
    this.#createCodec = createCodec
    this.#createKey = createKey
    this.#account = parseAccount(entries.get(ACCOUNT))!
    this.#relays = (entries.get(RELAYS) ?? {}) as KnownRelays
    this.#servers = (entries.get(SERVERS) ?? []) as readonly string[]
    this.#replica = createReplica({ codecs: this.#codecs(), clock: new Clock(undefined, now), now })
    this.#replica.adoptedAt = this.#account.since
    for (const [name, entry] of entries) if (name.startsWith(entryOf(''))) this.#replica.absorb(entry as StoredDocument, { isStart: true })
    for (const state of this.#replica.states()) this.#uses.set(pathOf(state.collection, state.id), state)
    this.#replica.onchange = (state, change) => {
      const { collection, id } = state
      const path = pathOf(collection, id)
      this.#saver.add(path, change === 'edited' ? undefined : SAVE_DELAY)
      if (collection === RESERVED_COLLECTION) this.#spaces.ownChanged(state, change)
      if (change === 'signed') return
      if (this.#uses.set(path, state)) this.#files.look()
      if (path === PROVIDERS_PATH) this.#planRelays({ isEdit: change === 'edited' })
      this.#watchers.notify(collection, id, { isUrgent: change === 'edited' })
    }
    this.#replica.onstalekey = (author) => void this.#dropKey(author).catch(() => {})
    this.#host = {
      state: (collection, id) => this.#opened().state(collection, id),
      states: (collection) => this.#opened().states(collection),
      set: (collection, id, content) => (this.#opened().set(collection, id, content), this.#saver.save()),
      update: (collection, id, patch) => (this.#opened().update(collection, id, patch), this.#saver.save()),
      delete: (collection, id) => (this.#opened().delete(collection, id), this.#saver.save()),
      watch: (collection, id, callback) => (this.#opened(), this.#watchers.add(collection, id, callback)),
    }
    this.#files = new Files({
      uses: this.#uses,
      entries,
      update: (keys, change) => this.#updateMine(keys, change),
      readBlob: (key) => storage.readBlob(key),
      lock: (name, work) => (environment.lock ?? lockTabs)(`unbackend/${this.#account.id}/${name}`, work),
      fetch: this.#fetch,
      signers: () => this.#fileSigners,
      isSynced: () => this.#isSynced,
      onstatus: () => this.#tellStatus(),
      cacheSize: environment.cacheSize,
      now,
      random: environment.random ?? Math.random,
    })
    this.#spaces = new Spaces(this.#createSpacesHost())
    this.#sync = this.#createSync({
      source: this.#replica,
      relays: [],
      onstatus: ({ providers }) => this.#syncChanged(providers),
      onfinished: (url) => {
        this.#relays = { ...this.#relays, [url]: 'left' }
        this.#planRelays({ isEdit: false, isChanged: true })
      },
      onerased: () => void this.#erased().catch(() => {}),
    })
    this.#planRelays({ isEdit: false })
    this.#spaces.start(entries)
    this.#followIdentity()
    storage.onchange = (changed) => void this.#follow(changed).catch(() => {})
    this.#stopListening = listenToWakeUps(() => {
      this.#sync.wake()
      this.#identity?.sync.wake()
      this.#files.wake()
      this.#spaces.wake()
    })
    this.#sync.start()
    if (erasuresOf(entries).length > 0) void this.#resumeErasures().catch(() => {})
  }

  collection<T extends object = JsonObject>(name: string): Collection<T> {
    return new Collection(this.#host, name)
  }

  /** Stops everything, and keeps the data on the device. */
  async close(): Promise<void> {
    if (this.#isClosed) return
    this.#sync.stop()
    this.#files.stop()
    await Promise.all([this.#saver.save(), this.#spaces.pause()]).finally(() => this.#end())
  }

  get #choice(): DocumentState | undefined {
    return this.#replica.state(RESERVED_COLLECTION, PROVIDERS_ID)
  }

  /** The only relays that a new device knows. */
  get #entryPoints(): string[] {
    return this.#defaults.filter(isRelayUrl)
  }

  get #seconds(): number {
    return Math.floor(this.#now() / 1000)
  }

  #opened(): Replica {
    if (this.#isClosed) throw new ClosedError()
    return this.#replica
  }

  #codecs(): Codec[] {
    return orderKeys(this.#account.keys).map((key) => this.#createCodec(hexToBytes(key)))
  }

  get #fetch(): Fetch {
    return this.#environment.fetch ?? ((url, init) => fetch(url, init))
  }

  get #fileSigners(): readonly FileSigner[] {
    const keys = [...orderKeys(this.#account.keys), ...(this.#account.former ?? [])]
    if (this.#signers?.keys !== keys.join()) this.#signers = { keys: keys.join(), all: keys.map((key) => fileSigner(hexToBytes(key), this.#createCodec)) }
    return this.#signers.all
  }

  #createSpacesHost(): ConstructorParameters<typeof Spaces>[0] {
    const { webSocket = WebSocket, random = Math.random, cacheSize, lock = lockTabs } = this.#environment
    const {
      createSpaceCodec = ({ public: isPublic, addressKey, seat }) => (isPublic ? publicSpaceCodec(seat) : spaceCodec(addressKey, seat)),
      createSpaceEventCodec = spaceEventCodec,
      createSpaceReplica = (options) => new SpaceReplica(options),
    } = this.#environment
    return {
      replica: this.#replica,
      isSynced: () => this.#isSynced,
      isComplete: () => this.#sync.status.providers.every(({ state }) => state === 'connected'),
      createKey: this.#createKey,
      createCodec: this.#createCodec,
      createSpaceCodec, createSpaceEventCodec, createSpaceReplica,
      createSync: (options) => this.#createSync(options),
      eraseOptions: () => this.#eraseOptions(this.#closing.signal),
      update: (keys, change) => this.#updateMine(keys, change),
      read: (keys) => this.#storage.read(keys),
      readBlob: (key) => this.#storage.readBlob(key),
      lock: (name, work) => lock(`unbackend/${this.#account.id}/${name}`, work),
      fetch: this.#fetch,
      cacheSize,
      now: this.#now,
      random,
      webSocket,
      providers: () => this.providers.get(),
      isClosed: () => this.#isClosed,
      save: (erasure) => {
        if (erasure) this.#newErasures = [...this.#newErasures, erasure]
        return this.#saver.save()
      },
      erase: async (erasure) => {
        const waiting = await this.#eraseFrom(erasure, this.#closing.signal)
        if (waiting.length > 0) this.#eraseLater([erasure])
        return reportOn([erasure], waiting)
      },
      onstatus: () => this.#tellStatus(),
      signal: this.#closing.signal,
    }
  }

  #createSync(options: Omit<SyncOptions, 'webSocket' | 'random'>): Sync {
    const { webSocket, random } = this.#environment
    return new Sync({ ...options, ...(webSocket && { webSocket }), ...(random && { random }) })
  }

  /** Nothing can be done with this database anymore, but its storage can still be changed. */
  #shut(): void {
    this.#isClosed = true
    this.#sync.stop()
    this.#identity?.sync.stop()
    this.#files.stop()
    this.#spaces.stop()
    this.#stopListening()
    this.#closing.abort(new ClosedError())
    clearTimeout(this.#eraseTimer)
    this.#watchers.clear()
    this.#statusFeed.clear()
    this.#saver.stop()
    this.#storage.onchange = undefined
  }

  #end(reason?: CloseReason): void {
    if (this.#isClosed) return
    this.#shut()
    this.#storage.close()
    if (reason) this.#onclose?.(reason)
  }

  /** Merges these documents with what other tabs stored, then stores them. */
  async #write(paths: readonly string[]): Promise<void> {
    let isMine = true
    const added = this.#newErasures
    await this.#storage.update([ACCOUNT, ERASURES, ...paths.map(entryOf)], (current) => {
      // Another tab may have signed out: nothing must come back after that.
      isMine = this.#isMine(parseAccount(current.get(ACCOUNT)))
      if (!isMine) return new Map()
      const documents = paths.map((path) => {
        const stored = current.get(entryOf(path)) as StoredDocument | undefined
        if (stored) this.#absorb(stored)
        const [collection, id] = splitPath(path)
        return [entryOf(path), this.#replica.export(collection, id) as Json] as const
      })
      return new Map<string, Json>([...documents, ...(added.length > 0 ? [[ERASURES, [...erasuresOf(current), ...added]] as const] : [])])
    })
    if (isMine) return void (this.#newErasures = this.#newErasures.filter((erasure) => !added.includes(erasure)))
    await this.#followAccount()
    if (this.#isClosed) throw new ClosedError()
    await this.#write(paths)
  }

  /** Whether documents of this tab can go there. */
  #isMine(stored: Account | undefined): boolean {
    return stored?.id === this.#account.id && serializeKeyList(stored.keys) === serializeKeyList(this.#account.keys)
  }

  /** Changes entries that do not depend on the keys. */
  async #updateMine(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
    let isMine = false
    await this.#storage.update([ACCOUNT, ...keys], (current) => {
      isMine = parseAccount(current.get(ACCOUNT))?.id === this.#account.id
      return isMine ? change(current) : new Map()
    })
    if (isMine) return
    await this.#followAccount()
    throw new ClosedError()
  }

  /** Takes what another tab stored, in the same order. */
  #follow(changed: readonly string[] | 'all'): Promise<void> {
    const work = this.#following.then(() => this.#followNext(changed))
    this.#following = work.catch(() => {})
    return work
  }

  async #followNext(changed: readonly string[] | 'all'): Promise<void> {
    if (changed === 'all' || changed.includes(ACCOUNT)) await this.#followAccount()
    const entries = await this.#storage.read(changed === 'all' ? undefined : [ACCOUNT, ...changed])
    if (this.#isClosed || !this.#isMine(parseAccount(entries.get(ACCOUNT)))) return
    for (const [name, entry] of entries) if (name.startsWith(entryOf(''))) this.#absorb(entry as StoredDocument)
    // The tab that erases something can be closed before the end.
    this.#eraseLater(erasuresOf(entries))
    this.#sync.repair()
    const names = changed === 'all' ? [...entries.keys()] : changed
    await Promise.all([this.#files.follow(names), this.#spaces.follow(names.filter(isSpaceEntry), entries)])
  }

  #absorb(stored: StoredDocument): void {
    if (!this.#replica.absorb(stored)) return
    const { collection, id } = parseState(stored.state) as DocumentState
    const path = pathOf(collection, id)
    const merged = this.#replica.state(collection, id)!
    if (this.#uses.set(path, merged)) this.#files.look()
    if (collection === RESERVED_COLLECTION) this.#spaces.ownChanged(merged, 'received')
    if (path === PROVIDERS_PATH) this.#planRelays({ isEdit: false })
    this.#watchers.notify(collection, id, { isUrgent: false })
  }

  /** Decides again what each relay is used for. `isEdit` if the user chose providers on this device. */
  #planRelays({ isEdit, isChanged = false }: { isEdit: boolean; isChanged?: boolean }): void {
    const { uses, known } = planRelays(this.#choice, this.#defaults, this.#relays, this.#seconds)
    const members = new Set([...uses].flatMap(([url, { write }]) => (write === 'all' ? [url] : [])))
    this.#replica.useProviders(members, this.#entryPoints.length > 0 ? new Set(this.#entryPoints) : members, { isEdit })
    this.#sync.setRelays(uses)
    if (this.#identity) this.#identity.sync.setRelays(this.#identityUses(this.#identity.keys))
    const hasChanged = isChanged || JSON.stringify(known) !== JSON.stringify(this.#relays)
    this.#relays = known
    if (hasChanged) void this.#saveRelays().catch(() => {})
    this.#planServers()
  }

  #planServers(): void {
    const members = this.providers.get().filter(isFileServerUrl)
    const isNew = members.some((url) => !this.#servers.includes(url))
    this.#servers = [...new Set([...this.#servers, ...members])]
    this.#files.setServers({
      members,
      others: this.#fileServers.filter((url) => !members.includes(url)),
      hasRelays: this.providers.get().some(isRelayUrl),
    })
    if (isNew) void this.#updateMine([], () => new Map([[SERVERS, this.#servers]])).catch(() => {})
  }

  /** Every one that may hold files. */
  get #fileServers(): string[] {
    const former = [...removedProviders(this.#choice, isFileServerUrl).keys(), ...this.#servers]
    return [...new Set([...this.providers.get().filter(isFileServerUrl), ...this.#defaults.filter(isFileServerUrl), ...former])]
  }

  /** If this fails, relays are only read once more. */
  #saveRelays(): Promise<void> {
    return this.#storage.update([ACCOUNT], (current) =>
      this.#isMine(parseAccount(current.get(ACCOUNT))) ? new Map([[RELAYS, this.#relays]]) : new Map(),
    )
  }

  async #setProviders(urls: readonly string[]): Promise<void> {
    const content = Object.fromEntries(urls.map((url) => [normalizeProviderUrl(url), true]))
    this.#opened().set(RESERVED_COLLECTION, PROVIDERS_ID, content)
    await this.#saver.save()
  }

  /** The key event goes to the default relays and to those of the user. */
  get #identityRelays(): string[] {
    return [...new Set([...this.#entryPoints, ...this.providers.get().filter(isRelayUrl)])]
  }

  /** Without the signer, a look at each opening is enough. */
  #identityUses(keys: IdentityKeys): readonly string[] | ReadonlyMap<string, RelayUse> {
    return keys.signer ? this.#identityRelays : new Map(this.#identityRelays.map((url) => [url, ONCE]))
  }

  /** Changes the account of the device, unless it left meanwhile. */
  async #updateAccount(change: (current: Account) => Account): Promise<void> {
    await this.#storage.update([ACCOUNT, RELAYS], (entries) => {
      const current = parseAccount(entries.get(ACCOUNT))
      if (current?.id !== this.#account.id) return new Map()
      const next = change(current)
      const entry = serializeAccount(next)
      if (JSON.stringify(entry) === JSON.stringify(serializeAccount(current))) return new Map()
      const hasMoved = writingKey(next) !== writingKey(current)
      return new Map<string, Json>([[ACCOUNT, entry], ...(hasMoved ? [[RELAYS, readAgain((entries.get(RELAYS) ?? {}) as KnownRelays)] as const] : [])])
    })
    await this.#followAccount()
  }

  async #followAccount(): Promise<void> {
    const entries = await this.#storage.read([ACCOUNT, ERASED_ACCOUNT])
    if (this.#isClosed) return
    const { id, keys } = this.#account
    const account = parseAccount(entries.get(ACCOUNT))
    if (account?.id !== id) return this.#end(entries.get(ERASED_ACCOUNT) === id ? 'erased' : 'signed-out')
    const hasMoved = writingKey(account) !== writingKey(this.#account)
    this.#account = account
    if (serializeKeyList(account.keys) !== serializeKeyList(keys)) {
      if (hasMoved) this.#relays = readAgain(this.#relays)
      this.#replica.adoptedAt = account.since
      this.#replica.useCodecs(this.#codecs())
      this.#planRelays({ isEdit: false })
      this.#sync.restart()
    }
    this.#followIdentity()
  }

  #followIdentity(): void {
    const { identity: stored, keys } = this.#account
    const isNew = stored !== undefined && stored.pubkey === this.#newIdentity?.keys.pubkey
    if (isNew || stored?.pubkey !== this.#identity?.keys.pubkey) {
      this.#identity?.sync.stop()
      this.#identity = isNew ? this.#newIdentity : stored && this.#createIdentity(stored)
      this.#newIdentity = undefined
    }
    if (stored) this.#identity!.keys.absorb(stored)
    this.#identity?.keys.use(keys)
    this.#tellStatus()
  }

  #createIdentity(stored: StoredIdentity): ConnectedIdentity {
    const keys = new IdentityKeys({ app: this.#app, pubkey: stored.pubkey, stored, entryPoints: this.#entryPoints, now: this.#now })
    keys.onchange = () => this.#identityChanged(keys)
    const sync = this.#createSync({ source: keys, relays: this.#identityUses(keys), onstatus: () => this.#tellStatus() })
    sync.start()
    return { keys, sync }
  }

  #identityChanged(keys: IdentityKeys): void {
    this.#tellStatus()
    void this.#saveIdentity(keys).catch(() => {})
  }

  async #saveIdentity(identity: IdentityKeys): Promise<void> {
    if (this.#isClosed || this.#identity?.keys !== identity) return
    await this.#updateAccount((current) => (current.identity?.pubkey === identity.pubkey ? this.#withIdentity(current, identity) : current))
  }

  #withIdentity(current: Account, identity: IdentityKeys): Account {
    identity.absorb(current.identity!)
    const keys = mergeKeyLists(current.keys, identity.list)
    const hasNew = orderKeys(keys).some((key) => !current.keys.has(key))
    return { ...current, keys, since: hasNew ? this.#seconds : current.since, identity: identity.export() }
  }

  async #connect(signer: Signer): Promise<void> {
    this.#opened()
    const { webSocket, random } = this.#environment
    const { identity: keys, sync } = await connectIdentity({
      app: this.#app,
      signer,
      stored: this.#account.identity,
      keys: () => this.#account.keys,
      findErased: (strange, urls) => findErasedKeys(strange, urls, this.#eraseOptions()),
      relays: this.#identityRelays,
      entryPoints: this.#entryPoints,
      now: this.#now,
      signal: this.#closing.signal,
      ...(webSocket && { webSocket }),
      ...(random && { random }),
    })
    try {
      await this.#saver.save()
      this.#newIdentity = { keys, sync }
      keys.onchange = () => this.#identityChanged(keys)
      await this.#updateAccount((current) => {
        const isKnown = orderKeys(keys.list).every((key) => current.keys.has(key))
        return moveTo(current, { keys: keys.list, since: isKnown ? current.since : this.#seconds, identity: keys.export() })
      })
      this.#opened()
    } catch (error) {
      if (this.#identity?.keys !== keys) sync.stop()
      this.#newIdentity = undefined
      throw error
    }
    sync.setRelays(this.#identityRelays)
  }

  async #recoveryCode(): Promise<string> {
    this.#opened()
    return encodeRecoveryCode(hexToBytes(writingKey(this.#account)))
  }

  async #restore(code: string): Promise<void> {
    const key = bytesToHex(decodeRecoveryCode(code))
    this.#opened()
    if (key === writingKey(this.#account)) return
    await this.#saver.save()
    await this.#updateAccount((current) => moveTo(current, { keys: new Map([[key, this.#seconds]]), since: this.#seconds }))
  }

  /** The data of this key was erased before this device got it: what the device holds is something else, and stays. */
  async #dropKey(author: string): Promise<void> {
    const isErased = (key: string) => this.#createCodec(hexToBytes(key)).author === author
    await this.#updateAccount((current) => {
      const key = orderKeys(current.keys).find(isErased)
      return key === undefined ? current : withoutKey(current, key, this.#createKey, this.#seconds)
    })
  }

  async #signOut({ force = false } = {}): Promise<void> {
    this.#opened()
    if (!force) {
      await this.#saver.save()
      // Another tab may have made changes that this one did not see yet.
      await this.#follow('all')
      this.#opened()
      const { pending } = this.#status
      if (pending > 0) throw new PendingChangesError(pending)
    }
    await this.#clear('signed-out')
    this.#end('signed-out')
  }

  /** Forgets everything, unless this tab missed a sign-out and the data is not its own. */
  async #clear(reason: CloseReason, added: readonly Erasure[] = []): Promise<void> {
    const { id } = this.#account
    let isMine = false
    await this.#storage.replaceAll([ACCOUNT, ERASURES], (current) => {
      isMine = parseAccount(current.get(ACCOUNT))?.id === id
      if (!isMine) return undefined
      // Nobody else would finish what is left to erase.
      const erasures = [...erasuresOf(current), ...added]
      return new Map<string, Json>([
        ...(erasures.length > 0 ? [[ERASURES, erasures] as const] : []),
        ...(reason === 'erased' ? [[ERASED_ACCOUNT, id] as const] : []),
      ])
    })
    if (!isMine && !this.#isClosed) await this.#followAccount()
  }

  /** Another device asked to erase everything. */
  async #erased(): Promise<void> {
    if (this.#isClosed) return
    this.#shut()
    await this.#clear('erased').finally(() => {
      this.#storage.close()
      this.#onclose?.('erased')
    })
  }

  async #erase({ signer, force = false }: { readonly signer?: Signer; readonly force?: boolean } = {}): Promise<ErasureReport> {
    this.#opened()
    const { identity } = this.#account
    const known = signer ?? this.#identity?.keys.signer
    if (identity && !known && !force) throw new SignerNeededError()
    const deletion = identity && known && (await signDeletion(known, this.#app, identity, this.#now()))
    this.#opened()
    const former = [...removedProviders(this.#choice, isRelayUrl).keys(), ...Object.keys(this.#relays)]
    const relays = [...new Set([...this.#identityRelays, ...former])]
    const all = [...this.#files.all()]
    const servers = all.length > 0 ? this.#fileServers : []
    const [files, publicFiles] = [false, true].map((isRight) => all.flatMap(([hash, isPublic]) => (isPublic === isRight ? [hash] : [])))
    const keys = orderKeys(this.#account.keys)
    const erasure: Erasure = {
      keys, formerKeys: (this.#account.former ?? []).filter((key) => !keys.includes(key)), relays, servers, files: files!, publicFiles: publicFiles!,
      since: this.#seconds, ...(deletion && { deletion }),
    }

    // Nobody could manage, or erase, the spaces of the user after this.
    const erasures = [erasure, ...this.#spaces.erasures(this.#seconds)]

    // Nothing can be edited or sent from here on.
    this.#isClosed = true
    this.#sync.stop()
    try {
      await this.#clear('erased', erasures)
    } catch (error) {
      this.#isClosed = false
      this.#sync.start()
      throw error
    }
    this.#shut()
    const waiting = (await Promise.all(erasures.map((one) => this.#eraseFrom(one)))).flat()
    this.#storage.close()
    this.#onclose?.('erased')
    return reportOn(erasures, waiting)
  }

  /** What was asked before, and is not done. */
  async #resumeErasures(): Promise<void> {
    const erasures = erasuresOf(await this.#storage.read([ERASURES]))
    await Promise.all(erasures.map((erasure) => this.#eraseFrom(erasure, this.#closing.signal)))
    this.#eraseLater(erasuresOf(await this.#storage.read([ERASURES])))
  }

  #eraseLater(erasures: readonly Erasure[]): void {
    if (this.#isClosed || erasures.length === 0) return
    this.#eraseTimer ??= setTimeout(() => {
      this.#eraseTimer = undefined
      void this.#resumeErasures().catch(() => {})
    }, ERASE_RETRY_DELAY)
  }

  #eraseOptions(signal?: AbortSignal): EraseOptions {
    return { createCodec: this.#createCodec, webSocket: this.#environment.webSocket ?? WebSocket, fetch: this.#fetch, now: this.#now, signal }
  }

  /** Gives the providers that have to be asked again. */
  async #eraseFrom(erasure: Erasure, signal?: AbortSignal): Promise<ErasureReport['waiting']> {
    const options = this.#eraseOptions(signal)
    const results = await Promise.all(
      [...erasure.relays, ...(erasure.servers ?? [])].map((url) =>
        (isRelayUrl(url) ? eraseFrom : eraseFilesFrom)(url, erasure, options).then(
          () => [],
          (error) => [{ url, reason: error instanceof Error ? error.message : String(error) }],
        ),
      ),
    )
    const waiting = results.flat()
    const isExpired = this.#seconds - erasure.since > GIVE_UP_AFTER
    const urls = isExpired ? [] : waiting.map(({ url }) => url)
    const [relays, servers] = [urls.filter(isRelayUrl), urls.filter(isFileServerUrl)]
    await this.#storage.update([ERASURES], (current) => {
      const erasures = erasuresOf(current).map((other) => (other.keys[0] === erasure.keys[0] ? { ...other, relays, servers } : other))
      const left = erasures.filter((other) => other.relays.length + (other.servers?.length ?? 0) > 0)
      return new Map([[ERASURES, left.length > 0 ? left : undefined]])
    })
    return waiting
  }

  get #status(): Status {
    const [own, shared] = [this.#sync.status, this.#spaces.statusWith(this.#replica.pendingStates())]
    return {
      pending: this.#files.pending + shared.pending,
      connection: bestOf([own.connection, shared.connection]),
      providers: worstOf([...own.providers, ...this.#files.status, ...shared.providers]),
      needsSigner: this.#identity?.keys.needsSigner ?? false,
    }
  }

  /** Files are only deleted by a device that knows what the others did. */
  #syncChanged(providers: readonly ProviderStatus[]): void {
    const isSynced =
      !this.providers.get().some(isRelayUrl) ||
      (providers.some(({ state }) => state === 'connected') && providers.every(({ state, reason }) => state === 'connected' || reason !== undefined))
    const hasBecome = isSynced && !this.#isSynced
    this.#isSynced = isSynced
    if (hasBecome) this.#files.look()
    if (isSynced) this.#spaces.checkLists()
    this.#tellStatus()
  }

  #tellStatus(): void {
    this.#statusFeed.tell()
  }
}

/** A provider can serve several spaces: what goes wrong with one of them is what matters. */
function worstOf(providers: readonly ProviderStatus[]): ProviderStatus[] {
  const worst = new Map<string, ProviderStatus>()
  for (const provider of providers) if ((worst.get(provider.url)?.state ?? 'connected') === 'connected') worst.set(provider.url, provider)
  return [...worst.values()]
}

function reportOn(erasures: readonly Erasure[], waiting: ErasureReport['waiting']): ErasureReport {
  const urls = new Set(erasures.flatMap(({ relays, servers = [] }) => [...relays, ...servers]))
  const late = new Map(waiting.map((one) => [one.url, one]))
  return { erased: [...urls].filter((url) => !late.has(url)), waiting: [...late.values()] }
}

function listenToWakeUps(wake: () => void): () => void {
  if (typeof globalThis.addEventListener !== 'function') return () => {}
  const onvisible = () => {
    if (document.visibilityState === 'visible') wake()
  }
  const page = typeof document === 'undefined' ? undefined : document
  globalThis.addEventListener('online', wake)
  page?.addEventListener('visibilitychange', onvisible)
  return () => {
    globalThis.removeEventListener('online', wake)
    page?.removeEventListener('visibilitychange', onvisible)
  }
}
