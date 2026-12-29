import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer, { type Browser, type BrowserContext, type ElementHandle, type Page } from 'puppeteer-core'
import { build, preview, type PreviewServer } from 'vite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { browsers, canRun } from './browsers.js'
import { freePort, nak, serve, stopServers } from './servers.js'
import { FakeFileServer } from './simulation/file-server.js'

const root = fileURLToPath(new URL('../examples/groceries', import.meta.url))
let outDir: string
let photo: string
let relayPort: number
let filePort: number

beforeAll(async () => {
  if (!canRun) return
  outDir = await mkdtemp(join(tmpdir(), 'unbackend-groceries-'))
  photo = join(outDir, 'photo.png')
  ;[relayPort, filePort] = [await freePort(), await freePort()]
  vi.stubEnv('VITE_PROVIDERS', `ws://localhost:${relayPort} http://localhost:${filePort}`)
  vi.stubEnv('NODE_ENV', 'production')
  await build({ root, logLevel: 'error', build: { outDir, emptyOutDir: true } })
  vi.unstubAllEnvs()
  await writeFile(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'))
})
afterAll(async () => {
  if (outDir) await rm(outDir, { recursive: true })
})

for (const { name, options, isAvailable } of browsers) describe.skipIf(!isAvailable)(`the example app, in ${name}`, () => {
  let browser: Browser
  let site: PreviewServer
  let address: string
  let contexts: BrowserContext[] = []
  const mistakes: string[] = []

  beforeAll(async () => {
    browser = await puppeteer.launch({ ...options, headless: true })
  })
  afterAll(() => browser.close())

  beforeEach(async () => {
    await serve(nak('nak', ['--negentropy']), relayPort)
    const port = await freePort()
    site = await preview({ root, logLevel: 'error', build: { outDir }, preview: { port, strictPort: true, host: 'localhost' } })
    address = `http://localhost:${port}/`
  })
  afterEach(async () => {
    await Promise.all(contexts.map((context) => context.close()))
    contexts = []
    await site.close().catch(() => {})
    await stopServers()
    const found = mistakes.splice(0)
    expect(found).toEqual([])
  })

  const openDevice = async (url = address): Promise<Page> => {
    const context = await browser.createBrowserContext()
    contexts.push(context)
    const page = await context.newPage()
    // Firefox also reports the relays that do not answer.
    page.on('pageerror', (error) => /establish a connection/.test(String(error)) || mistakes.push(String(error)))
    await page.goto(url)
    return page
  }
  const click = async (page: Page, xpath: string) => {
    // Browsers slow down the windows that are behind.
    await page.bringToFront()
    await page.locator(`::-p-xpath(${xpath})`).click()
  }
  const press = (page: Page, text: string) => click(page, `//button[normalize-space()="${text}"]`)
  const inRow = (item: string, part: 'check' | 'more') => `//li[.//span[text()="${item}"]]/button[contains(@class, "${part}")]`
  const add = async (page: Page, ...items: string[]) => {
    await page.waitForSelector('#add input', { visible: true })
    for (const item of items) {
      await page.type('#add input', item)
      await page.keyboard.press('Enter')
    }
  }
  const shows = (page: Page, expected: readonly string[]) =>
    vi.waitFor(async () => expect(await page.$$eval('#items .check', (all) => all.map((row) => row.getAttribute('aria-label')))).toEqual(expected), { timeout: 20_000, interval: 50 })
  const says = (page: Page, text: string) => page.waitForFunction((text) => document.body.innerText.includes(text), { timeout: 20_000 }, text)
  const readField = async (page: Page) => {
    const field = await page.waitForSelector('dialog input[readonly]', { timeout: 20_000 })
    return field!.evaluate((input) => (input as HTMLInputElement).value)
  }

  test('two people share a list, until one of them is removed', async () => {
    const files = new FakeFileServer(`http://localhost:${filePort}`, { checksSignatures: true })
    const listening = await files.listen(filePort)
    const paul = await openDevice()
    await add(paul, 'Milk', 'Bread', 'Eggs')
    await shows(paul, ['Milk', 'Bread', 'Eggs'])
    await paul.click('#people')
    await paul.locator('dialog input[name=own]').fill('Paul')
    await paul.locator('dialog input[name=guest]').fill('Alice')
    await press(paul, 'Create a link')
    const first = await readField(paul)
    await paul.click('dialog .close')
    await paul.click('#people')
    await says(paul, 'Has not opened the link yet.')
    await press(paul, 'Show the link')
    const link = await readField(paul)
    expect(link).toBe(first)

    const alice = await openDevice(link)
    await shows(alice, ['Milk', 'Bread', 'Eggs'])
    await paul.waitForFunction(() => !document.body.innerText.includes('Has not opened the link yet.'), { timeout: 20_000 })
    await paul.click('dialog .close')
    await alice.click('#people')
    await says(alice, 'Only Paul can invite someone.')
    await alice.click('dialog .close')
    expect(alice.url()).not.toContain('invite')
    await click(alice, inRow('Bread', 'check'))
    await shows(paul, ['Milk', 'Bread, taken by Alice', 'Eggs'])
    await click(paul, inRow('Milk', 'check'))
    await shows(alice, ['Milk, taken by Paul', 'Bread, taken by Alice', 'Eggs'])

    await click(paul, inRow('Eggs', 'more'))
    const picker = await paul.waitForSelector('dialog input[type=file]')
    await (picker as ElementHandle<HTMLInputElement>).uploadFile(photo)
    await alice.waitForSelector('#items img[src^="blob:"]', { timeout: 20_000 })

    await paul.click('#people')
    await press(paul, 'Remove')
    await press(paul, 'Remove Alice?')
    await says(alice, 'You are not in this list any more.')
    await paul.click('dialog .close')
    await press(paul, 'Clear the 2 in the trolley')
    await add(paul, 'A present for Alice')
    await shows(paul, ['Eggs', 'A present for Alice'])
    await shows(alice, ['Milk, taken by Paul', 'Bread, taken by Alice', 'Eggs'])
    listening.close()
  })

  test('opens without a network, and sends what was added once it is back', async () => {
    const page = await openDevice()
    await add(page, 'Milk')
    await page.click('#title')
    await press(page, 'Backup and other devices')
    await says(page, 'Everything is sent.')
    await page.click('dialog .close')
    // The device writes down a little later that it was sent.
    await new Promise((resolve) => setTimeout(resolve, 500))
    await page.waitForFunction(() => caches.match('./').then((page) => page !== undefined), { timeout: 20_000 })
    await site.close()
    await stopServers()
    await page.reload()
    await shows(page, ['Milk'])
    await add(page, 'Bread')
    await says(page, 'Offline. 1 change will be sent later.')
    await shows(page, ['Milk', 'Bread'])
    await serve(nak('nak', ['--negentropy']), relayPort)
    await page.waitForFunction(() => document.getElementById('status')!.textContent === '', { timeout: 40_000 })
  })

  test('a code opens the lists on another device, and everything can be deleted from there', async () => {
    const phone = await openDevice()
    await add(phone, 'Milk')
    await phone.click('#title')
    await press(phone, 'Backup and other devices')
    await press(phone, 'Show my code')
    const code = await readField(phone)
    await phone.click('dialog .close')

    const laptop = await openDevice()
    await press(laptop, 'You have a list on another device?')
    await laptop.locator('dialog input[placeholder^=unbackendkey]').fill(code)
    await press(laptop, 'Open')
    await shows(laptop, ['Milk'])
    await laptop.click('#title')
    await press(laptop, 'Backup and other devices')
    await press(laptop, 'Delete everything')
    await press(laptop, 'Delete your lists, on all your devices?')
    for (const page of [laptop, phone]) await says(page, 'Write the first thing you need.')
  })
})
