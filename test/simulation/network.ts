import { matchFilter, type Filter } from 'nostr-tools/filter'
import { DATA_KIND, DELETION_KIND, MAX_SECONDS_AHEAD, replaces, tagValue, VANISH_KIND, type NostrEvent } from '../../src/nostr.js'
import type { WebSocketLike } from '../../src/relay.js'
import { answerNegentropy } from './negentropy.js'
import type { Random } from './world.js'

export interface RelayRules {
  readonly pageSize?: number
  /** What it does with NIP-77. */
  readonly compares?: 'yes' | 'notice' | 'silence'
  /**
   * Before the client proves who it is: serve, refuse, or pretend that there is nothing.
   * `ignored` is how strfry protects a kind after version 1.1.4: it shows it to its author only, authenticates one key per
   * connection, only says so to a client that asks for nothing else, and always hides it from comparisons.
   */
  readonly strangers?: 'served' | 'refused' | 'fooled' | 'ignored'
  /** Says that it accepted an event older than the one it keeps, as nak does. */
  readonly lies?: boolean
  /** Events per second, on each connection. */
  readonly maxRate?: number
  readonly saysRetryAfter?: boolean
  /** Closes the connection when a message is longer. */
  readonly maxLength?: number
  readonly ignoresUntil?: boolean
  /** Never says that it sent everything. */
  readonly forgetsEose?: boolean
  /** The same, but only for a limit of 0, as nostr-rs-relay does. */
  readonly ignoresLimitOfZero?: boolean
  /** Whether it knows NIP-62. nak and strfry accept the request, and keep everything. */
  readonly vanishes?: boolean
  /** Refuses what its author deleted, as strfry does. */
  readonly remembersDeletions?: boolean
  /** Accepts to delete what has a given address, and only deletes what has a given id, as nostr-rs-relay does. */
  readonly ignoresAddresses?: boolean
  /** Why it refuses an event, if it does. */
  readonly refuses?: (event: NostrEvent) => string | undefined
}

/** A relay as seen through a WebSocket. */
export class FakeRelay {
  isUp = true
  readonly events = new Map<string, NostrEvent>()
  readonly sockets = new Set<FakeSocket>()
  readonly #vanished = new Map<string, number>()
  /** Messages received, by type. */
  readonly received: Record<string, number> = {}

  constructor(readonly rules: RelayRules = {}) {}

  stop(): void {
    this.isUp = false
    for (const socket of [...this.sockets]) socket.cut()
  }

  store(event: NostrEvent): boolean {
    const slot = `${event.kind}:${event.pubkey}:${tagValue(event, 'd') ?? event.id}`
    if (!replaces(event, this.events.get(slot))) return false
    this.events.set(slot, event)
    return true
  }

  greet(socket: FakeSocket): void {
    if (this.rules.strangers === 'refused' || this.rules.strangers === 'fooled') socket.tell(['AUTH', socket.challenge])
  }

