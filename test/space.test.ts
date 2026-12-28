import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { describe, expect, test } from 'vitest'
import { dataCodec, publicSpaceCodec, spaceCodec } from '../src/codec.js'
import { NotAnEditorError } from '../src/errors.js'
import { decodeInvite, encodeInvite } from '../src/invite.js'
import type { NostrEvent } from '../src/nostr.js'
import { Replica } from '../src/replica.js'
import { spaceEventCodec, type SpaceInfo } from '../src/space-event.js'
import { SpaceOwner } from '../src/space-owner.js'
import { SpaceReplica } from '../src/space-replica.js'
import { Clock } from '../src/stamp.js'

const T = 1_800_000_000_000
const DAY = 86_400_000
const PROVIDERS = ['wss://one.example.com']
const newSecret = () => bytesToHex(generateSecretKey())

function createSpace({ isPublic = false } = {}) {
  const now = (): number => T
  const ownerSecret = newSecret()
  const owner = getPublicKey(hexToBytes(ownerSecret))
  const dataKey = generateSecretKey()
  const ownerDevice = () => {
    const replica = new Replica({ codecs: [dataCodec(dataKey)], clock: new Clock(undefined, now), now })
    return { replica, space: new SpaceOwner({ replica, codec: spaceEventCodec(owner, hexToBytes(ownerSecret)), now }) }
  }
  const { replica, space } = ownerDevice()
  const ownerSeat = newSecret()
  space.create({ name: 'Family', public: isPublic, providers: PROVIDERS, owner: ownerSecret, seat: ownerSeat })

  const { address_key: addressKey } = replica.get('$unbackend', `space:${owner}`)!
  const join = (seat?: string, clock = now, { isEmpty = false } = {}) => {
    const secretKey = seat === undefined ? undefined : hexToBytes(seat)
    const spaceCodecOfSeat = spaceEventCodec(owner, secretKey)
    const opened = spaceCodecOfSeat.open(space.event()!)
    if (opened.status !== 'ok' && !isEmpty) throw new Error(opened.status)
    const codec = isPublic ? publicSpaceCodec(secretKey) : spaceCodec(hexToBytes(addressKey as string), secretKey)
    const member = new SpaceReplica({ codec, spaceCodec: spaceCodecOfSeat, public: isPublic, clock: new Clock(undefined, clock), now: clock })
    if (seat === ownerSeat) member.renewSpace = () => false
    if (!isEmpty) member.receiveSpace(space.event()!)
    return member
  }
  const invite = (role: 'editor' | 'viewer') => {
    const secret = newSecret()
    const seat = space.addSeat(secret, { role, name: role })
    return { seat, secret: decodeInvite(encodeInvite({ owner, seat: secret, providers: PROVIDERS })).seat }
  }
  return { owner, ownerSecret, ownerSeat, space, replica, join, invite, ownerDevice }
}

/** Documents only. */
const send = (from: SpaceReplica, ...to: SpaceReplica[]) => {
  const events = from.events().filter(({ tags }) => tags[0]![1] !== '')
  for (const event of events) for (const replica of to) replica.receive(event)
  return events
}

