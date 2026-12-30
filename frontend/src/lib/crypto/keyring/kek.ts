// Key-encrypting key (KEK) providers (roadmap#311). The KEK wraps the data
// keys and the pepper stored in encryption_keys; it never reaches the
// database. Settings come from the settings card when a KMS is set there
// (kekSettings.ts), else from the environment (PROXCENTER_KEK_*).
import { createHash } from 'node:crypto'

import { storedKek, storedKekVersion, type KekRecord, type KekSettings } from './kekSettings'

import { appSecretProvider } from './providers/appsecret'
import { fileProvider } from './providers/file'
import { ovhProvider } from './providers/ovh'
import { scalewayProvider } from './providers/scaleway'
import { vaultProvider } from './providers/vault'

export interface KekProvider {
  /** Names the KEK in encryption_keys.kek_ref, never the key itself. */
  ref: string
  wrap(plain: Buffer): Promise<string>
  unwrap(wrapped: string): Promise<Buffer>
}

type Env = Record<string, string | undefined>

export function resolveKekProvider(env: Env = process.env): KekProvider {
  const kind = (env.PROXCENTER_KEK_PROVIDER || 'appsecret').trim()
  switch (kind) {
    case 'appsecret': {
      const secret = env.APP_SECRET
      if (!secret) throw new Error('APP_SECRET is missing in .env')
      return appSecretProvider(secret)
    }
    case 'file': {
      const p = env.PROXCENTER_KEK_FILE
      if (!p) throw new Error('PROXCENTER_KEK_FILE is required by the file KEK provider')
      return fileProvider(p)
    }
    case 'vault':
    case 'openbao':
      return vaultProvider(env)
    case 'ovh':
      return ovhProvider(env)
    case 'scaleway':
      return scalewayProvider(env)
    default:
      throw new Error(`unknown KEK provider ${kind}`)
  }
}

export interface KekProviders {
  /** The provider new wrappings use. */
  current: KekProvider
  /** Every provider this process can unwrap with: the current one, and the previous one during a change. */
  all: KekProvider[]
}

/**
 * The current provider, plus the previous one while the key-encrypting key
 * changes (PROXCENTER_KEK_PREVIOUS_PROVIDER, PROXCENTER_KEK_PREVIOUS_FILE):
 * every process configured with both reads the keys whichever wraps them,
 * and the keys move to the new one once every live process can use it.
 */
export function resolveKekProviders(env: Env = process.env, stored: KekRecord | undefined = storedKek()): KekProviders {
  // Resolved once while the settings stay the same: a running process keeps
  // its KEK when a key file it read at start disappears (a tmpfs file), and
  // a remote provider keeps its login token (roadmap#311).
  const key = settingsKey(env, stored)
  if (resolved?.key === key) return resolved.value
  const value = resolveUncached(env, stored)
  resolved = { key, value }
  return value
}

let resolved: { key: string; value: KekProviders } | undefined

function settingsKey(env: Env, stored: KekRecord | undefined): string {
  const settings = Object.entries(env).filter(([name]) => name.startsWith('PROXCENTER_KEK_')).sort(([a], [b]) => a.localeCompare(b))
  const secret = createHash('sha256').update(env.APP_SECRET ?? '').digest('hex')
  const card = stored ? createHash('sha256').update(stored === storedKek() ? storedKekVersion() : JSON.stringify(stored)).digest('hex') : ''
  return JSON.stringify([settings, secret, card])
}

/** A KMS set from the card: its own settings only, with APP_SECRET. */
function fromCard(env: Env, settings: KekSettings): KekProvider {
  return resolveKekProvider({ APP_SECRET: env.APP_SECRET, ...settings })
}

function resolveUncached(env: Env, stored: KekRecord | undefined): KekProviders {
  const current = stored?.current ? fromCard(env, stored.current) : resolveKekProvider(env)
  const all = [current]
  const add = (p: KekProvider) => {
    if (!all.some(q => q.ref === p.ref)) all.push(p)
  }
  const previousKind = env.PROXCENTER_KEK_PREVIOUS_PROVIDER?.trim()
  if (previousKind) add(resolveKekProvider({ ...env, PROXCENTER_KEK_PROVIDER: previousKind, PROXCENTER_KEK_FILE: env.PROXCENTER_KEK_PREVIOUS_FILE }))
  // While the key-encrypting key changes from the card, the one it left
  // still reads the keys not moved yet.
  if (stored?.previous === 'base') add(resolveKekProvider(env))
  else if (stored?.previous) add(fromCard(env, stored.previous))
  return { current, all }
}