  handle(socket: FakeSocket, text: string): void {
    const { pageSize = 500, compares = 'yes', strangers = 'served', maxLength = Infinity } = this.rules
    if (text.length > maxLength) return socket.cut()
    const [type, first, ...rest] = JSON.parse(text) as [string, any, ...any[]]
    this.received[type] = (this.received[type] ?? 0) + 1
    const isStranger = (strangers === 'refused' || strangers === 'fooled') && socket.author === undefined
    const isHidden = ({ kinds }: Filter) => strangers === 'ignored' && socket.author === undefined && kinds?.every((kind) => kind === DATA_KIND) === true
    switch (type) {
      case 'AUTH': {
        if (strangers === 'ignored' && socket.author !== undefined) return socket.tell(['OK', first.id, false, 'error: already authenticated'])
        const isRight = tagValue(first, 'challenge') === socket.challenge
        if (isRight) socket.author = first.pubkey
        return socket.tell(['OK', first.id, isRight, isRight ? '' : 'restricted: wrong challenge'])
      }
      case 'CLOSE':
        return void socket.subscriptions.delete(first)
      case 'REQ': {
        if (isStranger && strangers === 'refused') return socket.tell(['CLOSED', first, 'auth-required: who are you?'])
        const { until, ...others } = rest[0] as Filter
        const filter: Filter = until === undefined || this.rules.ignoresUntil ? others : { ...others, until }
        if (isHidden(filter)) {
          socket.tell(['AUTH', socket.challenge])
          return socket.tell(['CLOSED', first, 'ERROR: auth-required: requested filter requires authentication'])
        }
        const matching = isStranger ? [] : this.#matching(socket, filter).slice(0, Math.min(pageSize, filter.limit ?? Infinity))
        for (const event of matching) socket.tell(['EVENT', first, event])
        if (!this.rules.forgetsEose && !(this.rules.ignoresLimitOfZero && filter.limit === 0)) socket.tell(['EOSE', first])
        if (!isStranger) socket.subscriptions.set(first, filter)
        return
      }
      case 'EVENT':
        if (isStranger) return socket.tell(['OK', first.id, false, 'auth-required: who are you?'])
        return this.#publish(socket, first)
      case 'NEG-OPEN':
        if (compares === 'silence') return
        if (compares === 'notice') return socket.tell(['NOTICE', 'unknown message'])
        if (isStranger && strangers === 'refused') return socket.tell(['NEG-ERR', first, 'auth-required: who are you?'])
        if (isHidden(rest[0])) return socket.tell(['NEG-ERR', first, 'auth-required: requested filter requires authentication'])
        socket.comparisons.set(first, isStranger || strangers === 'ignored' ? [] : this.#matching(socket, rest[0]))
        return socket.tell(['NEG-MSG', first, answerNegentropy(socket.comparisons.get(first)!, rest[1])])
      case 'NEG-MSG':
        return socket.tell(['NEG-MSG', first, answerNegentropy(socket.comparisons.get(first)!, rest[0])])
    }
  }

  #isShown(socket: FakeSocket, event: NostrEvent): boolean {
    return this.rules.strangers !== 'ignored' || event.kind !== DATA_KIND || event.pubkey === socket.author
  }

  #matching(socket: FakeSocket, filter: Filter): NostrEvent[] {
    const events = [...this.events.values()].filter((event) => matchFilter(filter, event) && this.#isShown(socket, event))
    return events.sort((a, b) => (replaces(a, b) ? -1 : 1))
  }

