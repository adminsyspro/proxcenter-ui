import { describe, expect, it } from 'vitest'

import { pickVnetByRef, vnetRefFilter } from './vnetRef'

const lan = { id: 'id-lan', pveName: 'v6bc065f', displayName: 'lan' }
const dmz = { id: 'id-dmz', pveName: 'vf95117a', displayName: 'dmz' }

describe('vnetRefFilter', () => {
  it('matches the display name, the Proxmox name or the id', () => {
    expect(vnetRefFilter('lan')).toEqual({ OR: [{ displayName: 'lan' }, { pveName: 'lan' }, { id: 'lan' }] })
  })
})

describe('pickVnetByRef', () => {
  it('finds a VNet by its display name', () => {
    expect(pickVnetByRef([lan, dmz], 'lan')).toBe(lan)
  })

  it('finds a VNet by its Proxmox name', () => {
    expect(pickVnetByRef([lan, dmz], 'vf95117a')).toBe(dmz)
  })

  it('finds a VNet by its id', () => {
    expect(pickVnetByRef([lan, dmz], 'id-dmz')).toBe(dmz)
  })

  it('prefers the display name when another VNet carries the reference as Proxmox name', () => {
    const namedLikeAPveName = { id: 'id-x', pveName: 'v0000001', displayName: 'v6bc065f' }
    expect(pickVnetByRef([lan, namedLikeAPveName], 'v6bc065f')).toBe(namedLikeAPveName)
  })

  it('prefers the Proxmox name over the id', () => {
    const idLikeAPveName = { id: 'v6bc065f', pveName: 'v1111111', displayName: 'web' }
    expect(pickVnetByRef([idLikeAPveName, lan], 'v6bc065f')).toBe(lan)
  })

  it('answers null when nothing matches', () => {
    expect(pickVnetByRef([lan, dmz], 'web')).toBeNull()
    expect(pickVnetByRef([], 'lan')).toBeNull()
  })
})
