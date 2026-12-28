import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import puppeteer, { type Browser, type BrowserContext, type Page } from 'puppeteer-core'
import { build, type Rolldown } from 'vite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import type * as Unbackend from './browser-entry.js'
import { browsers, canRun } from './browsers.js'
import { freePort, nak, serve, stopServers } from './servers.js'
import { createSigner } from './signer.js'
import { FakeFileServer } from './simulation/file-server.js'

declare global {
  var unbackend: typeof Unbackend
  var db: Unbackend.Database
  var shown: unknown
  var closeReason: string | undefined
  var nostr: Unbackend.Signer
  var askSigner: (method: string, ...parameters: unknown[]) => Promise<never>
}

let origin: string
const server = createServer()

beforeAll(async () => {
  if (!canRun) return
  const entry = fileURLToPath(new URL('./browser-entry.ts', import.meta.url))
  const result = await build({ configFile: false, logLevel: 'error', build: { write: false, lib: { entry, formats: ['es'], fileName: 'unbackend' } } })
  const [{ output }] = result as [Rolldown.RolldownOutput]
  server.on('request', ({ url }, response) => {
    if (url === '/unbackend.js') return response.setHeader('content-type', 'text/javascript').end(output[0].code)
    response.setHeader('content-type', 'text/html').end('<!doctype html><script type="module">window.unbackend = await import("/unbackend.js")</script>')
  })
  server.listen(0, 'localhost')
  await once(server, 'listening')
  origin = `http://localhost:${(server.address() as AddressInfo).port}`
})
afterAll(() => void server.close())

