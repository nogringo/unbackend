export type Child = Node | string | false | null | undefined

export function h<Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag, properties: Partial<HTMLElementTagNameMap[Tag]> = {}, ...children: Child[]
): HTMLElementTagNameMap[Tag] {
  const element = Object.assign(document.createElement(tag), properties)
  element.append(...children.filter((child) => child instanceof Node || typeof child === 'string'))
  return element
}

export const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

/** Shows items in order, and keeps the element of each one: what the user is touching stays there. */
export function keyed<T extends { readonly id: string }>(parent: Element, create: () => { element: Element; update(item: T): void }) {
  const rows = new Map<string, ReturnType<typeof create>>()
  return (items: readonly T[]): void => {
    const ids = new Set(items.map(({ id }) => id))
    for (const [id, { element }] of rows) if (!ids.has(id)) element.remove(), rows.delete(id)
    items.forEach((item, i) => {
      if (!rows.has(item.id)) rows.set(item.id, create())
      const { element, update } = rows.get(item.id)!
      update(item)
      if (parent.children[i] !== element) parent.insertBefore(element, parent.children[i] ?? null)
    })
  }
}

/** A panel above the list. It is removed once it is closed. */
export function sheet(title: string, ...content: Child[]): HTMLDialogElement {
  const close = h('button', { type: 'button', className: 'close', ariaLabel: 'Close', textContent: '\u00d7', onclick: () => dialog.close() })
  const dialog: HTMLDialogElement = h('dialog', { ariaLabel: title }, h('div', { className: 'sheet' }, h('h2', { textContent: title }), close, ...content))
  dialog.addEventListener('click', ({ target }) => target === dialog && dialog.close())
  dialog.addEventListener('close', () => dialog.remove())
  document.body.append(dialog)
  dialog.showModal()
  return dialog
}

/** Cannot be pressed again while it works. What goes wrong is written below it. */
export function action(label: string, work: () => Promise<unknown>, { question, className = '' }: { question?: string; className?: string } = {}): HTMLElement {
  const problem = h('p', { className: 'problem', role: 'alert' })
  const button = h('button', { type: 'button', className, textContent: label })
  let isAsked = question === undefined
  button.onclick = async () => {
    if (!isAsked) {
      isAsked = true
      button.textContent = question!
      return
    }
    button.disabled = true
    problem.textContent = ''
    try {
      await work()
    } catch (error) {
      problem.textContent = error instanceof Error ? error.message : String(error)
    }
    button.disabled = false
  }
  return h('div', { className: 'action' }, button, problem)
}

/** A text to take elsewhere. */
export function copyable(label: string, text: string): HTMLElement {
  const field = h('input', { type: 'text', readOnly: true, value: text, ariaLabel: label, onfocus: () => field.select() })
  const copy = h('button', { type: 'button', className: 'main', textContent: 'Copy' })
  copy.onclick = async () => {
    field.select()
    await navigator.clipboard.writeText(text)
    copy.textContent = 'Copied'
  }
  // Browsers only offer it to pages served over HTTPS, and to localhost.
  return h('div', { className: 'pair' }, field, 'clipboard' in navigator && copy)
}