  #delete({ pubkey, tags, created_at }: NostrEvent): void {
    const named = new Set(tags.filter(([name]) => name === 'e' || !this.rules.ignoresAddresses).map(([, value]) => value))
    for (const [slot, event] of this.events)
      if (event.pubkey === pubkey && event.created_at <= created_at && (named.has(event.id) || named.has(slot))) this.events.delete(slot)
  }

  #isDeleted(event: NostrEvent): boolean {
    const { id, kind, pubkey, created_at } = event
    const address = `${kind}:${pubkey}:${tagValue(event, 'd')}`
    return [...this.events.values()].some(
      (other) => other.kind === DELETION_KIND && other.pubkey === pubkey && other.tags.some(([, value]) => value === id || (!this.rules.ignoresAddresses && value === address && created_at <= other.created_at)),
    )
  }

  #vanish({ id, pubkey, created_at }: NostrEvent): void {
    this.#vanished.set(pubkey, created_at)
    for (const [slot, event] of this.events) if (event.pubkey === pubkey && event.id !== id && event.created_at <= created_at) this.events.delete(slot)
  }

  #publish(socket: FakeSocket, event: NostrEvent): void {
    const { lies = false, maxRate = Infinity, saysRetryAfter = false } = this.rules
    const refuse = (message: string, ...details: string[]) => socket.tell(['OK', event.id, false, message, ...details])
    if (!socket.countEvent(maxRate)) return refuse('rate-limited: slow down', ...(saysRetryAfter ? ['1500'] : []))
    const reason = this.rules.refuses?.(event)
    if (reason) return refuse(reason)
    if (event.created_at <= (this.#vanished.get(event.pubkey) ?? 0)) return refuse('blocked: this key asked to vanish')
    if (this.rules.remembersDeletions && this.#isDeleted(event)) return refuse('deleted: user requested deletion')
    if (event.created_at > Date.now() / 1000 + MAX_SECONDS_AHEAD) return refuse('invalid: this event comes from the future')
    if (!this.store(event)) {
      const isKnown = [...this.events.values()].some(({ id }) => id === event.id)
      return isKnown || lies ? socket.tell(['OK', event.id, true, isKnown ? 'duplicate: already have it' : '']) : refuse('replaced: have newer event')
    }
    if (event.kind === DELETION_KIND) this.#delete(event)
    if (event.kind === VANISH_KIND && this.rules.vanishes) this.#vanish(event)
    socket.tell(['OK', event.id, true, ''])
    for (const other of this.sockets)
      for (const [id, filter] of other.subscriptions) if (matchFilter(filter, event) && this.#isShown(other, event)) other.tell(['EVENT', id, event])
  }
}

export interface NetworkAccess {
  isOnline: boolean
  readonly sockets: Set<FakeSocket>
}

/** Messages arrive late but in order. Those on their way are lost when the connection is. */
export class FakeSocket implements WebSocketLike {
  onopen: WebSocketLike['onopen'] = null
  onmessage: WebSocketLike['onmessage'] = null
  onclose: WebSocketLike['onclose'] = null
  onerror: WebSocketLike['onerror'] = null
  readonly subscriptions = new Map<string, Filter>()
  readonly comparisons = new Map<string, NostrEvent[]>()
  readonly challenge: string
  /** The key that the client proved to have. */
  author: string | undefined
  #isAlive = true
  #upAt = 0
  #downAt = 0
  #sentAt: number[] = []

  constructor(
    private readonly relay: FakeRelay,
    private readonly network: NetworkAccess,
    private readonly random: Random,
    private readonly maxLatency: number,
  ) {
    this.challenge = random.hex(8)
    setTimeout(() => {
      if (!this.#isAlive) return
      if (!relay.isUp || !network.isOnline) return this.onerror?.({})
      relay.sockets.add(this)
      network.sockets.add(this)
      this.onopen?.({})
      relay.greet(this)
    }, random.int(maxLatency))
  }

  static to(relays: ReadonlyMap<string, FakeRelay>, network: NetworkAccess, random: Random, maxLatency = 300): new (url: string) => WebSocketLike {
    return class extends FakeSocket {
      constructor(url: string) {
        super(relays.get(url)!, network, random, maxLatency)
      }
    }
  }

  send(text: string): void {
    this.#upAt = Math.max(this.#upAt, Date.now() + this.random.int(this.maxLatency))
    setTimeout(() => this.#isAlive && this.relay.handle(this, text), this.#upAt - Date.now())
  }

  tell(message: readonly unknown[]): void {
    const data = JSON.stringify(message)
    this.#downAt = Math.max(this.#downAt, Date.now() + this.random.int(this.maxLatency))
    setTimeout(() => this.#isAlive && this.onmessage?.({ data }), this.#downAt - Date.now())
  }

  close(): void {
    this.#isAlive = false
    this.relay.sockets.delete(this)
    this.network.sockets.delete(this)
  }

  /** The device may not notice. */
  cut({ isSilent = false } = {}): void {
    if (!this.#isAlive) return
    this.close()
    if (!isSilent) this.onclose?.({})
  }

  countEvent(maxRate: number): boolean {
    this.#sentAt = this.#sentAt.filter((time) => time > Date.now() - 1000)
    return this.#sentAt.length < maxRate && this.#sentAt.push(Date.now()) > 0
  }
}
