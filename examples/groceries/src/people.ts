import type { Space, SpaceMember } from 'unbackend'
import { action, copyable, h, sheet } from './dom.js'

export interface Person {
  readonly id: string
  readonly name: string
  readonly color: string
  readonly isSelf: boolean
  readonly isOwner: boolean
  /** Known by the owner of the list. */
  readonly hasJoined: boolean | undefined
}

const COLORS = ['#cf2a1b', '#2747c7', '#0b7a3e', '#6d2a80', '#bf1f5b', '#0a6b75']

/** Everyone gets the same color on every device, and a different one as long as there are enough. */
export function peopleOf(members: readonly SpaceMember[]): Map<string, Person> {
  const people = new Map<string, Person>()
  const taken = new Set<string>()
  for (const { id, name, role, isSelf, hasJoined } of [...members].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const first = parseInt(id.slice(0, 8), 16) % COLORS.length
    const choices = [...COLORS.slice(first), ...COLORS.slice(0, first)]
    const color = choices.find((color) => !taken.has(color)) ?? choices[0]!
    taken.add(color)
    people.set(id, { id, color, isSelf, isOwner: role === 'owner', hasJoined, name: name ?? (isSelf ? 'Me' : 'Guest') })
  }
  return people
}

/** The oval label that fruit comes with. */
export function sticker(person: Person | undefined): HTMLElement {
  const name = person?.name.trim() ?? '?'
  const text = name.length <= 9 ? name : name.split(/[\s-]+/)[0]!.slice(0, 9)
  const element = h('span', { className: 'sticker', textContent: text })
  element.style.setProperty('--color', person?.color ?? '#4a5a4e')
  element.style.setProperty('--fit', String(Math.min(1, 4.6 / text.length)))
  return element
}

export function openPeople(list: Space): void {
  const members = h('ul', { className: 'members' })
  const invite = h('section')
  const dialog = sheet('Who shops', members, invite)
  const isOwner = list.role === 'owner'

  const stop = list.watch(async () => {
    const people = [...peopleOf(await list.members.all()).values()]
    members.replaceChildren(
      ...people.map((person) =>
        h('li', {}, sticker(person),
          h('div', {}, person.isSelf ? `${person.name} (you)` : person.name,
            ...(person.hasJoined === false ? [h('p', { textContent: 'Has not opened the link yet.' }), action('Show the link', () => showAgain(person))] : [])),
          isOwner && !person.isSelf && action('Remove', () => list.members.remove(person.id), { question: `Remove ${person.name}?` })),
      ),
    )
    const owner = people.find((person) => person.isOwner)
    if (!isOwner && owner) invite.replaceChildren(h('p', { textContent: `Only ${owner.name} can invite someone.` }))
  })
  dialog.addEventListener('close', stop)

  const askWho = async () => {
    const self = (await list.members.all()).find(({ isSelf }) => isSelf)!
    const own = h('input', { name: 'own', required: true, maxLength: 20, autocomplete: 'given-name' })
    const guest = h('input', { name: 'guest', required: true, maxLength: 20, autocomplete: 'off' })
    const form = h('form', {},
      self.name === undefined && h('label', {}, 'Your name, for your sticker', own),
      h('label', {}, 'Who do you want to invite?', guest),
      h('button', { className: 'main', textContent: 'Create a link' }))
    form.onsubmit = async (event) => {
      event.preventDefault()
      form.inert = true
      if (self.name === undefined) await list.members.update(self.id, { name: own.value })
      await showLink(guest.value, await list.invite({ name: guest.value, role: 'editor' }))
    }
    invite.replaceChildren(form)
  }

  const showAgain = async ({ id, name }: Person) => showLink(name, await list.members.getInvite(id))

  const showLink = async (name: string, code: string) => {
    invite.replaceChildren(h('p', { textContent: `Preparing the link for ${name}. This needs a connection.` }))
    await list.status.whenSent()
    const url = `${location.origin}${location.pathname}#invite=${code}`
    invite.replaceChildren(
      h('p', { textContent: `Send this link to ${name}, and to nobody else: whoever opens it can change the list.` }),
      copyable(`Link for ${name}`, url),
      ...('share' in navigator ? [action(`Send to ${name}`, () => navigator.share({ url }).catch(() => {}))] : []),
      action('Invite someone else', askWho),
    )
  }

  if (isOwner) void askWho()
}
