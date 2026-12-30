import { describe, expect, it } from 'vitest'

import { corosyncAddresses, corosyncLinks, guestStoragesOn, resourcesAllowedOn } from './tieBreaker'

describe('guestStoragesOn', () => {
  it('names the enabled storages of the node that hold guest disks', () => {
    expect(guestStoragesOn('n5', [
      { storage: 'local', content: 'images,iso' },
      { storage: 'ct', content: 'rootdir', nodes: 'n4, n5' },
      { storage: 'ceph', content: 'images,rootdir', nodes: 'n1,n2' },
      { storage: 'off', content: 'images', disable: 1 },
      { storage: 'iso', content: 'iso,vztmpl,backup' },
      { storage: 'odd' },
    ])).toEqual(['local', 'ct'])
  })
})

describe('resourcesAllowedOn', () => {
  const rule = (over = {}) => ({ rule: 'r', type: 'node-affinity', strict: 1, nodes: 'n1:2,n2', resources: 'vm:100,ct:101', ...over })
  const resources = [{ sid: 'vm:100' }, { sid: 'ct:101' }, { sid: 'vm:102' }]

  it('leaves out what a strict rule keeps on other nodes', () => {
    expect(resourcesAllowedOn('n5', resources, [rule()])).toEqual(['vm:102'])
  })

  it.each([
    ['not strict', { strict: 0 }],
    ['disabled', { disable: 1 }],
    ['of another type', { type: 'resource-affinity' }],
    ['that lists the node', { nodes: 'n1,n5:1' }],
  ])('counts for nothing a rule %s', (_name, over) => {
    expect(resourcesAllowedOn('n5', resources, [rule(over)])).toEqual(['vm:100', 'ct:101', 'vm:102'])
  })
})

describe('Corosync', () => {
  const members = [{ name: 'n1', ring0_addr: '10.0.0.1', ring1_addr: '10.1.0.1' }, { node: 'n2', ring0_addr: 'fd00::2' }, { name: 'n3', ring0_addr: 'n3.lan', ring1_addr: '' }]

  it('counts the links of the node with the fewest', () => {
    expect([corosyncLinks(members), corosyncLinks(members.slice(0, 1)), corosyncLinks([{ name: 'n1' }]), corosyncLinks([]), corosyncLinks(null)]).toEqual([1, 2, null, null, null])
  })

  it('gives the addresses of the first link, not the names', () => {
    expect([...corosyncAddresses(members)]).toEqual([['n1', '10.0.0.1'], ['n2', 'fd00::2']])
    expect(corosyncAddresses(null).size).toBe(0)
  })
})
