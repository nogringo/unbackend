import { exists, type DocumentState } from './state.js'
import { stampTime } from './stamp.js'
import { MEMBER, type RelayUse } from './sync.js'
import { isFileServerUrl, isProviderUrl, isRelayUrl } from './url.js'

/** The document that holds the choice of the user (section 12). */
export const PROVIDERS_ID = 'providers'

/** A former provider can hold edits that nobody else read, and devices that did not hear about the new ones. */
const LEAVING: RelayUse = { read: 'all', write: 'guide', isLast: true }
/** A default provider that the user replaced: new devices still start there. */
const GUIDE: RelayUse = { read: 'guide', write: 'guide' }

/** In seconds. A provider that does not come back cannot be waited for forever. */
export const GIVE_UP_AFTER = 30 * 24 * 60 * 60

/** What this device did with each relay. A number is the time since when it tries to leave it, in seconds. */
export type KnownRelays = { readonly [url: string]: 'used' | 'left' | number }

/** What former relays hold for another key was not read yet. */
export const readAgain = (known: KnownRelays): KnownRelays => Object.fromEntries(Object.keys(known).map((url) => [url, 'used']))

/** What the user chose replaces the default relays, and the default file servers, each if there is at least one. */
export function chooseProviders(choice: DocumentState | undefined, defaults: readonly string[]): string[] {
  const chosen = choice && exists(choice) ? [...choice.fields].flatMap(([url, entry]) => (entry.length === 2 && isProviderUrl(url) ? [url] : [])) : []
  return [isRelayUrl, isFileServerUrl].flatMap((isRight) => {
    const urls = chosen.filter(isRight)
    return urls.length > 0 ? urls : defaults.filter(isRight)
  })
}

/** Relays, or file servers, that the user removed, and when, in seconds. */
export function removedProviders(choice: DocumentState | undefined, isRight: (url: string) => boolean): Map<string, number> {
  const removed = [...(choice?.fields ?? [])].filter(([url, entry]) => entry.length === 1 && isRight(url) && isProviderUrl(url))
  return new Map(removed.map(([url, [stamp]]) => [url, Math.floor(stampTime(stamp) / 1000)]))
}

export interface RelayPlan {
  readonly uses: ReadonlyMap<string, RelayUse>
  readonly known: KnownRelays
}

/** Decides what each relay is used for (section 12). `now` is in seconds. */
export function planRelays(choice: DocumentState | undefined, defaults: readonly string[], known: KnownRelays, now: number): RelayPlan {
  const members = chooseProviders(choice, defaults).filter(isRelayUrl)
  const removed = removedProviders(choice, isRelayUrl)
  const uses = new Map(members.map((url) => [url, MEMBER]))
  const next: Record<string, KnownRelays[string]> = Object.fromEntries(members.map((url) => [url, 'used']))
  for (const url of new Set([...defaults.filter(isRelayUrl), ...removed.keys(), ...Object.keys(known)])) {
    if (uses.has(url)) continue
    const status = known[url] ?? Math.min(now, removed.get(url) ?? now)
    const progress = status === 'used' ? now : status
    next[url] = progress
    if (typeof progress === 'number' && now - progress < GIVE_UP_AFTER) uses.set(url, LEAVING)
    else if (defaults.includes(url)) uses.set(url, GUIDE)
  }
  return { uses, known: next }
}
