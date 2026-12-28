import { base64urlnopad, utf8 } from '@scure/base'
import * as nip19 from 'nostr-tools/nip19'
import { isObject, parseJson } from './json.js'
import { isHexKey } from './keys.js'
import { SPACE_KIND } from './nostr.js'
import { isRelayUrl } from './url.js'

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

export function encodeSpaceAddress({ owner, providers }: PublicSpaceAddress): string {
  const relays = providers.filter(isRelayUrl)
  if (relays.length === 0) throw new TypeError('The address of a public space needs a relay')
  return nip19.naddrEncode({ kind: SPACE_KIND, pubkey: owner, identifier: '', relays })
}

export function decodeSpaceAddress(address: string): PublicSpaceAddress {
  const mistake = new TypeError('This is not the address of a public space')
  let decoded: ReturnType<typeof nip19.decode>
  try {
    decoded = nip19.decode(address.trim())
  } catch {
    throw mistake
  }
  if (decoded.type !== 'naddr' || decoded.data.kind !== SPACE_KIND || decoded.data.identifier !== '') throw mistake
  return { owner: decoded.data.pubkey, providers: decoded.data.relays ?? [] }
}
