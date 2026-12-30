import { describe, it, expect } from 'vitest'
import { parseImageRef, normalizeHost, displayRepository } from './imageRef'

describe('parseImageRef', () => {
  it.each([
    ['nginx', { host: 'docker.io', repository: 'library/nginx' }],
    ['nginx:1.27', { host: 'docker.io', repository: 'library/nginx', tag: '1.27' }],
    ['bitnami/redis:7', { host: 'docker.io', repository: 'bitnami/redis', tag: '7' }],
    ['docker.io/library/nginx', { host: 'docker.io', repository: 'library/nginx' }],
    ['index.docker.io/team/app:v1', { host: 'docker.io', repository: 'team/app', tag: 'v1' }],
    ['ghcr.io/Org/App:2', { host: 'ghcr.io', repository: 'org/app', tag: '2' }],
    ['harbor.lab:8443/proj/web:1.0', { host: 'harbor.lab:8443', repository: 'proj/web', tag: '1.0' }],
    ['localhost/app', { host: 'localhost', repository: 'app' }],
    ['registry.gitlab.com/g/p/img@sha256:abc', { host: 'registry.gitlab.com', repository: 'g/p/img', digest: 'sha256:abc' }],
    ['10.42.0.5:5000/app:1@sha256:def', { host: '10.42.0.5:5000', repository: 'app', tag: '1', digest: 'sha256:def' }],
  ])('%s', (raw, expected) => {
    expect(parseImageRef(raw)).toEqual(expected)
  })
  it.each(['', '   ', 'a b', 'reg.io//x', 'reg.io/'])('rejects %j', raw => {
    expect(parseImageRef(raw)).toBeNull()
  })
})

describe('normalizeHost', () => {
  it('folds the Docker Hub aliases and strips a scheme', () => {
    expect(normalizeHost('https://registry-1.docker.io/')).toBe('docker.io')
    expect(normalizeHost('Harbor.Lab:443')).toBe('harbor.lab:443')
  })
})

describe('displayRepository', () => {
  it('drops library/ on Docker Hub only', () => {
    expect(displayRepository('docker.io', 'library/nginx')).toBe('nginx')
    expect(displayRepository('harbor.lab', 'library/nginx')).toBe('library/nginx')
  })
})
