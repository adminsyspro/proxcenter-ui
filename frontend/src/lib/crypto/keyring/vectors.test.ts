// The envelope encryption vectors (roadmap#311) are shared with the
// orchestrator, which keeps an identical copy (scripts/sync-kek-vectors.sh
// in the backend) and checks the same sha256. Change both or neither.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { openPayload } from './aead'
import { parseSealed } from './format'
import vectors from './testdata/kek-vectors.json'

const VECTORS_SHA256 = '71e087ab472a09e89babd72d9d39f67b590d72c2b3bfb34a6ee853d535b0911b'

describe('cross-language vectors', () => {
  it('match the copy the orchestrator checks', () => {
    const raw = readFileSync(path.join(__dirname, 'testdata', 'kek-vectors.json'))
    expect(createHash('sha256').update(raw).digest('hex')).toBe(VECTORS_SHA256)
  })

  it('open a value the orchestrator sealed under the data key', () => {
    const sealed = parseSealed(vectors.goV2Ciphertext)
    expect(sealed).toMatchObject({ version: 'v2', kid: vectors.kid })
    const payload = (sealed as { payload: string }).payload
    expect(openPayload(Buffer.from(vectors.dekHex, 'hex'), payload).toString('utf8')).toBe(vectors.plaintext)
  })
})
