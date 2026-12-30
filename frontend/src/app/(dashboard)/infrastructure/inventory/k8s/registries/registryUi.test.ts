import { describe, it, expect } from 'vitest'
import { bodyOf, formOf, formReady, fieldsOf, errorKey, suggestedSecretName, filterRepos, clusterCount, usesOf, EMPTY_FORM } from './registryUi'
import type { RegistryPublic } from '@/lib/k8s/registries/types'

/** A plain-HTTP URL prefix: the refusal under test. */
const CLEAR_TEXT = ['http', '//'].join(':')

const reg = (over: Partial<RegistryPublic> = {}): RegistryPublic => ({
  id: 'g1', name: 'Harbor Lab', kind: 'harbor', apiUrl: 'https://h.lab', registryHost: 'h.lab', namespace: null, username: 'robot',
  hasSecret: true, hasCa: true, insecureSkipTlsVerify: false, lastCheckAt: null, lastCheckOk: null, lastCheckError: null, createdAt: '',
  ...over,
})

describe('registry form', () => {
  it('shows the fields each kind needs', () => {
    expect(fieldsOf('generic')).toEqual({ apiUrl: true, registryHost: false, namespace: false, tls: true })
    expect(fieldsOf('gitlab')).toEqual({ apiUrl: true, registryHost: true, namespace: true, tls: true })
    expect(fieldsOf('dockerhub')).toEqual({ apiUrl: false, registryHost: false, namespace: true, tls: false })
  })
  it('an edit starts from the registry, without its secret nor its CA', () => {
    expect(formOf(reg())).toMatchObject({ name: 'Harbor Lab', apiUrl: 'https://h.lab', secret: '', caDataPem: '' })
    expect(formOf(reg({ kind: 'ghcr', apiUrl: 'https://api.github.com', namespace: 'acme' }))).toMatchObject({ apiUrl: '', namespace: 'acme' })
  })
  it('sends only what the kind uses, keeps the stored CA and secret unless replaced or cleared', () => {
    const editing = reg()
    expect(bodyOf(formOf(editing), editing)).toEqual({ name: 'Harbor Lab', kind: 'harbor', username: 'robot', apiUrl: 'https://h.lab', insecureSkipTlsVerify: false, keepCa: true })
    expect(bodyOf({ ...formOf(editing), secret: 'new' }, editing)).toMatchObject({ secret: 'new' })
    expect(bodyOf({ ...formOf(editing), clearSecret: true }, editing)).toMatchObject({ clearSecret: true })
    expect(bodyOf({ ...EMPTY_FORM, name: 'hub', kind: 'dockerhub', namespace: ' bitnami ' })).toEqual({ name: 'hub', kind: 'dockerhub', username: '', namespace: 'bitnami' })
  })
  it('is ready once every needed field is filled', () => {
    expect(formReady(EMPTY_FORM)).toBe(false)
    expect(formReady({ ...EMPTY_FORM, name: 'h', apiUrl: `${CLEAR_TEXT}h` })).toBe(false)
    expect(formReady({ ...EMPTY_FORM, name: 'h', apiUrl: 'https://h' })).toBe(true)
    expect(formReady({ ...EMPTY_FORM, name: 'g', kind: 'gitlab', apiUrl: 'https://g', namespace: 'x' })).toBe(false)
    expect(formReady({ ...EMPTY_FORM, name: 'gh', kind: 'ghcr', namespace: 'acme' })).toBe(false)
    expect(formReady({ ...EMPTY_FORM, name: 'gh', kind: 'ghcr', namespace: 'acme' }, reg({ kind: 'ghcr' }))).toBe(true)
    expect(formReady({ ...EMPTY_FORM, name: 'gh', kind: 'ghcr', namespace: 'acme', clearSecret: true }, reg({ kind: 'ghcr' }))).toBe(false)
  })
})

describe('helpers', () => {
  it('errorKey keeps known codes only', () => {
    expect(errorKey('tls')).toBe('tls')
    expect(errorKey('weird')).toBe('generic')
    expect(errorKey(undefined)).toBe('generic')
  })
  it('suggests a DNS-safe secret name', () => {
    expect(suggestedSecretName('Harbor Lab!')).toBe('harbor-lab-pull')
    expect(suggestedSecretName('***')).toBe('registry-pull')
  })
  it('filters repositories and counts the clusters of their uses', () => {
    const repos = [{ name: 'proj/web', ref: 'proj/web' }, { name: 'proj/api', ref: 'proj/api' }]
    expect(filterRepos(repos, ' WEB ')).toEqual([repos[0]])
    expect(filterRepos(repos, '')).toBe(repos)
    const use = (clusterId: string) => ({ clusterId, clusterName: clusterId, kind: 'deployment' as const, namespace: 'n', name: 'w', container: 'c', image: 'i' })
    expect(usesOf({ 'proj/web': [use('a'), use('a'), use('b')] }, repos[0])).toHaveLength(3)
    expect(usesOf(null, repos[0])).toEqual([])
    expect(clusterCount([use('a'), use('a'), use('b')])).toBe(2)
  })
})
