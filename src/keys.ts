import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { decodeCode, encodeCode } from './bech32.js'

export const isHexKey = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

const derive = (secretKey: Uint8Array, info: string): Uint8Array =>
  hkdf(sha256, secretKey, utf8ToBytes('unbackend/v1'), utf8ToBytes(info), 32)

export const deriveAddressKey = (secretKey: Uint8Array): Uint8Array => derive(secretKey, 'address')

/** Signs the uploads of public files, so that they cannot be tied to the private data. */
export const derivePublicFileKey = (secretKey: Uint8Array): Uint8Array => derive(secretKey, 'public files')

export const documentAddress = (addressKey: Uint8Array, collection: string, id: string): string =>
  bytesToHex(hmac(sha256, addressKey, concatBytes(utf8ToBytes(collection), new Uint8Array(1), utf8ToBytes(id))))

const RECOVERY_CODE = 'unbackendkey'

export const encodeRecoveryCode = (secretKey: Uint8Array): string => encodeCode(RECOVERY_CODE, secretKey)

/** Refuses an `nsec`: the key of an identity must never become a data key (section 2.1). */
export function decodeRecoveryCode(code: string): Uint8Array {
  const secretKey = decodeCode(RECOVERY_CODE, code)
  if (secretKey?.length !== 32) throw new TypeError('This is not a recovery code')
  return secretKey
}