for (const { name, options, isAvailable } of browsers) describe.skipIf(!isAvailable)(`in ${name}`, () => {
  let browser: Browser
  let device: BrowserContext
  let relay: string

  beforeAll(async () => {
    browser = await puppeteer.launch({ ...options, headless: true })
  })
  afterAll(() => browser.close())

  beforeEach(async () => {
    const port = await freePort()
    await serve(nak('nak', ['--negentropy']), port)
    relay = `ws://localhost:${port}`
    device = await browser.createBrowserContext()
  })
  afterEach(async () => {
    await device.close()
    await stopServers()
  })

  const openApp = async (page: Page, providers = [relay]) => {
    await page.goto(origin)
    await page.waitForFunction(() => globalThis.unbackend !== undefined)
    await page.evaluate(async (providers) => {
      globalThis.db = await unbackend.open({ app: 'test', providers, onclose: (reason) => (globalThis.closeReason = reason) })
      db.collection('notes').watch((all) => (globalThis.shown = all.map(({ data }) => data)))
    }, providers)
    return page
  }
  const openTab = async (context = device, providers = [relay]) => openApp(await context.newPage(), providers)
  const shows = (page: Page, expected: unknown) =>
    vi.waitFor(async () => expect(await page.evaluate(() => globalThis.shown)).toEqual(expected), { timeout: 20_000, interval: 50 })

  test('an edit survives the tab, shows in the others, and needs no network', async () => {
    const [first, second] = [await openTab(device, []), await openTab(device, [])]
    await first.evaluate(() => db.collection('notes').doc('a').set({ title: 'one' }))
    await first.close()
    await shows(second, [{ title: 'one' }])
    await second.evaluate(() => db.collection('notes').doc('a').update({ body: 'two' }))
    const code = await second.evaluate(() => db.account.recoveryCode())
    await openApp(second, [])
    await shows(second, [{ title: 'one', body: 'two' }])
    expect(await second.evaluate(() => db.account.recoveryCode())).toBe(code)
  })

  test('two devices share an account through a relay', async () => {
    const phone = await openTab()
    await phone.evaluate(() => db.collection('notes').doc('a').set({ title: 'one' }))
    const code = await phone.evaluate(() => db.account.recoveryCode())
    const other = await browser.createBrowserContext()
    const laptop = await openTab(other)
    await laptop.evaluate((code) => db.account.restore(code), code)
    await shows(laptop, [{ title: 'one' }])
    await laptop.evaluate(() => db.collection('notes').doc('a').update({ body: 'two' }))
    await shows(phone, [{ title: 'one', body: 'two' }])
    await other.close()
  })

  test('signing out leaves nothing, in any tab', async () => {
    const [first, second] = [await openTab(), await openTab()]
    await first.evaluate(() => db.collection('notes').add({ title: 'one' }))
    await vi.waitFor(async () => expect(await first.evaluate(() => db.status.get().pending)).toBe(0), { timeout: 20_000 })
    await first.evaluate(() => db.account.signOut())
    await vi.waitFor(async () => expect(await second.evaluate(() => globalThis.closeReason)).toBe('signed-out'))
    expect(await second.evaluate(async () => (await new unbackend.IndexedDbStorage('unbackend/test').read()).size)).toBe(0)
  })

  test('an identity brings the data to another device, and erases it everywhere', async () => {
    const signer = createSigner()
    const { getPublicKey, signEvent } = signer
    const methods = { getPublicKey, signEvent, ...signer.nip44! }
    /** What a browser extension does. */
    const install = async (page: Page) => {
      await page.exposeFunction('askSigner', (method: keyof typeof methods, ...parameters: never[]) => {
        const answer: (...parameters: never[]) => unknown = methods[method]
        return answer(...parameters)
      })
      await page.evaluate(() => {
        globalThis.nostr = {
          getPublicKey: () => askSigner('getPublicKey'),
          signEvent: (event) => askSigner('signEvent', event),
          nip44: { encrypt: (...parameters) => askSigner('encrypt', ...parameters), decrypt: (...parameters) => askSigner('decrypt', ...parameters) },
        }
      })
    }
    const other = await browser.createBrowserContext()
    const [phone, tab, laptop] = [await openTab(), await openTab(), await openTab(other)]
    for (const page of [phone, laptop]) await install(page)
    await phone.evaluate(() => db.collection('notes').doc('a').set({ title: 'one' }))
    await phone.evaluate(() => db.account.connect(nostr))
    await laptop.evaluate(() => db.account.connect(nostr))
    await shows(laptop, [{ title: 'one' }])
    await vi.waitFor(async () => expect(await tab.evaluate(() => db.account.identity())).toBe(signer.pubkey))

    expect(await phone.evaluate(() => db.account.erase())).toEqual({ erased: [relay], waiting: [] })
    for (const page of [tab, laptop])
      await vi.waitFor(async () => expect(await page.evaluate(() => globalThis.closeReason)).toBe('erased'), { timeout: 20_000 })
    const later = await openTab(other)
    await install(later)
    await later.evaluate(() => db.account.connect(nostr))
    expect(await later.evaluate(() => db.collection('notes').all())).toEqual([])
    await other.close()
  })

  test('files go from one device to another, once, and leave with the account', async () => {
    const port = await freePort()
    // nak only lets web pages upload since a recent version.
    const files = new FakeFileServer(`http://localhost:${port}`, { checksSignatures: true })
    const listening = await files.listen(port)
    const other = await browser.createBrowserContext()
    try {
      const providers = [relay, files.url]
      const [first, second, laptop] = [await openTab(device, providers), await openTab(device, providers), await openTab(other, providers)]
      const code = await first.evaluate(() => db.account.recoveryCode())
      await laptop.evaluate((code) => db.account.restore(code), code)
      await first.evaluate(async () => {
        const photo = await db.files.add(new File([new Uint8Array(3_000_000).fill(7)], 'cat.jpg', { type: 'image/jpeg' }))
        const cover = await db.files.add(new Blob(['hello'], { type: 'text/plain' }), { public: true })
        await db.collection('notes').doc('a').set({ photo, cover })
      })
      const read = () =>
        db.collection<Record<'photo' | 'cover', Unbackend.FileValue>>('notes').doc('a').get().then(async (note) => {
          if (!note) return undefined
          const photo = await db.files.get(note.data.photo)
          const cover = await fetch(db.files.url(note.data.cover))
          return [photo.type, photo.size, new Uint8Array(await photo.arrayBuffer()).every((byte) => byte === 7), await cover.text()]
        })
      const expected = ['image/jpeg', 3_000_000, true, 'hello']
      await vi.waitFor(async () => expect(await first.evaluate(() => db.status.get().pending)).toBe(0), { timeout: 20_000 })
      for (const page of [second, laptop]) await vi.waitFor(async () => expect(await page.evaluate(read)).toEqual(expected), { timeout: 20_000 })
      expect(files.requests.filter((request) => request.startsWith('PUT'))).toHaveLength(2)

      const count = files.requests.length
      await openApp(second, providers)
      const isOnDevice = async () => (await db.files.get((await db.collection<{ photo: Unbackend.FileValue }>('notes').doc('a').get())!.data.photo)).size
      expect(await second.evaluate(isOnDevice)).toBe(3_000_000)
      expect(files.requests).toHaveLength(count)

      expect((await laptop.evaluate(() => db.account.erase())).waiting).toEqual([])
      expect(files.files.size).toBe(0)
      await vi.waitFor(async () => expect(await first.evaluate(() => globalThis.closeReason)).toBe('erased'), { timeout: 20_000 })
      const left = () =>
        new Promise((resolve) => {
          const request = indexedDB.open('unbackend/test')
          request.onsuccess = () => {
            const blobs = request.result.transaction('blobs').objectStore('blobs').count()
            blobs.onsuccess = () => resolve(blobs.result)
          }
        })
      expect(await first.evaluate(left)).toBe(0)
    } finally {
      await other.close()
      listening.closeAllConnections()
      listening.close()
    }
  })

  test('people share a space, in all their tabs, and anyone reads a public one', async () => {
    const [other, stranger] = [await browser.createBrowserContext(), await browser.createBrowserContext()]
    const [first, second, alice, visitor] = [await openTab(), await openTab(), await openTab(other), await openTab(stranger)]
    const invite = await first.evaluate(async () => {
      const space = await db.spaces.create({ name: 'Family' })
      await space.collection('groceries').doc('a').set({ text: 'Milk' })
      return space.invite({ name: 'Alice', role: 'editor' })
    })
    await alice.evaluate(async (invite) => {
      const space = await db.spaces.join(invite)
      space.collection('groceries').watch((all) => (globalThis.shown = [space.name, space.role, all.map(({ data }) => data.text)]))
      await space.collection('groceries').doc('b').set({ text: 'Bread' })
    }, invite)
    await shows(alice, ['Family', 'editor', ['Milk', 'Bread']])
    const read = async () => {
      const [space] = await db.spaces.all()
      return space && [space.name, space.role, (await space.collection('groceries').all()).map(({ data }) => data.text)]
    }
    for (const page of [first, second])
      await vi.waitFor(async () => expect(await page.evaluate(read)).toEqual(['Family', 'owner', ['Milk', 'Bread']]), { timeout: 20_000 })
    await alice.evaluate(() => db.close())
    await openApp(alice, [])
    expect(await alice.evaluate(read)).toEqual(['Family', 'editor', ['Milk', 'Bread']])

    const address = await second.evaluate(async () => {
      const blog = await db.spaces.create({ name: 'Blog', public: true })
      await blog.collection('posts').doc('hello').set({ title: 'Hello' })
      return blog.address!
    })
    const title = async (address: string) => (await (await db.spaces.open(address)).collection('posts').doc('hello').get())?.data.title
    await vi.waitFor(async () => expect(await visitor.evaluate(title, address)).toBe('Hello'), { timeout: 20_000 })

    await vi.waitFor(async () => expect(await second.evaluate(() => db.status.get().pending)).toBe(0), { timeout: 20_000 })
    expect(await second.evaluate(async () => (await db.spaces.all()).length)).toBe(2)
    const reports = await second.evaluate(async () => Promise.all((await db.spaces.all()).map((space) => space.erase())))
    expect(reports).toEqual([{ erased: [relay], waiting: [] }, { erased: [relay], waiting: [] }])
    const left = async () => [...(await new unbackend.IndexedDbStorage('unbackend/test').read()).keys()].filter((name) => name.startsWith('space:'))
    await vi.waitFor(async () => expect(await first.evaluate(left)).toEqual([]), { timeout: 20_000 })
    expect(await first.evaluate(async () => (await db.spaces.all()).length)).toBe(0)
    await Promise.all([other.close(), stranger.close()])
  })

  test('thousands of documents are stored, and opened again', async () => {
    const page = await openTab(device, [])
    const written = await page.evaluate(async () => {
      const start = performance.now()
      await Promise.all(Array.from({ length: 3000 }, (_, i) => db.collection('notes').doc(`n${i}`).set({ title: `Note ${i}`, body: 'x'.repeat(500) })))
      return performance.now() - start
    })
    await openApp(page, [])
    const read = await page.evaluate(async () => {
      await db.close()
      const start = performance.now()
      globalThis.db = await unbackend.open({ app: 'test', providers: [] })
      return { duration: performance.now() - start, count: (await db.collection('notes').all()).length }
    })
    expect(read.count).toBe(3000)
    if (process.env.TIMES) console.log(`3000 documents: written in ${Math.round(written)} ms, opened in ${Math.round(read.duration)} ms`)
  })
})
