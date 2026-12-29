import { PendingChangesError, type Database } from 'unbackend'
import { action, copyable, h, sheet } from './dom.js'

// Not `groceries.code-shown`, which is about the codes of version 0.1: they do not work any more.
const CODE_SHOWN = 'groceries.recovery-code-shown'
export const hasBackup = () => localStorage.getItem(CODE_SHOWN) !== null

export const changes = (count: number): string => (count === 1 ? '1 change' : `${count} changes`)

export function openDevice(db: Database): void {
  const code = h('section', {},
    h('h3', { textContent: 'Your code' }),
    h('p', { textContent: 'It opens your lists on another device, and brings them back if you lose this one. Nobody can give you a new one, so keep it in your password manager.' }),
    action('Show my code', async () => {
      const text = await db.account.recoveryCode()
      localStorage.setItem(CODE_SHOWN, 'yes')
      code.lastElementChild!.replaceWith(copyable('Your code', text))
    }))

  const field = h('input', { required: true, placeholder: 'unbackendkey1...', autocomplete: 'off', ariaLabel: 'Code of your other device' })
  const problem = h('p', { className: 'problem', role: 'alert' })
  const restore = h('form', { className: 'pair' }, field, h('button', { className: 'main', textContent: 'Open' }))
  restore.onsubmit = async (event) => {
    event.preventDefault()
    try {
      await db.account.restore(field.value)
      localStorage.setItem(CODE_SHOWN, 'yes')
      dialog.close()
    } catch {
      problem.textContent = 'This is not a complete code. It starts with unbackendkey1.'
    }
  }

  const state = h('section')
  const signOut = async () => {
    try {
      await db.account.signOut()
    } catch (error) {
      if (!(error instanceof PendingChangesError)) throw error
      throw new Error('Some changes are only on this device. Sign out once you are online.')
    }
  }
  const dialog = sheet('Backup and other devices', code,
    h('section', {}, h('h3', { textContent: 'You have a code already' }), restore, problem),
    state,
    h('section', {},
      action('Sign out of this device', signOut, { question: 'Sign out? You need your code to come back.' }),
      action('Delete everything', () => db.account.erase(), { question: 'Delete your lists, on all your devices?' })))

  const stop = db.status.watch(({ pending, providers }) => {
    state.replaceChildren(
      h('h3', { textContent: 'Where your lists are kept' }),
      h('p', { textContent: pending === 0 ? 'Everything is sent.' : `${changes(pending)} to send.` }),
      h('ul', { className: 'providers' }, ...providers.map(({ url, state, reason }) =>
        h('li', { textContent: `${url}: ${state === 'connected' ? 'connected' : (reason ?? 'connecting')}` }))))
  })
  dialog.addEventListener('close', stop)
}
