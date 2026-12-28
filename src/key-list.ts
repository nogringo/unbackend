import { isObject, parseJson } from './json.js'
import { isHexKey } from './keys.js'

/** The data keys of an identity: secret key in hex, and when it was created, in seconds (section 11). */
export type KeyList = ReadonlyMap<string, number>

/** The time of a key whose data was erased. It wins every merge, so that a provider that missed it does not bring the key back. */
export const ERASED = 0

export function mergeKeyLists(a: KeyList, b: KeyList): KeyList {
  const merged = new Map(a)
  for (const [key, createdAt] of b) merged.set(key, Math.min(createdAt, merged.get(key) ?? Infinity))
  return merged
}

const byAge = (list: KeyList): [string, number][] => [...list].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1))

/** The keys to read with, starting with the one to write with. */
export const orderKeys = (list: KeyList): string[] => byAge(list).flatMap(([key, createdAt]) => (createdAt === ERASED ? [] : [key]))

export const serializeKeyList = (list: KeyList): string => JSON.stringify({ v: 1, keys: byAge(list).map(([key, createdAt]) => [createdAt, key]) })

export function parseKeyList(text: string): KeyList | 'newer' | undefined {
  const json = parseJson(text)
  if (!isObject(json) || !Number.isInteger(json.v)) return undefined
  if ((json.v as number) > 1) return 'newer'
  if (!Array.isArray(json.keys)) return undefined
  const list = new Map<string, number>()
  for (const entry of json.keys) {
    if (!Array.isArray(entry) || !Number.isInteger(entry[0]) || !isHexKey(entry[1])) return undefined
    list.set(entry[1], Math.min(entry[0], list.get(entry[1]) ?? Infinity))
  }
  return list
}
