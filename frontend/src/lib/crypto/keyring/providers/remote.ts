// HTTP plumbing shared by the remote key-encrypting key providers
// (roadmap#311, Enterprise). TLS verified, 10 s per call, two retries on
// network errors and 5xx; errors carry the provider kind and the HTTP
// status, never a secret.
import { readFileSync } from 'node:fs'

import { Agent, fetch } from 'undici'

/** Binds a wrapped key to this use where the KMS supports it; the orchestrator sends the same. */
export const KMS_CONTEXT = 'proxcenter/kek/v1'

const TIMEOUT_MS = 10_000
const RETRIES = 2

type Env = Record<string, string | undefined>

export function requiredSettings(env: Env, names: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of names) {
    const v = env[name]?.trim()
    if (!v) throw new Error(`${name} is required`)
    out[name] = v
  }
  return out
}

/**
 * A credential given in a variable (NAME), or read from its file (NAME_FILE)
 * at each call, so a renewed one is picked up.
 */
export function credential(env: Env, name: string): () => string {
  const plain = env[name]?.trim()
  const file = env[`${name}_FILE`]?.trim()
  if (!plain && !file) throw new Error(`${name} or ${name}_FILE is required`)
  return () => plain || readSecretFile(`${name}_FILE`, file!)
}

/** A credential read from its file at each call, so a renewed one is picked up. */
export function readSecretFile(name: string, path: string): string {
  let value: string
  try {
    value = readFileSync(path, 'utf8').trim()
  } catch {
    throw new Error(`${name} cannot be read`)
  }
  if (!value) throw new Error(`${name} is empty`)
  return value
}

/** TLS toward the KMS: public authorities, or the CA given as a file (kek.env) or as PEM text (settings card). */
export function dispatcherFor(caFile?: string, caPem?: string): Agent {
  let ca: Buffer | undefined
  if (caPem) ca = Buffer.from(caPem, 'utf8')
  else if (caFile) {
    try {
      ca = readFileSync(caFile)
    } catch {
      throw new Error('the CA file cannot be read')
    }
  }
  if (!ca) return new Agent({ allowH2: false })
  if (!ca.toString('utf8').includes('BEGIN CERTIFICATE')) throw new Error('the CA file holds no certificate')
  return new Agent({ allowH2: false, connect: { ca } })
}

export async function postJson<T>(kind: string, dispatcher: Agent, url: string, headers: Record<string, string>, body: unknown): Promise<T> {
  let last: Error | undefined
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    let res
    try {
      res = await fetch(url, {
        method: 'POST', dispatcher, signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
      })
    } catch {
      last = new Error(`${kind}: request failed`)
      continue
    }
    if (res.status >= 500) {
      last = new Error(`${kind}: HTTP ${res.status}`)
      continue
    }
    if (res.status >= 300) throw new Error(`${kind}: HTTP ${res.status}`)
    try {
      return (await res.json()) as T
    } catch {
      throw new Error(`${kind}: unreadable answer`)
    }
  }
  throw last ?? new Error(`${kind}: request failed`)
}
