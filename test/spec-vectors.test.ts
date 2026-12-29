import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import * as nip44 from 'nostr-tools/nip44'
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure'
import { describe, expect, test } from 'vitest'
import { encodeCode } from '../src/bech32.js'
import { dataCodec } from '../src/codec.js'
import { encryptFile, openFile, publicFile, readFileValue } from '../src/file.js'
import { decodeInvite, decodeSpaceAddress, encodeInvite, encodeSpaceAddress } from '../src/invite.js'
import { decodeRecoveryCode, deriveAddressKey, derivePublicFileKey, documentAddress, encodeRecoveryCode } from '../src/keys.js'
import { spaceEventCodec } from '../src/space-event.js'
import { digestOfRemoved } from '../src/space-owner.js'
import { Clock } from '../src/stamp.js'
import { contentOf, exists, merge, parseState, serializeState, type DocumentState, type Entry } from '../src/state.js'
import { vectors } from './spec.js'

const keys = vectors('Keys and addresses')
const secretKey = hexToBytes(keys.value('Secret key'))
const stamps = Object.fromEntries(vectors('Stamps').rows.map((row) => [row[0], row[4]!])) as Record<string, string>

test('keys and addresses', () => {
  expect(encodeRecoveryCode(secretKey)).toBe(keys.value('Recovery code'))
  expect(decodeRecoveryCode(keys.value('Recovery code'))).toEqual(secretKey)
  expect(getPublicKey(secretKey)).toBe(keys.value('Public key'))
  const addressKey = deriveAddressKey(secretKey)
  expect(bytesToHex(addressKey)).toBe(keys.value('Address key'))
  const addresses = keys.rows.filter(([name]) => name!.startsWith('Address of'))
  expect(addresses).toHaveLength(3)
  for (const [name, address] of addresses) {
    const [, collection, id] = /`(.+)`, `(.+)`/.exec(name!)!
    expect(documentAddress(addressKey, collection!, id!)).toBe(address)
  }
})

test('stamps', () => {
  const start = Date.parse('2026-12-28T12:00:00.000Z')
  let now = start
  const a = new Clock('a1'.repeat(8), () => now)
  const b = new Clock('b2'.repeat(8), () => now)
  const at = (seconds: number, clock: Clock) => {
    now = start + seconds * 1000
    return clock.next()
  }
  expect([at(0, a), at(5, a), at(5, b), at(5, b), at(9, a), at(12, b)]).toEqual(['s0', 's1', 's2', 's3', 's4', 's5'].map((name) => stamps[name]))
})

describe('merges', () => {
  const { s0, s1, s2, s3, s4, s5 } = stamps as Record<'s0' | 's1' | 's2' | 's3' | 's4' | 's5', string>
  const state = (fields: Record<string, Entry>, deleted?: string): DocumentState => ({
    collection: 'notes', id: 'k3f9', created: s0, deleted, fields: new Map(Object.entries(fields)),
  })
  const mergeBothWays = (a: DocumentState, b: DocumentState) => {
    expect(serializeState(merge(a, b))).toBe(serializeState(merge(b, a)))
    return merge(a, b)
  }

  test('both devices edit', () => {
    const merged = mergeBothWays(state({ title: [s1, 'Shopping'], body: [s0, ''] }), state({ title: [s2, 'Food'], body: [s3, 'Milk'] }))
    expect(serializeState(merged)).toBe(serializeState(state({ title: [s2, 'Food'], body: [s3, 'Milk'] })))
  })

  test('one deletes, the other edits later', () => {
    const merged = mergeBothWays(state({}, s4), state({ title: [s0, 'Groceries'], body: [s5, 'Milk'] }))
    expect(serializeState(merged)).toBe(serializeState(state({ body: [s5, 'Milk'] }, s4)))
    expect(exists(merged)).toBe(false)
    expect(contentOf(merged)).toBeNull()
  })

  test('one removes a field, the other edited it earlier', () => {
    const merged = mergeBothWays(state({ title: [s0, 'Groceries'], body: [s4] }), state({ title: [s2, 'Food'], body: [s3, 'Milk'] }))
    expect(serializeState(merged)).toBe(serializeState(state({ title: [s2, 'Food'], body: [s4] })))
    expect(contentOf(merged)).toEqual({ title: 'Food' })
  })
})

