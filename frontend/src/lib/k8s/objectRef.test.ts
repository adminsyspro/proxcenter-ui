import { describe, expect, it } from 'vitest'
import { isNamespaceRef, isObjectRefName, validObjectRef } from './objectRef'

describe('object references that go into an API path', () => {
  it('accepts the names Kubernetes gives', () => {
    for (const n of ['web', 'web-1', 'kube-root-ca.crt', 'system:controller:job-controller', 'Web.App_2']) expect(isObjectRefName(n), n).toBe(true)
    for (const n of ['default', 'pt-artex', 'a']) expect(isNamespaceRef(n), n).toBe(true)
    expect(validObjectRef(undefined, undefined)).toBe(true)
    expect(validObjectRef('shop', 'web')).toBe(true)
  })

  it('refuses whatever would walk the API tree or is no name', () => {
    for (const n of ['pt-artex/configmaps/kube-root-ca.crt', 'lab-rke2-cp-1/proxy/pods', '..', '.', 'a/..', '-x', 'x-', '', 'a b', 'a%2Fb', 'x'.repeat(254)]) {
      expect(isObjectRefName(n), n).toBe(false)
    }
    for (const n of ['pt-artex/secrets', 'Shop', 'shop.prod', '-a', 'a-', 'x'.repeat(64), '..']) expect(isNamespaceRef(n), n).toBe(false)
    expect(validObjectRef('pt-artex/configmaps', 'x')).toBe(false)
    expect(validObjectRef('shop', 'node/proxy/pods')).toBe(false)
    expect(isObjectRefName(42)).toBe(false)
  })
})
