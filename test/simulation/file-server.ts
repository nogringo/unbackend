import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { verifyEvent } from 'nostr-tools/pure'
import type { Fetch } from '../../src/blossom.js'
import type { NostrEvent } from '../../src/nostr.js'
import type { NetworkAccess } from './network.js'
import type { Random } from './world.js'

export interface FileServerRules {
  /** Only gives files to those who prove who they are. */
  readonly isPrivate?: boolean
  readonly maxSize?: number
  /** Such as `image/`. */
  readonly accepts?: string
  /** As nak does when it is asked about a file that it lacks. */
  readonly failsOnHead?: boolean
  /** Chance to change what it gives. */
  readonly corrupts?: number
  /** Chance to store a file without being able to say it. */
  readonly losesAnswers?: number
  /** Says that it deleted, and does not. */
  readonly keepsDeleted?: boolean
  /** As nak does: an owner that deletes a file, or even a stranger, deletes it for everybody. */
  readonly deletesForAll?: boolean
  /** As route96 does when someone deletes a file that they did not upload. */
  readonly failsForStrangers?: boolean
  /** Requests per second. */
  readonly maxRate?: number
  readonly saysRetryAfter?: boolean
  /** In seconds. The reference server deletes what nobody read for a while. */
  readonly keepsUnread?: number
  readonly checksSignatures?: boolean
}

interface Reply {
  readonly status: number
  readonly body?: Uint8Array
  readonly headers?: Record<string, string>
}

interface Stored {
  readonly blob: Uint8Array
  readonly type: string
  readonly owners: Set<string>
  readAt: number
}

/** A Blossom server that behaves like https://github.com/hzrd149/blossom-server, or worse. */
export class FakeFileServer {
  isUp = true
  readonly files = new Map<string, Stored>()
  /** Hashes that it does not want. */
  readonly blocked = new Set<string>()
  /** What was asked: method and hash. */
  readonly requests: string[] = []
  #askedAt: number[] = []

  constructor(
    readonly url: string,
    public rules: FileServerRules = {},
    private readonly random: () => number = Math.random,
  ) {}

  handle(method: string, path: string, headers: Headers, body = new Uint8Array()): Reply {
    const { rules } = this
    const now = Date.now()
    this.#askedAt = this.#askedAt.filter((time) => time > now - 1000)
    if (this.#askedAt.push(now) > (rules.maxRate ?? Infinity)) return { status: 429, headers: rules.saysRetryAfter ? { 'retry-after': '2' } : {} }
    for (const [hash, { readAt }] of this.files) if (now - readAt > (rules.keepsUnread ?? Infinity) * 1000) this.files.delete(hash)
    if (method === 'PUT') return this.#upload(headers, body)
    const hash = path.slice(1)
    this.requests.push(`${method} ${hash}`)
    const stored = this.files.get(hash)
    if (method === 'DELETE') {
      if (!stored) return { status: 404 }
      const author = this.#author(headers, 'delete', hash)
      if (typeof author !== 'string') return author
      if (rules.deletesForAll) stored.owners.clear()
      else if (!stored.owners.has(author)) return refuse(rules.failsForStrangers ? 503 : 403, 'You are not an owner of this blob')
      if (rules.keepsDeleted) return { status: 200 }
      stored.owners.delete(author)
      if (stored.owners.size === 0) this.files.delete(hash)
      return { status: 204 }
    }
    if (rules.isPrivate && typeof this.#author(headers, 'get', hash) !== 'string') return refuse(401, 'Who are you?')
    if (!stored) return { status: method === 'HEAD' && rules.failsOnHead ? 500 : 404 }
    stored.readAt = now
    if (method === 'HEAD') return { status: 200 }
    const isChanged = this.random() < (rules.corrupts ?? 0)
    return { status: 200, headers: { 'content-type': stored.type }, body: isChanged ? stored.blob.map((byte) => byte ^ 1) : stored.blob }
  }

  #upload(headers: Headers, body: Uint8Array): Reply {
    const { maxSize = Infinity, accepts = '' } = this.rules
    const hash = createHash('sha256').update(body).digest('hex')
    this.requests.push(`PUT ${hash}`)
    const author = this.#author(headers, 'upload', hash)
    if (typeof author !== 'string') return author
    const type = headers.get('content-type') ?? 'application/octet-stream'
    if (this.blocked.has(hash)) return refuse(403, 'Not this one')
    if (body.length > maxSize) return refuse(413, 'File too large')
    if (!type.startsWith(accepts)) return refuse(415, `Server does not accept ${type} blobs`)
    const known = this.files.get(hash)
    if (known) known.owners.add(author)
    else this.files.set(hash, { blob: body.slice(), type, owners: new Set([author]), readAt: Date.now() })
    const descriptor = { url: `${this.url}/${hash}`, sha256: hash, size: body.length, type }
    return { status: known ? 200 : 201, body: new TextEncoder().encode(JSON.stringify(descriptor)) }
  }

  /** Who signed, or why the request is refused (BUD-11). */
  #author(headers: Headers, verb: string, hash: string): string | Reply {
    const token = headers.get('authorization')
    if (!token) return refuse(401, 'Missing Authorization')
    const event = JSON.parse(Buffer.from(token.replace('Nostr ', ''), 'base64url').toString()) as NostrEvent
    const values = (name: string) => event.tags.filter((tag) => tag[0] === name).map(([, value]) => value)
    const now = Date.now() / 1000
    if (event.kind !== 24242 || event.created_at > now + 60) return refuse(400, 'Invalid event')
    // As route96 does.
    if (event.created_at <= now - 180) return refuse(400, 'Created timestamp is out of range')
    if (!(Number(values('expiration')[0]) > now)) return refuse(401, 'Auth token expired')
    if (values('t')[0] !== verb || !values('x').includes(hash)) return refuse(403, 'Not for this')
    if (!values('server').includes(new URL(this.url).hostname)) return refuse(401, 'Auth token not valid for this server')
    if (this.rules.checksSignatures && !verifyEvent(event)) return refuse(400, 'Auth event signature invalid')
    return event.pubkey
  }

