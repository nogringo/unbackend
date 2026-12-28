import { expect, test } from 'vitest'
import { encryptFile, FileUses, isPublicFile, openFile, publicFile, readFileValue } from '../src/file.js'
import { encodeToken } from '../src/blossom.js'
import type { JsonObject } from '../src/json.js'
import { Clock } from '../src/stamp.js'
import { deleteDocument, setContent } from '../src/state.js'

const bytes = new Uint8Array([1, 2, 3])

test('an encrypted file opens with what the document says, and only then', async () => {
  const { blob, value } = await encryptFile(bytes, { type: 'image/png', name: 'a.png' })
  const file = readFileValue(JSON.parse(JSON.stringify(value)))!
  expect(file).toMatchObject({ size: 3, type: 'image/png', name: 'a.png' })
  expect(isPublicFile(file)).toBe(false)
  expect(await openFile(file, blob)).toEqual(bytes)
  await expect(openFile(file, blob.with(0, blob[0]! ^ 1))).rejects.toThrow('does not match its hash')
  await expect(openFile({ ...file, key: '0'.repeat(64) }, blob)).rejects.toThrow()
})

test('the same file added twice gives two unrelated blobs', async () => {
  const [one, other] = [await encryptFile(bytes, { type: 'a/b' }), await encryptFile(bytes, { type: 'a/b' })]
  expect(one.value.$file.sha256).not.toBe(other.value.$file.sha256)
})

test('a public file is stored as it is', async () => {
  const { blob, value } = await publicFile(bytes, { type: 'image/png' })
  expect(blob).toEqual(bytes)
  expect(isPublicFile(readFileValue(value)!)).toBe(true)
  expect(await openFile(readFileValue(value)!, blob)).toEqual(bytes)
})

test('an encrypted file that lost its key or its nonce does not pass for a public one', async () => {
  const { $file } = (await encryptFile(bytes, { type: 'a/b' })).value
  const { key: _key, ...withoutKey } = $file
  const { nonce: _nonce, ...withoutNonce } = $file
  expect(readFileValue({ $file: withoutKey })).toBeUndefined()
  expect(readFileValue({ $file: withoutNonce })).toBeUndefined()
  expect(readFileValue({ $file, other: 1 })).toBeUndefined()
})

test('a large file goes through the browser, with the same result', async () => {
  const large = new Uint8Array(1_500_000).fill(7)
  const [key, nonce] = [new Uint8Array(32).fill(1), new Uint8Array(12).fill(2)]
  const native = await encryptFile(large, { type: 'a/b' }, key, nonce)
  expect(await openFile(readFileValue(native.value)!, native.blob)).toEqual(large)
  const { subtle } = crypto
  Object.defineProperty(crypto, 'subtle', { value: undefined, configurable: true })
  try {
    expect(await encryptFile(large, { type: 'a/b' }, key, nonce)).toEqual(native)
    expect(await openFile(readFileValue(native.value)!, native.blob)).toEqual(large)
  } finally {
    Object.defineProperty(crypto, 'subtle', { value: subtle, configurable: true })
  }
})

test('the files that documents use are known, wherever they are in a field', async () => {
  const [a, b] = [(await publicFile(new Uint8Array([1]), { type: 'a/b' })).value, (await publicFile(new Uint8Array([2]), { type: 'a/b' })).value]
  const [hashA, hashB] = [a, b].map(({ $file }) => $file.sha256 as string) as [string, string]
  const clock = new Clock()
  const uses = new FileUses()
  const first = setContent(undefined, 'c', 'one', { photos: [{ caption: 'x', image: a }], other: 1 } as unknown as JsonObject, clock)
  const second = setContent(undefined, 'c', 'two', { cover: a, back: b } as unknown as JsonObject, clock)
  expect(uses.set('c/one', first)).toBe(true)
  expect(uses.set('c/one', first)).toBe(false)
  expect(uses.set('c/two', second)).toBe(true)
  expect(uses.hashes().sort()).toEqual([hashA, hashB].sort())
  uses.set('c/two', deleteDocument(second, clock))
  expect([uses.has(hashA), uses.has(hashB)]).toEqual([true, false])
  uses.set('c/one', deleteDocument(first, clock))
  expect(uses.hashes()).toEqual([])
})

test('authorizations read the same in both forms of base64', () => {
  for (let length = 0; length < 6; length++) {
    const text = (content: string) => JSON.stringify({ tags: [['server', 'x'.repeat(length)]], content })
    const token = encodeToken(text)
    expect(token).toMatch(/^[A-Za-z0-9]+$/)
    expect(token.length % 4).toBe(0)
    expect(JSON.parse(Buffer.from(token, 'base64url').toString())).toMatchObject({ tags: [['server', 'x'.repeat(length)]] })
  }
})
