import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import * as nip44 from 'nostr-tools/nip44'
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import { deriveAddressKey, documentAddress } from './keys.js'
import { DATA_KIND, MAX_MESSAGE_BYTES, SPACE_KIND, tagValue, VANISH_KIND, type EventTemplate, type NostrEvent } from './nostr.js'
import { MAX_STATE_BYTES, parseState, pathOf, serializeState, type DocumentState } from './state.js'

export type Opened =
  | { readonly status: 'ok'; readonly state: DocumentState; readonly contentKey?: string | undefined }
  | { readonly status: 'newer' }
  | { readonly status: 'locked' }
  /** The author asked to erase everything. */
  | { readonly status: 'erased' }
  | { readonly status: 'invalid' }

/** Turns the state of a document into an event and back. */
export interface Codec {
  /** Public key that signs, absent for someone who only reads. */
  readonly author?: string | undefined
  /** The `d` tag of a document. */
  address(collection: string, id: string): string
  fits(state: DocumentState): boolean
  seal(state: DocumentState, createdAt: number, contentKey?: string): NostrEvent
  open(event: NostrEvent, contentKeys?: readonly string[]): Opened
  /** Signs something else than a document. */
  sign?(template: EventTemplate): NostrEvent
}

const fitsEncrypted = (state: DocumentState): boolean => utf8ToBytes(serializeState(state)).length <= MAX_STATE_BYTES

const INVALID: Opened = { status: 'invalid' }

function openText(text: string, isInPlace: (state: DocumentState) => boolean, contentKey?: string): Opened {
  const state = parseState(text)
  if (state === 'newer') return { status: 'newer' }
  return state && isInPlace(state) ? { status: 'ok', state, contentKey } : INVALID
}

function decrypt(content: string, key: Uint8Array): string | undefined {
  try {
    return nip44.decrypt(content, key)
  } catch {
    return undefined
  }
}

function requireSeat(secretKey: Uint8Array | undefined): Uint8Array {
  if (!secretKey) throw new Error('Writing in a space takes a seat')
  return secretKey
}

/** The user's own data (section 3). */
export function dataCodec(secretKey: Uint8Array): Codec {
  const author = getPublicKey(secretKey)
  const conversationKey = nip44.getConversationKey(secretKey, author)
  const addressKey = deriveAddressKey(secretKey)
  const address = (collection: string, id: string) => documentAddress(addressKey, collection, id)
  return {
    author,
    address,
    sign: (template) => finalizeEvent(template, secretKey),
    fits: fitsEncrypted,
    seal: (state, createdAt) =>
      finalizeEvent(
        {
          kind: DATA_KIND,
          created_at: createdAt,
          tags: [['d', address(state.collection, state.id)]],
          content: nip44.encrypt(serializeState(state), conversationKey),
        },
        secretKey,
      ),
    open: (event) => {
      if (event.pubkey !== author || !verifyEvent(event)) return INVALID
      if (event.kind === VANISH_KIND) return { status: 'erased' }
      if (event.kind !== DATA_KIND) return INVALID
      const text = decrypt(event.content, conversationKey)
      if (text === undefined) return INVALID
      return openText(text, (state) => tagValue(event, 'd') === address(state.collection, state.id))
    },
  }
}

/** The documents of a private space (section 10.3). Before the address key is known, no document has an address. */
export function spaceCodec(addressKey: Uint8Array | (() => Uint8Array | undefined), seatSecretKey?: Uint8Array): Codec {
  const address = (collection: string, id: string) => {
    const key = typeof addressKey === 'function' ? addressKey() : addressKey
    return key ? documentAddress(key, collection, id) : ''
  }
  return {
    author: seatSecretKey && getPublicKey(seatSecretKey),
    ...(seatSecretKey && { sign: (template: EventTemplate) => finalizeEvent(template, seatSecretKey) }),
    address,
    fits: fitsEncrypted,
    seal: (state, createdAt, contentKey) => {
      if (contentKey === undefined) throw new Error('The space has no content key')
      return finalizeEvent(
        {
          kind: SPACE_KIND,
          created_at: createdAt,
          tags: [['d', address(state.collection, state.id)]],
          content: nip44.encrypt(serializeState(state), hexToBytes(contentKey)),
        },
        requireSeat(seatSecretKey),
      )
    },
    open: (event, contentKeys = []) => {
      if (event.kind !== SPACE_KIND || !verifyEvent(event)) return INVALID
      for (const contentKey of contentKeys.toReversed()) {
        const text = decrypt(event.content, hexToBytes(contentKey))
        if (text !== undefined) return openText(text, (state) => tagValue(event, 'd') === address(state.collection, state.id), contentKey)
      }
      return { status: 'locked' }
    },
  }
}

/** The documents of a public space (section 10.8). */
export function publicSpaceCodec(seatSecretKey?: Uint8Array): Codec {
  const template = (state: DocumentState, createdAt: number) => ({
    kind: SPACE_KIND,
    created_at: createdAt,
    tags: [
      ['d', pathOf(state.collection, state.id)],
      ['c', state.collection],
    ],
    content: serializeState(state),
  })
  const blank = { id: bytesToHex(new Uint8Array(32)), pubkey: bytesToHex(new Uint8Array(32)), sig: bytesToHex(new Uint8Array(64)) }
  return {
    author: seatSecretKey && getPublicKey(seatSecretKey),
    ...(seatSecretKey && { sign: (template: EventTemplate) => finalizeEvent(template, seatSecretKey) }),
    address: pathOf,
    fits: (state) =>
      fitsEncrypted(state) && utf8ToBytes(JSON.stringify(['EVENT', { ...blank, ...template(state, 9_999_999_999) }])).length <= MAX_MESSAGE_BYTES,
    seal: (state, createdAt) => finalizeEvent(template(state, createdAt), requireSeat(seatSecretKey)),
    open: (event) => {
      if (event.kind !== SPACE_KIND || !verifyEvent(event)) return INVALID
      return openText(
        event.content,
        (state) => tagValue(event, 'd') === pathOf(state.collection, state.id) && tagValue(event, 'c') === state.collection,
      )
    },
  }
}