describe('private space', () => {
  test('members share documents that the outside cannot read', () => {
    const { ownerSeat, space, join, invite } = createSpace()
    const editor = invite('editor')
    const viewer = invite('viewer')
    const [alice, bob, carol] = [join(ownerSeat), join(editor.secret), join(viewer.secret)]
    alice.set('groceries', 'saturday', { chocolate: true })
    const [event] = send(alice, bob, carol)
    expect(JSON.stringify([event, space.event()])).not.toMatch(/groceries|saturday|chocolate|Family/)

    bob.update('groceries', 'saturday', { bread: true })
    send(bob, alice, carol)
    for (const member of [alice, bob, carol]) expect(member.get('groceries', 'saturday')).toEqual({ chocolate: true, bread: true })
    expect(() => carol.update('groceries', 'saturday', { chocolate: false })).toThrow(NotAnEditorError)
    expect(() => join(newSecret())).toThrow('excluded')
  })

  test('receiving an edit does not make every member sign it again', () => {
    const { ownerSeat, join, invite } = createSpace()
    const [alice, bob] = [join(ownerSeat), join(invite('editor').secret)]
    alice.set('list', 'l1', { milk: true })
    const events = send(alice, bob)
    expect(send(bob).map(({ id }) => id)).toEqual(events.map(({ id }) => id))
  })

  test('a seat says that it is used, and only that seat can', () => {
    const { ownerSeat, join, invite } = createSpace()
    const [editor, viewer] = [invite('editor'), invite('viewer')]
    const [alice, bob, carol] = [join(ownerSeat), join(editor.secret), join(viewer.secret)]
    const arrived: string[] = []
    alice.onarrival = (seat) => arrived.push(seat)
    expect(alice.events()).toHaveLength(1)
    const events = [bob, carol].map((member) => member.events().find(({ pubkey }) => pubkey === member.author)!)
    expect(events.map(({ kind, tags, content }) => ({ kind, tags, content }))).toEqual([1, 2].map(() => ({ kind: 30079, tags: [['d', '']], content: '' })))
    const [hers, his] = events as [NostrEvent, NostrEvent]
    // As they come from a relay: nostr-tools marks the events it signed as valid.
    const forged = (changes: Partial<NostrEvent>): NostrEvent => JSON.parse(JSON.stringify({ ...hers, ...changes }))
    alice.receive(forged({ sig: his.sig }))
    alice.receive(forged({ pubkey: his.pubkey }))
    alice.receive(finalizeEvent({ kind: 30079, created_at: T / 1000, tags: [['d', '']], content: 'x' }, hexToBytes(viewer.secret)))
    alice.receive(finalizeEvent({ kind: 30079, created_at: T / 1000, tags: [['d', '']], content: '' }, hexToBytes(newSecret())))
    expect(arrived).toEqual([])
    for (const event of events) alice.receive(event)
    expect(arrived).toEqual([editor.seat, viewer.seat])
    const again = join(viewer.secret)
    again.receive(his)
    expect(again.events()).toContainEqual(his)
  })

  test('a seat says it once, after the list of members, and only to the relays of the space', () => {
    const { owner, ownerSeat, space, replica, join, invite } = createSpace()
    const [editor, viewer, other] = [invite('editor'), invite('viewer'), invite('viewer')]
    const [alice, bob, carol] = [join(ownerSeat), join(editor.secret), join(viewer.secret)]
    bob.set('list', 'l1', { milk: true })
    expect(bob.events().map(({ pubkey, tags }) => [pubkey, tags[0]![1] === ''])).toEqual([[owner, true], [editor.seat, true], [editor.seat, false]])
    expect(carol.events().map(({ pubkey }) => pubkey)).toEqual([owner, viewer.seat])
    for (const member of [bob, carol]) expect(member.outgoing({ scope: 'guide' }).map(({ event }) => event.pubkey)).toEqual([owner])

    const askedBy = (member: SpaceReplica) => member.channels('all')[0]!.filters.filter((filter) => filter['#d']).map(({ authors }) => authors)
    expect(askedBy(alice)).toEqual([[viewer.seat, other.seat].sort()])
    expect(askedBy(carol)).toEqual([[viewer.seat]])
    expect(askedBy(bob)).toEqual([])

    const arrival = carol.events()[1]!
    expect([...carol.channels('all')[0]!.known()]).toContainEqual(arrival)
    expect(carol.renew(arrival)).toBe(false)
    expect(carol.renew(arrival, arrival.created_at + 5)).toBe(true)
    expect(carol.events()[1]).toMatchObject({ pubkey: viewer.seat, content: '', created_at: arrival.created_at + 6 })

    space.noteArrival(viewer.seat)
    const documents = replica.events()
    space.noteArrival(viewer.seat)
    expect(replica.events()).toEqual(documents)
  })

  test('a removed member cannot read what comes next', () => {
    const { ownerSeat, space, join, invite } = createSpace()
    const removed = invite('editor')
    const [alice, bob] = [join(ownerSeat), join(removed.secret)]
    space.removeSeat(removed.seat)
    for (const member of [alice, bob]) member.receiveSpace(space.event()!)
    expect(bob.role).toBeUndefined()
    alice.set('list', 'l1', { secret: 1 })
    send(alice, bob)
    expect(bob.get('list', 'l1')).toBeNull()
    expect(() => space.addSeat(removed.secret, { role: 'editor' })).toThrow('added twice')
    expect(() => space.setRole(removed.seat, 'editor')).toThrow('no document')
  })

  test('before a removal, the owner can publish what only the removed member had published', () => {
    const { ownerSeat, space, join, invite } = createSpace()
    const leaving = invite('editor')
    const [alice, bob] = [join(ownerSeat), join(leaving.secret)]
    bob.set('list', 'l1', { milk: true })
    send(bob, alice)
    alice.handOver([leaving.seat])
    space.removeSeat(leaving.seat)
    alice.receiveSpace(space.event()!)
    const handover = alice.outgoing().map(({ event }) => event)
    expect(handover.map(({ tags }) => tags[0]![1] === '')).toEqual([false, true])
    const newcomer = join(invite('viewer').secret)
    for (const event of handover) newcomer.receive(event)
    expect(newcomer.get('list', 'l1')).toEqual({ milk: true })
    alice.isListWrong = true
    expect(alice.outgoing().map(({ event }) => event.tags[0]![1] === '')).toEqual([false])
  })

  test('what is handed over has nothing that the removed member did not see', () => {
    const { ownerSeat, space, join, invite } = createSpace()
    const leaving = invite('editor')
    const [alice, bob] = [join(ownerSeat), join(leaving.secret)]
    bob.set('list', 'l1', { milk: true })
    const [published] = send(bob)
    alice.receive(published!, PROVIDERS[0])
    alice.update('list', 'l1', { secret: 1 })
    alice.handOver([leaving.seat])
    alice.isWaiting = true
    for (const { event } of alice.outgoing()) bob.receive(event)
    expect(bob.get('list', 'l1')).toEqual({ milk: true })

    space.removeSeat(leaving.seat)
    alice.receiveSpace(space.event()!)
    alice.isWaiting = false
    const newcomer = join(invite('viewer').secret)
    for (const { event } of alice.outgoing()) for (const member of [newcomer, bob]) member.receive(event)
    expect(newcomer.get('list', 'l1')).toEqual({ milk: true, secret: 1 })
    expect(bob.get('list', 'l1')).toEqual({ milk: true })
  })

  test('what was written after a removal stays hidden when a late device brings the removed member back', () => {
    const { ownerSeat, space, replica, join, invite, ownerDevice } = createSpace()
    const leaving = invite('editor')
    space.event()
    const late = ownerDevice()
    for (const event of replica.events()) late.replica.receive(event)
    const [alice, bob] = [join(ownerSeat), join(leaving.secret)]
    bob.set('list', 'l1', { milk: true })
    send(bob, alice)
    space.removeSeat(leaving.seat)
    alice.receiveSpace(space.event()!)
    alice.update('list', 'l1', { secret: 1 })
    expect(alice.outgoing().length).toBeGreaterThan(1)

    for (const name of ['one', 'two', 'three']) {
      late.space.update({ name })
      late.space.receive(late.space.event()!)
    }
    const old = late.space.event()!
    for (const member of [alice, bob]) member.receiveSpace(old)
    space.receive(old)
    expect([alice.info!.name, bob.role]).toEqual(['three', 'editor'])
    alice.isWaiting = true
    alice.handOver([leaving.seat])
    for (const { event } of alice.outgoing()) bob.receive(event)
    expect(bob.get('list', 'l1')).toEqual({ milk: true })
  })

  test.each([[[0, 1]], [[1, 0]]])('someone who was removed stays out, whichever provider answers first (%s)', (order) => {
    const { ownerSeat, space, join, invite } = createSpace()
    const removed = invite('editor')
    const lists = [space.event()!]
    const [alice, bob] = [join(ownerSeat), join(removed.secret)]
    bob.set('list', 'l1', { milk: true })
    const events = [...send(bob, alice)]
    space.removeSeat(removed.seat)
    lists.push(space.event()!)
    const laptop = join(removed.secret, undefined, { isEmpty: true })
    for (const i of order) laptop.receiveSpace(lists[i]!, PROVIDERS[0])
    for (const event of events) laptop.receive(event)
    expect([laptop.role, laptop.isOutside, laptop.spaceEvent!.id]).toEqual([undefined, true, lists[1]!.id])
    expect(laptop.get('list', 'l1')).toEqual({ milk: true })
    expect(laptop.outgoing()).toEqual([])
  })

  test('a relay is cleaned again if a list brought the removed member back', () => {
    const { space, invite } = createSpace()
    const { seat } = invite('editor')
    const old = space.event()!
    space.removeSeat(seat)
    space.receive(space.event()!)
    space.noteClean(seat, PROVIDERS)
    space.receive(space.event()!)
    expect(space.former()).toMatchObject([{ seat, clean: PROVIDERS }])
    space.receive(old)
    expect(space.former()).toMatchObject([{ seat, clean: [] }])
  })

  test('what a removed member may have the key of is not safe', () => {
    const { owner, ownerSecret, space, invite } = createSpace()
    const [one, two] = [invite('viewer'), invite('viewer')]
    const infoOf = () => {
      space.receive(space.event()!)
      const opened = spaceEventCodec(owner, hexToBytes(ownerSecret)).open(space.event()!)
      return opened.status === 'ok' ? opened.info : undefined
    }
    const before = infoOf()!
    expect(space.isSafe(before)).toBe(true)
    space.removeSeat(one.seat)
    expect(space.isSafe(before)).toBe(false)
    const after = infoOf()!
    expect(space.isSafe(after)).toBe(true)
    space.removeSeat(two.seat)
    expect([space.isSafe(before), space.isSafe(after)]).toEqual([false, false])
  })

  test('an event that arrives before its key is read once the key is there', () => {
    const { ownerSeat, space, join, invite } = createSpace()
    const removed = invite('viewer')
    const editor = invite('editor')
    const [alice, bob] = [join(ownerSeat), join(editor.secret)]
    space.removeSeat(removed.seat)
    alice.receiveSpace(space.event()!)
    alice.set('list', 'l1', { milk: true })
    send(alice, bob)
    expect(bob.get('list', 'l1')).toBeNull()
    bob.receiveSpace(space.event()!)
    expect(bob.get('list', 'l1')).toEqual({ milk: true })
  })

  test('a device of the owner that misses a content key waits, then replaces it if nobody has it', () => {
    const { space, replica, invite, ownerDevice } = createSpace()
    const first = space.event()!
    const other = ownerDevice()
    for (const event of replica.events()) other.replica.receive(event)
    const member = invite('editor')
    space.removeSeat(member.seat)
    other.space.receive(space.event()!)
    expect(other.space.event()).toBeUndefined()
    const replacement = other.space.event({ isUpToDate: true })!
    expect(replacement.created_at).toBeGreaterThan(first.created_at)
  })

  test.each([false, true])('a list made from documents that are lost is replaced, without those it left out (public: %s)', (isPublic) => {
    const { space, replica, invite, ownerDevice } = createSpace({ isPublic })
    const [removed, kept] = [invite('editor'), invite('editor')]
    space.event()
    const other = ownerDevice()
    for (const event of replica.events()) other.replica.receive(event)
    space.removeSeat(removed.seat)
    const list = space.event()!
    other.space.receive(list)
    // Its own list has a later date, and does not know about the removal.
    other.space.update({ name: 'Home' })
    expect(other.space.matches(undefined)).toBe(false)
    expect(other.space.event()).toBeUndefined()
    const replacement = other.space.event({ isUpToDate: true })!
    expect(replacement.created_at).toBeGreaterThan(list.created_at)
    expect([...other.space.members().keys()]).toEqual(expect.arrayContaining([kept.seat]))
    expect(other.space.members().has(removed.seat)).toBe(false)
    // It is not strange a second time.
    other.space.receive(list)
    expect(other.space.event()!.id).toBe(replacement.id)
  })

  test('a list that cannot be explained counts, even if it is not the latest', () => {
    const { space, replica, invite, ownerDevice } = createSpace()
    const removed = invite('viewer')
    space.event()
    const other = ownerDevice()
    for (const event of replica.events()) other.replica.receive(event)
    space.removeSeat(removed.seat)
    const strange = space.event()!
    for (const name of ['one', 'two', 'three']) {
      other.space.update({ name })
      other.space.receive(other.space.event()!)
    }
    expect(other.space.event()!.created_at).toBeGreaterThan(strange.created_at)
    other.space.receive(strange)
    expect(other.space.event()).toBeUndefined()
    for (const event of replica.events()) other.replica.receive(event)
    expect(other.space.members().has(removed.seat)).toBe(false)
    expect(other.space.event()).toBeDefined()
  })

  test('a space event written by a later version is never replaced', () => {
    const { ownerSecret, space } = createSpace()
    const current = space.event()!
    space.receive(finalizeEvent({ kind: 30079, created_at: current.created_at + 9, tags: [['d', '']], content: '{"v":2}' }, hexToBytes(ownerSecret)))
    space.addSeat(newSecret(), { role: 'editor' })
    expect(space.event({ isUpToDate: true })).toBeUndefined()
  })

  test('the largest space event stays under the limit of common relays', () => {
    const { ownerSecret, owner } = createSpace()
    const seats = Array.from({ length: 100 }, () => getPublicKey(generateSecretKey()))
    const info: SpaceInfo = {
      public: false,
      name: 'é'.repeat(32),
      members: new Map(seats.map((seat) => [seat, { role: 'editor', name: 'é'.repeat(32) }])),
      contentKeys: Array.from({ length: 50 }, newSecret),
      addressKey: newSecret(),
      providers: Array.from({ length: 10 }, (_, i) => `wss://a-rather-long-name-for-a-relay-${i}.example.com`),
    }
    const codec = spaceEventCodec(owner, hexToBytes(ownerSecret))
    const event = codec.seal(info, 1)
    expect(JSON.stringify(['EVENT', event]).length).toBeLessThanOrEqual(65_536)
    expect(codec.open(event)).toMatchObject({ status: 'ok', info })
  })
})

