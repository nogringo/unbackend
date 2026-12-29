import { bech32m } from '@scure/base'

/** Text that people copy: the prefix says what it is, and the checksum finds the mistakes. */
export const encodeCode = (prefix: string, bytes: Uint8Array): string => bech32m.encode(prefix, bech32m.toWords(bytes), false)

/** Gives nothing if the code is something else, or has a mistake. */
export function decodeCode(prefix: string, code: string): Uint8Array | undefined {
  try {
    const decoded = bech32m.decodeToBytes(code.trim(), false)
    return decoded.prefix === prefix ? decoded.bytes : undefined
  } catch {
    return undefined
  }
}
