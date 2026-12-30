import { describe, expect, it } from 'vitest'
import { parseDeployBricks } from './deployBricks'

const base = { distro: 'k3s', gateway: '10.42.0.1', subnetPrefix: 24, controlPlaneVip: '10.42.0.250', controlPlane: [{ ip: '10.42.0.90' }], workers: [{ ip: '10.42.0.91' }] }

describe('parseDeployBricks', () => {
  it('reads nothing when no brick is ticked', () => {
    expect(parseDeployBricks(base)).toEqual({ ok: true, bricks: [], flags: {} })
  })

  it('keeps the CSI storages and the MetalLB range with the node subnet, and switches k3s\'s own parts off', () => {
    const r = parseDeployBricks({ ...base, bricks: { csi: { storages: ['ZFS-Pool'], defaultStorage: 'ZFS-Pool' }, metallb: { range: '10.42.0.200-10.42.0.210' } } })
    expect(r).toEqual({
      ok: true,
      bricks: [
        { brick: 'csi', options: { storages: ['ZFS-Pool'], defaultStorage: 'ZFS-Pool', makeDefault: true } },
        { brick: 'metallb', options: { range: '10.42.0.200-10.42.0.210', cidr: '10.42.0.0/24', gateway: '10.42.0.1' } },
      ],
      flags: { disableServiceLB: true, disableLocalStorage: true },
    })
    expect(parseDeployBricks({ ...base, distro: 'rke2', bricks: { metallb: { range: '10.42.0.200-10.42.0.210' } } })).toMatchObject({ ok: true, flags: {} })
  })

  it('refuses a range that would break the network, before anything is deployed', () => {
    expect(parseDeployBricks({ ...base, bricks: { metallb: { range: '10.42.0.85-10.42.0.95' } } })).toEqual({ ok: false, error: 'range_conflict', reason: 'reserved', address: '10.42.0.90' })
    expect(parseDeployBricks({ ...base, bricks: { metallb: { range: '10.42.0.245-10.42.0.255' } } })).toMatchObject({ ok: false, address: '10.42.0.250' })
    expect(parseDeployBricks({ ...base, bricks: { metallb: { range: '10.43.0.1-10.43.0.9' } } })).toMatchObject({ ok: false, reason: 'outside_subnet' })
    expect(parseDeployBricks({ ...base, bricks: { metallb: { range: 'nope' } } })).toMatchObject({ ok: false, error: 'invalid_range' })
    expect(parseDeployBricks({ ...base, bricks: { csi: { storages: [] } } })).toEqual({ ok: false, error: 'no_storages' })
    expect(parseDeployBricks({ ...base, bricks: { csi: { storages: ['a b'] } } })).toEqual({ ok: false, error: 'invalid_storage' })
  })
})
