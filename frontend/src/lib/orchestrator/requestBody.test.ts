import { describe, expect, it } from 'vitest'

import { RECOVERY_PLAN_CREATE, REPLICATION_JOB_CREATE, ROLLING_UPDATE } from './bodyShapes'
import { assertUnambiguousBody, foldKey, knownFields, OrchestratorBodyError, readKnownFields, refuseAmbiguousBody } from './requestBody'

const SHAPE = { connection_ids: true, name: true, spec: { mode: true, times: true }, items: [{ cluster_id: true, disk: true }], network_mapping: true } as const

describe('foldKey', () => {
  it('folds a key the way the orchestrator matches it', () => {
    expect(foldKey('Connection_IDs')).toBe('connection_ids')
    expect(foldKey('connection_id\u017F')).toBe('connection_ids')
    expect(foldKey('dis\u212A')).toBe('disk')
    expect(foldKey('\u0131d')).not.toBe('id')
  })
})

describe('knownFields', () => {
  it('keeps the known fields at every level and drops the others', () => {
    const body = { extra: 1, name: 'n', spec: { mode: 'daily', other: 2 }, items: [{ cluster_id: 'c1', x: 1 }], network_mapping: { vmbr0: 'a', VMBR0: 'b' } }
    expect(knownFields(body, SHAPE)).toEqual({ name: 'n', spec: { mode: 'daily' }, items: [{ cluster_id: 'c1' }], network_mapping: { vmbr0: 'a', VMBR0: 'b' } })
  })

  it('keeps null and false, and leaves an absent field absent', () => {
    expect(knownFields({ name: null, spec: null, connection_ids: false }, SHAPE)).toEqual({ name: null, spec: null, connection_ids: false })
    expect(Object.keys(knownFields({}, SHAPE))).toEqual([])
  })

  it.each([
    ['alone', { Connection_IDs: null }],
    ['next to the exact key', { connection_ids: ['c1'], Connection_IDs: null }],
    ['with a long s', { ['connection_id\u017F']: null }],
    ['in an object', { spec: { mode: 'daily', MODE: 'hourly' } }],
    ['in a list, with a Kelvin sign', { items: [{ disk: 1 }, { ['dis\u212A']: 2 }] }],
  ])('refuses another spelling of a known field, %s', (_label, body) => {
    expect(() => knownFields(body, SHAPE)).toThrow(OrchestratorBodyError)
  })

  it.each([
    ['a list', []], ['a string', 'x'], ['null', null],
    ['a list in place of an object', { spec: [{ MODE: 'x' }] }],
    ['an object in place of a list', { items: { Cluster_ID: 'x' } }],
    ['a list in a list of objects', { items: [[{ Cluster_ID: 'x' }]] }],
  ])('refuses %s', (_label, body) => {
    expect(() => knownFields(body, SHAPE)).toThrow(OrchestratorBodyError)
  })

  it('reads own fields only', () => {
    expect(knownFields(JSON.parse('{"__proto__":{"name":"x"}}'), SHAPE)).toEqual({})
  })
})

describe('readKnownFields', () => {
  it('answers the body, or a 400 naming the field to use', async () => {
    expect(readKnownFields({ name: 'n' }, SHAPE)).toEqual({ body: { name: 'n' } })
    const refused = readKnownFields({ NAME: 'n' }, SHAPE)
    if (!('response' in refused)) throw new Error('not refused')
    expect(refused.response.status).toBe(400)
    expect((await refused.response.json()).error).toContain('name')
  })
})

describe('assertUnambiguousBody', () => {
  it.each([
    ['two spellings', { a: 1, A: 2 }],
    ['two spellings, deep', { x: [{ y: { url: 1, URL: 2 } }] }],
    ['a long s', { ['type\u017F']: 1 }],
    ['a Kelvin sign', { ['dis\u212A']: 1 }],
  ])('refuses %s', (_label, body) => {
    expect(() => assertUnambiguousBody(body)).toThrow(OrchestratorBodyError)
    expect(refuseAmbiguousBody(body)?.status).toBe(400)
  })

  it('lets ordinary bodies and maps whose keys are data through', () => {
    for (const body of [undefined, null, 'x', [1], { a: 1, b: { a: 1 } }, { values: { App: { x: 1, X: 2 }, app: 1 } }, { network_mapping: { vnetA: 'x', vneta: 'y' } }]) {
      expect(() => assertUnambiguousBody(body)).not.toThrow()
      expect(refuseAmbiguousBody(body)).toBeNull()
    }
  })
})

describe('body shapes', () => {
  it('keep what the dialogs send', () => {
    const job = {
      name: 'j', vm_ids: [1], tags: ['a'], source_cluster: 's', target_cluster: 't', target_pool: 'p', storage_engine: 'rbd', rpo_target: 60,
      schedule_spec: { mode: 'hourly', everyHours: 2, windowStart: 1, windowEnd: 3 }, bandwidth_windows: [{ days: [1], start_hour: 1, end_hour: 2, rate_limit_mbps: 3 }],
      network_mapping: { vmbr0: 'vmbr1' }, rate_limit_mbps: 0, vmid_prefix: 9,
    }
    expect(knownFields(job, REPLICATION_JOB_CREATE)).toEqual(job)
    const plan = { name: 'p', description: '', source_cluster: 's', target_cluster: 't', vms: [{ vm_id: 1, tier: 1, boot_order: 1, replication_job_id: 'j' }] }
    expect(knownFields(plan, RECOVERY_PLAN_CREATE)).toEqual(plan)
  })

  it('leave the fields the server sets out of a rolling update', () => {
    expect(knownFields({ connection_id: 'c', config: { auto_reboot: true, ssh_overrides: { n: { address: 'x' } }, ssh_credentials: {}, pbs: {} } }, ROLLING_UPDATE))
      .toEqual({ connection_id: 'c', config: { auto_reboot: true } })
  })
})
