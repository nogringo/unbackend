import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { FileServer, FileServerError, type Fetch } from '../src/blossom.js'
import type { EventTemplate } from '../src/nostr.js'

const URL_ = 'https://files.example.com'
const HASH = 'a'.repeat(64)
const NOW = 1_800_000_000

beforeEach(() => void vi.useFakeTimers({ now: NOW * 1000 }))
afterEach(() => void vi.useRealTimers())

interface Asked {
  readonly url: string
  readonly init: RequestInit
  readonly token: EventTemplate | undefined
}

/** A server that gives these answers, in order, then the last one again. */
function serverWith(...answers: (Response | (() => Promise<Response>))[]) {
  const asked: Asked[] = []
  const fetch: Fetch = (url, init) => {
    const authorization = new Headers(init.headers).get('authorization')
    asked.push({ url, init, token: authorization ? JSON.parse(atob(authorization.replace('Nostr ', ''))) : undefined })
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!
    return typeof answer === 'function' ? answer() : Promise.resolve(answer)
  }
  const sign = (template: EventTemplate) => ({ ...template, id: '', pubkey: '', sig: '' })
  return { asked, server: new FileServer(URL_, { fetch, sign, now: () => Date.now() }) }
}
const status = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers })
const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (error: FileServerError) => ({ code: error.code, message: error.message, retryAfter: error.retryAfter }))

describe('what is asked', () => {
  test('an upload, with a proof for this file and this server only', async () => {
    const { server, asked } = serverWith(new Response(JSON.stringify({ sha256: HASH })))
    await server.upload(HASH, new Uint8Array([1, 2]), 'image/png')
    const [{ url, init, token }] = asked as [Asked]
    expect([url, init.method, init.credentials, init.referrerPolicy]).toEqual([`${URL_}/upload`, 'PUT', 'omit', 'no-referrer'])
    expect(new Headers(init.headers).get('content-type')).toBe('image/png')
    expect(token).toMatchObject({ kind: 24242, created_at: NOW - 600 })
    expect(token!.tags).toEqual([['t', 'upload'], ['x', HASH], ['server', 'files.example.com'], ['expiration', String(NOW + 3600)]])
  })

  test('a deletion', async () => {
    const { server, asked } = serverWith(status(204))
    await server.remove(HASH)
    expect([asked[0]!.url, asked[0]!.init.method, asked[0]!.token!.tags[0]]).toEqual([`${URL_}/${HASH}`, 'DELETE', ['t', 'delete']])
  })

  test('nothing says who reads, unless the server wants to know: then always', async () => {
    const { server, asked } = serverWith(new Response(new Uint8Array([1])), status(401), new Response(new Uint8Array([1])), status(200))
    expect(await server.download(HASH, 1)).toEqual(new Uint8Array([1]))
    expect(await server.download(HASH, 1)).toEqual(new Uint8Array([1]))
    expect(await server.has(HASH)).toBe(true)
    expect(asked.map(({ token }) => token?.tags[0]![1])).toEqual([undefined, undefined, 'get', 'get'])
    expect(asked[0]!.init.cache).toBe('no-store')
  })
})

describe('what is answered', () => {
  test.each([
    [404, 'missing'], [410, 'missing'], [400, 'refused'], [402, 'refused'], [403, 'refused'], [413, 'refused'], [415, 'refused'], [429, 'limited'],
    [408, 'failed'], [500, 'failed'], [503, 'failed'],
  ])('%i means %s', async (code, meaning) => {
    expect(await failure(serverWith(status(code)).server.upload(HASH, new Uint8Array(), 'a/b'))).toMatchObject({ code: meaning })
  })

  test('the server says why, and when to come back', async () => {
    const answer = status(503, { 'x-reason': 'Under maintenance', 'retry-after': '30' })
    expect(await failure(serverWith(answer).server.remove(HASH))).toEqual({ code: 'limited', message: 'Under maintenance', retryAfter: 30_000 })
    // A date: only the page of another site can read it anyway.
    expect(await failure(serverWith(status(429, { 'retry-after': 'Fri, 01 Jan 2027 00:00:00 GMT' })).server.remove(HASH))).toMatchObject({ code: 'limited', retryAfter: undefined })
  })

  test('a file that is not there can be deleted, and has no need for a proper answer', async () => {
    await serverWith(status(404)).server.remove(HASH)
    expect(await serverWith(status(404)).server.has(HASH)).toBe(false)
    expect(await serverWith(status(500)).server.has(HASH)).toBe(false)
    expect(await failure(serverWith(status(429)).server.has(HASH))).toMatchObject({ code: 'limited' })
    const down = serverWith(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(await failure(down.server.has(HASH))).toMatchObject({ code: 'offline', message: 'the connection failed' })
  })

  test('a file of another size is refused, without waiting for its end', async () => {
    const endless = new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(1000)) })
    expect(await failure(serverWith(new Response(endless)).server.download(HASH, 2500))).toMatchObject({ code: 'refused' })
    expect(await failure(serverWith(new Response(new Uint8Array(3))).server.download(HASH, 4))).toMatchObject({ code: 'refused' })
  })

  test('a server that changes the files is refused', async () => {
    const { server } = serverWith(new Response(JSON.stringify({ sha256: 'b'.repeat(64) })))
    expect(await failure(server.upload(HASH, new Uint8Array(), 'image/png'))).toMatchObject({ code: 'refused' })
    await serverWith(new Response('ok')).server.upload(HASH, new Uint8Array(), 'image/png')
  })

  test('a server that stops answering is not waited for', async () => {
    const until = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    const silent: Fetch = (_, { signal }) => until(signal!)
    const half: Fetch = async (_, { signal }) => {
      const pull = async (controller: ReadableStreamDefaultController) => (controller.desiredSize! > 0 ? controller.enqueue(new Uint8Array(10)) : until(signal!))
      const stream = new ReadableStream({ start: (controller) => void signal!.addEventListener('abort', () => controller.error(signal!.reason)), pull })
      return new Response(stream)
    }
    for (const fetch of [silent, half]) {
      const server = new FileServer(URL_, { fetch, sign: (template) => ({ ...template, id: '', pubkey: '', sig: '' }), now: () => Date.now() })
      const result = failure(fetch === half ? server.download(HASH, 1_000_000) : server.has(HASH))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await result).toMatchObject({ code: fetch === half ? expect.any(String) : 'offline' })
      expect(vi.getTimerCount()).toBe(0)
    }
  })
})
