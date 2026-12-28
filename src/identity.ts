import { verifyEvent } from 'nostr-tools/pure'
import { NoProviderError } from './errors.js'
import { canonicalize, type Json } from './json.js'
import { ERASED, mergeKeyLists, orderKeys, parseKeyList, serializeKeyList, type KeyList } from './key-list.js'
import { isHexKey } from './keys.js'
import { authenticationTo, DATA_KIND, dateAfter, DELETION_KIND, replaces, tagValue, type EventTemplate, type NostrEvent } from './nostr.js'
import { Sync, type Channel, type Outgoing, type SyncOptions, type SyncSource } from './sync.js'

/** What `window.nostr` of NIP-07 is. NIP-44 is needed. */
export interface Signer {
  getPublicKey(): Promise<string>
  signEvent(event: EventTemplate): Promise<NostrEvent>
  readonly nip44?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>
    decrypt(pubkey: string, ciphertext: string): Promise<string>
  }
}

/** An event without the marks that nostr-tools leaves on it. */
export type PlainEvent = { readonly [Key in Exclude<keyof NostrEvent, symbol>]: NostrEvent[Key] }

/** What a device keeps of the identity that it is connected to. */
export type StoredIdentity = {
  readonly pubkey: string
  /** The current key event, and the list that it carries. */
  readonly event: PlainEvent
  readonly list: string
  /** Ids of the key events that were merged. */
  readonly read: readonly string[]
  /** When a default provider was last known to hold the current event, in seconds. */
  readonly seenAt: number
}

/** In seconds. Some providers forget events after a few weeks, and some only tell the identity whether they did. */
export const CHECK_AFTER = 14 * 24 * 60 * 60

const identifierOf = (app: string): string => `unbackend:${app}`
const addressOf = (pubkey: string, app: string): string => `${DATA_KIND}:${pubkey}:${identifierOf(app)}`

/** Extensions can return an object of their own, and are not all right about what they signed. */
async function signWith(signer: Signer, pubkey: string, template: EventTemplate): Promise<PlainEvent> {
  const { id, kind, created_at, tags, content, sig, pubkey: author } = await signer.signEvent(template)
  const event = { id, pubkey: author, kind, created_at, tags: tags.map((tag) => [...tag]), content, sig }
  const isAsked = canonicalize({ kind, created_at, tags: event.tags, content }) === canonicalize(template as unknown as Json)
  if (author !== pubkey || !isAsked || !verifyEvent({ ...event })) throw new Error('The signer signed something else')
  return event
}

export interface IdentityOptions {
  readonly app: string
  readonly pubkey: string
  /** Without it, the current event is only given to the providers that lack it. */
  readonly signer?: Signer | undefined
  readonly stored?: StoredIdentity | undefined
  /** The relays that a new device asks: one of them has to hold the event. */
  readonly entryPoints: readonly string[]
  readonly now?: () => number
}

/** The key event of an identity (section 11). */
export class IdentityKeys implements SyncSource {
  onedit: (() => void) | undefined
  /** There are new keys, or what `export` returns or `needsSigner` is different. */
  onchange: (() => void) | undefined
  readonly pending = 0
  readonly pubkey: string
  readonly signer: Signer | undefined
  readonly #app: string
  readonly #now: () => number
  /** Everything that this device knows, erased keys included. */
  #list: KeyList = new Map()
  #event: PlainEvent | undefined
  /** What the current event carries. */
  #published = ''
  readonly #entryPoints: readonly string[]
  /** Addresses of relays that hold the current event. */
  readonly #holders = new Set<string>()
  #seenAt = 0
  /** When the identity last erased its data, in seconds: older events must not come back. */
  #deletedAt = 0
  readonly #read = new Set<string>()
  readonly #unread = new Map<string, NostrEvent>()
  /** The relays to which the signer proved who the user is, and those to which it refused to. */
  readonly #introduced = new Set<string>()
  readonly #declined = new Set<string>()
  /** Whether the signer can be asked to sign a new list as soon as it changes. */
  #isPublic = false
  #work: Promise<void> = Promise.resolve()
  #failure: unknown
  /** The list that the signer refused to publish: asking again for the same one would never end. */
  #refusedList: string | undefined

  constructor({ app, pubkey, signer, stored, entryPoints, now = Date.now }: IdentityOptions) {
    this.#app = app
    this.#entryPoints = entryPoints
    this.pubkey = pubkey
    this.signer = signer
    this.#now = now
    if (stored) this.absorb(stored)
  }

  get list(): KeyList {
    return this.#list
  }

  /** Whether a new device can find the current event. */
  get isSafe(): boolean {
    return this.#entryPoints.some((url) => this.#holders.has(url))
  }

  /** Another device changed the list, or this one did, or nobody knows if the providers still have it. */
  get needsSigner(): boolean {
    if (this.signer) return this.#failure !== undefined
    const isKnown = this.#unread.size === 0 && this.#published === serializeKeyList(this.#list)
    return !isKnown || this.#now() / 1000 - this.#seenAt > CHECK_AFTER
  }

