import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'
import { vi } from 'vitest'
import { open, type Database } from '../../src/database.js'
import { decodeRecoveryCode } from '../../src/keys.js'
import { DATA_KIND } from '../../src/nostr.js'
import { Replica } from '../../src/replica.js'
import { Clock } from '../../src/stamp.js'
import { covers, isSame, merge, type DocumentState } from '../../src/state.js'
import { MemoryStorage } from '../../src/storage.js'
import { createSigner, type TestSigner } from '../signer.js'
import { FakeRelay, FakeSocket, type NetworkAccess } from './network.js'
import { randomRules } from './sync.js'
import { World, type Run } from './world.js'

const IDS = Array.from({ length: 8 }, (_, i) => `d${i}`)

interface Device {
  disk: MemoryStorage
  readonly network: NetworkAccess
  readonly signer: TestSigner
  readonly now: () => number
  readonly reasons: string[]
  db: Database
  replica: Replica
  isConnecting: boolean
}

/** Devices with data of their own connect the same identity, at any time and through any relay. Then one of them erases everything. */
export async function simulateAccount({ seed, fail, count }: Run): Promise<void> {
  const world = new World(seed, 0)
  const { random } = world
  vi.useFakeTimers({ now: world.now })
  const relays = new Map(
    Array.from({ length: 1 + random.int(3) }, (_, i) => {
      const vanishes = random.chance(0.5)
      return [`wss://relay${i}.example.com`, new FakeRelay({ ...randomRules(random), vanishes })] as const
    }),
  )
  const isLossy = random.chance(0.3)
  const identity = hexToBytes(random.hex(64))
  const expected = new Map<string, DocumentState>()
  /** Public keys of everything that was used until the erasure. */
  const authors = new Set([getPublicKey(identity)])

  const openApp = async (device: Omit<Device, 'db' | 'replica'>): Promise<Pick<Device, 'db' | 'replica'>> => {
    const { disk, network, now, reasons } = device
    let replica!: Replica
    const db = await open(
      { app: 'test', providers: [...relays.keys()], storage: new MemoryStorage(disk), onclose: (reason) => reasons.push(reason) },
      {
        now,
        random: () => random.next(),
        webSocket: FakeSocket.to(relays, network, random),
        createKey: () => hexToBytes(random.hex(64)),
        createCodec: (secretKey) => world.dataCodec(bytesToHex(secretKey)),
        createReplica: (options) => (replica = new Replica({ ...options, clock: new Clock(random.hex(16), now), maxEventsPerSecond: 4 })),
      },
    )
    count('openings')
    return { db, replica }
  }
  const reopen = async (device: Device) => {
    await device.db.close()
    Object.assign(device, await openApp(device))
  }

  const devices: Device[] = []
  for (let i = 2 + random.int(2); i > 0; i--) {
    const skew = (random.int(600) - 300) * 1000
    const signer = createSigner(identity, (length) => hexToBytes(random.hex(2 * length)))
    const { signEvent } = signer
    signer.signEvent = async (event) => {
      await new Promise((resolve) => setTimeout(resolve, random.int(3000)))
      return signEvent(event)
    }
    const device = {
      disk: new MemoryStorage(), network: { isOnline: random.chance(0.8), sockets: new Set() } as NetworkAccess, signer, now: () => Date.now() + skew,
      reasons: [], isConnecting: false,
    }
    devices.push({ ...device, ...(await openApp(device)) })
  }

  const edit = ({ db, replica }: Device) => {
    const id = random.pick(IDS)
    void db.collection('c').doc(id).set({ ...replica.get('c', id), [random.pick(['a', 'b', 'c'])]: random.int(9) })
    const state = replica.state('c', id)!
    expected.set(id, expected.has(id) ? merge(expected.get(id)!, state) : state)
    count('edits')
  }
  const connect = async (device: Device) => {
    if (device.isConnecting) return
    device.isConnecting = true
    try {
      await device.db.account.connect(device.signer)
      count('connections')
    } catch (error) {
      count(`failed: ${(error as Error).name}`)
    }
    device.isConnecting = false
  }

  for (let step = 0; step < 40; step++) {
    await vi.advanceTimersByTimeAsync(random.int(random.pick([300, 3000, 30_000])))
    const device = random.pick(devices)
    const choice = random.next()
    device.signer.refuses = random.chance(0.1)
    if (choice < 0.4) edit(device)
    else if (choice < 0.6) void connect(device)
    else if (choice < 0.7) await reopen(device)
    else if (choice < 0.8) {
      device.network.isOnline = !device.network.isOnline
      if (!device.network.isOnline) for (const socket of [...device.network.sockets]) socket.cut({ isSilent: random.chance(0.4) })
    } else {
      const relay = random.pick([...relays.values()])
      if (relay.isUp) relay.stop()
      else {
        if (isLossy && random.chance(0.3)) relay.events.clear()
        relay.isUp = true
      }
    }
  }

  const recover = async () => {
    for (const relay of relays.values()) relay.isUp = true
    for (const { network, signer } of devices) {
      network.isOnline = true
      signer.refuses = false
    }
    await vi.advanceTimersByTimeAsync(400_000)
  }
  /** Otherwise, devices only say that something is wrong after two weeks. */
  const canTell = !isLossy && [...relays.values()].some(({ rules }) => rules.strangers === 'served')
  const connectAll = async () => {
    for (let round = 0; round < 3; round++) {
      for (const device of devices) await reopen(device)
      await vi.advanceTimersByTimeAsync(30_000)
      for (const device of devices) {
        if (device.db.account.identity() !== null && !device.db.status.get().needsSigner && (canTell || round === 2)) continue
        void connect(device)
        await vi.advanceTimersByTimeAsync(60_000)
      }
    }
    await vi.advanceTimersByTimeAsync(60_000)
  }
  const checkAll = async (name: string) => {
    const codes = await Promise.all(devices.map(({ db }) => db.account.recoveryCode()))
    if (new Set(codes).size > 1) fail(`${name}: devices use different keys`)
    for (const { db } of devices) {
      const { pending, needsSigner, providers } = db.status.get()
      if (db.account.identity() === null) fail(`${name}: not connected`)
      if (needsSigner) fail(`${name}: the signer is still needed`)
      if (pending > 0) fail(`${name}: changes stay pending`)
      if (!providers.every(({ state }) => state === 'connected')) fail(`${name}: a relay is not connected`)
    }
    for (const [id, state] of expected) {
      const states = devices.map(({ replica }) => replica.state('c', id))
      if (!states.every((other) => other && isSame(other, states[0]!))) fail(`${name}: devices differ`)
      else if (!covers(states[0]!, state)) fail(`${name}: lost edit`)
    }
    for (const code of codes) authors.add(bytesToHex(decodeRecoveryCode(code)))
  }
  await recover()
  await connectAll()
  await checkAll('identity')

  // More than what the clocks can differ, or a device that just connected takes the request for an older one.
  await vi.advanceTimersByTimeAsync(700_000)
  const eraser = random.pick(devices)
  const { former = [] } = (await eraser.disk.read(['account'])).get('account') as { former?: string[] }
  for (const key of former) authors.add(world.dataCodec(key).author!)
  count('former keys', former.length)
  for (const relay of relays.values()) if (random.chance(0.3)) relay.stop()
  if (random.chance(0.3)) edit(random.pick(devices))
  for (const { network } of devices.filter((device) => device !== eraser)) if (random.chance(0.3)) network.isOnline = false
  let waiting: number | undefined
  void eraser.db.account.erase({ signer: eraser.signer }).then((report) => (waiting = report.waiting.length))
  for (let i = 0; i < 300 && waiting === undefined; i++) await vi.advanceTimersByTimeAsync(1000)
  if (waiting === undefined) return fail('the erasure does not end')
  if (waiting > 0) count('unfinished erasures')
  /** Nobody goes on with the providers that did not answer: they keep the data, and must not bring it back. */
  const isLost = waiting > 0 && waiting < relays.size && random.chance(0.5)
  if (isLost) {
    count('abandoned erasures')
    eraser.disk = new MemoryStorage()
  }
  Object.assign(eraser, await openApp(eraser))
  if (random.chance(0.5)) await reopen(eraser)
  await recover()
  if (!devices.every(({ reasons }) => reasons.join() === 'erased')) fail('a device was not cleared')
  for (const { events } of isLost ? [] : relays.values())
    if ([...events.values()].some(({ kind, pubkey }) => kind === DATA_KIND && authors.has(pubkey))) fail('a relay still has data')

  expected.clear()
  for (const device of devices) {
    if (device !== eraser) Object.assign(device, await openApp(device))
    edit(device)
  }
  await connectAll()
  await checkAll('after an erasure')
  for (const { replica } of devices) if (replica.states('c').some(({ id }) => !expected.has(id))) fail('erased data came back')

  for (const { db } of devices) void db.close()
  await vi.advanceTimersByTimeAsync(30_000)
  if (vi.getTimerCount() > 0) fail('something is still running')
  vi.useRealTimers()
}
