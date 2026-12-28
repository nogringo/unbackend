import { randomBytes } from '@noble/hashes/utils.js'
import * as nip44 from 'nostr-tools/nip44'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import type { Signer } from '../src/identity.js'

export interface TestSigner extends Signer {
  readonly pubkey: string
  readonly secretKey: Uint8Array
  /** What the user was asked, in order. */
  readonly requests: string[]
  refuses: boolean
}

/** Like the browser extensions that hold the key of an identity. */
export function createSigner(secretKey = generateSecretKey(), random: (length: number) => Uint8Array = randomBytes): TestSigner {
  const pubkey = getPublicKey(secretKey)
  const requests: string[] = []
  const ask = async <T>(request: string, answer: () => T): Promise<T> => {
    requests.push(request)
    if (signer.refuses) throw new Error('the user said no')
    return answer()
  }
  const keyWith = (other: string) => nip44.getConversationKey(secretKey, other)
  const signer: TestSigner = {
    pubkey,
    secretKey,
    requests,
    refuses: false,
    getPublicKey: async () => pubkey,
    signEvent: (event) => ask(`sign ${event.kind}`, () => finalizeEvent({ ...event }, secretKey)),
    nip44: {
      encrypt: (other, text) => ask('encrypt', () => nip44.encrypt(text, keyWith(other), random(32))),
      decrypt: (other, content) => ask('decrypt', () => nip44.decrypt(content, keyWith(other))),
    },
  }
  return signer
}

