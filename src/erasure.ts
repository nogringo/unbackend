import { hexToBytes } from '@noble/hashes/utils.js'
import { FileServer, FileServerError, type FileServerErrorCode, type Fetch } from './blossom.js'
import type { Codec } from './codec.js'
import type { PlainEvent } from './identity.js'
import { derivePublicFileKey } from './keys.js'
import { authenticationTo, DATA_KIND, DELETION_KIND, tagValue, VANISH_KIND, type EventTemplate, type NostrEvent } from './nostr.js'
import { RelayConnection, RelayError, type Answer, type WebSocketConstructor } from './relay.js'

/** What has to disappear from the providers, kept on the device until it did (section 13). */
export type Erasure = {
  /** That of the documents. */
  readonly kind?: number
  /** Secret keys, in hex. */
  readonly keys: readonly string[]
  readonly relays: readonly string[]
  /** File servers, and the hashes of what they may hold. */
  readonly servers?: readonly string[]
  readonly files?: readonly string[]
  readonly publicFiles?: readonly string[]
  /** Secret keys that this device used before. Another one may still use them. */
  readonly formerKeys?: readonly string[]
  /** Takes the keys away from the identity. */
  readonly deletion?: PlainEvent
  /** When the user asked for it, in seconds. */
  readonly since: number
}

export interface ErasureReport {
  /** Providers that have nothing left. File servers are only asked if there were files. */
  readonly erased: readonly string[]
  /** Those that could not be reached, or that refused. They are asked again each time the app is open, for 30 days. */
  readonly waiting: readonly { readonly url: string; readonly reason: string }[]
}

export interface EraseOptions {
  readonly createCodec: (secretKey: Uint8Array) => Codec
  readonly webSocket: WebSocketConstructor
  readonly fetch: Fetch
  readonly now: () => number
  /** Stops everything. */
  readonly signal?: AbortSignal | undefined
}

const DOCUMENTS_PER_EVENT = 100
const FILES_AT_ONCE = 4
const MAX_RETRIES = 5
const RETRY_DELAY = 2_000

/** Resolves once this relay has nothing left. */
export async function eraseFrom(url: string, { kind = DATA_KIND, keys, formerKeys = [], deletion, since }: Erasure, options: EraseOptions): Promise<void> {
  let failure: unknown
  for (const [i, key] of [...keys, ...formerKeys].entries()) {
    const connection = await RelayConnection.open(url, options.webSocket)
    const close = () => connection.close()
    options.signal?.addEventListener('abort', close)
    if (options.signal?.aborted) close()
    try {
      const vanishedAt = i < keys.length ? since : undefined
      await eraseKey(connection, url, options.createCodec(hexToBytes(key)), kind, vanishedAt, options.now)
      // The documents of the other keys have to go, even if this does not.
      if (i === 0 && deletion) await eraseKeyEvent(connection, deletion).catch((error) => (failure = error))
    } finally {
      options.signal?.removeEventListener('abort', close)
      close()
    }
  }
  if (failure !== undefined) throw failure
}

/** Resolves once this file server has nothing left, except public files that someone else uploaded too. */
export async function eraseFilesFrom(url: string, { keys, formerKeys = [], files = [], publicFiles = [] }: Erasure, options: EraseOptions): Promise<void> {
  const { createCodec, fetch, now, signal } = options
  const secretKeys = [...keys, ...formerKeys].map(hexToBytes)
  const [own, open] = [secretKeys, secretKeys.map(derivePublicFileKey)].map((signers) =>
    signers.map(createCodec).map(({ sign }) => new FileServer(url, { fetch, now, signal, sign: sign! })),
  )
  const todo = [...files.map((hash) => ({ hash, servers: own!, isPublic: false })), ...publicFiles.map((hash) => ({ hash, servers: open!, isPublic: true }))]
  const erase = async ({ hash, servers, isPublic }: (typeof todo)[number]) => {
    let refusal: FileServerError | undefined
    let failure: FileServerError | undefined
    let isRemoved = false
    for (const server of servers) {
      try {
        await patiently('limited', () => server.remove(hash))
        isRemoved = true
      } catch (error) {
        if (!(error instanceof FileServerError) || (error.code !== 'refused' && error.code !== 'failed')) throw error
        // Some servers say that they failed when the file belongs to another key.
        if (error.code === 'failed') failure = error
        else refusal = error
        if (failure || server !== servers.at(-1)) continue
      }
      if (!(await patiently('limited', () => server.has(hash)))) return
    }
    if (!(isPublic && isRemoved)) throw failure ?? refusal ?? new FileServerError('refused', 'the server keeps the files')
  }
  const work = async () => {
    for (let next = todo.shift(); next; next = todo.shift()) {
      const file = next
      await patiently('failed', () => erase(file))
    }
  }
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, work))
}

