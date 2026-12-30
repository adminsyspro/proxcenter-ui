// KEK read from a file: a Docker secret, a systemd credential
// (LoadCredential, LoadCredentialEncrypted sealed by a TPM) or a file a
// script drops on a tmpfs. 32 raw bytes, or 64 hex chars.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import type { KekProvider } from '../kek'
import { localProvider } from './local'

export function readKekFile(path: string): Buffer {
  const raw = readFileSync(path)
  if (raw.length === 32) return raw
  const text = raw.toString('utf8').trim()
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex')
  throw new Error('invalid KEK file: expected 32 bytes or 64 hex characters')
}

export function fileProvider(path: string): KekProvider {
  const kek = readKekFile(path)
  return localProvider(`file:${createHash('sha256').update(kek).digest('hex').slice(0, 8)}`, kek)
}