describe('devices that are lost or have a wrong clock', () => {
  test('a document or a list that was deleted is signed again after the deletion, even by a late clock', () => {
    const { ownerSeat, space, join } = createSpace()
    const alice = join(ownerSeat)
    alice.set('list', 'l1', { milk: true })
    const [event] = send(alice)
    expect(alice.renew(event!, event!.created_at + 100)).toBe(true)
    expect(send(alice)[0]!.created_at).toBeGreaterThan(event!.created_at + 100)
    const list = space.event()!
    expect(space.renew(list.created_at + 100)!.created_at).toBeGreaterThan(list.created_at + 100)
  })

  test.each(['the same seat', 'another seat'])('an edit that only an older event of %s carries is not lost when a newer one replaces it', (author) => {
    const { ownerSeat, join, invite } = createSpace()
    const editor = invite('editor').secret
    const [phone, laptop] = [join(ownerSeat, () => T - 60_000), join(ownerSeat)]
    const witness = author === 'the same seat' ? laptop : join(editor)
    phone.set('list', 'l1', { milk: true })
    laptop.set('list', 'l1', { bread: true })
    send(laptop, witness)
    const [older] = send(phone, witness)
    expect(older!.created_at).toBeLessThan(laptop.events()[1]!.created_at)

    const newcomer = join(editor)
    send(witness, newcomer)
    expect(newcomer.get('list', 'l1')).toEqual({ milk: true, bread: true })
  })

  test('an editor sends the events of the others to the relays that lack them, a viewer does not', () => {
    const { ownerSeat, join, invite } = createSpace()
    const editor = invite('editor')
    const viewer = invite('viewer')
    const [alice, bob, carol] = [join(ownerSeat), join(editor.secret), join(viewer.secret)]
    alice.set('list', 'l1', { milk: true })
    const [event] = send(alice, bob, carol)
    expect(bob.events().map(({ id }) => id)).toContain(event!.id)
    expect(send(carol)).toEqual([])
  })

  test('edits made while the clock was days ahead reach the others once it is right', () => {
    let offset = 3 * DAY
    const { ownerSeat, join, invite } = createSpace()
    const [alice, bob] = [join(ownerSeat, () => T + offset), join(invite('editor').secret)]
    alice.set('list', 'l1', { milk: true, bread: false })
    alice.update('list', 'l1', { bread: true })
    send(alice, bob)
    expect(bob.get('list', 'l1')).toBeNull()
    offset = 0
    send(alice, bob)
    expect(bob.get('list', 'l1')).toEqual({ milk: true, bread: true })
    alice.update('list', 'l1', { milk: false })
    send(alice, bob)
    expect(bob.get('list', 'l1')).toEqual({ milk: false, bread: true })
  })

  test('a clock that is suddenly late does not send edits back in time', () => {
    let offset = 0
    const { ownerSeat, join, invite } = createSpace()
    const editor = invite('editor').secret
    const [alice, bob] = [join(ownerSeat, () => T + offset), join(editor)]
    bob.set('list', 'l1', { milk: true })
    send(bob, alice)
    alice.update('list', 'l1', { milk: false })
    const edited = alice.state('list', 'l1')
    offset = -3 * DAY
    send(alice, bob)
    expect(alice.state('list', 'l1')).toEqual(edited)
    expect(bob.get('list', 'l1')).toEqual({ milk: false })
  })
})