async function patiently<T>(code: FileServerErrorCode, ask: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++)
    try {
      return await ask()
    } catch (error) {
      if (!(error instanceof FileServerError) || error.code !== code || i === MAX_RETRIES) throw error
      await new Promise((resolve) => setTimeout(resolve, error.retryAfter ?? RETRY_DELAY * 2 ** i))
    }
}

/** Which of these keys had their data erased, as far as these relays can tell. */
export async function findErasedKeys(keys: readonly string[], urls: readonly string[], options: EraseOptions): Promise<string[]> {
  const isErased = async (key: string, url: string) => {
    const codec = options.createCodec(hexToBytes(key))
    const connection = await RelayConnection.open(url, options.webSocket)
    connection.prove = (challenge) => codec.sign!(authenticationTo(url, challenge, options.now()))
    try {
      const requests = await connection.readAsAuthor(() => connection.request({ kinds: [VANISH_KIND], authors: [codec.author!] }))
      return requests.some((event) => codec.open(event).status === 'erased')
    } finally {
      connection.close()
    }
  }
  const answers = await Promise.all(keys.map((key) => Promise.all(urls.map((url) => isErased(key, url).catch(() => false)))))
  return keys.filter((_, i) => answers[i]!.includes(true))
}

/** Without `vanishedAt`, the devices that use this key are not told to forget everything. */
async function eraseKey(connection: RelayConnection, url: string, codec: Codec, kind: number, vanishedAt: number | undefined, now: () => number): Promise<void> {
  const sign = (template: EventTemplate) => codec.sign!(template)
  connection.prove = (challenge) => sign(authenticationTo(url, challenge, now()))
  const read = () =>
    connection.readAsAuthor(async () => {
      const events: NostrEvent[] = []
      await connection.readAll({ kinds: [kind], authors: [codec.author!] }, (event) => events.push(event))
      return events
    })

  if (vanishedAt !== undefined)
    try {
      // The date tells the devices that got the key later that this is not about their data.
      await publish(connection, sign({ kind: VANISH_KIND, created_at: vanishedAt, tags: [['relay', url]], content: '' }))
    } catch (error) {
      if (!connection.isOpen) throw error
    }
  // Relays that do not know NIP-62 accept the request, and keep everything. The others keep what is dated later.
  const documents = await read()
  if (documents.length === 0) return
  const created_at = documents.reduce((latest, event) => Math.max(latest, event.created_at), Math.floor(now() / 1000))
  for (let i = 0; i < documents.length; i += DOCUMENTS_PER_EVENT) {
    const part = documents.slice(i, i + DOCUMENTS_PER_EVENT)
    const tags = part.flatMap((event) => [['e', event.id], ['a', `${event.kind}:${event.pubkey}:${tagValue(event, 'd')}`]])
    await publish(connection, sign({ kind: DELETION_KIND, created_at, tags: [...tags, ['k', String(kind)]], content: '' }))
  }
  if ((await read()).length > 0) throw new RelayError('error', 'the server keeps the documents')
}

async function eraseKeyEvent(connection: RelayConnection, deletion: PlainEvent): Promise<void> {
  await publish(connection, deletion)
  const identifier = tagValue(deletion, 'a')!.slice(`${DATA_KIND}:${deletion.pubkey}:`.length)
  let events: NostrEvent[]
  try {
    events = await connection.readAsAuthor(() => connection.request({ kinds: [DATA_KIND], authors: [deletion.pubkey], '#d': [identifier] }))
  } catch (error) {
    // Some relays only show it to the identity: nothing more can be known without the signer.
    if (connection.isOpen && error instanceof RelayError && (error.code === 'auth-required' || error.code === 'restricted')) return
    throw error
  }
  // A later one is not about the keys that are erased.
  if (events.some(({ created_at }) => created_at <= deletion.created_at)) throw new RelayError('error', 'the server keeps the keys of the identity')
}

async function publish(connection: RelayConnection, event: NostrEvent): Promise<void> {
  let answer!: Answer
  for (let i = 0; i < MAX_RETRIES; i++) {
    answer = await connection.publish(event)
    if (answer.isAccepted || answer.code === 'duplicate') return
    if (answer.code === 'rate-limited') await new Promise((resolve) => setTimeout(resolve, answer.retryAfter ?? RETRY_DELAY * 2 ** i))
    else if (answer.code !== 'auth-required' || !(await connection.authenticate())) break
  }
  throw new RelayError(answer.code, answer.message)
}
