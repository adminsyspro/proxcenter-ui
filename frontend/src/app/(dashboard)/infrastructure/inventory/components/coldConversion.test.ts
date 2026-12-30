import { describe, it, expect } from 'vitest'
import { coldConversionApplies, coldSkipsConversion, v2vDepsMissing } from './coldConversion'

describe('coldConversionApplies', () => {
  it('offers the switch on every offline migration from vCenter', () => {
    expect(coldConversionApplies('vcenter', 'cold', false)).toBe(true)
    expect(coldConversionApplies('vcenter', 'cold', true)).toBe(true)
  })

  it('offers it on a direct ESXi host for a Windows guest only, the one virt-v2v converts', () => {
    expect(coldConversionApplies('vmware', 'cold', true)).toBe(true)
    expect(coldConversionApplies('vmware', 'cold', false)).toBe(false)
  })

  it('leaves warm migrations and the other sources alone', () => {
    expect(coldConversionApplies('vcenter', 'warm', true)).toBe(false)
    for (const host of ['hyperv', 'nutanix', 'xcpng', undefined]) expect(coldConversionApplies(host, 'cold', true)).toBe(false)
  })
})

describe('coldSkipsConversion', () => {
  it('is true only where the switch applies and is off', () => {
    expect(coldSkipsConversion('vcenter', 'cold', false, false)).toBe(true)
    expect(coldSkipsConversion('vcenter', 'cold', false, true)).toBe(false)
    expect(coldSkipsConversion('hyperv', 'cold', true, false)).toBe(false)
    expect(coldSkipsConversion('vmware', 'cold', false, false)).toBe(false)
  })
})

describe('v2vDepsMissing', () => {
  const all = {
    virtV2vInstalled: true, nbdkitInstalled: true, nbdcopyInstalled: true, guestfsToolsInstalled: true,
    ovmfInstalled: true, ntfsCompressionPluginInstalled: true, virtioWinInstalled: true,
  }

  it('is false when every package is there', () => {
    expect(v2vDepsMissing(all, true)).toBe(false)
  })

  it('flags each required package', () => {
    for (const key of Object.keys(all).filter(k => k !== 'virtioWinInstalled')) {
      expect(v2vDepsMissing({ ...all, [key]: false }, false)).toBe(true)
    }
  })

  it('only asks for virtio-win when a Windows guest is converted', () => {
    expect(v2vDepsMissing({ ...all, virtioWinInstalled: false }, false)).toBe(false)
    expect(v2vDepsMissing({ ...all, virtioWinInstalled: false }, true)).toBe(true)
  })
})
