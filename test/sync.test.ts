import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { dataCodec } from '../src/codec.js'
import { Replica } from '../src/replica.js'
import { Clock } from '../src/stamp.js'
import { Sync, type SyncStatus } from '../src/sync.js'
import { normalizeRelayUrl } from '../src/url.js'
import { VANISH_KIND, type NostrEvent } from '../src/nostr.js'
import { FakeRelay, FakeSocket, type NetworkAccess, type RelayRules } from './simulation/network.js'
import { Random } from './simulation/world.js'

const NOW = 1_800_000_000_000
const URL_A = 'wss://a.example.com'
const URL_B = 'wss://b.example.com'
const secretKey = generateSecretKey()

beforeEach(() => void vi.useFakeTimers({ now: NOW }))
afterEach(() => void vi.useRealTimers())

const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)

function network(...rules: RelayRules[]) {
  const relays = new Map(rules.map((rule, i) => [[URL_A, URL_B][i]!, new FakeRelay(rule)]))
  const random = new Random(1)
  const devices: Sync[] = []
  return {
    relays: [...relays.values()] as [FakeRelay, FakeRelay],
    device({ urls = [...relays.keys()], replica = new Replica({ codecs: [dataCodec(secretKey)], clock: new Clock() }) } = {}) {
      const access: NetworkAccess = { isOnline: true, sockets: new Set() }
      const statuses: SyncStatus[] = []
      const onerased = vi.fn()
      const sync = new Sync({
        source: replica, relays: urls, webSocket: FakeSocket.to(relays, access, random, 100), random: () => random.next(),
        onstatus: (status) => statuses.push(status), onerased,
      })
      sync.start()
      devices.push(sync)
      return { replica, sync, access, statuses, onerased }
    },
  }
}

const documents = ({ events }: FakeRelay) => [...events.values()].filter(({ kind }) => kind === 30078)

test('an edit reaches the other devices, and the status says when it is safe', async () => {
  const { device, relays } = network({}, {})
  const [phone, laptop] = [device(), device()]
  expect(phone.statuses.map(({ connection }) => connection)).toEqual(['idle', 'connecting'])
  await wait(5)
  phone.replica.set('notes', 'n1', { title: 'Groceries' })
  expect(phone.sync.status.pending).toBe(1)
  await wait(2)
  expect(laptop.replica.get('notes', 'n1')).toEqual({ title: 'Groceries' })
  expect(phone.sync.status).toEqual({ pending: 0, connection: 'online', providers: [URL_A, URL_B].map((url) => ({ url, state: 'connected' })) })
  expect(phone.statuses.at(-1)).toEqual(phone.sync.status)
  expect(phone.statuses.map(({ pending }) => pending)).toContain(1)
  expect(relays.map((relay) => documents(relay).length)).toEqual([1, 1])
})

test('a relay that does not answer a limit of 0 works like the others', async () => {
  const { device } = network({ ignoresLimitOfZero: true })
  const [phone, laptop] = [device(), device()]
  await wait(5)
  phone.replica.set('notes', 'n1', { a: 1 })
  await wait(5)
  expect(phone.sync.status).toEqual({ pending: 0, connection: 'online', providers: [{ url: URL_A, state: 'connected' }] })
  expect(laptop.replica.get('notes', 'n1')).toEqual({ a: 1 })
})

test('a new device does not wait for a comparison that would tell it nothing', async () => {
  const { device, relays } = network({ compares: 'silence' })
  const first = device()
  first.replica.set('notes', 'n1', { a: 1 })
  first.replica.set('notes', 'n2', { a: 2 })
  await wait(20)
  first.sync.stop()
  const { replica, sync } = device()
  await wait(3)
  expect(sync.status.providers).toEqual([{ url: URL_A, state: 'connected' }])
  expect(replica.states('notes')).toHaveLength(2)
  expect(relays[0].received['NEG-OPEN']).toBeUndefined()
})

test('quick edits are grouped, but not forever', async () => {
  const { device, relays } = network({})
  const { replica } = device()
  await wait(5)
  for (let i = 0; i < 50; i++) {
    replica.set('notes', 'n1', { i })
    await wait(0.1)
  }
  await wait(5)
  expect(relays[0].received.EVENT).toBeGreaterThanOrEqual(2)
  expect(relays[0].received.EVENT).toBeLessThanOrEqual(4)
})

test('edits made offline are sent once the network is back', async () => {
  const { device, relays } = network({})
  const { replica, sync, access } = device()
  access.isOnline = false
  await wait(1)
  replica.set('notes', 'n1', { a: 1 })
  await wait(3600)
  expect(sync.status).toMatchObject({ pending: 1, providers: [{ state: 'offline', reason: 'the connection failed' }] })
  access.isOnline = true
  sync.wake()
  await wait(2)
  expect(sync.status).toMatchObject({ pending: 0, providers: [{ state: 'connected' }] })
  expect(documents(relays[0])).toHaveLength(1)
})

