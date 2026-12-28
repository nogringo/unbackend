import { PendingChangesError, type Database, type Space } from 'unbackend'
import { openDevice } from './device.js'
import { action, h, sheet } from './dom.js'

/** Every list, and what to do with this one. */
export async function openLists(db: Database, current: Space | undefined, show: (list: Space) => void): Promise<void> {
  const lists = h('ul', { className: 'lists' })
  for (const list of await db.spaces.all())
    lists.append(h('li', {}, h('button', {
      type: 'button', textContent: list.name || 'Loading', ariaCurrent: String(list === current), onclick: () => (show(list), dialog.close()),
    })))

  const name = h('input', { placeholder: 'Birthday, holidays...', required: true, maxLength: 40, ariaLabel: 'Name of the new list' })
  const create = h('form', { className: 'pair' }, name, h('button', { className: 'main', textContent: 'New list' }))
  create.onsubmit = async (event) => {
    event.preventDefault()
    show(await db.spaces.create({ name: name.value.trim() }))
    dialog.close()
  }

  const dialog = sheet('Your lists', lists, create, current && settingsOf(current, () => dialog.close()),
    h('button', { type: 'button', textContent: 'Backup and other devices', onclick: () => (dialog.close(), openDevice(db)) }))
}

function settingsOf(list: Space, close: () => void): HTMLElement {
  if (list.role !== 'owner')
    return h('section', {}, h('h3', { textContent: 'This list' }), action('Leave this list', async () => {
      try {
        await list.leave()
      } catch (error) {
        if (!(error instanceof PendingChangesError)) throw error
        throw new Error('Some of your changes were not sent yet. Leave once you are online.')
      }
      close()
    }, { question: 'Leave? You will need a new invite to come back.' }))

  const name = h('input', { value: list.name, required: true, maxLength: 40, ariaLabel: 'Name of this list' })
  const rename = h('form', { className: 'pair' }, name, h('button', { className: 'main', textContent: 'Rename' }))
  rename.onsubmit = async (event) => {
    event.preventDefault()
    await list.rename(name.value.trim())
    close()
  }
  return h('section', {}, h('h3', { textContent: 'This list' }), rename,
    action('Delete this list', async () => (close(), await list.erase()), { question: 'Delete it for everyone?' }))
}
