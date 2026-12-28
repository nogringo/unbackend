import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { NostrEvent } from '../../src/nostr.js'

interface Bound {
  readonly time: number
  readonly id: string
}

const isBefore = (event: NostrEvent, bound: Bound): boolean =>
  event.created_at < bound.time || (event.created_at === bound.time && event.id < bound.id.padEnd(64, '0'))

function varint(value: number): Uint8Array {
  const digits = [value % 128]
  for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) digits.unshift((rest % 128) + 128)
  return new Uint8Array(digits)
}

function fingerprint(events: readonly NostrEvent[]): string {
  let sum = 0n
  for (const { id } of events) sum += BigInt('0x' + bytesToHex(hexToBytes(id).toReversed()))
  const bytes = hexToBytes((sum % 2n ** 256n).toString(16).padStart(64, '0')).toReversed()
  return bytesToHex(sha256(concatBytes(bytes, varint(events.length))).slice(0, 16))
}

/** The relay side of NIP-77, in its simplest valid form: a range that differs is answered with all its ids. */
export function answerNegentropy(events: readonly NostrEvent[], query: string): string {
  const bytes = hexToBytes(query)
  let position = 1
  const read = (length: number) => bytes.slice(position, (position += length))
  const readVarint = () => {
    for (let value = 0; ; ) {
      const byte = read(1)[0]!
      value = value * 128 + (byte & 127)
      if (byte < 128) return value
    }
  }
  const sorted = events.toSorted((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
  const output: Uint8Array[] = [new Uint8Array([0x61])]
  let [timeIn, timeOut, start] = [0, 0, 0]
  while (position < bytes.length) {
    const encoded = readVarint()
    const time = encoded === 0 ? Infinity : (timeIn += encoded - 1)
    const id = bytesToHex(read(readVarint()))
    let end = start
    while (end < sorted.length && isBefore(sorted[end]!, { time, id })) end++
    const range = sorted.slice(start, end)
    start = end
    const mode = readVarint()
    let differs = false
    if (mode === 1) differs = bytesToHex(read(16)) !== fingerprint(range)
    if (mode === 2) {
      read(readVarint() * 32)
      differs = true
    }
    const encodedOut = time === Infinity ? varint(0) : varint(time - timeOut + 1)
    if (time !== Infinity) timeOut = time
    output.push(encodedOut, varint(id.length / 2), hexToBytes(id), varint(differs ? 2 : 0))
    if (differs) output.push(varint(range.length), ...range.map((event) => hexToBytes(event.id)))
  }
  return bytesToHex(concatBytes(...output))
}
