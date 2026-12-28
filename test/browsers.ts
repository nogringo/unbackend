import { existsSync } from 'node:fs'
import type { LaunchOptions } from 'puppeteer-core'
import { hasNak } from './servers.js'

const find = (paths: readonly string[]) => paths.find((path) => existsSync(path))
const known: { name: string; options: LaunchOptions }[] = [
  { name: 'Chrome', options: { executablePath: find(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']) } },
  { name: 'Firefox', options: { browser: 'firefox', executablePath: find(['/Applications/Firefox.app/Contents/MacOS/firefox', '/usr/bin/firefox']) } },
]

export const browsers = known.map((browser) => ({ ...browser, isAvailable: hasNak && browser.options.executablePath !== undefined }))
export const canRun = browsers.some(({ isAvailable }) => isAvailable)
if (!canRun) console.warn('The tests in a browser are skipped: they need nak, and Chrome or Firefox.')
