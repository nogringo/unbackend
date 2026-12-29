import { matchFilter } from 'nostr-tools/filter'
import { DELETION_KIND, tagValue, type NostrEvent } from './nostr.js'
import { RelayConnection, RelayError, type Answer, type Filter, type WebSocketConstructor } from './relay.js'
import { normalizeRelayUrl } from './url.js'

/** Everything, or only the `guide`: what leads devices to the right providers (section 12). */
export type Scope = 'all' | 'guide'

export interface RelayUse {
  readonly read: Scope
  readonly write: Scope
  /** Ends once everything was read and sent. */
  readonly isLast?: boolean
}

export const MEMBER: RelayUse = { read: 'all', write: 'all' }

/** An event to send, once the provider holds all those it needs. */
export interface Outgoing {
  readonly event: NostrEvent
  /** Ids of events. */
  readonly needs: readonly string[]
  /** Someone else signed it: a provider can refuse it, this is not an error. */
  readonly isOptional?: boolean
}

/** What is read with one key, through one connection. */
export interface Channel {
  /**
   * Asked one by one: some relays refuse to show a kind to strangers, but say nothing when a filter also has other kinds.
   * What is read can change them. Otherwise, `Sync.refresh` has to be called.
   */
  readonly filters: readonly Filter[]
  /** Answers a relay that wants to know who asks (NIP-42). Gives nothing if this is not possible. */
  authenticate(url: string, challenge: string): NostrEvent | undefined | Promise<NostrEvent | undefined>
  /** The current events, to compare with those of a provider. */
  known(): Iterable<NostrEvent>
}

/** What a set of documents tells and gets to be synced. */
export interface SyncSource {
  /** Events are sent through the first one. The others are only read. */
  channels(scope: Scope): readonly Channel[]
  /** Number of documents whose changes are in no event that a provider is known to hold. */
  readonly pending: number
  onedit: (() => void) | undefined
  isCurrent(id: string): boolean
  /** `url` is the relay that sent it. */
  receive(event: NostrEvent, url: string): 'erased' | void
  /** This relay holds this event. */
  confirm(event: NostrEvent, url: string): void
  /** Signs a current event again if it is old, since some relays refuse those, or with a date after `deletedAt`. Tells whether it did. */
  renew(event: NostrEvent, deletedAt?: number): boolean
  outgoing(options?: { onlyEdited?: boolean; scope?: Scope }): Outgoing[]
}

/** `connected` means that everything the provider holds was read, and that new events are followed. */
export type ProviderState = 'connected' | 'offline' | 'refused'

export interface ProviderStatus {
  readonly url: string
  readonly state: ProviderState
  readonly reason?: string | undefined
}

/**
 * `online`: at least one provider of data works. `offline`: none does, they are asked again from time to time. `connecting`: none
 * has answered yet. `idle`: there is nothing to connect to, or no need to.
 */
export type ConnectionState = 'online' | 'connecting' | 'offline' | 'idle'
const BEST_FIRST: readonly ConnectionState[] = ['online', 'connecting', 'offline', 'idle']
export const bestOf = (states: readonly ConnectionState[]): ConnectionState => BEST_FIRST.find((state) => states.includes(state)) ?? 'idle'

const stateOf = ({ state, reason }: ProviderStatus): ConnectionState =>
  state === 'connected' ? 'online' : reason === undefined ? 'connecting' : 'offline'

export interface SyncStatus {
  /** Changes that no provider holds yet. */
  readonly pending: number
  readonly connection: ConnectionState
  readonly providers: readonly ProviderStatus[]
}

export interface SyncOptions {
  readonly source: SyncSource
  /** Those that hold everything, or what each of them is used for. */
  readonly relays: readonly string[] | ReadonlyMap<string, RelayUse>
  readonly onstatus?: (status: SyncStatus) => void
  /** Everything was read from a relay used for the last time, and sent to it. */
  readonly onfinished?: (url: string) => void
  /** Everything that a filter asks for was read from this relay, and what comes next is followed. */
  readonly onread?: (url: string, filter: Filter) => void
  /** Another device asked the providers to erase everything (section 13). */
  readonly onerased?: () => void
  readonly webSocket?: WebSocketConstructor
  readonly random?: () => number
}

