import { describe, expect, test } from 'vitest'
import type { JsonObject } from '../src/json.js'
import { Clock } from '../src/stamp.js'
import {
  contentOf, deleteDocument, exists, isSame, merge, parseState, serializeState, setContent, updateContent, type DocumentState, type Entry, type Patch,
} from '../src/state.js'
import { Random } from './simulation/world.js'

const at = (time: number, writer = 'a'.repeat(16)) => new Clock(writer, () => time)
const set = (state: DocumentState | undefined, content: JsonObject, clock: Clock) => setContent(state, 'notes', 'n1', content, clock)
const update = (state: DocumentState | undefined, patch: Patch, clock: Clock) => updateContent(state, 'notes', 'n1', patch, clock)

describe('merge', () => {
  const random = new Random(1)
  let now = 1_700_000_000_000
  const clocks = ['a', 'b', 'c'].map((writer) => {
    const skew = random.int(100)
    return new Clock(writer.repeat(16), () => now + skew)
  })
  const names = ['a', 'b', 'c']

  function randomState(): DocumentState {
    let state = set(undefined, { a: random.int(3) }, random.pick(clocks))
    for (let i = random.int(6); i > 0; i--) {
      const clock = random.pick(clocks)
      const choice = random.next()
      if (!exists(state) || choice < 0.3) state = set(state, Object.fromEntries(names.filter(() => random.chance(0.6)).map((name) => [name, random.int(3)])), clock)
      else if (choice < 0.8) state = update(state, { [random.pick(names)]: random.chance(0.2) ? undefined : random.int(3) }, clock)
      else state = deleteDocument(state, clock)
    }
    return state
  }

  /** Two entries with one stamp should not exist, but must not make devices diverge either. */
  function withConflictingStamps(state: DocumentState, other: DocumentState): DocumentState {
    const fields = new Map<string, Entry>(state.fields)
    for (const [name, [stamp]] of other.fields) if (fields.has(name)) fields.set(name, [stamp, random.pick([1, '1', 'é', { b: 1, a: [2] }])])
    return { ...state, fields }
  }

  test('does not depend on the order, the grouping or the number of times', () => {
    for (let i = 0; i < 20_000; i++) {
      now += random.int(3)
      const x = randomState()
      const y = random.chance(0.1) ? withConflictingStamps(randomState(), x) : randomState()
      const z = randomState()
      if (!isSame(merge(x, y), merge(y, x))) expect.fail(`not commutative: ${serializeState(x)} ${serializeState(y)}`)
      if (!isSame(merge(merge(x, y), z), merge(x, merge(y, z)))) expect.fail(`not associative: ${[x, y, z].map(serializeState).join(' ')}`)
      const merged = merge(x, y)
      if (!isSame(merge(merged, y), merged)) expect.fail(`not idempotent: ${serializeState(x)} ${serializeState(y)}`)
    }
  })
})

