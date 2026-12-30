// AES-256-GCM in the iv.tag.data form shared with the orchestrator
// (internal/crypto/aes): 12-byte IV, 16-byte tag, no associated data.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export function sealPayload(key: Buffer, plain: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${enc.toString('base64')}`
}

export function openPayload(key: Buffer, payload: string): Buffer {
  const [ivB64, tagB64, dataB64] = payload.split('.')
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Invalid secret payload')
  // GCM tags are 16 bytes; fixing the length refuses a truncated tag, which
  // some Node versions would otherwise check on its prefix only.
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'), { authTagLength: 16 })
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()])
}