test('waking up during a failing attempt does not leave a long delay before the next one', async () => {
  const { device } = network({})
  const { sync, access } = device()
  await wait(5)
  for (const socket of [...access.sockets]) socket.cut({ isSilent: true })
  sync.wake()
  await wait(25)
  expect(sync.status.providers[0]!.state).toBe('connected')
})

describe('nothing is written before everything was read', () => {
  const edited = () => {
    const replica = new Replica({ codecs: [dataCodec(secretKey)], clock: new Clock() })
    replica.set('notes', 'mine', { a: 1 })
    return replica
  }

  test('when the relay never says that it sent everything', async () => {
    const { device, relays } = network({ forgetsEose: true })
    const { sync } = device({ replica: edited() })
    await wait(600)
    expect(relays[0].received.EVENT).toBeUndefined()
    expect(sync.status).toMatchObject({ pending: 1, providers: [{ state: 'offline', reason: 'the server does not answer' }] })
  })

  test('when the relay cannot page', async () => {
    const { device, relays } = network({ ignoresUntil: true, compares: 'notice', pageSize: 20 }, { pageSize: 500 })
    const other = device({ urls: [URL_B] })
    for (let i = 0; i < 30; i++) {
      other.replica.set('notes', `n${i}`, { i })
      await wait(1)
    }
    for (const event of relays[1].events.values()) relays[0].store(event)
    const { sync } = device({ replica: edited(), urls: [URL_A] })
    await wait(600)
    expect(relays[0].received.EVENT).toBeUndefined()
    expect(sync.status.providers[0]).toMatchObject({ state: 'offline', reason: 'the server ignores "until"' })
  })

  test.each([[100, 200], [100, 101], [500, 500], [40, 200]])('when pages of %i cannot show the %i events of one second', async (pageSize, count) => {
    const { device, relays } = network({ compares: 'notice', pageSize })
    const { replica: first } = device({ replica: edited(), urls: [] })
    const writers = Array.from({ length: Math.ceil(count / 50) }, () => new Replica({ codecs: [dataCodec(secretKey)], clock: new Clock() }))
    for (let i = 0; i < count; i++) writers[i % writers.length]!.set('notes', `n${i}`, { i })
    for (const writer of writers) for (const event of writer.events()) relays[0].store(event)
    expect(new Set(documents(relays[0]).map(({ created_at }) => created_at)).size).toBe(1)
    writers[0]!.set('notes', 'older', { a: 1 })
    if (pageSize < 100) relays[0].store(dataCodec(secretKey).seal(writers[0]!.state('notes', 'older')!, NOW / 1000 - 9))
    const { sync } = device({ replica: first, urls: [URL_A] })
    await wait(60)
    expect(relays[0].received.EVENT).toBeUndefined()
    expect(sync.status.providers[0]).toMatchObject({ state: 'offline', reason: 'too many events have the same date to be read' })
  })

  test.each([1, 40, 99])('unless one page shows them all (%i)', async (count) => {
    const { device, relays } = network({ compares: 'notice', pageSize: 100 })
    const writers = [0, 1].map(() => new Replica({ codecs: [dataCodec(secretKey)], clock: new Clock() }))
    for (let i = 0; i < count; i++) writers[i % 2]!.set('notes', `n${i}`, { i })
    for (const writer of writers) for (const event of writer.events()) relays[0].store(event)
    const { sync, replica } = device()
    await wait(20)
    expect(sync.status.providers[0]!.state).toBe('connected')
    expect(replica.states('notes')).toHaveLength(count)
  })

  for (const strangers of ['refused', 'fooled', 'ignored'] as const)
    test(`when the relay wants to know who asks (${strangers})`, async () => {
      const { device, relays } = network({ strangers })
      device().replica.set('notes', 'n1', { a: 1, b: 1 })
      await wait(20)
      expect(documents(relays[0])).toHaveLength(1)
      const replica = new Replica({ codecs: [dataCodec(secretKey)], clock: new Clock() })
      replica.set('notes', 'n1', { c: 2 })
      device({ replica })
      await wait(20)
      const reader = device()
      await wait(20)
      expect(reader.replica.get('notes', 'n1')).toEqual({ a: 1, b: 1, c: 2 })
    })
})

