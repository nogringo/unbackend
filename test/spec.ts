import { readFileSync } from 'node:fs'

const appendix = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8').split('\n## Appendix: test vectors\n')[1]!

export interface Vectors {
  /** Second cell of the row that starts with this name. */
  value(name: string): string
  readonly rows: readonly (readonly string[])[]
  readonly blocks: readonly string[]
}

/** The tests read the specification itself, so that the two cannot drift apart. */
export function vectors(title: string): Vectors {
  const section = appendix.split(/^### /m).find((part) => part.startsWith(`${title}\n`))
  if (!section) throw new Error(`No section "${title}" in the appendix`)
  const rows = section
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .slice(1)
    .map((line) => line.slice(2, -2).split(' | ').map((cell) => cell.replace(/^`(.*)`$/, '$1')))
  return {
    rows,
    blocks: [...section.matchAll(/^```\w+\n(.*?)\n```$/gms)].map((match) => match[1]!),
    value: (name) => {
      const row = rows.find(([first]) => first === name)
      if (!row) throw new Error(`No row "${name}" in "${title}"`)
      return row[1]!
    },
  }
}
