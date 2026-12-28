import { expect, test } from 'vitest'
import * as errors from '../src/errors.js'
import * as unbackend from '../src/index.js'

test('the package gives nothing by accident: what is published has to stay', () => {
  expect(Object.keys(unbackend).sort()).toEqual([...Object.keys(errors), 'BLOB_PREFIX', 'MemoryStorage', 'open'].sort())
})
