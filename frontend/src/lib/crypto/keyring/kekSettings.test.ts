import { afterEach, describe, expect, it } from 'vitest'

import { resolveKekProviders } from './kek'
import {
  formOf, KekSettingsError, mergeSettings, openKekSettings, sealKekSettings, setStoredKek, storedKek, type KekRecord,
} from './kekSettings'
import vectors from './testdata/kek-vectors.json'

const ovh = {
  PROXCENTER_KEK_PROVIDER: 'ovh',
  PROXCENTER_KEK_OVH_ENDPOINT: 'https://eu-west-rbx.okms.ovh.net',
  PROXCENTER_KEK_OVH_OKMS_ID: 'okms-1',
  PROXCENTER_KEK_OVH_KEY_ID: 'key-1',
  PROXCENTER_KEK_OVH_TOKEN: 'pat-secret',
}

afterEach(() => setStoredKek(undefined))

describe('sealed KEK settings', () => {
  it('open with the APP_SECRET that sealed them, and never show the credential', () => {
    const record: KekRecord = { current: ovh, previous: 'base' }
    const sealed = sealKekSettings(vectors.appSecret, record)
    expect(sealed).not.toContain('pat-secret')
    expect(openKekSettings(vectors.appSecret, sealed)).toEqual(record)
  })

  it('do not open with another APP_SECRET', () => {
    const sealed = sealKekSettings(vectors.appSecret, { current: ovh, previous: null })
    expect(() => openKekSettings('another-secret', sealed)).toThrow()
  })
})

describe('mergeSettings', () => {
  it('keeps only the settings of the chosen KMS', () => {
    const out = mergeSettings('ovh', { ...ovh, PROXCENTER_KEK_FILE: '/etc/shadow', PROXCENTER_KEK_OVH_TOKEN_FILE: '/etc/shadow', OTHER: 'x' }, null)
    expect(out).toEqual(ovh)
  })

  it('keeps the stored credential when the field comes back empty for the same KMS', () => {
    const out = mergeSettings('ovh', { ...ovh, PROXCENTER_KEK_OVH_TOKEN: '' }, ovh)
    expect(out.PROXCENTER_KEK_OVH_TOKEN).toBe('pat-secret')
  })

  it('does not carry a credential over to another KMS', () => {
    expect(() => mergeSettings('scaleway', { PROXCENTER_KEK_SCALEWAY_REGION: 'fr-par', PROXCENTER_KEK_SCALEWAY_KEY_ID: 'k' }, ovh))
      .toThrow(KekSettingsError)
  })

  it('refuses a missing required setting, naming it', () => {
    expect(() => mergeSettings('ovh', { ...ovh, PROXCENTER_KEK_OVH_KEY_ID: ' ' }, null)).toThrow(/PROXCENTER_KEK_OVH_KEY_ID/)
  })

  it('refuses a provider that is not a KMS', () => {
    expect(() => mergeSettings('file' as never, { PROXCENTER_KEK_FILE: '/tmp/k' }, null)).toThrow(KekSettingsError)
  })

  it('takes a Vault CA as PEM text only', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'
    const vault = { PROXCENTER_KEK_VAULT_ADDR: 'https://vault:8200', PROXCENTER_KEK_VAULT_KEY: 'pxc', PROXCENTER_KEK_VAULT_ROLE_ID: 'r', PROXCENTER_KEK_VAULT_SECRET_ID: 's' }
    expect(mergeSettings('vault', { ...vault, PROXCENTER_KEK_VAULT_CA_PEM: pem }, null).PROXCENTER_KEK_VAULT_CA_PEM).toBe(pem)
    expect(() => mergeSettings('vault', { ...vault, PROXCENTER_KEK_VAULT_CA_PEM: '/etc/ssl/ca.pem' }, null)).toThrow(/PEM/)
  })
})

describe('formOf', () => {
  it('returns the settings without the credential, and says which credential is set', () => {
    expect(formOf(ovh)).toEqual({
      kind: 'ovh',
      fields: { PROXCENTER_KEK_OVH_ENDPOINT: ovh.PROXCENTER_KEK_OVH_ENDPOINT, PROXCENTER_KEK_OVH_OKMS_ID: 'okms-1', PROXCENTER_KEK_OVH_KEY_ID: 'key-1' },
      secretsSet: ['PROXCENTER_KEK_OVH_TOKEN'],
    })
  })
})

describe('resolveKekProviders with a KEK set from the card', () => {
  const env = { APP_SECRET: vectors.appSecret }

  it('uses the card setting over the installation configuration', () => {
    setStoredKek({ current: ovh, previous: 'base' })
    const { current, all } = resolveKekProviders(env)
    expect(current.ref).toBe('ovh:okms-1/key-1')
    expect(all.map(p => p.ref)).toEqual(['ovh:okms-1/key-1', vectors.appsecretKekRef])
  })

  it('reads the keys under the KMS it left while going back to the installation configuration', () => {
    setStoredKek({ current: null, previous: ovh })
    const { current, all } = resolveKekProviders(env)
    expect(current.ref).toBe(vectors.appsecretKekRef)
    expect(all.map(p => p.ref)).toEqual([vectors.appsecretKekRef, 'ovh:okms-1/key-1'])
  })

  it('is the installation configuration alone when nothing is set from the card', () => {
    expect(storedKek()).toBeUndefined()
    expect(resolveKekProviders(env).all.map(p => p.ref)).toEqual([vectors.appsecretKekRef])
  })
})
