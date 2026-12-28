import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import type { StoredIdentity } from './identity.js'
import { isObject, type Json } from './json.js'
import { ERASED, orderKeys, parseKeyList, serializeKeyList, type KeyList } from './key-list.js'

/** Who the data on the device belongs to. */
export interface Account {
  /** Random. A tab that finds another one here missed a sign-out: its documents must not go to the new account. */
  readonly id: string
  readonly keys: KeyList
  /** When the device got these keys, in seconds. */
  readonly since: number
  readonly identity?: StoredIdentity | undefined
  /** Keys that this device used before, in hex: only they can delete what they sent. */
  readonly former?: readonly string[] | undefined
}

/** The key that signs. There is always one. */
export const writingKey = ({ keys }: Pick<Account, 'keys'>): string => orderKeys(keys)[0]!

export const createAccount = (secretKey: Uint8Array, now: number): Account => ({
  id: bytesToHex(randomBytes(8)),
  keys: new Map([[bytesToHex(secretKey), now]]),
  since: now,
})

/** Stops using a key whose data was erased before this device got it. */
export function withoutKey(account: Account, erased: string, createKey: () => Uint8Array, now: number): Account {
  const keys = new Map(account.keys).set(erased, ERASED)
  if (orderKeys(keys).length === 0) keys.set(bytesToHex(createKey()), now)
  return { ...account, keys, since: now }
}

/** Changes keys, and remembers those that are not used anymore. */
export function moveTo(account: Account, next: Pick<Account, 'keys' | 'since' | 'identity'>): Account {
  const former = [...new Set([...orderKeys(account.keys), ...(account.former ?? [])])].filter((key) => !next.keys.has(key))
  return { id: account.id, ...next, former }
}

export const serializeAccount = ({ id, keys, since, identity, former = [] }: Account): Json => ({
  id, keys: serializeKeyList(keys), since, ...(identity && { identity }), ...(former.length > 0 && { former }),
})

export function parseAccount(entry: Json | undefined): Account | undefined {
  if (!isObject(entry)) return undefined
  const { keys: text, ...account } = entry as { id: string; keys: string; since: number; identity?: StoredIdentity; former?: string[] }
  const keys = parseKeyList(text)
  if (!keys || keys === 'newer' || orderKeys(keys).length === 0) throw new Error('The keys on this device cannot be read')
  return { ...account, keys }
}
