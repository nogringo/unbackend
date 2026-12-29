export const isRelayUrl = (url: string): boolean => /^wss?:\/\//i.test(url)
export const isFileServerUrl = (url: string): boolean => /^https?:\/\//i.test(url)
export const isProviderUrl = (url: string): boolean => (isRelayUrl(url) || isFileServerUrl(url)) && URL.canParse(url)

/** As in section 12. */
export function normalizeProviderUrl(url: string): string {
  if (!isProviderUrl(url)) throw new TypeError(`${url} is not the address of a provider`)
  const { protocol, host, pathname, search } = new URL(url)
  return `${protocol}//${host}${pathname.replace(/\/+$/, '')}${search}`
}

export function normalizeRelayUrl(url: string): string {
  if (!isRelayUrl(url)) throw new TypeError(`${url} is not the address of a provider of data`)
  return normalizeProviderUrl(url)
}
