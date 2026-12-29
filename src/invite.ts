import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { base64urlnopad, utf8 } from '@scure/base'
import { decodeCode, encodeCode } from './bech32.js'
import { isObject, parseJson } from './json.js'
import { isHexKey } from './keys.js'
import { isRelayUrl } from './url.js'

const SPACE_ADDRESS = 'unbackendspace'
const ADDRESS_VERSION = 1

export interface Invite {
  readonly owner: string
  /** Secret key of the seat, hex. */
  readonly seat: string
  readonly providers: readonly string[]
}

export interface PublicSpaceAddress {
  readonly owner: string
  readonly providers: readonly string[]
}

export const encodeInvite = ({ owner, seat, providers }: Invite): string =>
  base64urlnopad.encode(utf8.decode(JSON.stringify({ v: 1, owner, seat, providers })))

export function decodeInvite(invite: string): Invite {
  let json: unknown
  try {
    json = parseJson(utf8.encode(base64urlnopad.decode(invite.trim())))
  } catch {
    throw new TypeError('This is not an invite')
  }
  if (isObject(json) && Number.isInteger(json.v) && (json.v as number) > 1) throw new TypeError('This invite needs a later version')
  if (!isObject(json) || json.v !== 1 || !isHexKey(json.owner) || !isHexKey(json.seat)) throw new TypeError('This is not an invite')
  const { owner, seat, providers } = json
  if (!Array.isArray(providers) || !providers.every((url) => typeof url === 'string')) throw new TypeError('This is not an invite')
  return { owner, seat, providers }
}

/** As in section 10.8. */
export function encodeSpaceAddress({ owner, providers }: PublicSpaceAddress): string {
  const relays = providers.filter(isRelayUrl)
  if (relays.length === 0) throw new TypeError('The address of a public space needs a provider of data')
  return encodeCode(SPACE_ADDRESS, concatBytes(Uint8Array.of(ADDRESS_VERSION), hexToBytes(owner), utf8ToBytes(relays.join(' '))))
}

export function decodeSpaceAddress(address: string): PublicSpaceAddress {
  const bytes = decodeCode(SPACE_ADDRESS, address)
  if (bytes && bytes[0]! > ADDRESS_VERSION) throw new TypeError('This address needs a later version')
  const providers = bytes ? new TextDecoder().decode(bytes.subarray(33)).split(' ') : []
  if (bytes?.[0] !== ADDRESS_VERSION || !providers.every(isRelayUrl)) throw new TypeError('This is not the address of a public space')
  return { owner: bytesToHex(bytes.subarray(1, 33)), providers }
}