  export(): StoredIdentity {
    return { pubkey: this.pubkey, event: this.#event!, list: this.#published, read: [...this.#read], seenAt: this.#seenAt }
  }

  /**
   * Asks the providers to forget the keys (section 13). Some of them only delete by id, and may hold an older event than others:
   * each one that this device saw is named.
   */
  signDeletion(signer: Signer): Promise<PlainEvent> {
    const ids = [...this.#read, ...this.#unread.keys()]
    const latest = Math.max(this.#event!.created_at, ...[...this.#unread.values()].map((event) => event.created_at))
    return signWith(signer, this.pubkey, {
      kind: DELETION_KIND,
      created_at: dateAfter(latest, this.#now()),
      tags: [...ids.map((id) => ['e', id]), ['a', addressOf(this.pubkey, this.#app)], ['k', String(DATA_KIND)]],
      content: '',
    })
  }

  /** Takes what another tab did. */
  absorb({ event, list, read, seenAt }: StoredIdentity): void {
    if (event.id !== this.#event?.id && replaces(event, this.#event)) this.#setEvent(event, list)
    if (event.id === this.#event!.id) this.#seenAt = Math.max(this.#seenAt, seenAt)
    this.#list = mergeKeyLists(this.#list, parseKeyList(list) as KeyList)
    for (const id of read) {
      this.#read.add(id)
      this.#unread.delete(id)
    }
  }

  use(list: KeyList): void {
    this.#list = mergeKeyLists(this.#list, list)
    if (this.#isPublic) this.#publishLater()
  }

  /** Resolves once every event received was read. */
  async readAll(): Promise<void> {
    await this.#work
    if (this.#failure !== undefined) throw this.#failure
  }

  /** Signs the list if it is not the one published, from now on each time it changes. */
  async publish(): Promise<void> {
    this.#isPublic = true
    this.#publishLater()
    await this.readAll()
  }

  channels(): Channel[] {
    return [
      {
        filters: [
          { kinds: [DATA_KIND], authors: [this.pubkey], '#d': [identifierOf(this.#app)] },
          { kinds: [DELETION_KIND], authors: [this.pubkey], '#a': [addressOf(this.pubkey, this.#app)] },
        ],
        authenticate: (url, challenge) => this.#introduce(url, challenge),
        known: () => (this.#event ? [this.#event] : []),
      },
    ]
  }

  isCurrent(id: string): boolean {
    return this.#event?.id === id
  }

  receive(event: NostrEvent, url: string): void {
    if (this.isCurrent(event.id)) return this.confirm(event, url)
    if (this.#read.has(event.id) || this.#unread.has(event.id)) return
    if (event.pubkey !== this.pubkey || !verifyEvent(event)) return
    if (event.kind === DELETION_KIND && tagValue(event, 'a') === addressOf(this.pubkey, this.#app)) {
      this.#deletedAt = Math.max(this.#deletedAt, event.created_at)
      return
    }
    if (event.kind !== DATA_KIND || tagValue(event, 'd') !== identifierOf(this.#app)) return
    this.#unread.set(event.id, event)
    if (this.signer) this.#do(() => this.#open(event, url))
    else this.onchange?.()
  }

  confirm({ id }: NostrEvent, url: string): void {
    if (!this.isCurrent(id) || this.#holders.has(url)) return
    this.#hold(url)
    this.onchange?.()
  }

  renew(): boolean {
    return false
  }

  /** Nothing while there is an event that this device cannot read: it must not be replaced. */
  outgoing(): Outgoing[] {
    return this.#event && !this.#isDeleted && this.#unread.size === 0 ? [{ event: this.#event, needs: [] }] : []
  }

  get #isDeleted(): boolean {
    return this.#event !== undefined && this.#event.created_at <= this.#deletedAt
  }

  /** Connections come and go: the signer is only asked again if no new device could find the keys. */
  async #introduce(url: string, challenge: string): Promise<NostrEvent | undefined> {
    if (!this.signer || this.#declined.has(url) || (this.#introduced.has(url) && this.isSafe)) return undefined
    this.#introduced.add(url)
    try {
      return await signWith(this.signer, this.pubkey, authenticationTo(url, challenge, this.#now()))
    } catch (error) {
      this.#declined.add(url)
      throw error
    }
  }

  /** One request to the signer at a time. */
  #do(action: () => Promise<void>): void {
    this.#work = this.#work.then(action).catch((error) => {
      this.#failure = error ?? new Error('The signer refused')
      this.onchange?.()
    })
  }

  async #open(event: NostrEvent, url: string): Promise<void> {
    const list = parseKeyList(await this.signer!.nip44!.decrypt(this.pubkey, event.content))
    if (list === 'newer') throw new Error('The keys of this identity were written by a later version of the app')
    if (!list) throw new Error('The keys of this identity cannot be read')
    if (!this.#unread.delete(event.id)) return
    if (replaces(event, this.#event)) this.#setEvent(event, serializeKeyList(list), url)
    this.#read.add(event.id)
    this.#list = mergeKeyLists(this.#list, list)
    if (this.#isPublic) this.#publishLater()
    this.onchange?.()
    this.onedit?.()
  }

  #publishLater(): void {
    if (this.signer) this.#do(() => this.#publish())
  }

  async #publish(): Promise<void> {
    const list = serializeKeyList(this.#list)
    if ((list === this.#published && !this.#isDeleted) || this.#unread.size > 0 || list === this.#refusedList) return
    const event = await this.#sign(list).catch((error) => {
      this.#refusedList = list
      throw error
    })
    this.#setEvent(event, list)
    this.onchange?.()
    this.onedit?.()
  }

  async #sign(list: string): Promise<PlainEvent> {
    const content = await this.signer!.nip44!.encrypt(this.pubkey, list)
    const created_at = dateAfter(Math.max(this.#event?.created_at ?? 0, this.#deletedAt), this.#now())
    return signWith(this.signer!, this.pubkey, { kind: DATA_KIND, created_at, tags: [['d', identifierOf(this.#app)]], content })
  }

  #setEvent({ id, pubkey, kind, created_at, tags, content, sig }: PlainEvent, list: string, holder?: string): void {
    this.#event = { id, pubkey, kind, created_at, tags, content, sig }
    this.#published = list
    this.#read.add(id)
    this.#holders.clear()
    this.#seenAt = 0
    if (holder !== undefined) this.#hold(holder)
  }

  #hold(url: string): void {
    this.#holders.add(url)
    if (this.#entryPoints.includes(url)) this.#seenAt = Math.floor(this.#now() / 1000)
  }
}

/** Providers that did not answer when others did can still add their keys later. */
const GRACE = 5_000
const SEND_TIMEOUT = 20_000

export interface ConnectOptions extends Pick<SyncOptions, 'webSocket' | 'random'> {
  readonly app: string
  readonly relays: readonly string[]
  readonly entryPoints: readonly string[]
  readonly signer: Signer
  /** What the device already knows of an identity. */
  readonly stored?: StoredIdentity | undefined
  /** The keys of the device. */
  readonly keys: () => KeyList
  /** Which of these keys had their data erased, as far as these relays can tell. */
  readonly findErased: (keys: readonly string[], urls: readonly string[]) => Promise<readonly string[]>
  readonly now?: () => number
  readonly signal: AbortSignal
}

/** Agrees with the providers on the keys of an identity. What it returns goes on being synced (section 11). */
export async function connectIdentity(options: ConnectOptions): Promise<{ identity: IdentityKeys; sync: Sync }> {
  const { app, signer, stored, keys, findErased, now, signal, relays, entryPoints, webSocket, random } = options
  if (!signer?.nip44) throw new TypeError('This signer cannot encrypt: it needs NIP-44')
  const pubkey = await signer.getPublicKey()
  if (!isHexKey(pubkey)) throw new TypeError('This signer has no public key')
  const known = stored?.pubkey === pubkey ? stored : undefined
  const identity = new IdentityKeys({ app, pubkey, signer, stored: known, entryPoints, ...(now && { now }) })
  let check = () => {}
  const sync = new Sync({ source: identity, relays, onstatus: () => check(), ...(webSocket && { webSocket }), ...(random && { random }) })
  identity.onchange = () => check()
  const until = (isDone: () => boolean, delay?: number) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const abort = () => reject(signal.reason)
    const timer = delay === undefined ? undefined : setTimeout(resolve, delay)
    check = () => void (isDone() && resolve())
    signal.addEventListener('abort', abort)
    if (signal.aborted) abort()
    check()
    return promise.finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      check = () => {}
    })
  }
  const providers = () => sync.status.providers
  const isRead = () => providers().some(({ state }) => state === 'connected')
  const isAnswered = () => providers().every(({ state, reason }) => state === 'connected' || reason !== undefined)
  try {
    sync.start()
    await until(() => isRead() || isAnswered())
    await until(isAnswered, GRACE)
    if (!isRead()) throw new NoProviderError(providers())
    await identity.readAll()

    const strange = orderKeys(identity.list).filter((key) => !keys().has(key))
    // A provider that missed the request to erase still gives the key, and the documents with it: the slow ones may know better.
    const reachable = providers().flatMap(({ url, state, reason }) => (state === 'offline' && reason !== undefined ? [] : [url]))
    const erased = await findErased(strange, reachable)
    identity.use(new Map(erased.map((key) => [key, ERASED])))

    const own = keys()
    identity.use(known ? own : new Map([...own].filter(([, createdAt]) => createdAt === ERASED)))
    const [key] = orderKeys(own)
    if (orderKeys(identity.list).length === 0) identity.use(new Map([[key!, own.get(key!)!]]))

    await identity.publish()
    await until(() => identity.isSafe || providers().every(({ state }) => state === 'refused'), SEND_TIMEOUT)
    if (!identity.isSafe) throw new NoProviderError(providers().filter(({ url }) => entryPoints.includes(url)))
    signal.throwIfAborted()
    return { identity, sync }
  } catch (error) {
    sync.stop()
    throw error
  }
}
