// Opens the app without a network: in a shop, there is often none, or one that never answers.
const PATIENCE = 3000

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(clients.claim()))
self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method === 'GET' && new URL(request.url).origin === location.origin) event.respondWith(answer(request))
})

async function answer(request) {
  const cache = await caches.open('groceries')
  const known = await cache.match(request, { ignoreSearch: true, ignoreVary: true })
  // The name of the other files changes with what is in them.
  if (known && request.mode !== 'navigate') return known
  const latest = fetch(request, known && { signal: AbortSignal.timeout(PATIENCE) }).then((response) => {
    if (response.ok) void cache.put(request, response.clone())
    return response
  })
  return latest.catch((error) => {
    if (known) return known
    throw error
  })
}