  /** For real browsers. */
  async listen(port: number): Promise<Server> {
    const server = createServer((request, response) => {
      const parts: Buffer[] = []
      request.on('data', (part: Buffer) => parts.push(part))
      request.on('end', () => {
        const methods = 'GET, HEAD, PUT, DELETE, OPTIONS'
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Authorization, *', 'access-control-allow-methods': methods }
        if (request.method === 'OPTIONS') return response.writeHead(204, cors).end()
        const { status, headers, body } = this.handle(request.method!, request.url!, new Headers(request.headers as Record<string, string>), Buffer.concat(parts))
        response.writeHead(status, { ...cors, ...headers }).end(body)
      })
    })
    await new Promise<void>((resolve) => server.listen(port, 'localhost', resolve))
    return server
  }
}

const refuse = (status: number, reason: string): Reply => ({ status, headers: { 'x-reason': reason } })

/** Answers late, or never. */
export function fetchFrom(servers: ReadonlyMap<string, FakeFileServer>, network: NetworkAccess, random: Random, maxLatency = 300): Fetch {
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, random.int(maxLatency)))
  return (url, { method = 'GET', headers, body, signal }) =>
    new Promise<Response>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      const { origin, pathname } = new URL(url)
      const server = servers.get(origin)
      const isReachable = () => network.isOnline && server?.isUp
      const ask = async () => {
        await wait()
        if (!isReachable()) throw new TypeError('fetch failed')
        const reply = server!.handle(method, pathname, new Headers(headers), body as Uint8Array<ArrayBuffer>)
        await wait()
        if (!isReachable() || (method === 'PUT' && random.chance(server!.rules.losesAnswers ?? 0))) throw new TypeError('fetch failed')
        return responseOf(reply)
      }
      ask().then(resolve, reject)
    })
}

/** The real one reads its body with timers of its own. */
function responseOf({ status, headers, body = new Uint8Array() }: Reply): Response {
  const parts = [body.slice(0, body.length >> 1), body.slice(body.length >> 1)].filter(({ length }) => length > 0)
  const reader = { read: async () => ({ done: parts.length === 0, value: parts.shift() }) }
  return {
    status, ok: status >= 200 && status < 300, headers: new Headers(headers), body: { getReader: () => reader }, text: async () => new TextDecoder().decode(body),
  } as unknown as Response
}