test.each([
  ['compares', {}],
  ['is read by pages', { compares: 'notice' }],
  ['is read by small pages', { compares: 'notice', pageSize: 100 }],
  ['is read by pages barely larger than what one second holds', { compares: 'silence', pageSize: 51 }],
] as const)('a thousand documents written at once reach a new device when the relay %s', async (_, rules) => {
  const { device, relays } = network(rules)
  const { replica } = device()
  for (let i = 0; i < 1000; i++) replica.set('notes', `n${i}`, { i })
  await wait(60)
  expect(documents(relays[0])).toHaveLength(1000)
  const reader = device()
  reader.replica.set('notes', 'mine', { a: 1 })
  await wait(60)
  expect(reader.replica.states('notes')).toHaveLength(1001)
  expect(replica.states('notes')).toHaveLength(1001)
  expect(relays[0].received.EVENT).toBe(1001)
})

describe('refusals', () => {
  test('a relay that refuses an event is reported, and the others are not affected', async () => {
    let isStrict = true
    const { device, relays } = network({ refuses: () => (isStrict ? 'blocked: not on the list' : undefined) }, {})
    const { replica, sync } = device()
    replica.set('notes', 'n1', { a: 1 })
    await wait(60)
    expect(sync.status).toEqual({
      pending: 0,
      connection: 'online',
      providers: [{ url: URL_A, state: 'refused', reason: 'blocked: not on the list' }, { url: URL_B, state: 'connected' }],
    })
    expect(relays[0].received.EVENT).toBe(1)
    isStrict = false
    relays[0].stop()
    relays[0].isUp = true
    await wait(20)
    expect(sync.status.providers[0]).toEqual({ url: URL_A, state: 'connected' })
    expect(documents(relays[0])).toHaveLength(1)
  })

  test('a message that makes the relay hang up does not hold back the others', async () => {
    const { device, relays } = network({ maxLength: 5000 })
    const { replica, sync } = device()
    replica.set('notes', 'large', { text: 'x'.repeat(10_000) })
    for (let i = 0; i < 30; i++) replica.set('notes', `n${i}`, { i })
    await wait(300)
    expect(documents(relays[0])).toHaveLength(30)
    expect(sync.status.pending).toBe(1)
  })

  test('a relay that limits the rate gets everything in the end', async () => {
    const { device, relays } = network({ maxRate: 3, saysRetryAfter: true })
    const { replica, sync } = device()
    for (let i = 0; i < 60; i++) replica.set('notes', `n${i}`, { i })
    await wait(180)
    expect(documents(relays[0])).toHaveLength(60)
    expect(sync.status.pending).toBe(0)
    expect(relays[0].received.EVENT).toBeLessThan(120)
  })
})

test('the documents under a former key are read even if the relay only shows them to their author', async () => {
  const { device, relays } = network({ strangers: 'ignored' })
  const formerKey = generateSecretKey()
  const former = device({ replica: new Replica({ codecs: [dataCodec(formerKey)], clock: new Clock() }) })
  former.replica.set('notes', 'n1', { a: 1 })
  await wait(20)
  const { replica, sync } = device({ replica: new Replica({ codecs: [dataCodec(secretKey), dataCodec(formerKey)], clock: new Clock() }) })
  await wait(20)
  expect(replica.get('notes', 'n1')).toEqual({ a: 1 })
  former.replica.update('notes', 'n1', { b: 2 })
  await wait(20)
  expect(replica.get('notes', 'n1')).toEqual({ a: 1, b: 2 })
  expect(sync.status).toEqual({ pending: 0, connection: 'online', providers: [{ url: URL_A, state: 'connected' }] })
  expect(documents(relays[0])).toHaveLength(2)

  sync.restart()
  await wait(20)
  expect(sync.status.providers).toEqual([{ url: URL_A, state: 'connected' }])
})

test('a document that did not change for years can still be given to a new relay', async () => {
  const YEAR = 365 * 86_400
  const refuses = ({ created_at }: NostrEvent) => (created_at < Date.now() / 1000 - 3 * YEAR ? 'invalid: created_at too early' : undefined)
  const { device, relays } = network({}, { refuses })
  const first = device({ urls: [URL_A] })
  for (let i = 0; i < 150; i++) first.replica.set('notes', `n${i}`, { i })
  await wait(60)
  first.sync.stop()
  vi.setSystemTime(NOW + 4 * YEAR * 1000)

  const { replica, sync } = device()
  await wait(60)
  expect(documents(relays[1])).toHaveLength(150)
  expect(relays[0].events).toEqual(relays[1].events)
  expect(sync.status).toEqual({ pending: 0, connection: 'online', providers: [URL_A, URL_B].map((url) => ({ url, state: 'connected' })) })
  for (let i = 0; i < 150; i++) expect(replica.get('notes', `n${i}`)).toEqual({ i })
  const sent = relays[0].received.EVENT
  await wait(120)
  expect(relays[0].received.EVENT).toBe(sent)
})

