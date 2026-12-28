import { utf8ToBytes } from '@noble/hashes/utils.js'
import { DocumentNotFoundError } from './errors.js'
import { assertJson, canonicalize, copyJson, isJson, isObject, isSameJson, parseJson, type Json, type JsonObject } from './json.js'
import { isStamp, type Clock, type Stamp } from './stamp.js'

export const FORMAT_VERSION = 1
export const MAX_STATE_BYTES = 40_960
/** Holds what the library itself has to sync (sections 10.5 and 12). */
export const RESERVED_COLLECTION = '$unbackend'

/** `[stamp, value]`, or `[stamp]` for a removed field. */
export type Entry = readonly [Stamp, Json] | readonly [Stamp]

export interface DocumentState {
  readonly collection: string
  readonly id: string
  readonly created: Stamp
  readonly deleted?: Stamp | undefined
  readonly fields: ReadonlyMap<string, Entry>
}

/** `undefined` removes the field. */
export type Patch = { readonly [field: string]: Json | undefined }

const hasValue = (entry: Entry | undefined): entry is readonly [Stamp, Json] => entry?.length === 2

export const pathOf = (collection: string, id: string): string => `${collection}/${id}`

export function splitPath(path: string): [collection: string, id: string] {
  const end = path.indexOf('/')
  return [path.slice(0, end), path.slice(end + 1)]
}

export const isCollection = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && /^\$?[A-Za-z0-9_-]+$/.test(value)

export const isDocumentId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !value.includes('\0') && value.isWellFormed() && utf8ToBytes(value).length <= 256

export const exists = ({ created, deleted }: DocumentState): boolean => deleted === undefined || created > deleted

export function contentOf(state: DocumentState | undefined): JsonObject | null {
  if (!state || !exists(state)) return null
  const content: [string, Json][] = []
  for (const [name, entry] of state.fields) if (hasValue(entry)) content.push([name, copyJson(entry[1])])
  return Object.fromEntries(content)
}

export function* stampsOf(state: DocumentState): Generator<Stamp> {
  yield state.created
  if (state.deleted !== undefined) yield state.deleted
  for (const [stamp] of state.fields.values()) yield stamp
}

export const mapStamps = (state: DocumentState, map: (stamp: Stamp) => Stamp): DocumentState => ({
  ...state,
  created: map(state.created),
  deleted: state.deleted && map(state.deleted),
  fields: new Map([...state.fields].map(([name, [stamp, ...value]]) => [name, [map(stamp), ...value] as unknown as Entry])),
})

export function merge(a: DocumentState, b: DocumentState): DocumentState {
  const deleted = laterOf(a.deleted, b.deleted)
  const fields = new Map<string, Entry>()
  for (const name of new Set([...a.fields.keys(), ...b.fields.keys()])) {
    const entry = laterEntry(a.fields.get(name), b.fields.get(name))
    if (deleted === undefined || entry[0] >= deleted) fields.set(name, entry)
  }
  return { collection: a.collection, id: a.id, created: laterOf(a.created, b.created)!, deleted, fields }
}

export const mergeAll = (states: Iterable<DocumentState>): DocumentState | undefined => {
  let merged: DocumentState | undefined
  for (const state of states) merged = merged ? merge(merged, state) : state
  return merged
}

function laterOf(a: Stamp | undefined, b: Stamp | undefined): Stamp | undefined {
  if (a === undefined || b === undefined) return a ?? b
  return a > b ? a : b
}

function laterEntry(a: Entry | undefined, b: Entry | undefined): Entry {
  if (!a || !b) return (a ?? b)!
  if (a[0] !== b[0]) return a[0] > b[0] ? a : b
  return compareBytes(canonicalize(a), canonicalize(b)) >= 0 ? a : b
}

function compareBytes(a: string, b: string): number {
  if (a === b) return 0
  const [x, y] = [utf8ToBytes(a), utf8ToBytes(b)]
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!
  return x.length - y.length
}

