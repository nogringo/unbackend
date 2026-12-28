import { base64nopad } from '@scure/base'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { parseJson, isObject } from './json.js'
import type { EventTemplate, NostrEvent } from './nostr.js'

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * `offline`: no answer. `limited`: the server asks to wait. `failed`: it could not do it this time. `missing`: it answered that it
 * does not have the file. `refused`: asking again would not change anything.
 */
export type FileServerErrorCode = 'offline' | 'limited' | 'failed' | 'missing' | 'refused'

export class FileServerError extends Error {
  override name = 'FileServerError'
  constructor(
    readonly code: FileServerErrorCode,
    message: string,
    /** In milliseconds. */
    readonly retryAfter?: number,
  ) {
    super(message)
  }
}

export interface FileServerOptions {
  readonly fetch: Fetch
  /** With the data key, or the public file key: they must not be seen together. */
  readonly sign: (template: EventTemplate) => NostrEvent
  readonly now: () => number
  readonly signal?: AbortSignal | undefined
}

type Verb = 'get' | 'upload' | 'delete'

const AUTHORIZATION_KIND = 24242
/** In seconds. The clock of the device can be ahead, or late: some servers refuse dates in the future, others those older than 3 minutes. */
const VALID_SINCE = 60
const VALID_FOR = 60 * 60
/** For the start of an answer, and between two parts of a file. */
const TIMEOUT = 20_000
/** In bytes per millisecond. Nobody can tell how far an upload went, only that it takes too long. */
const SLOWEST_UPLOAD = 10

/** Exchanges blobs with one https:// provider (sections 9.3 to 9.5). */
export class FileServer {
  readonly #options: FileServerOptions
  /** Only gives files to those who prove who they are. */
  #isPrivate = false

  constructor(
    readonly url: string,
    options: FileServerOptions,
  ) {
    this.#options = options
  }

  /** Only `false` if the server is there: many do not answer properly for a blob that they lack. */
  async has(hash: string): Promise<boolean> {
    try {
      await this.#read('HEAD', hash)
      return true
    } catch (error) {
      if (error instanceof FileServerError && (error.code === 'offline' || error.code === 'limited')) throw error
      return false
    }
  }

  /** Fails if the server sends more than expected. */
  async download(hash: string, size: number): Promise<Uint8Array> {
    return this.#read('GET', hash, async (response, beat) => {
      const bytes = new Uint8Array(size)
      let length = 0
      const reader = response.body?.getReader()
      for (;;) {
        const part = await reader?.read()
        if (!part || part.done) break
        beat()
        if (length + part.value.length > size) throw new FileServerError('refused', 'the server sent something else')
        bytes.set(part.value, length)
        length += part.value.length
      }
      if (length < size) throw new FileServerError('refused', 'the server sent something else')
      return bytes
    })
  }

  async upload(hash: string, blob: Uint8Array, type: string): Promise<void> {
    const headers = { authorization: this.#authorize('upload', hash), 'content-type': type }
    const init = { method: 'PUT', headers, body: blob as Uint8Array<ArrayBuffer> }
    await this.#request('/upload', init, TIMEOUT + blob.length / SLOWEST_UPLOAD, async (response) => {
      const descriptor = parseJson(await response.text())
      if (isObject(descriptor) && typeof descriptor.sha256 === 'string' && descriptor.sha256 !== hash)
        throw new FileServerError('refused', 'the server changes the files')
    })
  }

  /** Resolves even if the server did not have it. */
  async remove(hash: string): Promise<void> {
    try {
      await this.#request(`/${hash}`, { method: 'DELETE', headers: { authorization: this.#authorize('delete', hash) } })
    } catch (error) {
      if (!(error instanceof FileServerError) || error.code !== 'missing') throw error
    }
  }

  async #read<T>(method: string, hash: string, use?: (response: Response, beat: () => void) => Promise<T>): Promise<T> {
    // A copy in the cache of the browser would stay after a sign-out.
    const init: RequestInit = { method, cache: 'no-store' }
    const read = () => this.#request(`/${hash}`, this.#isPrivate ? { ...init, headers: { authorization: this.#authorize('get', hash) } } : init, TIMEOUT, use)
    try {
      return await read()
    } catch (error) {
      if (this.#isPrivate || !(error instanceof FileServerError) || error.cause !== 401) throw error
      this.#isPrivate = true
      return read()
    }
  }

  async #request<T>(path: string, init: RequestInit, timeout = TIMEOUT, use?: (response: Response, beat: () => void) => Promise<T>): Promise<T> {
    const { fetch, signal } = this.#options
    const controller = new AbortController()
    const abort = () => controller.abort()
    let timer = setTimeout(abort, timeout)
    const beat = () => {
      clearTimeout(timer)
      timer = setTimeout(abort, timeout)
    }
    signal?.addEventListener('abort', abort)
    if (signal?.aborted) abort()
    try {
      const response = await fetch(this.url + path, { ...init, signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
      if (!response.ok) throw errorOf(response)
      return (await use?.(response, beat)) as T
    } catch (error) {
      if (error instanceof FileServerError) throw error
      // Browsers do not say why. It can also be a server that does not let web pages use it.
      throw new FileServerError('offline', controller.signal.aborted ? 'the server does not answer' : 'the connection failed')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      // An answer that nobody reads would hold the connection.
      abort()
    }
  }

  #authorize(verb: Verb, hash: string): string {
    const now = Math.floor(this.#options.now() / 1000)
    const tags = [['t', verb], ['x', hash], ['server', new URL(this.url).hostname], ['expiration', String(now + VALID_FOR)]]
    const sign = (content: string) => JSON.stringify(this.#options.sign({ kind: AUTHORIZATION_KIND, created_at: now - VALID_SINCE, tags, content }))
    return `Nostr ${encodeToken(sign)}`
  }
}

/**
 * BUD-11 asks for base64url without padding, but some servers only read standard base64. Both give the same text when the length
 * is a multiple of 3, since JSON in ASCII without `>`, `?` nor `~` never leads to the characters that differ.
 */
export function encodeToken(sign: (content: string) => string): string {
  const content = 'unbackend'
  const text = sign(content)
  return base64nopad.encode(utf8ToBytes(text.length % 3 === 0 ? text : sign(content + '.'.repeat(3 - (text.length % 3)))))
}

function errorOf({ status, headers }: Response): FileServerError {
  const message = headers.get('x-reason') || `the server answered ${status}`
  const canChange = status === 408 || status === 429 || status >= 500
  const seconds = Number(headers.get('retry-after') || NaN)
  const isLimited = status === 429 || (canChange && seconds >= 0)
  const code = isLimited ? 'limited' : canChange ? 'failed' : status === 404 || status === 410 ? 'missing' : 'refused'
  const error = new FileServerError(code, message, isLimited && seconds >= 0 ? seconds * 1000 : undefined)
  error.cause = status
  return error
}
