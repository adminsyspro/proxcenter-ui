// The key-encrypting key set from the settings card (roadmap#311): a KMS and
// its credential. It wins over the installation's configuration (kek.env),
// which applies while nothing is set here; the key file and APP_SECRET stay
// installation settings by nature. Sealed in encryption_kek_settings under a
// key derived from APP_SECRET, so a database dump alone never gives the
// credential; the orchestrator opens the same record (keyring/kek_settings.go).
// No database import here: kek.ts reads the record synchronously.
import { hkdfSync } from 'node:crypto'

import { openPayload, sealPayload } from './aead'

export const KEK_SETTINGS_INFO = 'proxcenter/kek-settings/v1'

export type KmsKind = 'vault' | 'ovh' | 'scaleway'
export type KekSettings = Record<string, string>

/** current null: the installation's configuration. previous 'base': it was in use before. */
export interface KekRecord {
  current: KekSettings | null
  previous: KekSettings | 'base' | null
}

interface Field { name: string; required?: boolean; secret?: boolean; pem?: boolean }

/** Every setting the card can write, per KMS: never a *_FILE path, never the key file. */
export const KMS_FIELDS: Record<KmsKind, Field[]> = {
  vault: [
    { name: 'PROXCENTER_KEK_VAULT_ADDR', required: true },
    { name: 'PROXCENTER_KEK_VAULT_MOUNT' },
    { name: 'PROXCENTER_KEK_VAULT_KEY', required: true },
    { name: 'PROXCENTER_KEK_VAULT_NAMESPACE' },
    { name: 'PROXCENTER_KEK_VAULT_ROLE_ID', required: true },
    { name: 'PROXCENTER_KEK_VAULT_SECRET_ID', required: true, secret: true },
    { name: 'PROXCENTER_KEK_VAULT_CA_PEM', pem: true },
  ],
  ovh: [
    { name: 'PROXCENTER_KEK_OVH_ENDPOINT', required: true },
    { name: 'PROXCENTER_KEK_OVH_OKMS_ID', required: true },
    { name: 'PROXCENTER_KEK_OVH_KEY_ID', required: true },
    { name: 'PROXCENTER_KEK_OVH_TOKEN', required: true, secret: true },
  ],
  scaleway: [
    { name: 'PROXCENTER_KEK_SCALEWAY_REGION', required: true },
    { name: 'PROXCENTER_KEK_SCALEWAY_KEY_ID', required: true },
    { name: 'PROXCENTER_KEK_SCALEWAY_SECRET_KEY', required: true, secret: true },
  ],
}

export function isKmsKind(kind: unknown): kind is KmsKind {
  return kind === 'vault' || kind === 'ovh' || kind === 'scaleway'
}

/** A setting the card refused: the message names the setting, never its value. */
export class KekSettingsError extends Error {}

function settingsKey(appSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', appSecret, Buffer.alloc(0), KEK_SETTINGS_INFO, 32))
}

export function sealKekSettings(appSecret: string, record: KekRecord): string {
  return sealPayload(settingsKey(appSecret), Buffer.from(JSON.stringify(record), 'utf8'))
}

export function openKekSettings(appSecret: string, sealed: string): KekRecord {
  const record = JSON.parse(openPayload(settingsKey(appSecret), sealed).toString('utf8')) as KekRecord
  return { current: record.current ?? null, previous: record.previous ?? null }
}

/**
 * The settings of a KMS from what the card sent: only that KMS's settings,
 * trimmed; a credential left empty keeps the stored one of the same KMS.
 */
export function mergeSettings(kind: KmsKind, input: Record<string, unknown>, stored: KekSettings | null): KekSettings {
  if (!isKmsKind(kind)) throw new KekSettingsError('unknown key management service')
  const sameKind = stored?.PROXCENTER_KEK_PROVIDER === kind
  const out: KekSettings = { PROXCENTER_KEK_PROVIDER: kind }
  for (const field of KMS_FIELDS[kind]) {
    const raw = input[field.name]
    let value = typeof raw === 'string' ? raw.trim() : ''
    if (!value && field.secret && sameKind) value = stored?.[field.name] ?? ''
    if (!value) {
      if (field.required) throw new KekSettingsError(`${field.name} is required`)
      continue
    }
    if (field.pem && !/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(value)) {
      throw new KekSettingsError(`${field.name} must be a PEM certificate`)
    }
    out[field.name] = value
  }
  return out
}

export interface KekForm {
  kind: KmsKind
  fields: Record<string, string>
  secretsSet: string[]
}

/** What the card shows of the stored settings: never a credential. */
export function formOf(settings: KekSettings): KekForm | null {
  const kind = settings.PROXCENTER_KEK_PROVIDER
  if (!isKmsKind(kind)) return null
  const fields: Record<string, string> = {}
  const secretsSet: string[] = []
  for (const field of KMS_FIELDS[kind]) {
    const value = settings[field.name]
    if (!value) continue
    if (field.secret) secretsSet.push(field.name)
    else fields[field.name] = value
  }
  return { kind, fields, secretsSet }
}

// The record this process last read (kekSettingsStore.ts), and its sealed form.
interface Held { record: KekRecord; sealed: string }

declare global {
  var __pxcKekSettings: Held | undefined
}

export function storedKek(): KekRecord | undefined {
  return globalThis.__pxcKekSettings?.record
}

/** The sealed form of the record held, which changes with every save. */
export function storedKekVersion(): string {
  return globalThis.__pxcKekSettings?.sealed ?? ''
}

export function setStoredKek(record: KekRecord | undefined, sealed = record ? JSON.stringify(record) : ''): void {
  globalThis.__pxcKekSettings = record ? { record, sealed } : undefined
}
