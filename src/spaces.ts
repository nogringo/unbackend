import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'
import type { Unsubscribe } from './collection.js'
import type { Erasure, ErasureReport } from './erasure.js'
import { ClosedError, NoProviderError, PendingChangesError, SpaceUnavailableError } from './errors.js'
import { decodeInvite, decodeSpaceAddress, encodeInvite } from './invite.js'
import { authenticationTo, replaces, SPACE_KIND, VANISH_KIND, type NostrEvent } from './nostr.js'
import { RelayConnection, type WebSocketConstructor } from './relay.js'
import type { Change } from './replica.js'
import { cleanProviders, readMembership, SpaceEngine, type Membership, type SpaceHost } from './space-engine.js'
import type { SpaceInfo } from './space-event.js'
import { SpaceOwner } from './space-owner.js'
import { Space, type InviteOptions } from './space.js'
import { exists, pathOf, RESERVED_COLLECTION, type DocumentState } from './state.js'
import type { Entries } from './storage.js'
import { bestOf, type ProviderStatus, type SyncStatus } from './sync.js'
import { isRelayUrl } from './url.js'
import { Feed, Watchers } from './watchers.js'

export interface SpacesHost extends SpaceHost {
  readonly webSocket: WebSocketConstructor
  /** Those of the user, for new spaces. */
  readonly providers: () => string[]
  readonly isClosed: () => boolean
  /** Resolves once the user's own documents are safe on the device, together with what is left to erase. */
  readonly save: (erasure?: Erasure) => Promise<void>
  readonly erase: (erasure: Erasure) => Promise<ErasureReport>
  readonly onstatus: () => void
  readonly signal: AbortSignal
}

export interface CreateSpaceOptions {
  readonly name: string
  /** Anyone can read it. This cannot be changed. */
  readonly public?: boolean
  /** Those of the user, unless told otherwise. */
  readonly providers?: readonly string[]
}

interface Slot {
  engine: SpaceEngine
  readonly space: Space
  readonly watchers: Watchers
  isGone: boolean
}

const MEMBER_SCOPE = 'space:'
const VISITOR_SCOPE = 'visit:'
/** How long to look for a space that was just created, or for a seat that was just added. */
const FIND_DELAY = 10_000
const FIND_RETRY_DELAY = 2_000
const LATE_ANSWER_DELAY = 3_000

/** The space that a document of the user is about. */
const spaceOf = (id: string): string | undefined => /^(?:space|member|former|key):([0-9a-f]{64})/.exec(id)?.[1]
const scopeOf = (name: string): string | undefined => /^(?:blob:)?((?:space|visit):[0-9a-f]{64})/.exec(name)?.[1]
export const isSpaceEntry = (name: string): boolean => scopeOf(name) !== undefined