describe('public space', () => {
  test('anyone can read it, only editors can write', () => {
    const { owner, ownerSeat, space, join } = createSpace({ isPublic: true })
    const [author, visitor] = [join(ownerSeat), join()]
    author.set('posts', 'hello', { title: 'Hello' })
    const [event] = send(author, visitor)
    expect(event!.tags).toEqual([['d', 'posts/hello'], ['c', 'posts']])
    expect(visitor.get('posts', 'hello')).toEqual({ title: 'Hello' })
    expect(visitor.info).toMatchObject({ name: 'Family', public: true })
    expect(() => visitor.set('posts', 'x', {})).toThrow(NotAnEditorError)
    expect(visitor.events()).toEqual([])
    expect(() => space.addSeat(newSecret(), { role: 'viewer' })).toThrow('already read')
    expect(spaceEventCodec(owner).open(space.event()!).status).toBe('ok')
  })

  test('its list says which key documents it comes from, and hides nothing', () => {
    const { ownerSeat, space, join, invite } = createSpace({ isPublic: true })
    const member = invite('editor')
    const keysOf = (event: NostrEvent) => JSON.parse(event.content).keys
    const [first] = [keysOf(space.event()!)]
    expect(first).toHaveLength(1)
    space.removeSeat(member.seat)
    const second = keysOf(space.event()!)
    expect(second).toHaveLength(1)
    expect(second).not.toEqual(first)
    const author = join(ownerSeat)
    author.set('posts', 'hello', { title: 'Hello' })
    expect(send(author)[0]!.content).toContain('Hello')
  })

  test('a list with two owners is invalid', () => {
    const { owner, ownerSecret, space, invite } = createSpace({ isPublic: true })
    const { seat } = invite('editor')
    const event = space.event()!
    const content = JSON.parse(event.content)
    expect(spaceEventCodec(owner).open(event).status).toBe('ok')
    content.members[seat].role = 'owner'
    const { kind, created_at, tags } = event
    const wrong = finalizeEvent({ kind, created_at, tags, content: JSON.stringify(content) }, hexToBytes(ownerSecret))
    expect(spaceEventCodec(owner).open(wrong).status).toBe('invalid')
  })

  test('the names of the members stay private', () => {
    const { space } = createSpace({ isPublic: true })
    space.addSeat(newSecret(), { role: 'editor', name: 'Alice' })
    expect(space.event()!.content).not.toContain('Alice')
  })

  test('a device of a private space ignores an event that makes it public, and the reverse', () => {
    const { ownerSecret, ownerSeat, join, space } = createSpace()
    const member = join(ownerSeat)
    const before = space.event()!
    const content = JSON.stringify({ v: 1, public: true, name: 'x', keys: ['ab'.repeat(32)], members: { [getPublicKey(hexToBytes(ownerSeat))]: { role: 'editor' } }, providers: [] })
    member.receiveSpace(finalizeEvent({ kind: 30079, created_at: before.created_at + 9, tags: [['d', '']], content }, hexToBytes(ownerSecret)))
    expect(member.info!.public).toBe(false)
  })

  test('an event whose tags do not match its content is ignored', () => {
    const { ownerSeat, join } = createSpace({ isPublic: true })
    const [author, visitor] = [join(ownerSeat), join()]
    author.set('posts', 'hello', { title: 'Hello' })
    const [{ content, created_at, kind }] = send(author) as [NostrEvent]
    const forge = (tags: string[][]) => visitor.receive(finalizeEvent({ kind, created_at, tags, content }, hexToBytes(ownerSeat)))
    forge([['d', 'posts/other'], ['c', 'posts']])
    forge([['d', 'posts/hello'], ['c', 'other']])
    forge([['d', 'posts/hello']])
    expect(visitor.states('posts')).toEqual([])
  })

  test('the limit applies to the whole message, where quotes are escaped twice', () => {
    const { ownerSeat, join } = createSpace({ isPublic: true })
    const author = join(ownerSeat)
    expect(() => author.set('posts', 'hello', { body: '"'.repeat(20_000) })).toThrow('too large')
    author.set('posts', 'hello', { body: '"'.repeat(16_000) })
    expect(JSON.stringify(['EVENT', send(author)[0]]).length).toBeLessThanOrEqual(65_536)
  })
})