describe('edits', () => {
  test('a stamp is greater than all those the device has seen, even with a late clock', () => {
    const late = at(1000)
    late.observe(at(5000, 'f'.repeat(16)).next())
    expect(late.next() > at(5000, 'f'.repeat(16)).next()).toBe(true)
  })

  test('the counter of a stamp does not overflow', () => {
    const clock = at(1000)
    let previous = clock.next()
    for (let i = 0; i < 70_000; i++) {
      const stamp = clock.next()
      if (!(stamp > previous) || stamp.length !== 32) expect.fail(`${previous} then ${stamp}`)
      previous = stamp
    }
  })

  test('setting a document only stamps the fields that change', () => {
    const before = set(undefined, { title: 'A', tags: { x: 1, y: 2 } }, at(1000))
    const after = set(before, { title: 'B', tags: { y: 2, x: 1 } }, at(2000))
    expect(after.fields.get('tags')).toBe(before.fields.get('tags'))
    expect(after.fields.get('title')![0] > before.fields.get('title')![0]).toBe(true)
    expect(set(after, { title: 'B', tags: { x: 1, y: 2 } }, at(3000))).toBe(after)
  })

  test('a field missing from the new content is removed, as is an undefined one in an update', () => {
    const state = set(undefined, { a: 1, b: null, c: 3 }, at(1000))
    expect(contentOf(set(state, { a: 1 }, at(2000)))).toEqual({ a: 1 })
    expect(contentOf(update(state, { a: undefined }, at(2000)))).toEqual({ b: null, c: 3 })
  })

  test('setting a deleted document brings back none of its old fields', () => {
    const state = set(undefined, { a: 1, b: 2 }, at(1000))
    const deleted = deleteDocument(state, at(2000))
    expect(contentOf(deleted)).toBeNull()
    expect(contentOf(merge(set(deleted, { a: 3 }, at(3000)), state))).toEqual({ a: 3 })
  })

  test('updating a document that does not exist is refused', () => {
    expect(() => update(undefined, { a: 1 }, at(1000))).toThrow('There is no document notes/n1')
    expect(() => update(deleteDocument(set(undefined, {}, at(1000)), at(2000)), { a: 1 }, at(3000))).toThrow('no document')
  })

  test('an app that changes an object it gave or received does not change the document', () => {
    const tags = ['x']
    const state = set(undefined, { tags }, at(1000))
    tags.push('y')
    ;(contentOf(state)!.tags as string[]).push('z')
    expect(contentOf(state)).toEqual({ tags: ['x'] })

    const content = contentOf(state) as { tags: string[] }
    content.tags.push('new')
    expect(contentOf(set(state, content, at(2000)))).toEqual({ tags: ['x', 'new'] })
  })

  test('names that mean something in JavaScript are ordinary fields', () => {
    const content = JSON.parse('{"__proto__":{"x":1},"constructor":2,"toString":3}') as JsonObject
    const state = parseState(serializeState(set(undefined, content, at(1000)))) as DocumentState
    expect(JSON.stringify(contentOf(state))).toBe('{"__proto__":{"x":1},"constructor":2,"toString":3}')
  })

  test.each([
    ['a function', () => 1], ['a date', new Date()], ['NaN', NaN], ['Infinity', Infinity], ['a bigint', 1n], ['half an emoji', '\ud83d'],
    ['undefined in an array', [undefined]], ['a map', new Map()],
  ])('%s is refused instead of being stored as something else', (_, value) => {
    expect(() => set(undefined, { value } as never, at(1000))).toThrow(TypeError)
  })

  test.each(['', 'a/b', 'é', 'a'.repeat(65)])('the collection name "%s" is refused', (name) => {
    expect(() => setContent(undefined, name, 'n1', {}, at(1000))).toThrow('Invalid collection name')
  })

  test.each(['', 'a\0b', 'é'.repeat(129)])('the document id "%s" is refused', (id) => {
    expect(() => setContent(undefined, 'notes', id, {}, at(1000))).toThrow('Invalid document id')
  })
})

describe('reading a state', () => {
  const stamp = '01a2bc8592000000a1a1a1a1a1a1a1a1'
  const valid = { v: 1, collection: 'notes', id: 'n1', created: stamp, fields: { a: [stamp, 1], b: [stamp] } }
  const nested = (depth: number) => JSON.parse('['.repeat(depth) + ']'.repeat(depth))

  test('accepts what it writes', () => {
    expect(contentOf(parseState(JSON.stringify(valid)) as DocumentState)).toEqual({ a: 1 })
  })

  test('says when a later version wrote it, whatever it contains', () => {
    expect(parseState('{"v":2,"anything":true}')).toBe('newer')
  })

  test.each([
    ['not JSON', '{'], ['an array', '[]'], ['no version', { ...valid, v: undefined }], ['version 0', { ...valid, v: 0 }],
    ['a collection with a slash', { ...valid, collection: 'a/b' }], ['no id', { ...valid, id: undefined }],
    ['an uppercase stamp', { ...valid, created: stamp.toUpperCase() }], ['a short stamp', { ...valid, deleted: stamp.slice(1) }],
    ['fields in an array', { ...valid, fields: [] }], ['an entry without stamp', { ...valid, fields: { a: [1] } }],
    ['an entry that is too long', { ...valid, fields: { a: [stamp, 1, 2] } }],
    ['a number out of range', JSON.stringify(valid).replace(',1]', ',1e400]')],
    ['a value nested too deeply', { ...valid, fields: { a: [stamp, nested(101)] } }],
    ['a value nested enough to crash a reader', JSON.stringify(valid).replace(',1]', `,${'['.repeat(18_000)}${']'.repeat(18_000)}]`)],
  ])('ignores %s', (_, value) => {
    expect(parseState(typeof value === 'string' ? value : JSON.stringify(value))).toBeUndefined()
  })

  test('accepts 100 levels, and refuses to write more', () => {
    expect(parseState(JSON.stringify({ ...valid, fields: { a: [stamp, nested(100)] } }))).toBeTypeOf('object')
    expect(() => set(undefined, { a: nested(100) }, at(1000))).not.toThrow()
    expect(() => set(undefined, { a: nested(101) }, at(1000))).toThrow('nested too deeply')
  })
})