export function isSame(a: DocumentState, b: DocumentState): boolean {
  if (a === b) return true
  if (a.created !== b.created || a.deleted !== b.deleted || a.fields.size !== b.fields.size) return false
  for (const [name, entry] of a.fields) {
    const other = b.fields.get(name)
    if (other === undefined || other.length !== entry.length || other[0] !== entry[0]) return false
    if (hasValue(entry) && !isSameJson(entry[1], other[1] as Json)) return false
  }
  return true
}

/** True when merging `part` into `whole` would change nothing. */
export const covers = (whole: DocumentState, part: DocumentState): boolean => isSame(merge(whole, part), whole)

export function setContent(state: DocumentState | undefined, collection: string, id: string, content: JsonObject, clock: Clock): DocumentState {
  if (!isCollection(collection)) throw new TypeError(`Invalid collection name: ${collection}`)
  if (!isDocumentId(id)) throw new TypeError(`Invalid document id: ${id}`)
  if (!isObject(content)) throw new TypeError('The content of a document is an object')
  const patch = new Map<string, Json | undefined>(Object.entries(content))
  for (const [name, entry] of state?.fields ?? []) if (hasValue(entry) && !patch.has(name)) patch.set(name, undefined)
  if (state && exists(state)) return applyPatch(state, patch, clock)
  assertPatch(patch)
  const stamp = clock.next()
  return { collection, id, created: stamp, deleted: state?.deleted, fields: withEntries(state?.fields, patch, stamp) }
}

export function updateContent(state: DocumentState | undefined, collection: string, id: string, patch: Patch, clock: Clock): DocumentState {
  if (!state || !exists(state)) throw new DocumentNotFoundError(collection, id)
  return applyPatch(state, new Map(Object.entries(patch)), clock)
}

export function deleteDocument(state: DocumentState, clock: Clock): DocumentState {
  if (!exists(state)) return state
  return { ...state, deleted: clock.next(), fields: new Map() }
}

function assertPatch(patch: ReadonlyMap<string, unknown>): void {
  for (const [name, value] of patch) {
    if (!name.isWellFormed()) throw new TypeError('A field name is not valid Unicode')
    if (value !== undefined) assertJson(value, name)
  }
}

function applyPatch(state: DocumentState, patch: ReadonlyMap<string, Json | undefined>, clock: Clock): DocumentState {
  assertPatch(patch)
  const changes = [...patch].filter(([name, value]) => {
    const entry = state.fields.get(name)
    if (value === undefined) return hasValue(entry)
    return !hasValue(entry) || !isSameJson(entry[1], value)
  })
  if (changes.length === 0) return state
  return { ...state, fields: withEntries(state.fields, changes, clock.next()) }
}

/** Copies the values: an app that changes an object it gave or received must not change the state. */
function withEntries(fields: DocumentState['fields'] | undefined, changes: Iterable<[string, Json | undefined]>, stamp: Stamp): Map<string, Entry> {
  const result = new Map(fields)
  for (const [name, value] of changes) result.set(name, value === undefined ? [stamp] : [stamp, copyJson(value)])
  return result
}

export function serializeState({ collection, id, created, deleted, fields }: DocumentState): string {
  return canonicalize({ v: FORMAT_VERSION, collection, id, created, ...(deleted && { deleted }), fields: Object.fromEntries(fields) })
}

/** `newer` means a later version of the format, which must not be replaced. */
export function parseState(text: string): DocumentState | 'newer' | undefined {
  const json = parseJson(text)
  if (!isObject(json) || !Number.isInteger(json.v)) return undefined
  if ((json.v as number) > FORMAT_VERSION) return 'newer'
  const { collection, id, created, deleted, fields } = json
  if (json.v !== FORMAT_VERSION || !isCollection(collection) || !isDocumentId(id) || !isStamp(created)) return undefined
  if (deleted !== undefined && !isStamp(deleted)) return undefined
  if (!isObject(fields) || !Object.values(fields).every(isEntry)) return undefined
  const state = { collection, id, created, deleted, fields: new Map(Object.entries(fields) as [string, Entry][]) }
  return merge(state, state)
}

const isEntry = (value: unknown): value is Entry =>
  Array.isArray(value) && isStamp(value[0]) && (value.length === 1 || (value.length === 2 && isJson(value[1])))
