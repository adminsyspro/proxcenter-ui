import { describe, it, expect } from 'vitest'
import { parseRegistryInput } from './validate'

/** A plain-HTTP URL prefix: the refusal under test. */
const CLEAR_TEXT = ['http', '//'].join(':')

const ok = (body: unknown, opts?: Parameters<typeof parseRegistryInput>[1]) => {
  const r = parseRegistryInput(body, opts)
  if (!r.ok) throw new Error(r.error)
  return r.value
}
const err = (body: unknown, opts?: Parameters<typeof parseRegistryInput>[1]) => {
  const r = parseRegistryInput(body, opts)
  return r.ok ? null : r.error
}

describe('parseRegistryInput', () => {
  it('generic: the host comes from the URL, trailing slash dropped', () => {
    const v = ok({ name: ' lab ', kind: 'generic', apiUrl: 'https://Reg.Lab:5000/', username: 'u', secret: 's', namespace: 'ignored' })
    expect(v).toMatchObject({ name: 'lab', apiUrl: 'https://reg.lab:5000', registryHost: 'reg.lab:5000', namespace: null, username: 'u', secret: 's' })
  })
  it('hosted kinds get their fixed endpoints whatever is sent', () => {
    expect(ok({ name: 'hub', kind: 'dockerhub', apiUrl: 'https://evil', namespace: 'Bitnami' })).toMatchObject({
      apiUrl: 'https://hub.docker.com', registryHost: 'docker.io', namespace: 'bitnami', secret: null,
    })
    expect(ok({ name: 'gh', kind: 'ghcr', namespace: 'acme', secret: 'ghp' })).toMatchObject({ apiUrl: 'https://api.github.com', registryHost: 'ghcr.io' })
  })
  it('gitlab keeps its registry host and a group or project path', () => {
    expect(ok({ name: 'gl', kind: 'gitlab', apiUrl: 'https://gitlab.com', registryHost: 'registry.gitlab.com', namespace: 'Group/Sub' })).toMatchObject({
      registryHost: 'registry.gitlab.com', namespace: 'Group/Sub',
    })
    expect(err({ name: 'gl', kind: 'gitlab', apiUrl: 'https://gitlab.com', registryHost: 'bad host', namespace: 'g' })).toBe('invalid_host')
    expect(err({ name: 'gl', kind: 'gitlab', apiUrl: 'https://gitlab.com', registryHost: 'registry.gitlab.com', namespace: '../x' })).toBe('invalid_namespace')
  })
  it.each([
    [{ kind: 'generic', apiUrl: 'https://r' }, 'invalid_name'],
    [{ name: 'x'.repeat(65), kind: 'generic', apiUrl: 'https://r' }, 'invalid_name'],
    [{ name: 'a', kind: 'quay', apiUrl: 'https://r' }, 'invalid_kind'],
    [{ name: 'a', kind: 'generic', apiUrl: `${CLEAR_TEXT}r` }, 'invalid_url'],
    [{ name: 'a', kind: 'harbor', apiUrl: 'https://user:pw@r' }, 'invalid_url'],
    [{ name: 'a', kind: 'dockerhub' }, 'invalid_namespace'],
    [{ name: 'a', kind: 'ghcr', namespace: 'acme' }, 'secret_required'],
    [{ name: 'a', kind: 'generic', apiUrl: 'https://r', caDataPem: 'not a pem' }, 'invalid_ca'],
    [{ name: 'a', kind: 'generic', apiUrl: 'https://r', secret: 'x'.repeat(4097) }, 'invalid_credentials'],
  ])('%j is %s', (body, code) => {
    expect(err(body)).toBe(code)
  })
  it('an update keeps the stored secret when none is sent, clears it on request', () => {
    expect(ok({ name: 'a', kind: 'generic', apiUrl: 'https://r' }, { update: true }).secret).toBeUndefined()
    expect(ok({ name: 'a', kind: 'generic', apiUrl: 'https://r', clearSecret: true }, { update: true }).secret).toBeNull()
    expect(ok({ name: 'a', kind: 'ghcr', namespace: 'acme' }, { update: true, hadSecret: true }).secret).toBeUndefined()
    expect(err({ name: 'a', kind: 'ghcr', namespace: 'acme', clearSecret: true }, { update: true, hadSecret: true })).toBe('secret_required')
  })
  it('an update keeps the stored CA only when asked, a creation never', () => {
    expect(ok({ name: 'a', kind: 'harbor', apiUrl: 'https://h', keepCa: true }, { update: true }).caDataPem).toBeUndefined()
    expect(ok({ name: 'a', kind: 'harbor', apiUrl: 'https://h' }, { update: true }).caDataPem).toBeNull()
    expect(ok({ name: 'a', kind: 'harbor', apiUrl: 'https://h', keepCa: true }).caDataPem).toBeNull()
  })
  it('TLS settings apply to self-hosted kinds only', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'
    expect(ok({ name: 'a', kind: 'harbor', apiUrl: 'https://h', caDataPem: pem, insecureSkipTlsVerify: true })).toMatchObject({ caDataPem: pem, insecureSkipTlsVerify: true })
    expect(ok({ name: 'a', kind: 'dockerhub', namespace: 'n', caDataPem: pem, insecureSkipTlsVerify: true })).toMatchObject({ caDataPem: null, insecureSkipTlsVerify: false })
  })
})