/** The spaces of the user, and those they visit. */
export class Spaces {
  readonly #host: SpacesHost
  readonly #members = new Map<string, Slot>()
  readonly #visits = new Map<string, Slot>()
  readonly #feed = new Feed<Space[]>(
    () => this.#all(),
    (spaces) => JSON.stringify(spaces.map(({ id, name, role, state }) => [id, name, role, state])),
  )
  /** Its documents are not all there yet. */
  #created: string | undefined

  constructor(host: SpacesHost) {
    this.#host = host
  }

  /** Takes what is on the device, which can change documents of the user. */
  start(entries: Entries): void {
    const byScope = groupByScope(entries)
    const { replica } = this.#host
    for (const state of replica.states(RESERVED_COLLECTION)) this.#follow(state, byScope)
    // Another tab can have stored something after the user left.
    const orphans = [...byScope.keys()].filter((scope) => {
      const state = replica.state(RESERVED_COLLECTION, scope)
      return state !== undefined && !exists(state)
    })
    if (orphans.length > 0) void this.#forgetEntries(orphans).catch(() => {})
  }

  wake(): void {
    for (const { engine } of this.#slots()) engine.wake()
  }

  /** Resolves once everything is safe on the device. `stop` ends the rest. */
  async pause(): Promise<void> {
    for (const { engine } of this.#slots()) engine.pause()
    await Promise.all(this.#slots().map(({ engine }) => engine.save()))
  }

  stop(): void {
    for (const { engine, watchers, space } of this.#slots()) {
      engine.stop()
      watchers.clear()
      space.forget()
    }
    this.#feed.clear()
  }

  /**
   * Takes the documents of the user that no provider holds. What manages a space counts as one change, however many documents it
   * takes. Visits have nothing to lose.
   */
  statusWith(pendingOwn: readonly Pick<DocumentState, 'collection' | 'id'>[]): SyncStatus {
    const engines = [...this.#members.values()].map(({ engine }) => engine)
    const all = engines.map(({ status }) => status)
    const late = engines.filter(({ isListLate }) => isListLate).map(({ id }) => id)
    const own = new Set([...late, ...pendingOwn.map(({ collection, id }) => (collection === RESERVED_COLLECTION && spaceOf(id)) || pathOf(collection, id))])
    return {
      pending: own.size - late.length + all.reduce((sum, { pending }) => sum + pending, 0),
      connection: bestOf(all.map(({ connection }) => connection)),
      providers: all.flatMap(({ providers }) => providers),
    }
  }

  /** The user's own documents are up to date: lists that waited for that can be published. */
  checkLists(): void {
    for (const { engine } of this.#members.values()) engine.checkList()
  }

  /** To call when a document of `$unbackend` changes. */
  ownChanged(state: DocumentState, change: Change): void {
    const owner = spaceOf(state.id)
    if (owner === undefined || owner === this.#created) return
    if (state.id.startsWith(MEMBER_SCOPE)) this.#follow(state)
    // An engine that is being created looks at them when it starts.
    this.#members.get(owner)?.engine?.ownChanged(change)
  }

  /** Takes what another tab stored: names that changed, and their entries. */
  async follow(names: readonly string[], entries: Entries): Promise<void> {
    const byScope = groupByScope(entries)
    for (const slot of this.#slots()) {
      const own = names.filter((name) => scopeOf(name) === slot.engine.scope)
      if (own.length > 0) await slot.engine.follow(own, byScope.get(slot.engine.scope) ?? new Map())
    }
  }

  /** The spaces that the user owns, to erase with the account. */
  erasures(since: number): Erasure[] {
    return [...this.#members.values()].flatMap(({ engine }) => (engine.tools ? [engine.erasure(since)] : []))
  }

  async create({ name, public: isPublic = false, providers }: CreateSpaceOptions): Promise<Space> {
    this.#assertOpen()
    const { replica, createKey, createSpaceEventCodec, now } = this.#host
    const urls = providers ? normalized(providers) : this.#host.providers()
    if (!urls.some(isRelayUrl)) throw new NoProviderError([])
    const [ownerKey, seatKey] = [createKey(), createKey()]
    const owner = getPublicKey(ownerKey)
    this.#created = owner
    try {
      const tools = new SpaceOwner({ replica, codec: createSpaceEventCodec(owner, ownerKey), now })
      tools.create({ name, public: isPublic, providers: urls, owner: bytesToHex(ownerKey), seat: bytesToHex(seatKey) })
      this.#follow(replica.state(RESERVED_COLLECTION, MEMBER_SCOPE + owner)!)
      this.#members.get(owner)!.engine.begin()
    } finally {
      this.#created = undefined
    }
    const { engine, space } = this.#members.get(owner)!
    engine.checkList()
    await Promise.all([this.#host.save(), engine.save()])
    return space
  }

  async join(invite: string): Promise<Space> {
    this.#assertOpen()
    const { owner, seat, providers } = decodeInvite(invite)
    const known = this.#members.get(owner)
    if (known?.engine.tools) return known.space
    const { event, info, url } = await this.#find(owner, cleanProviders(providers), hexToBytes(seat))
    const slot = this.#members.get(owner)
    const { role } = info.members.get(getPublicKey(hexToBytes(seat)))!
    const { role: current } = slot?.engine ?? {}
    if (slot && (current === 'editor' || current === role)) {
      // A former attempt may have failed after the space was added.
      await Promise.all([this.#host.save(), slot.engine.save()])
      return slot.space
    }
    this.#host.replica.set(RESERVED_COLLECTION, MEMBER_SCOPE + owner, { seat, providers: cleanProviders(info.providers), ...(info.public && { public: true }) })
    const { engine, space } = this.#members.get(owner)!
    engine.replica.receiveSpace(event, url)
    await Promise.all([this.#host.save(), engine.save()])
    return space
  }

  /** A public space, by its address. */
  async open(address: string): Promise<Space> {
    this.#assertOpen()
    const { owner, providers } = decodeSpaceAddress(address)
    const known = this.#members.get(owner) ?? this.#visits.get(owner)
    if (known) return known.space
    const membership = { owner, public: true, providers: cleanProviders(providers) }
    const scope = VISITOR_SCOPE + owner
    const entries = groupByScope(await this.#host.read()).get(scope) ?? new Map()
    const found = entries.has(scope) ? undefined : await this.#find(owner, membership.providers)
    if (found && !found.info.public) throw new SpaceUnavailableError('missing')
    this.#assertOpen()
    // The app can have opened it twice at once.
    const slot = this.#visits.get(owner) ?? this.#add(this.#visits, membership, scope, entries)
    if (found) slot.engine.replica.receiveSpace(found.event, found.url)
    return slot.space
  }

  get(id: string): Space | null {
    this.#assertOpen()
    return this.#members.get(id)?.space ?? null
  }

  all(): Space[] {
    this.#assertOpen()
    return this.#all()
  }

  watch(callback: (spaces: Space[]) => void): Unsubscribe {
    this.#assertOpen()
    return this.#feed.watch(callback)
  }

  #assertOpen(): void {
    if (this.#host.isClosed()) throw new ClosedError()
  }

  #slots(): Slot[] {
    return [...this.#members.values(), ...this.#visits.values()]
  }

  #all(): Space[] {
    return [...this.#members.values()].map(({ space }) => space)
  }

  /** The user joined or left a space, on this device or another one. */
  #follow(state: DocumentState, byScope?: ReadonlyMap<string, Entries>): void {
    const owner = spaceOf(state.id)
    if (owner === undefined || !state.id.startsWith(MEMBER_SCOPE)) return
    const slot = this.#members.get(owner)
    const membership = readMembership(owner, this.#host.replica.get(RESERVED_COLLECTION, state.id))
    if (!membership) {
      if (slot && !exists(state)) this.#drop(this.#members, slot)
      return
    }
    const scope = MEMBER_SCOPE + owner
    if (!slot) {
      this.#add(this.#members, membership, scope, byScope?.get(scope) ?? new Map())
      // Another tab may have stored something already.
      if (!byScope) void this.#load(scope).catch(() => {})
    } else if (slot.engine.membership.seat !== membership.seat || slot.engine.membership.ownerSecret !== membership.ownerSecret) {
      const entries = slot.engine.export()
      slot.engine.stop()
      slot.engine = this.#createEngine(membership, scope, entries, slot)
      slot.engine.saveAll()
      slot.engine.start()
    } else slot.engine.useMembership(membership)
    this.#changed(this.#members.get(owner)!)
  }

  #add(slots: Map<string, Slot>, membership: Membership, scope: string, entries: Entries): Slot {
    const { owner } = membership
    const slot: Partial<{ -readonly [Key in keyof Slot]: Slot[Key] }> = { watchers: new Watchers(), isGone: false }
    const engineOf = () => {
      this.#assertOpen()
      if (slot.isGone) throw new ClosedError()
      return slot.engine!
    }
    slot.space = new Space(owner, membership.public, {
      engine: engineOf,
      save: () => this.#host.save(),
      invite: (options) => this.#invite(engineOf(), options),
      getInvite: async (id) => {
        const { tools, id: owner, providers } = engineOf()
        const secret = tools!.secrets().get(id)
        if (secret === undefined) throw new Error('Nobody has this seat')
        return encodeInvite({ owner, seat: secret, providers })
      },
      removeMember: async (id) => (engineOf().tools!.removeSeat(id), this.#host.save()),
      setProviders: async (urls) => {
        const providers = normalized(urls)
        if (!providers.some(isRelayUrl)) throw new NoProviderError([])
        engineOf().tools!.update({ providers })
        await this.#host.save()
      },
      leave: (options) => this.#leave(slots, slot as Slot, options),
      erase: () => this.#erase(slot as Slot),
    })
    slots.set(owner, slot as Slot)
    slot.engine = this.#createEngine(membership, scope, entries, slot as Slot)
    slot.engine.start()
    return slot as Slot
  }

  #createEngine(membership: Membership, scope: string, entries: Entries, slot: Slot): SpaceEngine {
    return new SpaceEngine({ host: this.#host, membership, scope, entries, watchers: slot.watchers, onchange: () => this.#changed(slot) })
  }

  #changed(slot: Slot): void {
    if (!slot.engine || slot.isGone || this.#host.isClosed()) return
    slot.space.tell()
    this.#feed.tell()
    this.#host.onstatus()
  }

  async #load(scope: string): Promise<void> {
    const entries = groupByScope(await this.#host.read()).get(scope)
    if (entries) await this.follow([...entries.keys()], entries)
  }

  async #invite({ tools, membership, providers }: SpaceEngine, { name, role }: InviteOptions): Promise<string> {
    const secret = bytesToHex(this.#host.createKey())
    tools!.addSeat(secret, { role: role ?? (membership.public ? 'editor' : 'viewer'), ...(name !== undefined && { name }) })
    await this.#host.save()
    return encodeInvite({ owner: membership.owner, seat: secret, providers })
  }

  async #leave(slots: Map<string, Slot>, slot: Slot, { force = false }: { readonly force?: boolean }): Promise<void> {
    const { engine } = slot
    if (engine.tools && engine.state !== 'closed') throw new TypeError('Nobody could manage the space without its owner: erase it instead')
    if (!force && engine.status.pending > 0) throw new PendingChangesError(engine.status.pending)
    if (engine.isVisitor) return this.#drop(slots, slot)
    if (engine.tools) engine.tools.forget()
    else this.#host.replica.delete(RESERVED_COLLECTION, MEMBER_SCOPE + engine.id)
    await this.#host.save()
  }

  async #erase({ engine }: Slot): Promise<ErasureReport> {
    const erasure = engine.erasure(Math.floor(this.#host.now() / 1000))
    engine.stop()
    engine.tools!.forget()
    await this.#host.save(erasure)
    return this.#host.erase(erasure)
  }

  #drop(slots: Map<string, Slot>, slot: Slot): void {
    slot.engine.stop()
    slot.isGone = true
    slot.watchers.clear()
    slot.space.forget()
    slots.delete(slot.engine.id)
    this.#feed.tell()
    this.#host.onstatus()
    void this.#forgetEntries([slot.engine.scope]).catch(() => {})
  }

  async #forgetEntries(scopes: readonly string[]): Promise<void> {
    const names = [...(await this.#host.read()).keys()].filter((name) => scopes.includes(scopeOf(name) ?? ''))
    // The names of the blobs are not listed with the others.
    const blobs = names.flatMap((name) => {
      const [, scope, hash] = /^(.+):file:([0-9a-f]{64})$/.exec(name) ?? []
      return hash ? [`blob:${scope}:${hash}`] : []
    })
    await this.#host.update([], () => new Map([...names, ...blobs].map((name) => [name, undefined])))
  }

  /** Reads the list of a space that this device does not know. */
  async #find(owner: string, providers: readonly string[], secretKey?: Uint8Array): Promise<{ event: NostrEvent; info: SpaceInfo; url: string }> {
    const codec = this.#host.createSpaceEventCodec(owner, secretKey)
    const relays = providers.filter(isRelayUrl)
    const seat = secretKey && getPublicKey(secretKey)
    for (let elapsed = 0; ; elapsed += FIND_RETRY_DELAY) {
      const { answers, failures } = await this.#ask(owner, relays, secretKey ?? this.#host.createKey())
      if (answers.length === 0) throw new NoProviderError(failures)
      const opened = answers.flatMap(({ url, events }) => events.map((event) => ({ url, event, ...codec.open(event) })))
      if (opened.some(({ status }) => status === 'erased')) throw new SpaceUnavailableError('erased')
      const current = opened.filter(({ status }) => status !== 'invalid').reduce<(typeof opened)[number] | undefined>(
        (latest, other) => (replaces(other.event, latest?.event) ? other : latest), undefined,
      )
      if (current?.status === 'ok' && (seat === undefined || current.info.members.has(seat))) return current
      if (current?.status === 'newer') throw new SpaceUnavailableError('newer')
      if (elapsed >= FIND_DELAY) throw new SpaceUnavailableError(current ? 'excluded' : 'missing')
      await this.#pause(FIND_RETRY_DELAY)
    }
  }

  async #ask(owner: string, relays: readonly string[], secretKey: Uint8Array) {
    const { signal, webSocket, createCodec, now } = this.#host
    const { sign } = createCodec(secretKey)
    const answers: { url: string; events: NostrEvent[] }[] = []
    const failures: ProviderStatus[] = []
    const connections = new Set<RelayConnection>()
    let isOver = false
    const askOne = async (url: string) => {
      try {
        const connection = await RelayConnection.open(url, webSocket)
        connections.add(connection)
        if (isOver) connection.close()
        connection.prove = (challenge) => sign!(authenticationTo(url, challenge, now()))
        const events = await connection.readAsAuthor(async () => {
          const parts = await Promise.all([SPACE_KIND, VANISH_KIND].map((kind) => connection.request({ kinds: [kind], authors: [owner] })))
          return parts.flat()
        })
        answers.push({ url, events })
      } catch (error) {
        failures.push({ url, state: 'offline', reason: error instanceof Error ? error.message : String(error) })
      }
    }
    const first = Promise.withResolvers<void>()
    const all = Promise.all(relays.map((url) => askOne(url).then(() => answers.some(({ events }) => events.length > 0) && first.resolve())))
    try {
      await Promise.race([all, first.promise.then(() => Promise.race([all, this.#pause(LATE_ANSWER_DELAY)]))])
    } finally {
      isOver = true
      for (const connection of connections) connection.close()
    }
    signal.throwIfAborted()
    return { answers, failures }
  }

  #pause(delay: number): Promise<void> {
    const { signal } = this.#host
    return new Promise((resolve, reject) => {
      const abort = () => (clearTimeout(timer), reject(signal.reason))
      const timer = setTimeout(() => (signal.removeEventListener('abort', abort), resolve()), delay)
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort)
    })
  }
}

/** Unlike `cleanProviders`, fails when one of them is wrong. */
const normalized = (urls: readonly string[]): string[] => {
  const cleaned = cleanProviders(urls)
  if (urls.some((url) => cleanProviders([url]).length === 0)) throw new TypeError('This is not the address of a provider')
  return cleaned
}

function groupByScope(entries: Entries): Map<string, Map<string, Entries extends ReadonlyMap<string, infer Value> ? Value : never>> {
  const groups = new Map<string, Map<string, any>>()
  for (const [name, entry] of entries) {
    const scope = scopeOf(name)
    if (scope === undefined) continue
    if (!groups.has(scope)) groups.set(scope, new Map())
    groups.get(scope)!.set(name, entry)
  }
  return groups
}
