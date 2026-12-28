import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import * as nip44 from 'nostr-tools/nip44'
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import { canonicalize, isObject, parseJson, type Json } from './json.js'
import { isHexKey } from './keys.js'
import { SPACE_KIND, tagValue, VANISH_KIND, type EventTemplate, type NostrEvent } from './nostr.js'

export const MAX_SEATS = 100
export const MAX_NAME_BYTES = 64

export type Role = 'editor' | 'viewer'

export interface Member {
  readonly role: Role
  readonly name?: string | undefined
}

/** Who belongs to a space, as its owner publishes it (sections 10.2 and 10.8). */
export interface SpaceInfo {
  readonly public: boolean
  readonly name: string
  /** The owner has the seat of an editor. */
  readonly members: ReadonlyMap<string, Member>
  readonly ownerSeat?: string | undefined
  /** From the oldest to the current one. A public space has one, that encrypts nothing (section 10.8). */
  readonly contentKeys: readonly string[]
  readonly addressKey?: string | undefined
  readonly providers: readonly string[]
}

export type OpenedSpace =
  | { readonly status: 'ok'; readonly info: SpaceInfo }
  /** The event is genuine, but this seat is not in it. */
  | { readonly status: 'excluded' }
  /** The owner asked to erase the space. */
  | { readonly status: 'erased' }
  | { readonly status: 'newer' }
  | { readonly status: 'invalid' }

export interface SpaceEventCodec {
  readonly owner: string
  seal(info: SpaceInfo, createdAt: number): NostrEvent
  open(event: NostrEvent): OpenedSpace
  /** Whether the seat that signed this says that it is used. */
  isArrival(event: NostrEvent): boolean
}

/** What a seat signs once someone uses it (section 10.6). */
export const arrivalAt = (createdAt: number): EventTemplate => ({ kind: SPACE_KIND, created_at: createdAt, tags: [['d', '']], content: '' })

const INVALID: OpenedSpace = { status: 'invalid' }

export const isName = (value: unknown): value is string => typeof value === 'string' && utf8ToBytes(value).length <= MAX_NAME_BYTES
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')

/** The published form of the member list. Equal lists give equal strings. */
export const describeSpace = (info: SpaceInfo): string => canonicalize(toJson(info))

function toJson(info: SpaceInfo): Json {
  const members: Record<string, Json> = {}
  for (const [seat, member] of info.members) {
    const role = seat === info.ownerSeat ? 'owner' : member.role
    members[seat] = info.public || member.name === undefined ? { role } : { role, name: member.name }
  }
  const common: Record<string, Json> = { name: info.name, members, providers: info.providers, keys: info.contentKeys }
  return info.public ? { v: 1, public: true, ...common } : { ...common, address_key: info.addressKey! }
}

function fromJson(json: unknown, isPublic: boolean): SpaceInfo | undefined {
  if (!isObject(json) || !isName(json.name) || !isObject(json.members) || !isStringList(json.providers)) return undefined
  const members = new Map<string, Member>()
  let ownerSeat: string | undefined
  for (const [seat, member] of Object.entries(json.members)) {
    if (!isHexKey(seat) || !isObject(member)) return undefined
    const { role, name } = member
    const isOwner = role === 'owner' && ownerSeat === undefined
    if ((!isOwner && role !== 'editor' && (role !== 'viewer' || isPublic)) || (name !== undefined && !isName(name))) return undefined
    if (isOwner) ownerSeat = seat
    members.set(seat, { role: role === 'viewer' ? 'viewer' : 'editor', name })
  }
  if (!Array.isArray(json.keys) || json.keys.length === 0 || !json.keys.every(isHexKey)) return undefined
  const common = { name: json.name, members, ownerSeat, providers: json.providers, contentKeys: json.keys }
  if (isPublic) return { ...common, public: true }
  return isHexKey(json.address_key) ? { ...common, public: false, addressKey: json.address_key } : undefined
}

function attempt<T>(action: () => T): T | undefined {
  try {
    return action()
  } catch {
    return undefined
  }
}

/** The secret key is that of the owner, or of a seat. Without one, only public spaces can be read. */
export function spaceEventCodec(owner: string, secretKey?: Uint8Array): SpaceEventCodec {
  const reader = secretKey && getPublicKey(secretKey)

  function openPrivate(seats: Record<string, unknown>, sealedInfo: unknown): OpenedSpace {
    if (!secretKey || !reader) return { status: 'excluded' }
    const seat = reader === owner ? Object.keys(seats)[0] : reader
    if (seat === undefined || !Object.hasOwn(seats, seat)) return { status: 'excluded' }
    const info = attempt(() => {
      const contentKey = nip44.decrypt(String(seats[seat]), nip44.getConversationKey(secretKey, reader === owner ? seat : owner))
      return fromJson(parseJson(nip44.decrypt(String(sealedInfo), hexToBytes(contentKey))), false)
    })
    return info ? { status: 'ok', info } : INVALID
  }

  return {
    owner,
    seal: (info, createdAt) => {
      if (reader !== owner) throw new Error('Only the owner can publish the members of a space')
      let content = describeSpace(info)
      if (!info.public) {
        const contentKey = info.contentKeys.at(-1)!
        const wrap = (seat: string) => nip44.encrypt(contentKey, nip44.getConversationKey(secretKey!, seat))
        content = JSON.stringify({
          v: 1,
          seats: Object.fromEntries([...info.members.keys()].map((seat) => [seat, wrap(seat)])),
          info: nip44.encrypt(content, hexToBytes(contentKey)),
        })
      }
      return finalizeEvent({ kind: SPACE_KIND, created_at: createdAt, tags: [['d', '']], content }, secretKey!)
    },
    open: (event) => {
      if (event.pubkey !== owner || !verifyEvent(event)) return INVALID
      if (event.kind === VANISH_KIND) return { status: 'erased' }
      if (event.kind !== SPACE_KIND || tagValue(event, 'd') !== '') return INVALID
      const json = parseJson(event.content)
      if (!isObject(json) || !Number.isInteger(json.v)) return INVALID
      if ((json.v as number) > 1) return { status: 'newer' }
      if (json.public !== true) return isObject(json.seats) ? openPrivate(json.seats, json.info) : INVALID
      const info = fromJson(json, true)
      return info ? { status: 'ok', info } : INVALID
    },
    isArrival: (event) => event.kind === SPACE_KIND && tagValue(event, 'd') === '' && event.content === '' && verifyEvent(event),
  }
}
