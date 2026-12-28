export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }
export type JsonObject = { readonly [key: string]: Json }

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Serializes as in RFC 8785 (JCS): equal values give equal strings. */
export function canonicalize(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (isObject(value)) {
    const members = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key] as Json)}`)
    return `{${members.join(',')}}`
  }
  return JSON.stringify(value)
}

export const isSameJson = (a: Json, b: Json): boolean => a === b || canonicalize(a) === canonicalize(b)

/** Without a limit, one crafted document would overflow the stack of every reader. */
export const MAX_JSON_DEPTH = 100

/** Throws unless the value survives a round trip through I-JSON (RFC 7493). */
export function assertJson(value: unknown, where = 'value', depth = 0): asserts value is Json {
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (typeof value === 'string' && value.isWellFormed()) return
  if (depth === MAX_JSON_DEPTH) throw new TypeError(`${where} is nested too deeply`)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertJson(value[i], `${where}[${i}]`, depth + 1)
    return
  }
  if (isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    for (const [key, member] of Object.entries(value)) {
      if (!key.isWellFormed()) throw new TypeError(`${where} has a key that is not valid Unicode`)
      assertJson(member, `${where}.${key}`, depth + 1)
    }
    return
  }
  throw new TypeError(`${where} cannot be stored as JSON`)
}

export function isJson(value: unknown): value is Json {
  try {
    assertJson(value)
    return true
  } catch {
    return false
  }
}

export const copyJson = <T extends Json>(value: T): T =>
  typeof value === 'object' && value !== null ? JSON.parse(JSON.stringify(value)) : value

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
