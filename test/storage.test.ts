import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { IndexedDbStorage, MemoryStorage, type DeviceStorage } from '../src/storage.js'

const opened = new Set<DeviceStorage>()
const keep = <T extends DeviceStorage>(storage: T): T => {
  opened.add(storage)
  return storage
}
afterEach(() => {
  for (const storage of opened) storage.close()
  opened.clear()
})

const put = (storage: DeviceStorage, entries: Record<string, string | number>) => {
  const changes = new Map(Object.entries(entries))
  return storage.update([...changes.keys()], () => changes)
}

/** Two tabs of the same app, and another app. */
const kinds: [string, () => [DeviceStorage, DeviceStorage, DeviceStorage]][] = [
  [
    'memory',
    () => {
      const first = keep(new MemoryStorage())
      return [first, keep(new MemoryStorage(first)), keep(new MemoryStorage())]
    },
  ],
  [
    'IndexedDB',
    () => {
      const factory = new IDBFactory()
      const name = crypto.randomUUID()
      const create = (name: string) => keep(new IndexedDbStorage(name, factory))
      return [create(name), create(name), create(`${name}/other`)]
    },
  ],
]

describe.each(kinds)('%s', (_, create) => {
  test('gives back what it was given, to all the tabs of the app', async () => {
    const [first, second, other] = create()
    await put(first, { a: 1, b: 2 })
    expect(await second.read()).toEqual(new Map([['a', 1], ['b', 2]]))
    expect(await second.read(['b', 'c'])).toEqual(new Map([['b', 2]]))
    expect(await other.read()).toEqual(new Map())
    await second.replaceAll([], () => new Map())
    expect(await first.read()).toEqual(new Map())
  })

  test('two tabs that change the same entry do not overwrite each other', async () => {
    const [first, second] = create()
    const increment = (storage: DeviceStorage) => storage.update(['n'], (current) => new Map([['n', Number(current.get('n') ?? 0) + 1]]))
    await Promise.all(Array.from({ length: 50 }, (_, i) => increment(i % 2 ? first : second)))
    expect(await first.read()).toEqual(new Map([['n', 50]]))
  })

  test('an update that fails changes nothing, and does not prevent the next one', async () => {
    const [storage] = create()
    await put(storage, { a: 1 })
    const failure = storage.update(['a'], () => {
      throw new Error('no')
    })
    await expect(failure).rejects.toThrow('no')
    await put(storage, { b: 2 })
    expect(await storage.read()).toEqual(new Map([['a', 1], ['b', 2]]))
  })

  test('blobs are read one by one, and leave with the rest', async () => {
    const [first, second, other] = create()
    const onchange = vi.fn()
    second.onchange = onchange
    const [one, two] = [new Uint8Array([1, 2]), new Uint8Array(3)]
    await first.update(['a'], () => new Map<string, string | Uint8Array>([['a', 'text'], ['blob:1', one], ['blob:2', two]]))
    expect(await second.read()).toEqual(new Map([['a', 'text']]))
    expect([await second.readBlob('blob:1'), await second.readBlob('blob:2'), await other.readBlob('blob:1')]).toEqual([one, two, undefined])
    await first.update(['a'], () => new Map([['a', undefined], ['blob:1', undefined]]))
    expect([await second.read(), await second.readBlob('blob:1'), await second.readBlob('blob:2')]).toEqual([new Map(), undefined, two])
    await vi.waitFor(() => expect(onchange.mock.calls).toEqual([[['a']], [['a']]]))
    await second.replaceAll([], () => new Map())
    expect(await first.readBlob('blob:2')).toBeUndefined()
  })

  test('the other tabs learn what changed', async () => {
    const [first, second, other] = create()
    const [onfirst, onsecond, onother] = [vi.fn(), vi.fn(), vi.fn()]
    first.onchange = onfirst
    second.onchange = onsecond
    other.onchange = onother
    await put(first, { a: 1, b: 2 })
    await vi.waitFor(() => expect(onsecond.mock.calls).toEqual([[['a', 'b']]]))
    await first.update(['a'], () => new Map())
    await first.replaceAll([], () => new Map())
    await vi.waitFor(() => expect(onsecond.mock.calls).toEqual([[['a', 'b']], ['all']]))
    expect(onfirst).not.toHaveBeenCalled()
    expect(onother).not.toHaveBeenCalled()
  })
})

test('a database that the browser closed is opened again', async () => {
  const factory = new IDBFactory()
  const databases: IDBDatabase[] = []
  const open = factory.open.bind(factory)
  factory.open = (name, version) => {
    const request = open(name, version)
    request.addEventListener('success', () => databases.push(request.result))
    return request
  }
  const storage = keep(new IndexedDbStorage('app', factory))
  await put(storage, { a: 1 })
  databases[0]!.close()
  await put(storage, { b: 2 })
  expect(await storage.read()).toEqual(new Map([['a', 1], ['b', 2]]))
  expect(databases).toHaveLength(2)
})

test('without IndexedDB, the error says what to do', () => {
  expect(() => new IndexedDbStorage('app')).toThrow('choose another storage')
})
