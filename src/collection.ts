import { bytesToHex, randomBytes } from '@noble/hashes/utils.js'
import type { JsonObject } from './json.js'
import { contentOf, exists, isCollection, isDocumentId, type DocumentState, type Patch } from './state.js'

export interface Snapshot<T> {
  readonly id: string
  readonly data: T
}

export type Unsubscribe = () => void

/** Holds the documents: the user's own, or those of a space. */
export interface DocumentHost {
  state(collection: string, id: string): DocumentState | undefined
  states(collection: string): DocumentState[]
  /** Resolves once the change is safe on the device. */
  set(collection: string, id: string, content: JsonObject): Promise<void>
  update(collection: string, id: string, patch: Patch): Promise<void>
  delete(collection: string, id: string): Promise<void>
  /** Brings what only the providers have, for those who do not keep everything. */
  load?(collection: string, id: string | undefined): Promise<void>
  /** Calls back soon, then after each change of the collection, or of this document only. */
  watch(collection: string, id: string | undefined, callback: () => void): Unsubscribe
}

/** One document, which may not exist. */
export class Doc<T extends object = JsonObject> {
  readonly #host: DocumentHost
  readonly #collection: string

  /** @internal */
  constructor(
    host: DocumentHost,
    collection: string,
    readonly id: string,
  ) {
    if (!isDocumentId(id)) throw new TypeError(`Invalid document id: ${id}`)
    this.#host = host
    this.#collection = collection
  }

  /** Creates the document, or replaces its content. Only the fields that are different count as edits. */
  async set(data: T): Promise<void> {
    await this.#host.set(this.#collection, this.id, data as JsonObject)
  }

  /** Changes the given fields of an existing document. `undefined` removes a field. */
  async update(patch: { readonly [Field in keyof T]?: T[Field] | undefined }): Promise<void> {
    await this.#host.update(this.#collection, this.id, patch as Patch)
  }

  async delete(): Promise<void> {
    await this.#host.delete(this.#collection, this.id)
  }

  async get(): Promise<Snapshot<T> | null> {
    await this.#host.load?.(this.#collection, this.id)
    return this.#read()
  }

  watch(callback: (snapshot: Snapshot<T> | null) => void): Unsubscribe {
    return this.#host.watch(this.#collection, this.id, () => callback(this.#read()))
  }

  #read(): Snapshot<T> | null {
    const data = contentOf(this.#host.state(this.#collection, this.id))
    return data && { id: this.id, data: data as T }
  }
}

export class Collection<T extends object = JsonObject> {
  readonly #host: DocumentHost

  /** @internal */
  constructor(
    host: DocumentHost,
    readonly name: string,
  ) {
    if (!isCollection(name) || name.startsWith('$')) throw new TypeError(`Invalid collection name: ${name}`)
    this.#host = host
  }

  doc(id: string): Doc<T> {
    return new Doc(this.#host, this.name, id)
  }

  /** Creates a document with a random id. */
  async add(data: T): Promise<Doc<T>> {
    const doc = this.doc(bytesToHex(randomBytes(16)))
    await doc.set(data)
    return doc
  }

  /** Oldest first. */
  async all(): Promise<Snapshot<T>[]> {
    await this.#host.load?.(this.name, undefined)
    return this.#read()
  }

  watch(callback: (snapshots: Snapshot<T>[]) => void): Unsubscribe {
    return this.#host.watch(this.name, undefined, () => callback(this.#read()))
  }

  #read(): Snapshot<T>[] {
    return this.#host
      .states(this.name)
      .filter(exists)
      .sort((a, b) => (a.created === b.created ? (a.id < b.id ? -1 : 1) : a.created < b.created ? -1 : 1))
      .map((state) => ({ id: state.id, data: contentOf(state) as T }))
  }
}
