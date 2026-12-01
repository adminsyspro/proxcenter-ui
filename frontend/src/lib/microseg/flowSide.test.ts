import { describe, expect, it } from 'vitest'

import { flowSide, flowSideLabel, isZoneFlow, splitGroupFlows } from './flowSide'

const base = { src_zone_id: '', src_cidr: '', dst_zone_id: '', dst_cidr: '' }
const zones = [{ id: 'z1', name: 'infra' }]
const selections = [{ id: 's1', name: 'windows', label: 'Windows servers' }, { id: 's2', name: 'linux', label: '' }]

describe('flowSide', () => {
  it('reads a zone', () => {
    expect(flowSide({ ...base, src_zone_id: 'z1' }, 'src')).toEqual({ kind: 'zone', id: 'z1' })
  })

  it('reads a group', () => {
    expect(flowSide({ ...base, dst_selection_id: 's1' }, 'dst')).toEqual({ kind: 'group', id: 's1' })
  })

  it('reads a CIDR', () => {
    expect(flowSide({ ...base, dst_cidr: '10.0.0.0/24' }, 'dst')).toEqual({ kind: 'cidr', cidr: '10.0.0.0/24' })
  })

  it('reads an older flow without group fields as a zone or a CIDR', () => {
    expect(flowSide({ src_zone_id: 'z1', dst_cidr: '10.0.0.0/8' }, 'src')).toEqual({ kind: 'zone', id: 'z1' })
    expect(flowSide({ src_zone_id: 'z1', dst_cidr: '10.0.0.0/8' }, 'dst')).toEqual({ kind: 'cidr', cidr: '10.0.0.0/8' })
  })

  it('does not read an empty group id as a group', () => {
    expect(flowSide({ ...base, src_zone_id: 'z1', src_selection_id: '' }, 'src')).toEqual({ kind: 'zone', id: 'z1' })
  })
})

describe('isZoneFlow', () => {
  it('is true for zones and CIDR, false with a group at either end', () => {
    expect(isZoneFlow({ ...base, src_zone_id: 'z1', dst_cidr: '10.0.0.0/8' })).toBe(true)
    expect(isZoneFlow({ ...base, src_selection_id: 's1', dst_zone_id: 'z1' })).toBe(false)
    expect(isZoneFlow({ ...base, src_zone_id: 'z1', dst_selection_id: 's1' })).toBe(false)
  })
})

describe('flowSideLabel', () => {
  it('names a zone, a group by its label then its name, and a CIDR', () => {
    expect(flowSideLabel({ kind: 'zone', id: 'z1' }, zones, selections)).toBe('infra')
    expect(flowSideLabel({ kind: 'group', id: 's1' }, zones, selections)).toBe('Windows servers')
    expect(flowSideLabel({ kind: 'group', id: 's2' }, zones, selections)).toBe('linux')
    expect(flowSideLabel({ kind: 'cidr', cidr: '10.0.0.0/8' }, zones, selections)).toBe('10.0.0.0/8')
  })

  it('takes maps as well, and falls back on the id of a deleted zone or group', () => {
    expect(flowSideLabel({ kind: 'zone', id: 'z1' }, new Map(zones.map(z => [z.id, z])), new Map())).toBe('infra')
    expect(flowSideLabel({ kind: 'zone', id: 'gone' }, zones, selections)).toBe('gone')
    expect(flowSideLabel({ kind: 'group', id: 'gone' }, zones, selections)).toBe('gone')
  })
})

describe('splitGroupFlows', () => {
  it('keeps the zone flows and counts the others', () => {
    const a = { ...base, src_zone_id: 'z1', dst_cidr: '10.0.0.0/8' }
    const b = { ...base, src_selection_id: 's1', dst_zone_id: 'z1' }
    expect(splitGroupFlows([a, b])).toEqual({ flows: [a], hiddenGroupFlows: 1 })
  })
})