test('an old event refused for another reason is signed again once, not forever', async () => {
  const { device, relays } = network({}, { refuses: () => 'invalid: not this kind' })
  const first = device({ urls: [URL_A] })
  first.replica.set('notes', 'n1', { a: 1 })
  await wait(20)
  first.sync.stop()
  vi.setSystemTime(NOW + 365 * 86_400_000)
  const { sync } = device()
  await wait(300)
  expect(relays[1].received.EVENT).toBe(2)
  expect(sync.status).toMatchObject({ pending: 0, providers: [{ state: 'connected' }, { state: 'refused', reason: 'invalid: not this kind' }] })
})

test('a content key is only sent to a relay that holds the removals it takes into account', async () => {
  const { device, relays } = network({ refuses: ({ id }) => (id === refusedId ? 'error: try later' : undefined) })
  let refusedId = ''
  const replica = new Replica({ codecs: [dataCodec(secretKey)], clock: new Clock() })
  replica.set('$unbackend', 'member:s:1', { role: 'editor' })
  replica.set('$unbackend', 'key:s:1', { key: 'k' })
  refusedId = replica.outgoing().find(({ needs }) => needs.length === 0)!.event.id
  const { sync } = device({ replica })
  await wait(60)
  expect(documents(relays[0])).toHaveLength(0)
  refusedId = ''
  relays[0].stop()
  relays[0].isUp = true
  await wait(20)
  expect(documents(relays[0])).toHaveLength(2)
  expect(sync.status.pending).toBe(0)
})

test('a relay added later gets everything, one that was removed gets nothing more', async () => {
  const { device, relays } = network({}, {})
  const { replica, sync } = device({ urls: [URL_A] })
  replica.set('notes', 'n1', { a: 1 })
  await wait(20)
  expect(documents(relays[1])).toHaveLength(0)
  sync.setRelays([URL_A, URL_B])
  await wait(20)
  expect(documents(relays[1])).toHaveLength(1)
  sync.setRelays([URL_B])
  replica.set('notes', 'n2', { a: 1 })
  await wait(20)
  expect(relays.map((relay) => documents(relay).length)).toEqual([1, 2])
  expect(sync.status.providers).toHaveLength(1)
})

test('a request to erase everything clears the devices, which do not publish again', async () => {
  const { device, relays } = network({})
  const [phone, laptop] = [device(), device()]
  phone.replica.set('notes', 'n1', { a: 1 })
  await wait(20)
  expect(laptop.replica.get('notes', 'n1')).toEqual({ a: 1 })
  relays[0].stop()
  relays[0].events.clear()
  relays[0].store(finalizeEvent({ kind: VANISH_KIND, created_at: NOW / 1000 + 20, tags: [['relay', URL_A]], content: '' }, secretKey))
  relays[0].isUp = true
  await wait(60)
  for (const { replica, onerased } of [phone, laptop]) {
    expect(onerased).toHaveBeenCalledOnce()
    expect(replica.states('notes')).toEqual([])
  }
  expect(documents(relays[0])).toEqual([])
})

test('a forged request to erase is ignored', async () => {
  const { device, relays } = network({})
  const phone = device()
  phone.replica.set('notes', 'n1', { a: 1 })
  await wait(20)
  const forged = finalizeEvent({ kind: VANISH_KIND, created_at: NOW / 1000 + 20, tags: [['relay', URL_A]], content: '' }, generateSecretKey())
  const copy: NostrEvent = { ...JSON.parse(JSON.stringify(forged)), pubkey: documents(relays[0])[0]!.pubkey }
  relays[0].stop()
  relays[0].store(copy)
  relays[0].isUp = true
  await wait(60)
  expect(phone.onerased).not.toHaveBeenCalled()
  expect(phone.replica.get('notes', 'n1')).toEqual({ a: 1 })
})

test('once stopped, nothing is left running', async () => {
  const { device, relays } = network({}, { maxRate: 1 })
  const { replica, sync } = device()
  for (let i = 0; i < 30; i++) replica.set('notes', `n${i}`, { i })
  await wait(3)
  sync.stop()
  await wait(70)
  expect(vi.getTimerCount()).toBe(0)
  expect(relays.map(({ sockets }) => sockets.size)).toEqual([0, 0])
  expect(sync.status.providers.map(({ state }) => state)).toEqual(['offline', 'offline'])
})

test('addresses of relays are normalized', () => {
  expect(normalizeRelayUrl('WSS://Relay.Example.com:443/')).toBe('wss://relay.example.com')
  expect(normalizeRelayUrl('wss://relay.example.com/path/')).toBe('wss://relay.example.com/path')
  expect(() => normalizeRelayUrl('https://relay.example.com')).toThrow(TypeError)
})
