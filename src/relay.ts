import { nip77 } from 'nostr-tools'
import { validateEvent } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import { parseJson } from './json.js'
import { isHexKey } from './keys.js'
import type { NostrEvent } from './nostr.js'

export type { Filter }

export interface WebSocketLike {
  onopen: ((event: any) => void) | null
  onmessage: ((event: any) => void) | null
  onclose: ((event: any) => void) | null
  onerror: ((event: any) => void) | null
  send(data: string): void
  close(): void
}
export type WebSocketConstructor = new (url: string) => WebSocketLike

/** Without news for that long, a request or a connection is considered dead. */
export const TIMEOUT = 20_000
const NEGENTROPY_TIMEOUT = 5_000
const HEARTBEAT = 60_000
/** In bytes, sent as twice as many hex characters: many relays refuse messages above 64 KB. */
const NEGENTROPY_FRAME = 30_000
const PAGE_SIZE = 500
/** What every relay is supposed to send at once. */
const SMALLEST_PAGE = 100
const MAX_CHALLENGES = 3

export class RelayError extends Error {
  override name = 'RelayError'
  /** `code` is the machine-readable prefix of NIP-01, or `timeout`, `closed`, `unsupported`. */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export interface Answer {
  readonly isAccepted: boolean
  readonly code: string
  readonly message: string
  /** Milliseconds to wait, when the relay says so. */
  readonly retryAfter?: number | undefined
}

interface Subscription {
  onevent(event: NostrEvent): void
  oneose(): void
  onclosed(error: RelayError): void
}

interface Reconciliation {
  onmessage(message: string): void
  onerror(error: RelayError): void
}

/** strfry writes `ERROR: ` before the prefix of NIP-01. */
const prefixOf = (message: string): string => /^(?:ERROR: )?([a-z-]+):/.exec(message)?.[1] ?? 'error'

/**
 * One WebSocket to a relay.
 *
 * nostr-tools has one too, but it reports the end of stored events after a delay even if the relay did not send it. Here this
 * would be fatal: a device that writes before it has read everything erases edits (section 8).
 */
export class RelayConnection {
  onclose: ((reason: string) => void) | undefined
  /** Answers a challenge of NIP-42. Gives nothing if this is not possible. */
  prove: ((challenge: string) => NostrEvent | undefined | Promise<NostrEvent | undefined>) | undefined
  /** The last challenge of NIP-42. */
  #challenge: string | undefined
  #answeredChallenge: string | undefined
  #isStranger = false
  readonly #socket: WebSocketLike
  readonly #subscriptions = new Map<string, Subscription>()
  readonly #reconciliations = new Map<string, Reconciliation>()
  readonly #answers = new Map<string, { resolve(answer: Answer): void; reject(error: RelayError): void }>()
  #heartbeat: ReturnType<typeof setTimeout> | undefined
  #lastId = 0
  #isOpen = true
  #closeReason = ''

  private constructor(socket: WebSocketLike) {
    this.#socket = socket
    socket.onmessage = ({ data }) => this.#receive(parseJson(String(data)))
    socket.onclose = ({ reason } = {}) => this.close(reason || 'the connection was closed')
    socket.onerror = () => this.close('the connection failed')
    this.#beat()
  }

