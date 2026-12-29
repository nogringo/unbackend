import type { Json } from './json.js'

export type Entries = ReadonlyMap<string, Json>
/** `undefined` forgets the entry. */
export type Changes = ReadonlyMap<string, Json | Uint8Array | undefined>

/** Entries whose key starts like this hold bytes, up to 100 MB. They are never read with the others. */
export const BLOB_PREFIX = 'blob:'
const isBlob = (key: string): boolean => key.startsWith(BLOB_PREFIX)

/** Where the data stays on the device. Other tabs can use the same one at the same time. */
export interface DeviceStorage {
  /** Set by the library, to call when another tab changed these entries, blobs aside. */
  onchange: ((keys: readonly string[] | 'all') => void) | undefined
  /** The given entries that exist, or all of them except the blobs. */
  read(keys?: readonly string[]): Promise<Entries>
  readBlob(key: string): Promise<Uint8Array | undefined>
  /**
   * Changes entries in one transaction: nobody else can write between `change`, which gets the current values of `keys`, and the
   * moment the entries it returns are stored. Resolves once they are safe. `change` must not wait for anything.
   */
  update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void>
  /** The same, but all the other entries are forgotten, blobs included. Nothing changes if `change` returns nothing. */
  replaceAll(keys: readonly string[], change: (current: Entries) => Entries | undefined): Promise<void>
  close(): void
}

/** Forgets everything when the program ends. */
export class MemoryStorage implements DeviceStorage {
  onchange: DeviceStorage['onchange']
  readonly #entries: Map<string, Json | Uint8Array>
  readonly #tabs: Set<MemoryStorage>

  /** With `sameAs`, behaves as another tab that shares the same data. */
  constructor(sameAs?: MemoryStorage) {
    this.#entries = sameAs ? sameAs.#entries : new Map()
    this.#tabs = sameAs ? sameAs.#tabs : new Set()
    this.#tabs.add(this)
  }

  async read(keys: readonly string[] = [...this.#entries.keys()].filter((key) => !isBlob(key))): Promise<Entries> {
    return this.#copy(keys)
  }

  async readBlob(key: string): Promise<Uint8Array | undefined> {
    return this.#entries.get(key) as Uint8Array | undefined
  }

  async update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
    const changes = change(this.#copy(keys))
    if (changes.size === 0) return
    for (const [key, value] of changes)
      if (value === undefined) this.#entries.delete(key)
      else this.#entries.set(key, structuredClone(value) as Json | Uint8Array)
    this.#tell([...changes.keys()].filter((key) => !isBlob(key)))
  }

  async replaceAll(keys: readonly string[], change: (current: Entries) => Entries | undefined): Promise<void> {
    const kept = change(this.#copy(keys))
    if (!kept) return
    this.#entries.clear()
    for (const [key, value] of kept) this.#entries.set(key, structuredClone(value) as Json)
    this.#tell('all')
  }

  close(): void {
    this.#tabs.delete(this)
  }

  #copy(keys: readonly string[]): Entries {
    return new Map(keys.filter((key) => this.#entries.has(key)).map((key) => [key, structuredClone(this.#entries.get(key)) as Json]))
  }

  #tell(keys: readonly string[] | 'all'): void {
    for (const tab of this.#tabs) if (tab !== this) queueMicrotask(() => tab.onchange?.(keys))
  }
}

const STORES = ['entries', 'blobs'] as const
type Stores = { readonly [Name in (typeof STORES)[number]]: IDBObjectStore }

export class IndexedDbStorage implements DeviceStorage {
  onchange: DeviceStorage['onchange']
  readonly #name: string
  readonly #factory: IDBFactory
  readonly #channel: BroadcastChannel | undefined
  #database: Promise<IDBDatabase> | undefined
  #isClosed = false

  constructor(name: string, factory: IDBFactory | undefined = globalThis.indexedDB) {
    if (!factory) throw new Error('There is no IndexedDB here: give a storage to open(), such as new MemoryStorage()')
    this.#name = name
    this.#factory = factory
    if (typeof BroadcastChannel === 'undefined') return
    this.#channel = new BroadcastChannel(name)
    this.#channel.onmessage = ({ data }) => this.onchange?.(data as string[] | 'all')
  }

  async read(keys?: readonly string[]): Promise<Entries> {
    const entries = new Map<string, Json>()
    await this.#transact('readonly', ({ entries: store }) => {
      if (keys) {
        for (const key of keys) this.#get(store, key, entries)
        return
      }
      const names = store.getAllKeys()
      const values = store.getAll()
      values.onsuccess = () => names.result.forEach((name, i) => entries.set(name as string, values.result[i]))
    })
    return entries
  }

  async readBlob(key: string): Promise<Uint8Array | undefined> {
    let request!: IDBRequest<Uint8Array | undefined>
    await this.#transact('readonly', ({ blobs }) => (request = blobs.get(key)))
    return request.result
  }

  async update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
    const changed = await this.#change(keys, change)
    const names = [...(changed?.keys() ?? [])].filter((key) => !isBlob(key))
    if (names.length > 0) this.#channel?.postMessage(names)
  }

