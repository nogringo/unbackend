import { gcm } from '@noble/ciphers/aes.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js'
import { isObject, type Json } from './json.js'
import { isHexKey } from './keys.js'
import { stampTime } from './stamp.js'
import { exists, type DocumentState } from './state.js'

/** A file as it appears in a document (section 9.1). Without `key` and `nonce`, it is public. */
export interface FileReference {
  readonly sha256: string
  readonly key?: string
  readonly nonce?: string
  readonly size: number
  readonly type: string
  readonly name?: string
}

/** What `files.add` returns, to put in a document. */
export type FileValue = { readonly $file: { readonly [Member in keyof FileReference]: Json } }
export interface FileDetails {
  readonly type: string
  readonly name?: string
}
export interface PreparedFile {
  readonly blob: Uint8Array
  readonly value: FileValue
}

export const MAX_FILE_BYTES = 100_000_000
const TAG_BYTES = 16
/** For less, going through the browser takes longer than the work. */
const LARGE = 1_000_000
/** Browsers only have it on secure pages. */
const native = (bytes: Uint8Array): SubtleCrypto | undefined => (bytes.length >= LARGE ? globalThis.crypto?.subtle : undefined)

async function hashOf(bytes: Uint8Array): Promise<string> {
  const hash = await native(bytes)?.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return bytesToHex(hash ? new Uint8Array(hash) : sha256(bytes))
}

async function cipher(mode: 'encrypt' | 'decrypt', bytes: Uint8Array, key: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
  const subtle = native(bytes)
  if (!subtle) return gcm(key, nonce)[mode](bytes)
  const imported = await subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, 'AES-GCM', false, [mode])
  return new Uint8Array(await subtle[mode]({ name: 'AES-GCM', iv: nonce as Uint8Array<ArrayBuffer> }, imported, bytes as Uint8Array<ArrayBuffer>))
}

export async function encryptFile(bytes: Uint8Array, details: FileDetails, key = randomBytes(32), nonce = randomBytes(12)): Promise<PreparedFile> {
  const blob = await cipher('encrypt', bytes, key, nonce)
  const reference = { sha256: await hashOf(blob), key: bytesToHex(key), nonce: bytesToHex(nonce), size: bytes.length, ...details }
  return { blob, value: { $file: reference } }
}

export const publicFile = async (bytes: Uint8Array, details: FileDetails): Promise<PreparedFile> => ({
  blob: bytes,
  value: { $file: { sha256: await hashOf(bytes), size: bytes.length, ...details } },
})

export function readFileValue(value: unknown): FileReference | undefined {
  if (!isObject(value) || Object.keys(value).length !== 1 || !isObject(value.$file)) return undefined
  const { sha256: hash, key, nonce, size, type, name } = value.$file
  if (!isHexKey(hash) || !Number.isSafeInteger(size) || (size as number) < 0 || typeof type !== 'string') return undefined
  if (name !== undefined && typeof name !== 'string') return undefined
  // A file with only one of the two must not pass for a public one.
  if ((key === undefined) !== (nonce === undefined)) return undefined
  if (key !== undefined && (!isHexKey(key) || typeof nonce !== 'string' || !/^[0-9a-f]{24}$/.test(nonce))) return undefined
  return value.$file as unknown as FileReference
}

export const isPublicFile = (file: FileReference): boolean => file.key === undefined

/** The size of what the providers hold. */
export const blobSize = (file: FileReference): number => file.size + (isPublicFile(file) ? 0 : TAG_BYTES)

export const isBlobOf = async (file: FileReference, blob: Uint8Array): Promise<boolean> => (await hashOf(blob)) === file.sha256

/** Throws when the blob is not the one the document names. */
export async function openFile(file: FileReference, blob: Uint8Array): Promise<Uint8Array> {
  if (!(await isBlobOf(file, blob))) throw new Error('The file does not match its hash')
  if (file.key === undefined || file.nonce === undefined) return blob
  return cipher('decrypt', blob, hexToBytes(file.key), hexToBytes(file.nonce))
}

export function* filesInValue(value: unknown): Generator<FileReference> {
  if (typeof value !== 'object' || value === null) return
  const file = readFileValue(value)
  if (file) yield file
  else for (const member of Object.values(value)) yield* filesInValue(member)
}

interface Use {
  readonly file: FileReference
  /** When it was put there, in milliseconds. */
  readonly time: number
}

/** A deleted document can still have fields, edited on a device that did not know. */
export const filesIn = (state: DocumentState): Use[] =>
  [...(exists(state) ? state.fields.values() : [])].flatMap(([stamp, value]) => [...filesInValue(value)].map((file) => ({ file, time: stampTime(stamp) })))

/** Which files the documents of the device use. */
export class FileUses {
  /** By document, then by hash. */
  readonly #documents = new Map<string, ReadonlyMap<string, Use>>()
  /** The documents that use each file. */
  readonly #files = new Map<string, Set<string>>()

  /** Tells whether the files of this document changed. */
  set(path: string, state: DocumentState): boolean {
    const before = this.#documents.get(path)
    const after = new Map(filesIn(state).map((use) => [use.file.sha256, use]))
    if (!before && after.size === 0) return false
    if (after.size > 0) this.#documents.set(path, after)
    else this.#documents.delete(path)
    for (const hash of before?.keys() ?? []) {
      const documents = this.#files.get(hash)!
      if (!after.has(hash) && documents.delete(path) && documents.size === 0) this.#files.delete(hash)
    }
    for (const hash of after.keys()) {
      if (this.#files.has(hash)) this.#files.get(hash)!.add(path)
      else this.#files.set(hash, new Set([path]))
    }
    return before?.size !== after.size || [...after.keys()].some((hash) => !before.has(hash))
  }

  has(hash: string): boolean {
    return this.#files.has(hash)
  }

  hashes(): string[] {
    return [...this.#files.keys()]
  }

  /** As the documents describe it, with the last time when one of them started to use it. */
  get(hash: string): Use | undefined {
    const uses = [...(this.#files.get(hash) ?? [])].map((path) => this.#documents.get(path)!.get(hash)!)
    return uses.reduce<Use | undefined>((latest, use) => (latest && latest.time >= use.time ? latest : use), undefined)
  }
}