  static open(url: string, WebSocketClass: WebSocketConstructor): Promise<RelayConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocketClass(url)
      const fail = (error: RelayError) => {
        clearTimeout(timer)
        socket.onopen = socket.onclose = socket.onerror = null
        socket.close()
        reject(error)
      }
      const timer = setTimeout(() => fail(new RelayError('timeout', 'the server does not answer')), TIMEOUT)
      socket.onerror = () => fail(new RelayError('closed', 'the connection failed'))
      socket.onclose = () => fail(new RelayError('closed', 'the connection failed'))
      socket.onopen = () => {
        clearTimeout(timer)
        socket.onopen = null
        resolve(new RelayConnection(socket))
      }
    })
  }

  get isOpen(): boolean {
    return this.#isOpen
  }

  /** The relay wants to know who we are, and does not: it may keep events for itself without a word. */
  get isStranger(): boolean {
    return this.#isStranger
  }

  close(reason = 'closed by this device'): void {
    if (!this.#isOpen) return
    this.#isOpen = false
    clearTimeout(this.#heartbeat)
    this.#socket.onmessage = this.#socket.onclose = this.#socket.onerror = null
    this.#socket.close()
    this.#closeReason = reason
    const error = this.#closed()
    for (const { onclosed } of [...this.#subscriptions.values()]) onclosed(error)
    for (const { onerror } of [...this.#reconciliations.values()]) onerror(error)
    for (const { reject } of [...this.#answers.values()]) reject(error)
    this.onclose?.(reason)
  }

  /** Finds out whether the relay is still there. If not, the connection is closed. */
  check(): void {
    this.request({ ids: ['0'.repeat(64)], limit: 1 }).catch(() => {})
  }

  /** The stored events. Fails unless the relay said that it sent them all. */
  request(filter: Filter): Promise<NostrEvent[]> {
    const events: NostrEvent[] = []
    return new Promise((resolve, reject) => {
      const id = this.#subscribe(filter, {
        onevent: (event) => events.push(event),
        oneose: () => {
          this.#unsubscribe(id)
          resolve(events)
        },
        onclosed: reject,
      })
    })
  }

  /** Resolves once the relay follows. If it stops later on its own, events could be missed: the connection is closed. */
  follow(filter: Filter, onevent: (event: NostrEvent) => void): Promise<() => void> {
    return new Promise((resolve, reject) => {
      let isFollowing = false
      const id = this.#subscribe(filter, {
        onevent,
        oneose: () => {
          isFollowing = true
          resolve(() => this.#unsubscribe(id))
        },
        onclosed: (error) => (isFollowing ? this.close(error.message) : reject(error)),
      })
    })
  }

  publish(event: NostrEvent): Promise<Answer> {
    return this.#ask(['EVENT', event], event.id)
  }

  /** Section 8.1. Relays can send less than what was asked for, without saying it. */
  async readAll(filter: Filter, onevent: (event: NostrEvent) => void): Promise<void> {
    const seen = new Set<string>()
    let until: number | undefined
    let largestPage = 0
    const fail = () => {
      throw new RelayError('error', 'too many events have the same date to be read')
    }
    for (let isOver = false; ; ) {
      const page = await this.request({ ...filter, limit: PAGE_SIZE, ...(until !== undefined && { until }) })
      if (page.length === 0) return
      if (isOver) fail()
      if (page.some((event) => event.created_at > (until ?? Infinity))) throw new RelayError('error', 'the server ignores "until"')
      largestPage = Math.max(largestPage, page.length)
      const oldest = Math.min(...page.map((event) => event.created_at))
      let hasNew = false
      for (const event of page) {
        if (seen.has(event.id)) continue
        hasNew = true
        seen.add(event.id)
        onevent(event)
      }
      if (hasNew) {
        until = oldest
        continue
      }
      // The relay had room for more: nothing is older.
      if (page.length < largestPage) return
      // All these events have the same date. If the relay cut a page before, there can be others, that it does not show.
      if (seen.size > page.length || page.length >= SMALLEST_PAGE) fail()
      isOver = true
      until = oldest - 1
    }
  }

  /** Answers the last challenge with `prove`, and tells whether there was a new one. */
  async authenticate(): Promise<boolean> {
    const challenge = this.#challenge
    if (challenge === undefined || challenge === this.#answeredChallenge) return false
    const proof = await this.prove?.(challenge)
    if (proof) {
      const { isAccepted, message } = await this.#ask(['AUTH', proof], proof.id)
      if (!isAccepted) throw new RelayError('restricted', message)
    }
    this.#answeredChallenge = challenge
    this.#isStranger = !proof
    return true
  }

  /** Reads something, again after each new challenge: a relay that wants to know who asks may have kept events for itself. */
  async readAsAuthor<T>(read: () => Promise<T>): Promise<T> {
    for (let i = 0; i <= MAX_CHALLENGES; i++) {
      await this.authenticate()
      try {
        const result = await read()
        if (this.#challenge === this.#answeredChallenge) return result
      } catch (error) {
        if (!this.#isOpen || this.#challenge === this.#answeredChallenge) throw error
      }
    }
    throw new RelayError('auth-required', 'the server keeps asking for authentication')
  }

  /** Compares sets of events without transferring them (NIP-77). */
  reconcile(filter: Filter, known: Iterable<{ readonly id: string; readonly created_at: number }>): Promise<{ missing: string[]; extra: string[] }> {
    if (!this.#isOpen) return Promise.reject(this.#closed())
    const storage = new nip77.NegentropyStorageVector()
    for (const { id, created_at } of known) storage.insert(created_at, id)
    storage.seal()
    const negentropy = new nip77.Negentropy(storage, NEGENTROPY_FRAME)
    const missing: string[] = []
    const extra: string[] = []
    const id = this.#nextId()
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const settle = (action: () => void) => {
        clearTimeout(timer)
        this.#reconciliations.delete(id)
        action()
      }
      const wait = (delay: number) => {
        clearTimeout(timer)
        timer = setTimeout(() => settle(() => reject(new RelayError('unsupported', 'the server does not compare'))), delay)
      }
      this.#reconciliations.set(id, {
        onerror: (error) => settle(() => reject(error)),
        onmessage: (message) => {
          try {
            const next = negentropy.reconcile(message, (id) => extra.push(id), (id) => missing.push(id))
            wait(TIMEOUT)
            if (next !== null) return this.#send(['NEG-MSG', id, next])
          } catch (error) {
            return settle(() => reject(new RelayError('error', String(error))))
          }
          this.#send(['NEG-CLOSE', id])
          settle(() => resolve({ missing, extra }))
        },
      })
      wait(NEGENTROPY_TIMEOUT)
      this.#send(['NEG-OPEN', id, filter, negentropy.initiate()])
    })
  }

  #nextId(): string {
    return String(++this.#lastId)
  }

  #closed(): RelayError {
    return new RelayError('closed', this.#closeReason)
  }

  #subscribe(filter: Filter, { onevent, oneose, onclosed }: Subscription): string {
    const id = this.#nextId()
    if (!this.#isOpen) {
      onclosed(this.#closed())
      return id
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = () => {
      clearTimeout(timer)
      timer = setTimeout(() => this.close('the server does not answer'), TIMEOUT)
    }
    let isStored = true
    this.#subscriptions.set(id, {
      onevent: (event) => {
        if (isStored) wait()
        onevent(event)
      },
      oneose: () => {
        if (!isStored) return
        isStored = false
        clearTimeout(timer)
        oneose()
      },
      onclosed: (error) => {
        clearTimeout(timer)
        this.#subscriptions.delete(id)
        onclosed(error)
      },
    })
    wait()
    this.#send(['REQ', id, filter])
    return id
  }

  #unsubscribe(id: string): void {
    if (this.#subscriptions.delete(id)) this.#send(['CLOSE', id])
  }

  #ask(message: readonly unknown[], id: string): Promise<Answer> {
    if (!this.#isOpen) return Promise.reject(this.#closed())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close('the server does not answer'), TIMEOUT)
      const settle = <T>(action: (value: T) => void) => (value: T) => {
        clearTimeout(timer)
        this.#answers.delete(id)
        action(value)
      }
      this.#answers.set(id, { resolve: settle(resolve), reject: settle(reject) })
      this.#send(message)
    })
  }

  #send(message: readonly unknown[]): void {
    if (!this.#isOpen) return
    try {
      this.#socket.send(JSON.stringify(message))
    } catch {
      this.close('the connection failed')
    }
  }

  /** A connection can die without a word, for instance when a phone changes network. */
  #beat(): void {
    clearTimeout(this.#heartbeat)
    this.#heartbeat = setTimeout(() => this.check(), HEARTBEAT)
  }

  #receive(message: unknown): void {
    if (!this.#isOpen || !Array.isArray(message)) return
    this.#beat()
    const [type, id, ...rest] = message
    switch (type) {
      case 'EVENT':
        if (validateEvent(rest[0]) && isHexKey((rest[0] as NostrEvent).id)) this.#subscriptions.get(id)?.onevent(rest[0] as NostrEvent)
        return
      case 'EOSE':
        return this.#subscriptions.get(id)?.oneose()
      case 'CLOSED':
        return this.#subscriptions.get(id)?.onclosed(new RelayError(prefixOf(String(rest[0])), String(rest[0])))
      case 'OK': {
        const text = String(rest[1] ?? '')
        const retryAfter = /^[1-9]\d*$/.test(String(rest[2])) ? Number(rest[2]) : undefined
        return this.#answers.get(id)?.resolve({ isAccepted: rest[0] === true, code: prefixOf(text), message: text, retryAfter })
      }
      case 'AUTH':
        this.#challenge = String(id)
        return
      case 'NEG-MSG':
        return this.#reconciliations.get(id)?.onmessage(rest[0])
      case 'NEG-ERR':
      // Relays made with older versions of nostrlib.
      case 'NEG-ERROR':
        return this.#reconciliations.get(id)?.onerror(new RelayError(prefixOf(String(rest[0])), String(rest[0])))
      case 'NOTICE':
        // Relays without NIP-77 answer this way, with no hint of what it is about.
        for (const { onerror } of [...this.#reconciliations.values()]) onerror(new RelayError('unsupported', String(id)))
    }
  }
}
