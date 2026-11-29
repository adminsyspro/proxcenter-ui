import { describe, it, expect } from 'vitest'
import { FRAMEWORKS, getK8sCrosswalk, getCrosswalk } from '@/lib/compliance/frameworks'
import { K8S_CHECK_IDS } from './checks'

describe('Kubernetes crosswalk', () => {
  it('maps every check, to controls each framework catalog has', () => {
    for (const def of FRAMEWORKS) {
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
})
