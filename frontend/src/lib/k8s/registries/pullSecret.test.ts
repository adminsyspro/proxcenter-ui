import { describe, it, expect } from 'vitest'
import { parsePullSecretRequest, dockerConfigJson, DOCKER_HUB_AUTH_KEY } from './pullSecret'

describe('parsePullSecretRequest', () => {
  it('accepts a valid request, the service account optional', () => {
    expect(parsePullSecretRequest({ registryId: 'g1', namespace: 'shop', name: 'harbor-pull', serviceAccount: '' })).toEqual({
      ok: true, value: { registryId: 'g1', namespace: 'shop', name: 'harbor-pull', serviceAccount: null },
    })
  })
  it.each([
    [{ namespace: 'shop', name: 'p' }, 'invalid_registry'],
    [{ registryId: 'g', namespace: 'Shop', name: 'p' }, 'invalid_namespace'],
    [{ registryId: 'g', namespace: 'a'.repeat(64), name: 'p' }, 'invalid_namespace'],
    [{ registryId: 'g', namespace: 'shop', name: 'p_q' }, 'invalid_name'],
    [{ registryId: 'g', namespace: 'shop', name: 'p', serviceAccount: 'A B' }, 'invalid_service_account'],
  ])('%j is %s', (body, error) => {
    expect(parsePullSecretRequest(body)).toEqual({ ok: false, error })
  })
})

describe('dockerConfigJson', () => {
  it('keys Docker Hub the way kubelets look it up, others by host', () => {
    const hub = JSON.parse(dockerConfigJson('docker.io', 'u', 'p'))
    expect(Object.keys(hub.auths)).toEqual([DOCKER_HUB_AUTH_KEY])
    const harbor = JSON.parse(dockerConfigJson('harbor.lab:8443', 'robot$ci', 's3cret'))
    expect(harbor.auths['harbor.lab:8443']).toEqual({ username: 'robot$ci', password: 's3cret', auth: Buffer.from('robot$ci:s3cret').toString('base64') })
  })
})
