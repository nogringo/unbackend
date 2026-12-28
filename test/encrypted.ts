import { expect } from 'vitest'
import type { NostrEvent } from '../src/nostr.js'

const SEALED = '[A-Za-z0-9+/]+={0,2}'
const DOCUMENT = new RegExp(`^${SEALED}$`)
const LIST = new RegExp(`^{"v":1,"seats":{("[0-9a-f]{64}":"${SEALED}",?)+},"info":"${SEALED}"}$`)

/** Looking for words is not enough: short ones appear by chance in what is encrypted. */
export function expectEncrypted(events: readonly NostrEvent[]): void {
  expect(events.length).toBeGreaterThan(0)
  for (const { tags, content } of events) {
    expect(tags).toEqual([['d', expect.stringMatching(/^([0-9a-f]{64})?$/)]])
    if (content !== '') expect(content).toMatch(tags[0]![1] === '' ? LIST : DOCUMENT)
  }
}
