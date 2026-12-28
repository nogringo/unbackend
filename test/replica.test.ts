import { bytesToHex } from '@noble/hashes/utils.js'
import * as nip44 from 'nostr-tools/nip44'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { expect, test } from 'vitest'
import { dataCodec } from '../src/codec.js'
import { DocumentTooLargeError } from '../src/errors.js'
import { mergeKeyLists, orderKeys, parseKeyList, serializeKeyList } from '../src/key-list.js'
import type { NostrEvent } from '../src/nostr.js'
import { Replica } from '../src/replica.js'
import { Clock } from '../src/stamp.js'

const secretKey = generateSecretKey()
const device = (now = Date.now, key = secretKey) => new Replica({ codecs: [dataCodec(key)], clock: new Clock(undefined, now), now })
const sync = (from: Replica, to: Replica) => {
  const events = from.events()
  for (const event of events) to.receive(event)
  return events
}

test('two devices exchange their edits through encrypted events', () => {
  const phone = device()
  const laptop = device()
  phone.set('notes', 'weekend', { title: 'Groceries', body: '' })
  const [event] = sync(phone, laptop)
  expect(JSON.stringify(event)).not.toMatch(/notes|weekend|Groceries/)
  expect(event!.tags).toHaveLength(1)

  phone.update('notes', 'weekend', { title: 'Food' })
  laptop.update('notes', 'weekend', { body: 'Milk' })
  sync(phone, laptop)
  sync(laptop, phone)
  for (const replica of [phone, laptop]) expect(replica.get('notes', 'weekend')).toEqual({ title: 'Food', body: 'Milk' })
  expect(phone.events().map(({ id }) => id)).toEqual(laptop.events().map(({ id }) => id))
})

test('an event that replaces another one has a later date, even when the clock is late', () => {
  const phone = device(() => 2_000_000)
  const laptop = device(() => 1_000_000)
  phone.set('notes', 'n1', { a: 1 })
  sync(phone, laptop)
  laptop.update('notes', 'n1', { a: 2 })
  expect(laptop.events()[0]!.created_at).toBe(2001)
  sync(laptop, phone)
  expect(phone.get('notes', 'n1')).toEqual({ a: 2 })
})

test('an event dated by a wrong clock and never accepted is signed again once the clock is right', () => {
  let now = 1_800_000_000_000
  const phone = device(() => now)
  phone.set('notes', 'n1', { a: 1 })
  expect(phone.events()[0]!.created_at).toBe(1_800_000_000)
  now = 1_700_000_000_000
  expect(phone.events()[0]!.created_at).toBe(1_700_000_000)
})

test('a late clock does not make an event older than the one a provider holds', () => {
  const phone = device(() => 2_000_000_000)
  const laptop = device(() => 1_000_000_000)
  phone.set('notes', 'n1', { a: 1 })
  sync(phone, laptop)
  laptop.update('notes', 'n1', { a: 2 })
  const [event] = laptop.events() as [NostrEvent]
  expect(event.created_at).toBe(2_000_001)
  expect(laptop.events()).toEqual([event])
})

test('events that are forged, from someone else, or at the wrong address are ignored', () => {
  const phone = device()
  phone.set('notes', 'n1', { a: 1 })
  const [event] = phone.events() as [NostrEvent]
  const { kind, tags, content, created_at } = event
  const laptop = device()
  laptop.receive({ ...JSON.parse(JSON.stringify(event)), created_at: created_at + 1 })
  laptop.receive(finalizeEvent({ kind, tags, content, created_at }, generateSecretKey()))
  laptop.receive(finalizeEvent({ kind, tags: [['d', 'f'.repeat(64)]], content, created_at }, secretKey))
  laptop.receive(finalizeEvent({ kind, tags, content: 'garbage', created_at }, secretKey))
  expect(laptop.get('notes', 'n1')).toBeNull()
  laptop.receive(event)
  expect(laptop.get('notes', 'n1')).toEqual({ a: 1 })
})

test('an event written by a later version is never replaced', () => {
  const codec = dataCodec(secretKey)
  const conversationKey = nip44.getConversationKey(secretKey, getPublicKey(secretKey))
  const newer = finalizeEvent(
    { kind: 30078, created_at: 1, tags: [['d', codec.address('notes', 'n1')]], content: nip44.encrypt('{"v":2}', conversationKey) },
    secretKey,
  )
  const phone = device()
  phone.receive(newer)
  phone.set('notes', 'n1', { a: 1 })
  phone.set('notes', 'n2', { a: 1 })
  expect(phone.events().map((event) => event.tags[0]![1])).toEqual([codec.address('notes', 'n2')])
  expect(phone.blocked().map(({ id }) => id)).toEqual(['n1'])
  expect(phone.get('notes', 'n1')).toEqual({ a: 1 })
})

test('an edit that makes a document too large is refused, a merge that does is kept but not sent', () => {
  const phone = device()
  const laptop = device()
  expect(() => phone.set('notes', 'n1', { a: 'x'.repeat(41_000) })).toThrow(DocumentTooLargeError)
  expect(phone.get('notes', 'n1')).toBeNull()

  phone.set('notes', 'n1', { a: 'x'.repeat(25_000) })
  laptop.set('notes', 'n1', { b: 'y'.repeat(25_000) })
  sync(phone, laptop)
  expect(Object.keys(laptop.get('notes', 'n1')!).sort()).toEqual(['a', 'b'])
  expect(laptop.events()).toEqual([])
  expect(laptop.blocked()).toHaveLength(1)
  laptop.update('notes', 'n1', { a: undefined })
  expect(laptop.events()).toHaveLength(1)
})

test('the largest document makes a message that common relays accept', () => {
  const phone = device()
  phone.set('notes', 'n1', { a: '' })
  const overhead = 200
  phone.set('notes', 'n1', { a: '"'.repeat((40_960 - overhead) / 2) })
  expect(JSON.stringify(['EVENT', phone.events()[0]]).length).toBeLessThanOrEqual(65_536)
})

test('moving to another key keeps the documents', () => {
  const otherKey = generateSecretKey()
  const phone = device()
  const laptop = device(Date.now, otherKey)
  phone.set('notes', 'n1', { a: 1 })
  laptop.set('notes', 'n2', { b: 2 })
  phone.useCodecs([dataCodec(otherKey), dataCodec(secretKey)])
  sync(phone, laptop)
  sync(laptop, phone)
  for (const replica of [phone, laptop]) {
    expect(replica.get('notes', 'n1')).toEqual({ a: 1 })
    expect(replica.get('notes', 'n2')).toEqual({ b: 2 })
  }
})

test('key lists merge into their union, and the oldest key is the one to write with', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((digit) => digit.repeat(64)) as [string, string, string]
  const merged = mergeKeyLists(new Map([[a, 30], [b, 20]]), new Map([[b, 25], [c, 20]]))
  expect(orderKeys(merged)).toEqual([b, c, a])
  expect(parseKeyList(serializeKeyList(merged))).toEqual(merged)
  expect(parseKeyList('{"v":2}')).toBe('newer')
  expect(parseKeyList(`{"v":1,"keys":[[1,"${bytesToHex(secretKey).slice(1)}"]]}`)).toBeUndefined()
})

test('a document that a former key deleted is signed again after the deletion, even by a late clock', () => {
  const phone = device()
  phone.set('notes', 'n1', { a: 1 })
  const [event] = phone.events() as [NostrEvent]
  expect(phone.renew(event)).toBe(false)
  expect(phone.renew(event, event.created_at + 100)).toBe(true)
  expect(phone.events()).toMatchObject([{ created_at: event.created_at + 101 }])
})
