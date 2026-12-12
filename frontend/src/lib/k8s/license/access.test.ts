import { describe, it, expect } from 'vitest'
import { k8sSectionAccess, lockedK8sSelection } from './access'

describe('k8sSectionAccess', () => {
  it('with the add-on: the section shows and lists its clusters', () => {
    expect(k8sSectionAccess({ licensed: true, licenseLoading: false, canView: true })).toEqual({ showSection: true, readClusters: true, upsell: false })
  })
  it('without the add-on: the entry stays visible, reads nothing and offers the add-on', () => {
    expect(k8sSectionAccess({ licensed: false, licenseLoading: false, canView: true })).toEqual({ showSection: true, readClusters: false, upsell: true })
  })
  it('no upsell while the license is not known yet', () => {
    expect(k8sSectionAccess({ licensed: false, licenseLoading: true, canView: true }).upsell).toBe(false)
  })
  it('nothing for whoever may not view Kubernetes', () => {
    expect(k8sSectionAccess({ licensed: true, licenseLoading: false, canView: false })).toEqual({ showSection: false, readClusters: false, upsell: false })
  })
})

describe('lockedK8sSelection', () => {
  it('without the add-on, a cluster selection falls back on the Kubernetes entry (its upsell)', () => {
    expect(lockedK8sSelection({ type: 'kubernetes-cluster', id: 'c1' }, true)).toEqual({ type: 'kubernetes-root', id: 'kubernetes-root' })
  })
  it('keeps the Kubernetes entry and any other selection', () => {
    const root = { type: 'kubernetes-root', id: 'kubernetes-root' }
    expect(lockedK8sSelection(root, true)).toBe(root)
    const vm = { type: 'vm', id: 'x' }
    expect(lockedK8sSelection(vm, true)).toBe(vm)
  })
  it('with the add-on nothing moves', () => {
    const sel = { type: 'kubernetes-cluster', id: 'c1' }
    expect(lockedK8sSelection(sel, false)).toBe(sel)
  })
})
