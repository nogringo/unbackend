import { FileServer, FileServerError, type Fetch } from './blossom.js'
import { ClosedError, FileTooLargeError, FileUnavailableError, NoFileServerError } from './errors.js'
import {
  blobSize, encryptFile, isBlobOf, isPublicFile, MAX_FILE_BYTES, openFile, publicFile, readFileValue, type FileReference, type FileUses, type FileValue,
} from './file.js'
import type { Json } from './json.js'
import type { Codec } from './codec.js'
import { derivePublicFileKey } from './keys.js'
import type { EventTemplate, NostrEvent } from './nostr.js'
import { BLOB_PREFIX, type Changes, type Entries } from './storage.js'
import type { ProviderStatus } from './sync.js'

/** What the device knows about a file. */
type FileEntry = {
  readonly isPublic: boolean
  /** That of the blob, if it is on the device. */
  readonly size?: number
  readonly readAt: number
  /** The file was added here: nobody else can have uploaded it for this user. */
  readonly isAdded?: boolean
  /** Servers that hold it: when that was last checked, and the key that it was uploaded with. */
  readonly held: { readonly [url: string]: { readonly at: number; readonly by: string } }
  readonly refused?: { readonly [url: string]: Refusal }
}

type Refusal = {
  readonly at: number
  readonly reason: string
  /** It is not about this file only, as far as anyone can tell. */
  readonly isForType: boolean
}

/** A file that no document of the device uses anymore, or yet. */
type UnusedEntry = {
  readonly since: number
  readonly isPublic: boolean
  /** Servers that were asked to delete it. */
  readonly done?: readonly string[]
}

/** One of the keys of the user. */
export interface FileSigner {
  readonly author: string
  readonly sign: (template: EventTemplate, isPublic: boolean) => NostrEvent
}

export function fileSigner(secretKey: Uint8Array, createCodec: (secretKey: Uint8Array) => Codec): FileSigner {
  const [own, open] = [createCodec(secretKey), createCodec(derivePublicFileKey(secretKey))]
  return { author: own.author!, sign: (template, isPublic) => (isPublic ? open : own).sign!(template) }
}

export interface FilesOptions {
  /** Starts the name of every entry. Empty for the user's own files. */
  readonly scope?: string
  /** Someone who only reads leaves the servers as they are. */
  readonly canWrite?: () => boolean
  readonly uses: FileUses
  readonly entries: Entries
  /** Changes entries in one transaction. Fails if the account left the device. */
  readonly update: (keys: readonly string[], change: (current: Entries) => Changes) => Promise<void>
  readonly readBlob: (key: string) => Promise<Uint8Array | undefined>
  /** Runs `work` unless another tab is doing it. */
  readonly lock: (name: string, work: () => Promise<void>) => Promise<unknown>
  readonly fetch: Fetch
  /** The one in use, then the others that may have uploaded something. */
  readonly signers: () => readonly FileSigner[]
  /** Whether the documents are up to date: a file can be used by one that this device did not receive yet. */
  readonly isSynced: () => boolean
  readonly onstatus: () => void
  /** In bytes. */
  readonly cacheSize?: number | undefined
  readonly now: () => number
  readonly random: () => number
}

export interface FileServers {
  /** Those of the list. */
  readonly members: readonly string[]
  /** Those that may still hold something. */
  readonly others: readonly string[]
  readonly hasRelays: boolean
}

interface Member {
  isBusy: boolean
  /** Something changed since the last look. */
  isLate: boolean
  /** Failures in a row. */
  attempts: number
  /** Those of each file: one that never passes must not hold back the rest. */
  readonly failures: Map<string, number>
  /** Files that it just said it lacks: with a server that limits requests, asking each time would use them all. */
  readonly lacks: Set<string>
  timer: ReturnType<typeof setTimeout> | undefined
  /** Without a state, nothing was asked yet. */
  state?: 'connected' | 'offline' | undefined
  reason?: string | undefined
}

