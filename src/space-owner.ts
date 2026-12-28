import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'
import type { JsonObject } from './json.js'
import { dateAfter, isMisdated, replaces, type NostrEvent } from './nostr.js'
import type { Replica } from './replica.js'
import { describeSpace, isName, MAX_SEATS, type Member, type Role, type SpaceEventCodec, type SpaceInfo } from './space-event.js'
import { stampTime } from './stamp.js'
import { contentOf, exists, RESERVED_COLLECTION, type DocumentState } from './state.js'

/** Content keys that the space event lists, the current one included. */
export const LISTED_CONTENT_KEYS = 50

/** `removed` in a content key document (section 10.7): identifies a set of removed seats. */
export const digestOfRemoved = (seats: readonly string[]): string => bytesToHex(sha256(utf8ToBytes([...seats].sort().join(''))))

/** One field for each, so that nothing is lost when two devices change the providers at the same time. */
const USED = 'used:'
const asUsed = (urls: readonly string[]): JsonObject => Object.fromEntries(urls.map((url) => [USED + url, true]))

export interface SpaceSettings {
  readonly name: string
  readonly public?: boolean
  readonly providers: readonly string[]
  /** Secret owner key, hex. */
  readonly owner: string
  /** Secret key of the owner's own seat, hex. */
  readonly seat: string
}

export interface SpaceOwnerOptions {
  readonly replica: Replica
  readonly codec: SpaceEventCodec
  readonly now?: () => number
  readonly listedContentKeys?: number
}

/** Manages the members of a space from the owner's private documents (sections 10.5 to 10.7). */
export class SpaceOwner {
  readonly #replica: Replica
  readonly #codec: SpaceEventCodec
  readonly #now: () => number
  readonly #listed: number
  #current: { readonly event: NostrEvent; readonly info?: SpaceInfo | undefined; readonly isNewer?: boolean; readonly held: boolean } | undefined
  /** The newest event that a provider holds, and that this device cannot explain: another device made it, whose documents are missing here. */
  #strange: { readonly event: NostrEvent; readonly info: SpaceInfo } | undefined
  /** Strange events that had to be replaced. */
  readonly #replaced = new Set<string>()
  /** The `created_at` of the newest space event that a provider is known to hold. */
  #heldDate = 0
  /** The one of the owner. */
  #seat: { readonly secret: string; readonly id: string } | undefined

  constructor({ replica, codec, now = Date.now, listedContentKeys = LISTED_CONTENT_KEYS }: SpaceOwnerOptions) {
    this.#replica = replica
    this.#codec = codec
    this.#now = now
    this.#listed = listedContentKeys
  }

