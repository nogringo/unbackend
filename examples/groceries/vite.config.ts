import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  build: { target: 'es2024' },
  // Outside this repository, install the package instead.
  resolve: { alias: { unbackend: fileURLToPath(new URL('../../src/index.ts', import.meta.url)) } },
})