/** `upload`: the blob is on the device. `copy`: another server has to give it. */
type Need = 'upload' | 'delete' | 'copy' | 'check'
const PRIORITIES: readonly Need[] = ['upload', 'delete', 'copy', 'check']

/** The HTTP status of a server that would take smaller files. */
const TOO_LARGE = 413

const FILE_PREFIX = 'file:'
const UNUSED_PREFIX = 'unused:'

/** In seconds. A device that is offline can put a file back. */
export const KEEP_UNUSED = 30 * 24 * 60 * 60
/** In seconds. How long to keep the date when a file that is used again was not. */
const FORGET_UNUSED = 24 * 60 * 60
/** In seconds. Some servers delete what nobody read for a week. */
export const CHECK_AFTER = 3 * 24 * 60 * 60
/** In bytes. */
const CACHE_SIZE = 500_000_000
const AT_ONCE = 3
/** A server can also have something against one file. */
const ENOUGH_REFUSALS = 3
const LOOK_DELAY = 60 * 60_000
/** The device that added a file nobody has may come back. */
const LOST_DELAY = 24 * 60 * 60_000
const FIRST_RETRY_DELAY = 5_000
const MAX_RETRY_DELAY = 5 * 60_000
/** Another tab is at work, or was killed. */
const LOCKED_RETRY_DELAY = 30_000
/** The device that added a file may still be uploading it. */
const WAIT_DELAYS = [2_000, 4_000, 8_000, 16_000, 30_000]
const MAX_WAIT_DELAY = 30_000
const RECENT = 60 * 60_000

/** The files of the user's own documents, or of a space, on the device and on the https:// providers (section 9). */
export class Files {
  readonly #options: FilesOptions
  readonly #scope: string
  readonly #entries = new Map<string, FileEntry>()
  readonly #unused = new Map<string, UnusedEntry>()
  readonly #members = new Map<string, Member>()
  readonly #servers = new Map<string, FileServer>()
  readonly #downloads = new Map<string, Promise<Uint8Array>>()
  /** Files that nobody could give, and when to ask again. */
  readonly #lost = new Map<string, number>()
  readonly #stopping = new AbortController()
  #others: readonly string[] = []
  #hasRelays = false
  /** Before it knows the servers, it would believe that none holds anything. */
  #isReady = false
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(options: FilesOptions) {
    this.#options = options
    this.#scope = options.scope ?? ''
    for (const [name, entry] of options.entries) this.#absorb(name, entry)
  }