  async replaceAll(keys: readonly string[], change: (current: Entries) => Entries | undefined): Promise<void> {
    if (await this.#change(keys, change, { isReplacing: true })) this.#channel?.postMessage('all')
  }

  async #change(keys: readonly string[], change: (current: Entries) => Changes | undefined, { isReplacing = false } = {}): Promise<Changes | undefined> {
    let changes: Changes | undefined
    await this.#transact('readwrite', ({ entries, blobs }, fail) => {
      const current = new Map<string, Json>()
      const requests = keys.map((key) => this.#get(entries, key, current))
      const write = () => {
        try {
          changes = change(current)
          if (changes && isReplacing) for (const store of [entries, blobs]) store.clear()
          for (const [key, value] of changes ?? []) {
            const store = isBlob(key) ? blobs : entries
            if (value === undefined) store.delete(key)
            else store.put(value, key)
          }
        } catch (error) {
          fail(error)
        }
      }
      // Requests of a transaction end in the order they were made.
      const last = requests.at(-1)
      if (last) last.addEventListener('success', write)
      else write()
    })
    return changes
  }

  close(): void {
    this.#isClosed = true
    this.#channel?.close()
    this.#database?.then((database) => database.close()).catch(() => {})
  }

  #get(store: IDBObjectStore, key: string, entries: Map<string, Json>): IDBRequest {
    const request = store.get(key)
    request.addEventListener('success', () => {
      if (request.result !== undefined) entries.set(key, request.result)
    })
    return request
  }

  async #transact(mode: 'readonly' | 'readwrite', work: (stores: Stores, fail: (error: unknown) => void) => void): Promise<void> {
    const transaction = await this.#begin(mode)
    return new Promise((resolve, reject) => {
      const fail = (error: unknown) => {
        reject(error)
        transaction.abort()
      }
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error ?? new Error('The browser could not store the data'))
      work({ entries: transaction.objectStore('entries'), blobs: transaction.objectStore('blobs') }, fail)
    })
  }

  async #begin(mode: 'readonly' | 'readwrite'): Promise<IDBTransaction> {
    try {
      return (await this.#connect()).transaction(STORES, mode, { durability: 'strict' })
    } catch (error) {
      // Browsers can close a database at any time, Safari does after a while in the background.
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError' || this.#isClosed) throw error
      this.#database = undefined
      return (await this.#connect()).transaction(STORES, mode, { durability: 'strict' })
    }
  }

  #connect(): Promise<IDBDatabase> {
    if (this.#isClosed) return Promise.reject(new Error('The storage is closed'))
    this.#database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.#factory.open(this.#name, 2)
      request.onupgradeneeded = () => {
        const { result } = request
        for (const name of STORES) if (!result.objectStoreNames.contains(name)) result.createObjectStore(name)
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const database = request.result
        database.onclose = () => (this.#database = undefined)
        // A later version of the library needs every tab to let go.
        database.onversionchange = () => database.close()
        resolve(database)
      }
    }).catch((error) => {
      this.#database = undefined
      throw error
    })
    return this.#database
  }
}