/** Quick edits are grouped into one event. */
const EDIT_DELAY = 500
const MAX_EDIT_DELAY = 2_000
/** Devices that see the same difference would otherwise all repair it at the same time. */
const MAX_REPAIR_DELAY = 10_000
const MIN_RETRY_DELAY = 1_000
const MAX_RETRY_DELAY = 5 * 60_000
/** A connection that lasted that long was a good one. */
const STABLE_AFTER = 60_000
const MAX_PAUSE = 60_000
const MAX_IN_FLIGHT = 20
const MAX_IDS_PER_REQUEST = 100

/** Keeps a set of documents and its providers up to date (sections 7 and 8). */
export class Sync {
  readonly #options: SyncOptions
  /** One connection per channel. */
  readonly #relays = new Map<string, { use: RelayUse; readonly channels: readonly RelaySync[] }>()
  #isStarted = false
  #editTimer: ReturnType<typeof setTimeout> | undefined
  #firstEditAt: number | undefined
  #repairTimer: ReturnType<typeof setTimeout> | undefined
  #lastStatus = ''

  constructor(options: SyncOptions) {
    this.#options = options
    this.setRelays(options.relays)
  }

  /** Relays that only guide devices to the others are left out. */
  get status(): SyncStatus {
    const providers = [...this.#relays.values()]
      .filter(({ use }) => use.write === 'all')
      .map(({ channels }) => (channels.find(({ status }) => status.state !== 'connected') ?? channels[0]!).status)
    const connection = this.#isStarted ? bestOf(providers.map(stateOf)) : 'idle'
    return { pending: this.#options.source.pending, connection, providers }
  }

  start(): void {
    if (this.#isStarted) return
    this.#isStarted = true
    this.#options.source.onedit = () => this.#edited()
    for (const relay of this.#all()) relay.start()
    this.#report()
  }

  stop(): void {
    this.#isStarted = false
    this.#options.source.onedit = undefined
    clearTimeout(this.#editTimer)
    clearTimeout(this.#repairTimer)
    this.#editTimer = this.#firstEditAt = this.#repairTimer = undefined
    for (const relay of this.#all()) relay.stop()
  }

  setRelays(relays: SyncOptions['relays']): void {
    const uses = 'get' in relays ? relays : new Map(relays.map((url) => [normalizeRelayUrl(url), MEMBER]))
    for (const [url, { use, channels }] of this.#relays) {
      const next = uses.get(url)
      if (next?.read === use.read && (next.isLast || !channels.some(({ isFinished }) => isFinished))) continue
      for (const relay of channels) relay.stop()
      this.#relays.delete(url)
    }
    for (const [url, use] of uses) {
      const known = this.#relays.get(url)
      if (known) {
        known.use = use
        for (const relay of known.channels) relay.useFor(use)
        continue
      }
      const channels = this.#options.source.channels(use.read).map((channel, i) => this.#connect(url, use, channel, i === 0))
      this.#relays.set(url, { use, channels })
      if (this.#isStarted) for (const relay of channels) relay.start()
    }
    // The copies that made some changes safe may not count anymore, while others do.
    for (const relay of this.#all()) relay.confirmHeld()
    this.#report()
  }

  /** To call when the network or the app is back: reconnects without waiting, and checks the connections that may be dead. */
  wake(): void {
    for (const relay of this.#all()) relay.wake()
  }

  /** To call when the source got documents from elsewhere than a provider. */
  repair(): void {
    if (this.#isStarted) this.#repairLater()
  }

  /** To call when there is something else to read with the same keys. */
  refresh(): void {
    for (const relay of this.#all()) relay.refresh()
  }

  /** To call when the keys of the source change: what to read is then different. */
  restart(): void {
    const uses = new Map([...this.#relays].map(([url, { use }]) => [url, use]))
    for (const relay of this.#all()) relay.stop()
    this.#relays.clear()
    this.setRelays(uses)
  }

  #all(): RelaySync[] {
    return [...this.#relays.values()].flatMap(({ channels }) => channels)
  }

  #connect(url: string, use: RelayUse, channel: Channel, isWritable: boolean): RelaySync {
    const relay: RelaySync = new RelaySync(url, use, channel, isWritable, this.#options, {
      onready: () => {
        relay.send({ onlyEdited: true })
        this.#repairLater()
      },
      onreceived: () => this.#repairLater(),
      onerased: () => {
        this.stop()
        this.#options.onerased?.()
      },
      onfinished: () => {
        const { use, channels = [] } = this.#relays.get(url) ?? {}
        if (use?.isLast && channels.every(({ isFinished }) => isFinished)) this.#options.onfinished?.(url)
      },
      onchange: () => this.#report(),
    })
    return relay
  }

  #edited(): void {
    this.#firstEditAt ??= Date.now()
    const delay = Math.min(EDIT_DELAY, Math.max(0, this.#firstEditAt + MAX_EDIT_DELAY - Date.now()))
    clearTimeout(this.#editTimer)
    this.#editTimer = setTimeout(() => {
      this.#firstEditAt = undefined
      for (const relay of this.#all()) relay.send({ onlyEdited: true })
      // Once a relay accepted an edit, it is not one anymore: those that were busy or late get it this way.
      this.#repairLater()
    }, delay)
    this.#report()
  }

  #repairLater(): void {
    this.#repairTimer ??= setTimeout(
      () => {
        this.#repairTimer = undefined
        for (const relay of this.#all()) relay.send({ onlyEdited: false })
      },
      (this.#options.random ?? Math.random)() * MAX_REPAIR_DELAY,
    )
    this.#report()
  }

  #report(): void {
    const { onstatus } = this.#options
    if (!onstatus) return
    const { status } = this
    const text = JSON.stringify(status)
    if (text === this.#lastStatus) return
    this.#lastStatus = text
    onstatus(status)
  }
}

interface RelaySyncEvents {
  /** Everything the relay holds was read: it can be written to. */
  onready(): void
  onreceived(): void
  onerased(): void
  /** Everything was read and sent, by a relay used for the last time. */
  onfinished(): void
  onchange(): void
}

/** Stays connected to one relay. */
class RelaySync {
  isFinished = false
  readonly #url: string
  #use: RelayUse
  readonly #channel: Channel
  readonly #isWritable: boolean
  readonly #options: SyncOptions
  readonly #events: RelaySyncEvents
  readonly #memory: RelayMemory = { canCompare: true, suspects: new Map() }
  #isStarted = false
  #session: Session | undefined
  #retryTimer: ReturnType<typeof setTimeout> | undefined
  #attempts = 0
  #state: ProviderState = 'offline'
  #reason: string | undefined

  constructor(url: string, use: RelayUse, channel: Channel, isWritable: boolean, options: SyncOptions, events: RelaySyncEvents) {
    this.#url = url
    this.#use = use
    this.#channel = channel
    this.#isWritable = isWritable
    this.#options = options
    this.#events = events
  }

  get status(): ProviderStatus {
    return { url: this.#url, state: this.#state, ...(this.#reason !== undefined && { reason: this.#reason }) }
  }

  start(): void {
    this.#isStarted = true
    void this.#connect()
  }

  stop(): void {
    this.#isStarted = false
    this.#attempts = 0
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    const session = this.#session
    this.#session = undefined
    session?.close()
    this.#setState('offline')
  }

  wake(): void {
    this.#attempts = 0
    if (this.#session) this.#session.check()
    else if (this.#retryTimer !== undefined) void this.#connect()
  }

  /** What is read must stay the same. */
  useFor(use: RelayUse): void {
    if (use === this.#use) return
    this.#use = use
    this.send({ onlyEdited: false })
  }

  confirmHeld(): void {
    this.#session?.confirmHeld()
  }

  refresh(): void {
    this.#session?.refresh()
  }

  send({ onlyEdited }: { onlyEdited: boolean }): void {
    const { isLast = false } = this.#use
    if (this.#isWritable) this.#session?.send({ onlyEdited: onlyEdited && !isLast })
    else if (isLast && this.#session?.isReady) this.#finish()
  }

  #finish(): void {
    if (this.isFinished) return
    this.isFinished = true
    this.stop()
    queueMicrotask(() => this.#events.onfinished())
  }

  async #connect(): Promise<void> {
    clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    const startedAt = Date.now()
    const session = new Session(this.#url, () => this.#use, this.#channel, this.#options, this.#memory, {
      ...this.#events,
      onfinished: () => this.#finish(),
      onstate: (state, reason) => {
        if (session === this.#session) this.#setState(state, reason)
      },
    })
    this.#session = session
    const error = await session.run()
    if (session !== this.#session) return
    this.#session = undefined
    if (!this.#isStarted) return
    // Nothing else can be done here without the author.
    if (this.#use.isLast && session.isStranger && error.code === 'auth-required') return this.#finish()
    if (session.isReady && Date.now() - startedAt > STABLE_AFTER) this.#attempts = 0
    const delay = Math.min(MIN_RETRY_DELAY * 2 ** this.#attempts++, MAX_RETRY_DELAY)
    this.#retryTimer = setTimeout(() => void this.#connect(), delay * (0.5 + (this.#options.random ?? Math.random)() / 2))
    this.#setState(REFUSALS.has(error.code) ? 'refused' : 'offline', error.message)
  }

  #setState(state: ProviderState, reason?: string): void {
    if (this.#state === state && this.#reason === reason) return
    this.#state = state
    this.#reason = reason
    this.#events.onchange()
  }
}

const REFUSALS = new Set(['auth-required', 'restricted', 'blocked'])

/** What is worth remembering of a relay from one connection to the next. */
interface RelayMemory {
  canCompare: boolean
  /** Events that were on their way when a connection was lost, since one of them can be the cause: id, then number of times. */
  readonly suspects: Map<string, number>
}

interface SessionEvents extends RelaySyncEvents {
  onstate(state: ProviderState, reason?: string): void
}

/** One connection, from the first read to its end. */
class Session {
  readonly #url: string
  readonly #getUse: () => RelayUse
  readonly #channel: Channel
  readonly #source: SyncSource
  readonly #webSocket: WebSocketConstructor
  readonly #onread: SyncOptions['onread']
  readonly #memory: RelayMemory
  readonly #events: SessionEvents
  #connection: RelayConnection | undefined
  #isClosed = false
  /** Ids of the events that the relay holds. */
  readonly #held = new Set<string>()
  /** Events that the relay does not want, and whether this is an error. */
  readonly #refused = new Map<string, boolean>()
  /** What the relay follows: filters, as text, and how to stop. */
  readonly #followed = new Map<string, () => void>()
  #request: 'edited' | 'all' | undefined
  #isSending = false
  readonly #inFlight = new Set<Promise<void>>()
  #maxInFlight = MAX_IN_FLIGHT
  #pause = 0
  #pausedUntil = 0
  isReady = false

  constructor(
    url: string,
    getUse: () => RelayUse,
    channel: Channel,
    { source, webSocket = WebSocket, onread }: SyncOptions,
    memory: RelayMemory,
    events: SessionEvents,
  ) {
    this.#url = url
    this.#getUse = getUse
    this.#channel = channel
    this.#source = source
    this.#webSocket = webSocket
    this.#onread = onread
    this.#memory = memory
    this.#events = events
  }

  get isStranger(): boolean {
    return this.#connection?.isStranger ?? false
  }

  get #canSend(): boolean {
    return this.isReady && !this.#isClosed
  }

  /** Lasts as long as the connection, and says why it ended. */
  async run(): Promise<RelayError> {
    try {
      const connection = await RelayConnection.open(this.#url, this.#webSocket)
      this.#connection = connection
      const end = new Promise<RelayError>((resolve) => (connection.onclose = (reason) => resolve(new RelayError('closed', reason))))
      connection.prove = (challenge) => this.#channel.authenticate(this.#url, challenge)
      if (this.#isClosed) connection.close()
      await this.#read(connection, { isAll: true })
      return await end
    } catch (error) {
      return error instanceof RelayError ? error : new RelayError('error', String(error))
    } finally {
      this.close()
    }
  }

  close(): void {
    this.#isClosed = true
    this.#connection?.close()
  }

  check(): void {
    this.#connection?.check()
  }

  confirmHeld(): void {
    for (const event of this.#channel.known()) if (this.#held.has(event.id)) this.#source.confirm(event, this.#url)
  }

  send({ onlyEdited }: { onlyEdited: boolean }): void {
    if (!this.isReady || this.#isClosed) return
    if (this.isStranger) {
      if (this.#getUse().isLast) this.#events.onfinished()
      else this.#events.onstate('refused', 'auth-required: the server did not get a proof of who we are')
      return
    }
    if (this.#request !== 'all') this.#request = onlyEdited ? 'edited' : 'all'
    if (!this.#isSending) void this.#sendAll()
  }

  refresh(): void {
    const connection = this.#connection
    // Otherwise, the read under way looks at the filters again before it ends.
    if (!connection || !this.isReady || this.#isClosed || this.#areFollowed(this.#channel.filters)) return
    this.isReady = false
    this.#read(connection, { isAll: false }).catch((error) => connection.close(error instanceof Error ? error.message : String(error)))
  }

  /** Steps 1 and 2 of section 8. Nothing can be sent before they are complete. */
  async #read(connection: RelayConnection, { isAll }: { isAll: boolean }): Promise<void> {
    await connection.readAsAuthor(async () => {
      if (isAll) this.#unfollow(() => true)
      // After a challenge, what was read before may have been incomplete.
      isAll = true
      while (!this.#areFollowed(this.#channel.filters)) await this.#readFilters(connection, this.#channel.filters)
    })
    this.isReady = true
    this.#events.onstate('connected')
    // Not before: relays can show nothing to strangers without a word.
    for (const name of this.#followed.keys()) this.#onread?.(this.#url, JSON.parse(name) as Filter)
    this.#events.onready()
    this.refresh()
  }

  #areFollowed(filters: readonly Filter[]): boolean {
    return filters.length === this.#followed.size && filters.every((filter) => this.#followed.has(JSON.stringify(filter)))
  }

  #unfollow(isOver: (name: string) => boolean): void {
    for (const [name, stop] of this.#followed) {
      if (!isOver(name)) continue
      stop()
      this.#followed.delete(name)
    }
  }

  async #readFilters(connection: RelayConnection, filters: readonly Filter[]): Promise<void> {
    const names = filters.map((filter) => JSON.stringify(filter))
    this.#unfollow((name) => !names.includes(name))
    const added = filters.filter((_, i) => !this.#followed.has(names[i]!))
    // Before following: the stored event that comes with a subscription is not worth a comparison.
    const comparable = new Set(added.filter((filter) => !filter['#d'] && this.#knownTo(filter).length > 0))
    // Relays that run nostr-rs-relay never answer a limit of 0.
    for (const filter of added)
      this.#followed.set(JSON.stringify(filter), await connection.follow({ ...filter, limit: 1 }, (event) => this.#receive(event)))
    for (const filter of added) await this.#readStored(connection, filter, { isComparable: comparable.has(filter) })
  }

  #knownTo(filter: Filter): NostrEvent[] {
    return [...this.#channel.known()].filter((event) => matchFilter(filter, event))
  }

  async #readStored(connection: RelayConnection, filter: Filter, { isComparable }: { isComparable: boolean }): Promise<void> {
    if (isComparable && this.#memory.canCompare) {
      try {
        if (await this.#compare(connection, filter, this.#knownTo(filter))) return
      } catch (error) {
        if (!connection.isOpen || !(error instanceof RelayError) || error.code === 'auth-required') throw error
        if (error.code === 'unsupported') this.#memory.canCompare = false
      }
    }
    await connection.readAll(filter, (event) => this.#receive(event))
  }

  async #compare(connection: RelayConnection, filter: Filter, known: readonly NostrEvent[]): Promise<boolean> {
    const { missing, extra } = await connection.reconcile(filter, known)
    // It may hide what it holds, as strfry does even after an authentication: an ordinary read tells.
    if (extra.length === known.length) return false
    const lacking = new Set(extra)
    for (const event of known) if (!lacking.has(event.id)) this.#noteHeld(event)
    let received = 0
    for (let i = 0; i < missing.length; i += MAX_IDS_PER_REQUEST) {
      const events = await connection.request({ ...filter, ids: missing.slice(i, i + MAX_IDS_PER_REQUEST) })
      received += events.length
      for (const event of events) this.#receive(event)
    }
    // Some were replaced since, or hidden: only a complete read allows to write.
    return received >= missing.length
  }

  #receive(event: NostrEvent): void {
    if (this.#source.isCurrent(event.id)) return this.#noteHeld(event)
    this.#held.add(event.id)
    if (this.#source.receive(event, this.#url) === 'erased') this.#events.onerased()
    else this.#events.onreceived()
  }

  #noteHeld(event: NostrEvent): void {
    this.#held.add(event.id)
    this.#source.confirm(event, this.#url)
    this.#events.onchange()
  }

  /** Step 3 of section 8. */
  async #sendAll(): Promise<void> {
    this.#isSending = true
    while (this.#request && this.#canSend) {
      const mode = this.#request
      this.#request = undefined
      const outgoing = this.#source.outgoing({ onlyEdited: mode === 'edited', scope: this.#getUse().write })
      await this.#sendMissing(outgoing.filter(({ needs }) => needs.length === 0), mode)
      await this.#sendMissing(outgoing.filter(({ needs }) => needs.length > 0 && needs.every((id) => this.#held.has(id))), mode)
    }
    this.#isSending = false
    for (const id of this.#refused.keys()) if (!this.#source.isCurrent(id)) this.#refused.delete(id)
    if (!this.#canSend) return
    if (![...this.#refused.values()].includes(true)) this.#events.onstate('connected')
    const { write, isLast } = this.#getUse()
    if (isLast && this.#source.outgoing({ scope: write }).every(({ event }) => this.#held.has(event.id) || this.#refused.has(event.id)))
      this.#events.onfinished()
  }

  async #sendMissing(outgoing: readonly Outgoing[], mode: 'edited' | 'all'): Promise<void> {
    const suspicion = ({ id }: NostrEvent) => this.#memory.suspects.get(id) ?? 0
    const missing = outgoing
      .filter(({ event: { id } }) => !this.#held.has(id) && !this.#refused.has(id))
      .sort((a, b) => suspicion(a.event) - suspicion(b.event))
    for (const { event, isOptional = false } of missing) {
      while (this.#inFlight.size >= (suspicion(event) > 0 ? 1 : this.#maxInFlight)) await Promise.race(this.#inFlight)
      while (Date.now() < this.#pausedUntil && !this.#isClosed) await sleep(this.#pausedUntil - Date.now())
      if (!this.#canSend) break
      if (!this.#source.isCurrent(event.id)) {
        this.#sendAgain(mode)
        continue
      }
      const sending: Promise<void> = this.#sendOne(event, isOptional, mode).finally(() => this.#inFlight.delete(sending))
      this.#inFlight.add(sending)
    }
    await Promise.all(this.#inFlight)
  }

  async #sendOne(event: NostrEvent, isOptional: boolean, mode: 'edited' | 'all'): Promise<void> {
    const connection = this.#connection!
    const { suspects } = this.#memory
    let answer: Answer
    try {
      answer = await connection.publish(event)
    } catch {
      suspects.set(event.id, (suspects.get(event.id) ?? 0) + 1)
      return
    }
    suspects.delete(event.id)
    if (answer.isAccepted || answer.code === 'duplicate') {
      this.#pause = 0
      return this.#noteHeld(event)
    }
    try {
      await this.#handleRefusal(connection, event, isOptional, answer, mode)
    } catch (error) {
      connection.close(error instanceof Error ? error.message : String(error))
    }
  }

  /** Section 8.2. */
  async #handleRefusal(
    connection: RelayConnection, event: NostrEvent, isOptional: boolean, { code, message, retryAfter }: Answer, mode: 'edited' | 'all',
  ): Promise<void> {
    if (code === 'rate-limited') {
      this.#maxInFlight = 1
      if (Date.now() >= this.#pausedUntil) this.#pause = Math.min(MAX_PAUSE, retryAfter ?? Math.max(MIN_RETRY_DELAY, this.#pause * 2))
      this.#pausedUntil = Date.now() + this.#pause
      return this.#sendAgain(mode)
    }
    if (code === 'auth-required' && (await connection.authenticate())) return this.#sendAgain(mode)
    const address = tagValue(event, 'd')
    const stored = await connection.request({ kinds: [event.kind], authors: [event.pubkey], ...(address && { '#d': [address] }) })
    for (const other of stored) this.#receive(other)
    if (!this.#source.isCurrent(event.id)) return this.#sendAgain(mode)
    if (this.#held.has(event.id)) return
    const [deletion] = await connection.request({ kinds: [DELETION_KIND], authors: [event.pubkey], '#e': [event.id] })
    if ((code === 'invalid' || deletion) && this.#source.renew(event, deletion?.created_at)) {
      this.#events.onreceived()
      return this.#sendAgain('all')
    }
    this.#refused.set(event.id, !isOptional)
    if (!isOptional) this.#events.onstate('refused', message)
  }

  #sendAgain(mode: 'edited' | 'all'): void {
    if (this.#request !== 'all') this.#request = mode
  }
}

const sleep = (delay: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, delay))