  /** Files of the documents that are on this device only. */
  get pending(): number {
    return [...this.#entries].filter(([hash, entry]) => this.#isPending(hash, entry)).length
  }

  /** Servers that were never asked anything are left out. */
  get status(): ProviderStatus[] {
    return [...this.#members].flatMap(([url, { state, reason }]): ProviderStatus[] => {
      if (state === undefined) return []
      if (state === 'offline') return [{ url, state, ...(reason !== undefined && { reason }) }]
      for (const [hash, { refused, held, size }] of this.#entries)
        if (size !== undefined && refused?.[url] && !held[url] && this.#options.uses.has(hash)) return [{ url, state: 'refused', reason: refused[url].reason }]
      return [{ url, state }]
    })
  }

  setServers({ members, others, hasRelays }: FileServers): void {
    this.#isReady = true
    this.#others = others
    this.#hasRelays = hasRelays
    for (const [url, { timer }] of this.#members) {
      if (members.includes(url)) continue
      clearTimeout(timer)
      this.#members.delete(url)
    }
    for (const url of members)
      if (!this.#members.has(url)) this.#members.set(url, { isBusy: false, isLate: false, attempts: 0, failures: new Map(), lacks: new Set(), timer: undefined })
    this.look()
  }

  /** Looks for something to do. To call when the files of the documents, or the keys, change. */
  look(): void {
    if (!this.#isReady || this.#stopping.signal.aborted) return
    const now = this.#options.now()
    const nextTry = Math.min(...[...this.#lost.values()].filter((time) => time > now)) - now
    this.#lookLater(Math.min(LOOK_DELAY, nextTry))
    if (this.#options.canWrite?.() === false) return
    void this.#clean().catch(() => {})
    for (const [url, member] of this.#members) if (member.timer === undefined) void this.#serve(url, member)
  }

  #lookLater(delay: number): void {
    if (this.#stopping.signal.aborted) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.look(), delay)
  }

  /** To call when the network or the app is back. */
  wake(): void {
    for (const member of this.#members.values()) {
      clearTimeout(member.timer)
      member.timer = undefined
    }
    this.look()
  }

  stop(): void {
    this.#stopping.abort(new ClosedError())
    clearTimeout(this.#timer)
    for (const { timer } of this.#members.values()) clearTimeout(timer)
  }

  /** Takes what another tab stored. */
  async follow(keys: readonly string[]): Promise<void> {
    const names = keys.filter((key) => this.isKey(key))
    if (names.length === 0) return
    try {
      await this.#change(names)
    } catch (error) {
      void this.#pause(FIRST_RETRY_DELAY).then(() => this.follow(names)).catch(() => {})
      throw error
    }
    this.look()
  }

  /** Whether this names an entry that `follow` takes. */
  isKey(name: string): boolean {
    return name.startsWith(this.#fileKey('')) || name.startsWith(this.#unusedKey(''))
  }

  /** What is kept on the device, blobs aside. */
  export(): Map<string, Json> {
    return new Map([
      ...[...this.#entries].map(([hash, entry]) => [this.#fileKey(hash), entry as Json] as const),
      ...[...this.#unused].map(([hash, entry]) => [this.#unusedKey(hash), entry as Json] as const),
    ])
  }

  /** The names of everything that is kept on the device. */
  names(): string[] {
    return [...this.export().keys(), ...[...this.#entries.keys()].map((hash) => this.#blobKey(hash))]
  }

  /** Every file that the providers may hold: hash, and whether it is public. */
  all(): Map<string, boolean> {
    const { uses } = this.#options
    return new Map([
      ...[...this.#entries, ...this.#unused].map(([hash, { isPublic }]) => [hash, isPublic] as const),
      ...uses.hashes().map((hash) => [hash, isPublicFile(uses.get(hash)!.file)] as const),
    ])
  }

  async add(source: Blob, { public: isPublic = false }: { readonly public?: boolean } = {}): Promise<FileValue> {
    if (typeof source?.arrayBuffer !== 'function') throw new TypeError('This is not a file')
    if (source.size > MAX_FILE_BYTES) throw new FileTooLargeError(MAX_FILE_BYTES)
    if (this.#members.size === 0 && this.#hasRelays) throw new NoFileServerError()
    const name = (source as { readonly name?: unknown }).name
    const details = { type: source.type || 'application/octet-stream', ...(typeof name === 'string' && name !== '' && { name: name.toWellFormed() }) }
    const { blob, value } = await (isPublic ? publicFile : encryptFile)(new Uint8Array(await source.arrayBuffer()), details)
    const hash = value.$file.sha256 as string
    const since = this.#seconds
    await this.#store(hash, blob, (known) => ({ held: {}, ...known, isPublic, size: blob.length, readAt: since, isAdded: true }), [
      [this.#unusedKey(hash), { since, isPublic } satisfies UnusedEntry],
    ])
    return value
  }

  async get(value: unknown): Promise<Blob> {
    const file = readFileValue(value)
    if (!file) throw new TypeError('This is not a file')
    const blob = await this.#waitFor(file)
    return new Blob([(await openFile(file, blob)) as Uint8Array<ArrayBuffer>], { type: file.type })
  }

  url(value: unknown): string {
    const file = readFileValue(value)
    if (!file) throw new TypeError('This is not a file')
    if (!isPublicFile(file)) throw new TypeError('This file is encrypted: only public files have an address')
    const urls = [...this.#members.keys()]
    if (urls.length === 0) throw new NoFileServerError()
    const held = this.#entries.get(file.sha256)?.held ?? {}
    return `${urls.find((url) => held[url]) ?? urls[0]}/${file.sha256}`
  }

  get #seconds(): number {
    return Math.floor(this.#options.now() / 1000)
  }

  get #author(): string {
    return this.#options.signers()[0]!.author
  }

  #server(url: string, isPublic: boolean, { author, sign } = this.#options.signers()[0]!): FileServer {
    const name = `${author} ${isPublic} ${url}`
    let server = this.#servers.get(name)
    if (!server) {
      const { fetch, now } = this.#options
      server = new FileServer(url, { fetch, now, sign: (template) => sign(template, isPublic), signal: this.#stopping.signal })
      this.#servers.set(name, server)
    }
    return server
  }

  #fileKey(hash: string): string {
    return `${this.#scope}${FILE_PREFIX}${hash}`
  }

  #unusedKey(hash: string): string {
    return `${this.#scope}${UNUSED_PREFIX}${hash}`
  }

  #blobKey(hash: string): string {
    return `${BLOB_PREFIX}${this.#scope}${hash}`
  }

  #absorb(name: string, entry: unknown): void {
    if (!this.isKey(name)) return
    const known: Map<string, unknown> = name.startsWith(this.#fileKey('')) ? this.#entries : this.#unused
    const hash = name.slice(name.lastIndexOf(':') + 1)
    if (entry === undefined) known.delete(hash)
    else known.set(hash, entry)
  }

  /** Changes entries on the device. What is known here follows, in the order of the transactions, whichever tab made them. */
  async #change(names: readonly string[], change: (current: Entries) => Changes = () => new Map()): Promise<void> {
    const absorb = (entries: Changes) => names.forEach((name) => this.#absorb(name, entries.get(name)))
    try {
      await this.#options.update(names, (current) => {
        absorb(current)
        const changes = change(current)
        for (const [name, entry] of changes) this.#absorb(name, entry)
        return changes
      })
    } catch (error) {
      await this.#options.update(names, (current) => (absorb(current), new Map())).catch(() => {})
      throw error
    }
    this.#options.onstatus()
  }

  #isPending(hash: string, { size, held }: FileEntry): boolean {
    return size !== undefined && this.#options.uses.has(hash) && ![...this.#members.keys()].some((url) => held[url])
  }

  /** Changes what is known of a file, and its blob if one is given. */
  async #edit(hash: string, change: (known: FileEntry | undefined) => FileEntry | undefined, others: readonly (readonly [string, Json | Uint8Array | undefined])[] = []): Promise<void> {
    await this.#change([this.#fileKey(hash)], (current) => {
      const known = current.get(this.#fileKey(hash)) as unknown as FileEntry | undefined
      const next = change(known)
      if (next === known && others.length === 0) return new Map()
      return new Map<string, Json | Uint8Array | undefined>([[this.#fileKey(hash), next as Json | undefined], ...others])
    })
  }

  async #store(hash: string, blob: Uint8Array, change: (known: FileEntry | undefined) => FileEntry, others: readonly (readonly [string, Json])[] = []): Promise<void> {
    const store = () => this.#edit(hash, change, [[this.#blobKey(hash), blob], ...others])
    try {
      await store()
    } catch (error) {
      // The browser may have no room left.
      if (!(await this.#makeRoom(hash, blob.length, 0))) throw error
      await store()
    }
    await this.#makeRoom(hash, 0, this.#options.cacheSize ?? CACHE_SIZE)
  }

  /** Forgets the blobs that were not read for the longest time, among those that a provider holds. Tells whether it did. */
  async #makeRoom(kept: string, needed: number, limit: number): Promise<boolean> {
    const stored = [...this.#entries].filter(([, { size }]) => size !== undefined).sort(([, a], [, b]) => a.readAt - b.readAt)
    let excess = stored.reduce((total, [, { size }]) => total + size!, 0) - limit
    if (limit === 0) excess = Math.min(excess, 2 * needed)
    let hasRoom = false
    for (const [hash, entry] of stored) {
      if (excess <= 0) break
      if (hash === kept || ![...this.#members.keys()].some((url) => entry.held[url])) continue
      await this.#edit(hash, (known) => known && withoutSize(known), [[this.#blobKey(hash), undefined]])
      excess -= entry.size!
      hasRoom = true
    }
    return hasRoom
  }

  async #waitFor(file: FileReference): Promise<Uint8Array> {
    const { uses, now } = this.#options
    for (let i = 0; ; i++) {
      try {
        return await this.#load(file)
      } catch (error) {
        if (!(error instanceof FileUnavailableError) || i === WAIT_DELAYS.length) throw error
        const use = uses.get(file.sha256)
        const limits = (error.cause as FileServerError[]).flatMap(({ code, retryAfter = 0 }) => (code === 'limited' ? [retryAfter] : []))
        const isRecent = error.isMissing && use !== undefined && now() - use.time < RECENT
        const delay = Math.max(WAIT_DELAYS[i]!, isRecent ? 0 : Math.min(...limits))
        if (delay > MAX_WAIT_DELAY) throw error
        await this.#pause(delay)
      }
    }
  }

  #pause(delay: number): Promise<void> {
    const { signal } = this.#stopping
    return new Promise((resolve, reject) => {
      const abort = () => (clearTimeout(timer), reject(signal.reason))
      const timer = setTimeout(() => (signal.removeEventListener('abort', abort), resolve()), delay)
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort)
    })
  }

  /** The blob, from the device or from any provider. */
  #load(file: FileReference): Promise<Uint8Array> {
    const hash = file.sha256
    let download = this.#downloads.get(hash)
    if (!download) {
      download = this.#read(hash).then((blob) => blob ?? this.#download(file))
      this.#downloads.set(hash, download)
      const end = () => void this.#downloads.delete(hash)
      download.then(end, end)
    }
    return download
  }

  async #read(hash: string): Promise<Uint8Array | undefined> {
    this.#stopping.signal.throwIfAborted()
    const entry = this.#entries.get(hash)
    if (entry?.size === undefined) return undefined
    const blob = await this.#options.readBlob(this.#blobKey(hash))
    if (this.#seconds - entry.readAt > 60 * 60 && blob) await this.#edit(hash, (known) => known && { ...known, readAt: this.#seconds }).catch(() => {})
    return blob
  }

  async #download(file: FileReference): Promise<Uint8Array> {
    const hash = file.sha256
    if (blobSize(file) > MAX_FILE_BYTES + 16) throw new FileTooLargeError(MAX_FILE_BYTES)
    const held = this.#entries.get(hash)?.held ?? {}
    const isPublic = isPublicFile(file)
    const urls = [...new Set([...Object.keys(held), ...this.#members.keys(), ...this.#others])]
    const failures = new Map<string, FileServerError>()
    for (const url of urls) {
      try {
        const blob = await this.#server(url, isPublic).download(hash, blobSize(file))
        if (!(await isBlobOf(file, blob))) throw new FileServerError('refused', 'the server sent something else')
        this.#reached(url)
        const readAt = this.#seconds
        const by = this.#author
        const missing = [...failures].flatMap(([url, { code }]) => (code === 'missing' ? [url] : []))
        // A device that is full can still show it.
        await this.#store(hash, blob, (known) => ({
          isAdded: false, ...known, isPublic, size: blob.length, readAt, held: { ...without(known?.held ?? {}, missing), [url]: known?.held[url] ?? { at: readAt, by } },
        })).catch(() => {})
        this.look()
        return blob
      } catch (error) {
        this.#stopping.signal.throwIfAborted()
        if (!(error instanceof FileServerError)) throw error
        failures.set(url, error)
      }
    }
    const errors = [...failures.values()]
    const reasons = [...failures].map(([url, { message }]) => ({ url, reason: message }))
    throw new FileUnavailableError(reasons, errors.some(({ code }) => code === 'missing'), errors)
  }

  #reached(url: string): void {
    const member = this.#members.get(url)
    if (!member) return
    member.state = 'connected'
    member.reason = undefined
    member.attempts = 0
  }

  /** Every file that a document uses has to be on every server, whichever device added it. */
  #needs(url: string, hash: string): Need | undefined {
    if (this.#options.canWrite?.() === false) return undefined
    const entry = this.#entries.get(hash)
    if (!this.#options.uses.has(hash)) {
      const unused = this.#unused.get(hash)
      return unused && this.#isOld(unused) && !unused.done?.includes(url) ? 'delete' : undefined
    }
    const refusal = entry?.refused?.[url]
    if (refusal && this.#seconds - refusal.at < CHECK_AFTER) return undefined
    const held = entry?.held[url]
    // Some servers only keep what is asked for from time to time.
    if (held?.by === this.#author) return this.#seconds - held.at > CHECK_AFTER ? 'check' : undefined
    if (entry?.size !== undefined) return 'upload'
    return this.#isLost(hash) ? undefined : 'copy'
  }

  #isLost(hash: string): boolean {
    return (this.#lost.get(hash) ?? 0) > this.#options.now()
  }

  #isCurrent(url: string, member: Member): boolean {
    return !this.#stopping.signal.aborted && this.#members.get(url) === member
  }

  async #serve(url: string, member: Member): Promise<void> {
    member.isLate = true
    if (member.isBusy) return
    member.isBusy = true
    const errors: unknown[] = []
    while (member.isLate && errors.length === 0 && this.#isCurrent(url, member)) {
      member.isLate = false
      const hashes = new Set([...this.#options.uses.hashes(), ...this.#unused.keys()])
      const rank = (hash: string) => (member.failures.get(hash) ?? 0) * PRIORITIES.length + PRIORITIES.indexOf(this.#needs(url, hash)!)
      const todo = [...hashes].filter((hash) => this.#needs(url, hash)).map((hash) => [rank(hash), hash] as const).sort(([a], [b]) => a - b)
      const work = async () => {
        while (todo.length > 0 && errors.length === 0 && this.#isCurrent(url, member)) {
          const [, hash] = todo.shift()!
          try {
            await this.#tend(url, member, hash)
            member.failures.delete(hash)
          } catch (error) {
            if (!this.#isCurrent(url, member)) return
            member.failures.set(hash, (member.failures.get(hash) ?? 0) + 1)
            errors.push(error)
          }
        }
      }
      await Promise.all(Array.from({ length: AT_ONCE }, work))
    }
    member.isBusy = false
    if (!this.#isCurrent(url, member)) return
    if (errors.length > 0) this.#serveLater(url, member, this.#failed(member, errors))
    // It failed before, and nothing had to be asked again: nobody knows how it is.
    if (errors.length === 0 && member.state === 'offline') member.state = undefined
    this.#options.onstatus()
  }

  /** Gives the time to wait. */
  #failed(member: Member, errors: readonly unknown[]): number {
    let asked = 0
    for (const error of errors)
      if (error instanceof FileServerError) {
        member.state = 'offline'
        member.reason = error.message
        asked = Math.max(asked, error.retryAfter ?? 0)
      }
    const delay = Math.min(FIRST_RETRY_DELAY * 2 ** member.attempts++, MAX_RETRY_DELAY)
    return Math.max(delay * (0.5 + this.#options.random() / 2), Math.min(asked, LOOK_DELAY))
  }

  #serveLater(url: string, member: Member, delay: number): void {
    clearTimeout(member.timer)
    member.timer = setTimeout(() => {
      member.timer = undefined
      void this.#serve(url, member)
    }, delay)
  }

  async #tend(url: string, member: Member, hash: string): Promise<void> {
    let isAlone = false
    await this.#options.lock(`${this.#scope}${hash}/${url}`, async () => {
      isAlone = true
      // Another tab may just have done it.
      await this.#change([this.#fileKey(hash), this.#unusedKey(hash)])
      this.#stopping.signal.throwIfAborted()
      const need = this.#needs(url, hash)
      if (need === 'delete') await this.#remove(url, hash)
      else if (need) await this.#give(url, member, hash)
    })
    if (!isAlone) this.#lookLater(LOCKED_RETRY_DELAY)
  }

  /** Makes sure that a server holds a file. */
  async #give(url: string, { lacks }: Member, hash: string): Promise<void> {
    const { file } = this.#options.uses.get(hash)!
    const isPublic = isPublicFile(file)
    const server = this.#server(url, isPublic)
    const entry = this.#entries.get(hash)
    const held = entry?.held[url]
    const by = this.#author
    // Someone else can have uploaded a public file, and a former key cannot be used to delete anything.
    const hasToOwn = held ? held.by !== by : isPublic && entry?.isAdded === true
    let isThere = !hasToOwn && !lacks.has(hash) && (await server.has(hash))
    if (!isThere) {
      lacks.add(hash)
      const known = entry?.size === undefined && this.#refusalOf(url, typeOf(file))
      if (known) return this.#refuse(url, hash, isPublic, known)
      let blob: Uint8Array
      try {
        blob = await this.#load(file)
      } catch (error) {
        this.#stopping.signal.throwIfAborted()
        const errors = error instanceof FileUnavailableError ? (error.cause as FileServerError[]) : []
        const delay = errors.every(({ code }) => code === 'missing') ? LOST_DELAY : MAX_RETRY_DELAY
        this.#lost.set(hash, this.#options.now() + delay)
        this.#lookLater(Math.min(delay, LOOK_DELAY))
        await this.#edit(hash, (known) => known && { ...known, held: without(known.held, [url]) })
        return
      }
      try {
        const upload = () => server.upload(hash, blob, typeOf(file))
        await upload()
        const former = held && this.#options.signers().find(({ author }) => author === held.by && author !== by)
        if (former) {
          await this.#removeAs(former, url, hash, isPublic)
          // Some servers then delete it for everybody.
          if (!(await server.has(hash))) await upload()
        }
        isThere = true
      } catch (error) {
        if (!(error instanceof FileServerError) || (error.code !== 'refused' && error.code !== 'missing')) throw error
        await this.#refuse(url, hash, isPublic, { at: this.#seconds, reason: error.message, isForType: error.cause !== TOO_LARGE })
      }
    }
    this.#reached(url)
    lacks.delete(hash)
    if (!isThere) return
    const at = this.#seconds
    await this.#edit(hash, (known = { isPublic, readAt: 0, held: {} }) => ({
      ...known, held: { ...known.held, [url]: { at, by } }, refused: without(known.refused ?? {}, [url]),
    }))
  }

  #refuse(url: string, hash: string, isPublic: boolean, refusal: Refusal): Promise<void> {
    return this.#edit(hash, (known = { isPublic, readAt: 0, held: {} }) => ({
      ...known, held: without(known.held, [url]), refused: { ...known.refused, [url]: refusal },
    }))
  }

  /** Downloading every file to find out that a server only takes images would be a waste. */
  #refusalOf(url: string, type: string): Refusal | undefined {
    const { uses } = this.#options
    const refusals = [...this.#entries].flatMap(([hash, { refused }]) => {
      const refusal = refused?.[url]
      const isRecent = refusal?.isForType && this.#seconds - refusal.at < CHECK_AFTER
      return isRecent && uses.has(hash) && typeOf(uses.get(hash)!.file) === type ? [refusal] : []
    })
    return refusals.length >= ENOUGH_REFUSALS ? refusals[0] : undefined
  }

  /** Tells whether the server accepted. */
  async #removeAs(signer: FileSigner, url: string, hash: string, isPublic: boolean): Promise<boolean> {
    try {
      await this.#server(url, isPublic, signer).remove(hash)
      return true
    } catch (error) {
      if (!(error instanceof FileServerError) || error.code !== 'refused') throw error
      return false
    }
  }

  /** Nobody used it for 30 days. */
  async #remove(url: string, hash: string): Promise<void> {
    const { isPublic } = this.#unused.get(hash)!
    let failure: FileServerError | undefined
    let isRemoved = false
    for (const signer of this.#options.signers())
      try {
        isRemoved = (await this.#removeAs(signer, url, hash, isPublic)) || isRemoved
      } catch (error) {
        // Some servers say that they failed when the file belongs to another key.
        if (!(error instanceof FileServerError) || error.code !== 'failed') throw error
        failure = error
      }
    if (failure && !(isRemoved && (isPublic || !(await this.#server(url, isPublic).has(hash))))) throw failure
    this.#reached(url)
    await this.#change([this.#fileKey(hash), this.#unusedKey(hash)], (current) => {
      const entry = current.get(this.#fileKey(hash)) as unknown as FileEntry | undefined
      const unused = current.get(this.#unusedKey(hash)) as unknown as UnusedEntry | undefined
      return new Map<string, Json>([
        ...(entry ? [[this.#fileKey(hash), { ...entry, held: without(entry.held, [url]) }] as const] : []),
        ...(unused ? [[this.#unusedKey(hash), { ...unused, done: [...(unused.done ?? []), url] }] as const] : []),
      ])
    })
    await this.#clean()
  }

  /** Forgets the files that are used again, and those that were deleted everywhere. */
  async #clean(): Promise<void> {
    const { uses } = this.#options
    const isStray = (hash: string) => !uses.has(hash) && !this.#unused.has(hash)
    const isOver = (hash: string) => {
      const unused = this.#unused.get(hash)
      if (!unused) return false
      // Another tab that already knows the next version of the document would write it again, and so on.
      if (uses.has(hash)) return this.#seconds - unused.since > FORGET_UNUSED
      return this.#isOld(unused) && [...this.#members.keys()].every((url) => unused.done?.includes(url))
    }
    const hashes = [...new Set([...this.#entries.keys(), ...this.#unused.keys()])].filter((hash) => isStray(hash) || isOver(hash))
    if (hashes.length === 0) return
    await this.#change(hashes.flatMap((hash) => [this.#fileKey(hash), this.#unusedKey(hash)]), (current) => {
      const changes = new Map<string, Json | undefined>()
      for (const hash of hashes)
        if (isOver(hash)) for (const name of uses.has(hash) ? [this.#unusedKey(hash)] : [this.#unusedKey(hash), this.#fileKey(hash), this.#blobKey(hash)]) changes.set(name, undefined)
        else if (isStray(hash) && current.has(this.#fileKey(hash))) changes.set(this.#unusedKey(hash), { since: this.#seconds, isPublic: this.#entries.get(hash)!.isPublic })
      return changes
    })
  }

  /** Another device can still use it: only one that knows what the others did can tell. */
  #isOld({ since }: UnusedEntry): boolean {
    return this.#seconds - since >= KEEP_UNUSED && this.#options.isSynced()
  }
}

/** What a server is told. */
const typeOf = (file: FileReference): string => (isPublicFile(file) ? file.type : 'application/octet-stream')

const without = <T>(record: { readonly [url: string]: T }, urls: readonly string[]): { [url: string]: T } =>
  Object.fromEntries(Object.entries(record).filter(([url]) => !urls.includes(url)))

function withoutSize({ size: _size, ...entry }: FileEntry): FileEntry {
  return entry
}