test('event', () => {
  const vector = vectors('Event')
  const [text, content] = vector.blocks as [string, string]
  const conversationKey = nip44.getConversationKey(secretKey, getPublicKey(secretKey))
  expect(bytesToHex(conversationKey)).toBe(vector.value('NIP-44 conversation key'))
  expect(nip44.encrypt(text, conversationKey, hexToBytes(vector.value('NIP-44 nonce, for this test only')))).toBe(content)
  expect(serializeState(parseState(text) as DocumentState)).toBe(text)

  const codec = dataCodec(secretKey)
  const createdAt = Number(vector.value('`created_at`'.replaceAll('`', '')))
  const event = finalizeEvent({ kind: 30078, created_at: createdAt, tags: [['d', codec.address('notes', 'k3f9')]], content }, secretKey)
  expect(event.id).toBe(vector.value('Event id'))
  const opened = codec.open(event)
  expect(opened.status === 'ok' && serializeState(opened.state)).toBe(text)
})

test('file', async () => {
  const vector = vectors('File')
  const bytes = utf8ToBytes(vector.value('Content'))
  const { blob, value } = await encryptFile(bytes, { type: 'text/plain' }, hexToBytes(vector.value('Key')), hexToBytes(vector.value('Nonce')))
  expect(bytesToHex(blob)).toBe(vector.value('Blob, hex'))
  expect(value.$file.sha256).toBe(vector.value('SHA-256 of the blob'))
  expect(await openFile(readFileValue(value)!, blob)).toEqual(bytes)
})

test('public file', async () => {
  const vector = vectors('Public file')
  const key = derivePublicFileKey(secretKey)
  expect(bytesToHex(key)).toBe(vector.value('Public file key'))
  expect(getPublicKey(key)).toBe(vector.value('Its public key'))
  expect((await publicFile(utf8ToBytes('Hello, file'), { type: 'text/plain' })).value.$file.sha256).toBe(vector.value('SHA-256 of `Hello, file`'))
})

test('invite', () => {
  const [json, invite] = vectors('Invite').blocks as [string, string]
  expect(encodeInvite(JSON.parse(json))).toBe(invite)
  expect({ v: 1, ...decodeInvite(invite) }).toEqual(JSON.parse(json))
})

test('address of a public space', () => {
  const space = { owner: keys.value('Public key'), providers: ['wss://one.example.com'] }
  const [address] = vectors('Address of a public space').blocks as [string]
  expect(encodeSpaceAddress({ ...space, providers: [...space.providers, 'https://files.example.com'] })).toBe(address)
  expect(decodeSpaceAddress(address)).toEqual(space)
  const several = { ...space, providers: ['wss://one.example.com', 'ws://localhost:10547'] }
  expect(decodeSpaceAddress(encodeSpaceAddress(several))).toEqual(several)
  const encode = (...bytes: Uint8Array[]) => encodeCode('unbackendspace', concatBytes(...bytes))
  expect(() => decodeSpaceAddress(encode(Uint8Array.of(2)))).toThrow('later version')
  for (const providers of ['', 'wss://one.example.com ', 'https://files.example.com']) {
    expect(() => decodeSpaceAddress(encode(Uint8Array.of(1), hexToBytes(space.owner), utf8ToBytes(providers)))).toThrow('not the address')
  }
})

test('event of a public space', () => {
  const vector = vectors('Event of a public space')
  const [content] = vector.blocks as [string]
  const { name, keys: contentKeys, providers, members } = JSON.parse(content)
  const [ownerSeat] = Object.keys(members)
  expect(members).toEqual({ [ownerSeat!]: { role: 'owner' } })
  const info = { public: true, name, contentKeys, providers, ownerSeat, members: new Map([[ownerSeat!, { role: 'editor' as const }]]) }
  const event = spaceEventCodec(keys.value('Public key'), secretKey).seal(info, Number(vector.value('created_at')))
  expect([event.content, event.id]).toEqual([content, vector.value('Event id')])
  expect(spaceEventCodec(keys.value('Public key')).open(event)).toEqual({ status: 'ok', info })
})

test('removed seats', () => {
  const [none, one, two] = vectors('Removed seats').rows
  const seat = one![0]!
  expect(digestOfRemoved([])).toBe(none![1])
  expect(digestOfRemoved([seat])).toBe(one![1])
  expect(digestOfRemoved([keys.value('Public key'), seat])).toBe(two![1])
  expect(digestOfRemoved([seat, keys.value('Public key')])).toBe(two![1])
})
