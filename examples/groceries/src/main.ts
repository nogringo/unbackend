import '@fontsource/sansita/400.css'
import '@fontsource/sansita/700.css'
import '@fontsource/sansita/900.css'
import '@fontsource/sansita/900-italic.css'
import './style.css'
import { NoProviderError, open, SpaceUnavailableError, type Snapshot, type Space } from 'unbackend'
import { changes, hasBackup, openDevice } from './device.js'
import { action, byId, h, keyed } from './dom.js'
import { createRow, itemsOf, type Item } from './items.js'
import { openLists } from './lists.js'
import { openPeople, peopleOf, sticker, type Person } from './people.js'

// Without a choice, a server on the machine that serves this page: see the README.
const providers = import.meta.env.VITE_PROVIDERS?.split(/\s+/) ?? [`ws://${location.hostname}:10547`, `http://${location.hostname}:10547`]

const db = await open({ app: 'unbackend.example.groceries', providers, onclose: () => location.replace(location.pathname) })

const [title, crew, status, notice, clear] = [byId('title'), byId('people'), byId('status'), byId('notice'), byId('clear')]
const form = byId<HTMLFormElement>('add')
const field = form.querySelector('input')!

let list: Space | undefined
let items: readonly Snapshot<Item>[] = []
let people: ReadonlyMap<string, Person> = new Map()
let showItems: (items: readonly Snapshot<Item>[]) => void = () => {}
let stopList = () => {}
/** The invite that is being used, or that could not be. */
let joining: string | undefined

function show(next: Space | undefined): void {
  if (next === list) return render()
  stopList()
  list = next
  items = []
  people = new Map()
  byId('items').replaceChildren()
  if (list) {
    const shown = list
    history.replaceState(null, '', `#list=${shown.id}`)
    showItems = keyed(byId('items'), () => createRow(shown, () => people))
    const stops = [
      shown.watch(async () => {
        people = peopleOf(await shown.members.all())
        render()
      }),
      itemsOf(shown).watch((all) => {
        items = all
        render()
      }),
    ]
    stopList = () => stops.forEach((stop) => stop())
  }
  render()
}

function render(): void {
  title.textContent = list ? list.name || 'Loading' : 'Groceries'
  document.title = title.textContent
  crew.hidden = !list || people.size === 0
  crew.replaceChildren(...[...people.values()].map(sticker), h('span', { textContent: people.size < 2 ? 'Share' : '' }))
  crew.ariaLabel = `Who shops: ${[...people.values()].map(({ name }) => name).join(', ')}`
  form.hidden = joining !== undefined || (list !== undefined && list.role === null)
  showItems(items)
  const taken = items.filter(({ data }) => data.got !== undefined)
  clear.hidden = taken.length === 0 || form.hidden
  clear.textContent = taken.length === 1 ? 'Clear the one in the trolley' : `Clear the ${taken.length} in the trolley`
  if (joining === undefined) notice.replaceChildren(...explain())
}

function explain(): HTMLElement[] {
  if (list?.state === 'removed') return [h('p', { textContent: 'You are not in this list any more. This is what you saw last.' }), forget()]
  if (list?.state === 'closed') return [h('p', { textContent: 'This list was deleted by the person who made it. You still have this copy.' }), forget()]
  if (!list) return [h('p', { className: 'hello', textContent: 'Write the first thing you need. There is no account to create, and it works without a network.' }), device('You have a list on another device?')]
  if (items.length === 0) return [h('p', { textContent: list.name ? 'Nothing to buy.' : 'Looking for this list.' })]
  if (items.length >= 3 && !hasBackup()) return [device('Only this device can open your lists. Save your code.')]
  return []
}

const forget = () => action('Remove it from my lists', () => list!.leave({ force: true }))
const device = (textContent: string) => h('button', { type: 'button', textContent, onclick: () => openDevice(db) })

async function join(invite: string): Promise<void> {
  joining = invite
  notice.replaceChildren(h('p', { textContent: 'Opening the list you were invited to.' }))
  render()
  try {
    const joined = await db.spaces.join(invite)
    joining = undefined
    show(joined)
  } catch (error) {
    const { text, canRetry } = explainFailure(error)
    const leave = action('Go to my own lists', async () => {
      joining = undefined
      history.replaceState(null, '', location.pathname)
      await follow()
    })
    notice.replaceChildren(h('p', { textContent: text }), ...(canRetry ? [action('Try again', () => join(invite), { className: 'main' })] : []), leave)
  }
}

function explainFailure(error: unknown): { text: string; canRetry: boolean } {
  if (error instanceof NoProviderError) return { text: 'There is no connection to this list. Check your network.', canRetry: true }
  if (!(error instanceof SpaceUnavailableError)) return { text: 'This link is not complete. Copy it again.', canRetry: false }
  return {
    missing: { text: 'This list cannot be found. The link may be too recent, or too old.', canRetry: true },
    excluded: { text: 'This link does not work any more. Ask for a new one.', canRetry: true },
    erased: { text: 'This list was deleted.', canRetry: false },
    newer: { text: 'This list needs a newer version of the app. Reload the page.', canRetry: false },
  }[error.reason]
}

const inHash = (name: string) => new URLSearchParams(location.hash.slice(1)).get(name)

/** Shows what the address says. An invite stays there until it is used, in case the page is loaded again. */
async function follow(): Promise<void> {
  const invite = inHash('invite')
  if (invite) return invite === joining ? undefined : join(invite)
  const all = await db.spaces.all()
  const wanted = inHash('list') ?? list?.id
  show(all.find(({ id }) => id === wanted) ?? all[0])
}

title.onclick = () => openLists(db, list, show)
crew.onclick = () => openPeople(list!)
clear.onclick = () => Promise.all(items.filter(({ data }) => data.got !== undefined).map(({ id }) => itemsOf(list!).doc(id).delete()))
/** One at a time: the first item creates the list that the next ones go to. */
let adding: Promise<unknown> = Promise.resolve()

async function add(text: string): Promise<void> {
  if (!list) {
    show(await db.spaces.create({ name: 'Groceries' }))
    void navigator.storage?.persist()
  }
  await itemsOf(list!).add({ text })
  requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight }))
}

form.onsubmit = (event) => {
  event.preventDefault()
  const text = field.value.trim()
  field.value = ''
  if (!text) return
  adding = adding.then(() => add(text)).catch((error: Error) => {
    field.value ||= text
    status.textContent = error.message
  })
}

db.status.watch(({ connection, pending }) => {
  status.textContent = connection !== 'offline' ? '' : pending === 0 ? 'Offline. The list still works.' : `Offline. ${changes(pending)} will be sent later.`
})
window.addEventListener('hashchange', follow)
db.spaces.watch(follow)

/** Without a network, the next visit does it. */
async function keepApp(): Promise<void> {
  await navigator.serviceWorker.register('./sw.js')
  await navigator.serviceWorker.ready
  const loaded = performance.getEntriesByType('resource').map(({ name }) => name).filter((url) => url.startsWith(location.origin))
  await (await caches.open('groceries')).addAll(['./', ...new Set(loaded)])
}
if (import.meta.env.PROD && 'serviceWorker' in navigator) void keepApp().catch(() => {})
