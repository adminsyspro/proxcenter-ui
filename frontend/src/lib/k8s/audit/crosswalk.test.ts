import { describe, it, expect } from 'vitest'
import { K8S_FRAMEWORKS, findFramework, getK8sCrosswalk, getCrosswalk } from '@/lib/compliance/frameworks'
import { expandCisSection } from '@/lib/compliance/frameworks/crosswalk'
import { CHECK_REFERENCES } from './references'
import { K8S_CHECK_IDS } from './checks'

describe('Kubernetes crosswalk', () => {
  it('maps every check, to controls each framework catalog has', () => {
    for (const def of K8S_FRAMEWORKS) {
      const walk = getK8sCrosswalk(def.id)
      expect(Object.keys(walk).sort()).toEqual([...K8S_CHECK_IDS].sort())
      const known = new Set(def.controls.map(c => c.id))
      for (const [checkId, m] of Object.entries(walk)) {
        for (const id of m.controlIds) expect(known.has(id), `${def.id} ${checkId} ${id}`).toBe(true)
        expect(m.rationale.length).toBeGreaterThan(10)
      }
    }
  })
  it('stays apart from the Proxmox crosswalk', () => {
    const pve = getCrosswalk('nist-800-53-r5')
    for (const id of K8S_CHECK_IDS) expect(pve[id]).toBeUndefined()
    expect(() => getK8sCrosswalk('nope' as never)).toThrow()
  })
  it("reads the CIS Kubernetes Benchmark column from the checks' CIS references", () => {
    expect(expandCisSection('5.2.3-5.2.5')).toEqual(['5.2.3', '5.2.4', '5.2.5'])
    expect(expandCisSection('5.1.1')).toEqual(['5.1.1'])
    expect(expandCisSection(undefined)).toEqual([])
    const walk = getK8sCrosswalk('cis-kubernetes')
    expect(walk.k8s_host_namespaces.controlIds).toEqual(['5.2.3', '5.2.4', '5.2.5'])
    expect(walk.k8s_image_tags.controlIds).toEqual([])
    for (const [id, ref] of Object.entries(CHECK_REFERENCES)) expect(walk[id].controlIds.length > 0).toBe(!!ref.cis)
  })
  it('finds any framework by id, Kubernetes only ones included', () => {
    expect(findFramework('cis-kubernetes')?.controls.length).toBeGreaterThan(30)
    expect(findFramework('cmmc-l2')?.name).toBe('CMMC')
    expect(findFramework('nope')).toBeNull()
  })
})