  create({ name, public: isPublic = false, providers, owner, seat }: SpaceSettings): void {
    if (this.#space()) throw new Error('This space already exists')
    if (!isName(name)) throw new TypeError('The name of a space is at most 64 bytes long')
    const settings = { name, providers, ...asUsed(providers), owner, seat }
    const addressKey = bytesToHex(randomBytes(32))
    this.#replica.set(RESERVED_COLLECTION, this.#spaceId, isPublic ? { ...settings, public: true } : { ...settings, address_key: addressKey })
    this.addSeat(seat, { role: 'editor' })
  }

  /** The documents of the owner about this space are deleted, on all the owner's devices. */
  forget(): void {
    for (const type of ['member', 'former', 'key'] as const)
      for (const { id } of this.#documents(type)) this.#replica.delete(RESERVED_COLLECTION, id)
    this.#replica.delete(RESERVED_COLLECTION, this.#spaceId)
  }

  update(settings: { readonly name?: string; readonly providers?: readonly string[] }): void {
    if (settings.name !== undefined && !isName(settings.name)) throw new TypeError('The name of a space is at most 64 bytes long')
    this.#replica.update(RESERVED_COLLECTION, this.#spaceId, { ...settings, ...asUsed(settings.providers ?? []) })
  }

  /** Every provider that any device of the owner chose, and when it last did, in milliseconds. */
  usedProviders(): { readonly urls: readonly string[]; readonly chosenAt: number } {
    const { fields } = this.#replica.state(RESERVED_COLLECTION, this.#spaceId) ?? {}
    const urls = [...(fields?.keys() ?? [])].flatMap((name) => (name.startsWith(USED) ? [name.slice(USED.length)] : []))
    const [stamp] = fields?.get('providers') ?? []
    return { urls, chosenAt: stamp === undefined ? 0 : stampTime(stamp) }
  }

  /** Takes the secret key of the seat, in hex, and returns its public key. */
  addSeat(secret: string, { role, name }: Member): string {
    const seat = getPublicKey(hexToBytes(secret))
    if (this.#documents('member', seat).length > 0) throw new Error('A seat cannot be added twice')
    if (this.members().size >= MAX_SEATS) throw new RangeError(`A space holds at most ${MAX_SEATS} seats`)
    if (name !== undefined && !isName(name)) throw new TypeError('The name of a member is at most 64 bytes long')
    this.#assertRole(role)
    this.#replica.set(RESERVED_COLLECTION, this.#id('member', seat), { role, secret, ...(name !== undefined && { name }) })
    return seat
  }

  setRole(seat: string, role: Role): void {
    this.updateSeat(seat, { role })
  }

  updateSeat(seat: string, { role, name }: Partial<Member>): void {
    if (role !== undefined) this.#assertRole(role)
    if (name !== undefined && !isName(name)) throw new TypeError('The name of a member is at most 64 bytes long')
    this.#replica.update(RESERVED_COLLECTION, this.#id('member', seat), { ...(role !== undefined && { role }), ...(name !== undefined && { name }) })
  }

  /** The next space event comes with a new content key, which this seat will not get. */
  removeSeat(seat: string): void {
    const secret = this.secrets().get(seat)
    if (secret !== undefined) this.#replica.set(RESERVED_COLLECTION, this.#id('former', seat), { secret })
    this.#replica.delete(RESERVED_COLLECTION, this.#id('member', seat))
  }

  members(): Map<string, Member> {
    const members = new Map<string, Member>()
    for (const state of this.#documents('member')) {
      const content = contentOf(state)
      if (content) members.set(this.#nameIn(state), { role: content.role as Role, name: content.name as string | undefined })
    }
    return members
  }

  /** The seats that someone uses, the one of the owner included. */
  arrived(): Set<string> {
    const seats = this.#documents('member').filter((state) => contentOf(state)?.joined === true).map((state) => this.#nameIn(state))
    const own = this.#ownSeat(this.#space())
    return new Set(own === undefined ? seats : [...seats, own])
  }

  noteArrival(seat: string): void {
    if (this.members().has(seat)) this.#replica.update(RESERVED_COLLECTION, this.#id('member', seat), { joined: true })
  }

  /** The secret keys of the seats, by public key. */
  secrets(): Map<string, string> {
    return new Map(this.#documents('member').filter(exists).map((state) => [this.#nameIn(state), contentOf(state)!.secret as string]))
  }

  /** Those of the seats that were removed: only their keys can delete what they sent. `clean` names the relays that did. */
  former(): { readonly seat: string; readonly secret: string; readonly clean: readonly string[] }[] {
    const members = this.members()
    return this.#documents('former')
      .filter((state) => exists(state) && !members.has(this.#nameIn(state)))
      .map((state) => ({ seat: this.#nameIn(state), secret: contentOf(state)!.secret as string, clean: (contentOf(state)!.clean ?? []) as string[] }))
  }

  noteClean(seat: string, clean: readonly string[]): void {
    this.#replica.update(RESERVED_COLLECTION, this.#id('former', seat), { clean })
  }

  /** Paths of the documents that the space event comes from. */
  documents(): DocumentState[] {
    const space = this.#replica.state(RESERVED_COLLECTION, this.#spaceId)
    return [...(space ? [space] : []), ...this.#documents('member'), ...this.#documents('key')]
  }

  /** To call for each space event that a provider holds, or that was kept on the device. */
  receive(event: NostrEvent, { isHeld = true } = {}): void {
    if (event.id === this.#current?.event.id) this.#current = { ...this.#current, held: this.#current.held || isHeld }
    const opened = this.#codec.open(event)
    if (opened.status === 'invalid') return
    if (isHeld) this.#heldDate = Math.max(this.#heldDate, event.created_at)
    if (isHeld && opened.status === 'ok') this.#cleanAgain(opened.info)
    if (isHeld && opened.status === 'ok' && this.#isStrange(opened.info) && !this.#replaced.has(event.id) && replaces(event, this.#strange?.event))
      this.#strange = { event, info: opened.info }
    if (!replaces(event, this.#current?.event)) return
    this.#current = { event, info: opened.status === 'ok' ? opened.info : undefined, isNewer: opened.status === 'newer', held: isHeld }
  }

  /** Whether this list says what the documents of the owner say, and nothing shows that these are out of date. */
  matches(info: SpaceInfo | undefined): boolean {
    const space = this.#space()
    if (!space || !info || this.#findStrange()) return false
    return this.isCurrentKeySafe() && describeSpace(this.#info(space)) === describeSpace(info)
  }

  /** The same list, with a later date. */
  renew(deletedAt = 0): NostrEvent | undefined {
    if (!this.#current?.info) return undefined
    const { event, info } = this.#current
    this.#current = { event: this.#codec.seal(info, dateAfter(Math.max(event.created_at, deletedAt), this.#now())), info, held: false }
    return this.#current.event
  }

  /**
   * The space event every provider should hold.
   *
   * It can add a content key to the owner's documents: call it before `Replica.events`, and send its result after them.
   * It returns nothing when the documents of this device are out of date: read the providers and call it again, with
   * `isUpToDate` once all of them were read. The same goes when a later version wrote the space event.
   */
  event({ isUpToDate = false } = {}): NostrEvent | undefined {
    const space = this.#space()
    if (!space || this.#current?.isNewer) return undefined
    if (!this.isCurrentKeySafe()) this.#addContentKey()
    const strange = this.#findStrange()
    if (strange) {
      if (!isUpToDate) return undefined
      this.#replaced.add(strange.event.id)
      this.#strange = undefined
      this.#removeUnlisted(strange)
      this.#addContentKey()
    }
    const info = this.#info(space)
    let last = this.#current
    if (last && !last.held && isMisdated(last.event, this.#heldDate, this.#now())) last = undefined
    if (!last?.info || describeSpace(last.info) !== describeSpace(info))
      last = { event: this.#codec.seal(info, dateAfter(last?.event.created_at ?? this.#heldDate, this.#now())), info, held: false }
    this.#current = last
    return last.event
  }

  /** Whether nobody who was removed can read what is encrypted with the current key of this list, as far as this device knows. */
  isSafe({ public: isPublic, contentKeys }: SpaceInfo): boolean {
    const known = this.#contentKeys().find(({ key }) => key === contentKeys.at(-1))
    return isPublic || known?.removed === digestOfRemoved(this.#removedSeats())
  }

  /** Whether whoever created the current content key knew of every removal this device knows of. */
  protected isCurrentKeySafe(): boolean {
    return this.#contentKeys().at(-1)?.removed === digestOfRemoved(this.#removedSeats())
  }

  /** The documents of another device are lost. Whoever it left out may have been removed: in doubt, they stay out. */
  #removeUnlisted({ event, info }: { readonly event: NostrEvent; readonly info: SpaceInfo }): void {
    for (const state of this.#documents('member'))
      if (exists(state) && !info.members.has(this.#nameIn(state)) && stampTime(state.created) < event.created_at * 1000) this.removeSeat(this.#nameIn(state))
  }

  /** A device that was late brought them back for a moment: they may have sent something again. */
  #cleanAgain({ members }: SpaceInfo): void {
    for (const { seat, clean } of this.former()) if (clean.length > 0 && members.has(seat)) this.noteClean(seat, [])
  }

  /** It lists a content key that is not in the documents of this device. */
  #isStrange({ contentKeys }: SpaceInfo): boolean {
    const known = new Set(this.#contentKeys().map(({ key }) => key))
    return contentKeys.some((key) => !known.has(key))
  }

  #findStrange(): { readonly event: NostrEvent; readonly info: SpaceInfo } | undefined {
    if (this.#strange && !this.#isStrange(this.#strange.info)) this.#strange = undefined
    const { event, info } = this.#current ?? {}
    return this.#strange ?? (event && info && !this.#replaced.has(event.id) && this.#isStrange(info) ? { event, info } : undefined)
  }

  #info(space: JsonObject): SpaceInfo {
    const contentKeys = this.#contentKeys().map(({ key }) => key)
    const common = { name: space.name as string, members: this.members(), ownerSeat: this.#ownSeat(space), providers: space.providers as string[] }
    if (space.public === true) {
      const members = new Map([...common.members.keys()].map((seat) => [seat, { role: 'editor' as const }]))
      return { ...common, members, public: true, contentKeys: contentKeys.slice(-1) }
    }
    return { ...common, public: false, contentKeys: contentKeys.slice(-this.#listed), addressKey: space.address_key as string }
  }

  #ownSeat(space: JsonObject | null): string | undefined {
    const secret = space?.seat as string | undefined
    if (secret !== undefined && this.#seat?.secret !== secret) this.#seat = { secret, id: getPublicKey(hexToBytes(secret)) }
    return secret === undefined ? undefined : this.#seat!.id
  }

  #contentKeys(): { key: string; removed: string }[] {
    return this.#documents('key')
      .filter(exists)
      .sort((a, b) => (a.created < b.created ? -1 : 1))
      .map((state) => contentOf(state) as { key: string; removed: string })
  }

  #addContentKey(): void {
    const content = { key: bytesToHex(randomBytes(32)), removed: digestOfRemoved(this.#removedSeats()) }
    this.#replica.set(RESERVED_COLLECTION, this.#id('key', bytesToHex(randomBytes(8))), content)
  }

  #removedSeats(): string[] {
    return this.#documents('member')
      .filter((state) => !exists(state))
      .map((state) => this.#nameIn(state))
  }

  #assertRole(role: Role): void {
    if (role !== 'editor' && this.#space()?.public === true) throw new TypeError('Everyone can already read a public space')
  }

  get #spaceId(): string {
    return `space:${this.#codec.owner}`
  }

  #space(): JsonObject | null {
    return this.#replica.get(RESERVED_COLLECTION, this.#spaceId)
  }

  #id(type: 'member' | 'former' | 'key', name: string): string {
    return `${type}:${this.#codec.owner}:${name}`
  }

  #nameIn(state: DocumentState): string {
    return state.id.slice(state.id.lastIndexOf(':') + 1)
  }

  #documents(type: 'member' | 'former' | 'key', name?: string): DocumentState[] {
    const prefix = this.#id(type, name ?? '')
    return this.#replica.states(RESERVED_COLLECTION).filter(({ id }) => (name === undefined ? id.startsWith(prefix) : id === prefix))
  }
}
