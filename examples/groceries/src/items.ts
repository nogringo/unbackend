import type { FileValue, Snapshot, Space } from 'unbackend'
import { action, h, sheet } from './dom.js'
import { sticker, type Person } from './people.js'
import { loadPhoto, shrink } from './photo.js'

export interface Item {
  text: string
  /** The member who has it in their trolley. */
  got?: string | undefined
  photo?: FileValue | undefined
}

export const itemsOf = (list: Space) => list.collection<Item>('items')

export function createRow(list: Space, people: () => ReadonlyMap<string, Person>) {
  let item: Snapshot<Item>
  let isNew = true
  const spot = h('span', { className: 'spot' })
  const text = h('span', { className: 'text' })
  const check = h('button', { type: 'button', className: 'check', role: 'checkbox' }, spot, text)
  const photo = h('img', { alt: '' })
  const more = h('button', { type: 'button', className: 'more' })
  const element = h('li', {}, check, more)

  check.onclick = async () => {
    const self = [...people().values()].find(({ isSelf }) => isSelf)
    await itemsOf(list).doc(item.id).update({ got: item.data.got ? undefined : self!.id })
  }
  more.onclick = () => openItem(list, item)

  const update = (next: Snapshot<Item>) => {
    const { text: name, got, photo: file } = next.data
    const hasMoved = isNew || got !== item.data.got
    const isOther = isNew || file?.$file.sha256 !== item.data.photo?.$file.sha256
    const person = got === undefined ? undefined : people().get(got)
    item = next
    text.textContent = name
    check.ariaChecked = String(got !== undefined)
    check.ariaLabel = got === undefined ? name : `${name}, taken by ${person?.name ?? 'someone'}`
    check.disabled = more.disabled = list.role === null
    more.ariaLabel = `Change ${name}`
    element.classList.toggle('got', got !== undefined)
    spot.replaceChildren(...(got === undefined ? [] : [sticker(person)]))
    spot.classList.toggle('slap', hasMoved && !isNew && got !== undefined)
    if (isOther) {
      more.replaceChildren(file ? photo : '\u22ef')
      photo.removeAttribute('src')
      if (file) loadPhoto(list, file).then((url) => (photo.src = url), () => more.replaceChildren('No photo yet'))
    }
    isNew = false
  }
  return { element, update }
}

function openItem(list: Space, { id, data }: Snapshot<Item>): void {
  const doc = itemsOf(list).doc(id)
  const text = h('input', { value: data.text, required: true, ariaLabel: 'Item', maxLength: 200 })
  const form = h('form', {}, h('div', { className: 'pair' }, text, h('button', { className: 'main', textContent: 'Save' })))
  form.onsubmit = async (event) => {
    event.preventDefault()
    await doc.update({ text: text.value.trim() })
    dialog.close()
  }

  const picker = h('input', { type: 'file', accept: 'image/*', hidden: true })
  const problem = h('p', { className: 'problem', role: 'alert' })
  picker.onchange = async () => {
    try {
      await doc.update({ photo: await list.files.add(await shrink(picker.files![0]!)) })
      dialog.close()
    } catch (error) {
      problem.textContent = (error as Error).message
    }
  }
  const image = h('img', { alt: `Photo of ${data.text}`, className: 'photo' })
  if (data.photo) loadPhoto(list, data.photo).then((url) => (image.src = url), () => (problem.textContent = 'Nobody could send this photo yet. Try again later.'))

  const dialog = sheet(data.text, data.photo && image, form,
    h('div', { className: 'row' },
      h('button', { type: 'button', textContent: data.photo ? 'Change the photo' : 'Add a photo', onclick: () => picker.click() }),
      action('Remove from the list', async () => (await doc.delete(), dialog.close()))),
    picker, problem)
}
