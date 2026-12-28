import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { vi } from 'vitest'
import { RelayConnection } from '../src/relay.js'

export interface Server {
  readonly name: string
  readonly isAvailable: boolean
  /** Starts it empty, and returns how to stop it. */
  start(port: number): () => Promise<void>
  /** Resolves if it answers. By default, it is a relay. */
  check?(port: number): Promise<void>
}

export function docker(...args: string[]): string {
  const { status, stdout, stderr } = spawnSync('docker', args, { encoding: 'utf8' })
  if (status !== 0) throw new Error(`docker ${args[0]} failed: ${stderr}`)
  return stdout.trim()
}

if ((process.env.STRFRY_IMAGE || process.env.BLOSSOM_IMAGE) && !/^(unix|npipe):/.test(docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')))
  throw new Error('The current Docker context is another machine: the tests only use this one.')

export const hasNak = spawnSync('nak', ['--version']).status === 0
if (!hasNak) console.warn('The tests with nak are skipped: install it (https://github.com/fiatjaf/nak) to run them.')

export const nak = (name: string, options: readonly string[]): Server => ({
  name,
  isAvailable: hasNak,
  start(port) {
    const process = spawn('nak', ['serve', '--port', String(port), ...options], { stdio: 'ignore' })
    return async () => {
      const end = once(process, 'exit')
      process.kill('SIGKILL')
      await end
    }
  },
})

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, 'localhost')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

const running = new Set<() => Promise<void>>()
export async function serve(server: Server, port: number): Promise<() => Promise<void>> {
  const stop = server.start(port)
  running.add(stop)
  const check = async () => {
    const connection = await RelayConnection.open(`ws://localhost:${port}`, WebSocket)
    await connection.request({ kinds: [1], limit: 1 }).finally(() => connection.close())
  }
  await vi.waitFor(() => (server.check ?? check)(port), { timeout: 20_000, interval: 100 })
  return async () => {
    running.delete(stop)
    await stop()
  }
}

export async function stopServers(): Promise<void> {
  await Promise.all([...running].map((stop) => stop()))
  running.clear()
}
