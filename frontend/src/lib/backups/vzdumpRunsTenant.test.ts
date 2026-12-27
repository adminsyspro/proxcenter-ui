import { describe, it, expect } from 'vitest'

import { parseVzdumpCommandLine } from './vzdumpCommandLine'
import type { TaskLogSummary } from './vzdumpLog'
import type { TaskFacts } from './vzdumpRuns'
import { buildBackupRunsResult, type BackupRunsRaw } from './vzdumpRunsService'
import { filterBackupRunsForTenant, isTaskVisible, tenantMaySeeTaskDetail, tenantOwnsTask } from './vzdumpRunsTenant'

const PREFIX = 'INFO: starting new backup job: vzdump '

function task(
  upid: string,
  node: string,
  line: string,
  times: { start: number; end?: number; status?: string },
  log: TaskLogSummary | null = null,
): TaskFacts {
  return {
    task: { upid, node, starttime: times.start, endtime: times.end ?? times.start + 60, status: times.status ?? 'OK', user: 'root@pam' },
    invocation: parseVzdumpCommandLine(PREFIX + line),
    log,
  }
}

// vdc-a owns guest 105, the provider's infra pool owns 100.
const POOLS = new Map<number, string>([[105, 'vdc-a'], [100, 'infra']])
const MINE = new Set(['vdc-a'])

// Two jobs with the same options: "mine" on pool vdc-a, "provider" on 100.
const MINE_JOB = { id: 'mine', type: 'vzdump', schedule: '01:00', storage: 'pbs', mode: 'snapshot', pool: 'vdc-a' }
const PROVIDER_JOB = { id: 'provider', type: 'vzdump', schedule: '01:00', storage: 'pbs', mode: 'snapshot', vmid: '100' }

const raw = (facts: TaskFacts[], jobs: Record<string, any>[] = [MINE_JOB, PROVIDER_JOB]): BackupRunsRaw => ({
  jobs, facts, unreachableNodes: ['pve3'], truncatedNodes: ['pve1'], since: 0, days: 30,
})

describe('filterBackupRunsForTenant', () => {
  const facts = [
    task('U1', 'pve1', '--pool vdc-a --storage pbs --mode snapshot --quiet 1', { start: 1000 }, { guests: [{ vmid: 105, status: 'ok', step: null, reason: null }], taskError: null }),
    task('U2', 'pve1', '100 --storage pbs --mode snapshot --quiet 1', { start: 5000 }),
    task('U3', 'pve2', '105 --storage local --mode stop', { start: 300 }),
    task('U4', 'pve2', '105 100 --storage local --mode stop', { start: 200 }),
    task('U5', 'pve2', '--all 1 --storage local --mode stop', { start: 100 }), // log gone: no guest known
  ]
  const out = filterBackupRunsForTenant(raw(facts), MINE, POOLS)

  it('keeps only jobs on the tenant pools', () => {
    expect(out.jobs.map(j => j.jobId)).toEqual(['mine'])
    expect(out.jobs[0].lastRun?.id).toBe('U1')
  })

  it('keeps a manual run only when every vmid is the tenant’s', () => {
    expect(out.manual.runs.map(r => r.id)).toEqual(['U3'])
    expect(out.manual.lastRun?.id).toBe('U3')
  })

  it('empties the cluster-health node lists (the provider’s business)', () => {
    expect(out.unreachableNodes).toEqual([])
    expect(out.truncatedNodes).toEqual([])
  })
})

describe('tenantOwnsTask', () => {
  const owns = tenantOwnsTask(MINE, POOLS)

  it('reads the guests from the log summary, else from the command line', () => {
    expect(owns(task('A', 'pve1', '105 --storage x', { start: 1 }))).toBe(true)
    expect(owns(task('B', 'pve1', '105 100 --storage x', { start: 1 }))).toBe(false)
    expect(owns(task('C', 'pve1', '--pool vdc-a --storage x', { start: 1 }))).toBe(false) // no guest known
    expect(owns(task('D', 'pve1', '--pool vdc-a --storage x', { start: 1 }, { guests: [{ vmid: 105, status: 'ok', step: null, reason: null }], taskError: null }))).toBe(true)
  })
})

describe('isTaskVisible', () => {
  it('finds a task in a job run or a manual run', () => {
    const result = buildBackupRunsResult(raw([
      task('U2', 'pve1', '100 --storage pbs --mode snapshot --quiet 1', { start: 5000 }),
      task('U4', 'pve2', '105 100 --storage local --mode stop', { start: 200 }),
    ]))
    expect(isTaskVisible(result, 'pve1', 'U2')).toBe(true)
    expect(isTaskVisible(result, 'pve2', 'U4')).toBe(true)
    expect(isTaskVisible(result, 'pve1', 'U4')).toBe(false)
    expect(isTaskVisible(result, 'pve1', 'nope')).toBe(false)
  })
})

// jobMatches attaches tasks to a job by vzdump options, not by who owns the
// guests: a foreign vmid-list task (another tenant, the provider, a "Run now"
// replay of a pool job) can fall in a run of the tenant's own pool job. The
// tenant view drops foreign tasks before runs are formed.
describe('filterBackupRunsForTenant — per-task job run scoping', () => {
  const POOL_LINE = '--pool vdc-a --storage pbs --mode snapshot --quiet 1'
  // A "Run now" replay of the pool job: one vmid list per node.
  const replay = (vmid: number) => `${vmid} --node pve1 --storage pbs --mode snapshot`
  const mineOnly = [MINE_JOB]

  it('computes a run over the owned tasks only: status, total, reason, id and times (#1003 final review F1)', () => {
    const own = task('OWN', 'pve2', replay(105), { start: 1010, end: 1100, status: 'OK' })
    const foreign = task('FOREIGN', 'pve1', replay(100), { start: 1000, end: 1500, status: 'job errors' }, {
      guests: [{ vmid: 100, status: 'failed', step: null, reason: "other tenant's disk is gone" }],
      taskError: 'job errors',
    })
    const provider = buildBackupRunsResult(raw([foreign, own], mineOnly))
    expect(provider.jobs[0].runs[0]).toMatchObject({ id: 'FOREIGN', status: 'partial' }) // the whole group

    const out = filterBackupRunsForTenant(raw([foreign, own], mineOnly), MINE, POOLS)
    const [run] = out.jobs[0].runs
    expect(run).toMatchObject({ id: 'OWN', start: 1010, end: 1100, durationSec: 90, status: 'ok', statusDetail: { failed: 0, total: 1 } })
    expect(run.statusDetail.reason).toBeUndefined()
    expect(run.tasks.map(t => t.upid)).toEqual(['OWN'])
  })

  it('drops a job run left with no owned task and promotes the next run to lastRun', () => {
    const out = filterBackupRunsForTenant(raw([
      task('FOREIGN', 'pve1', replay(100), { start: 20_000 }),
      task('OWNED', 'pve1', replay(105), { start: 10 }),
    ], mineOnly), MINE, POOLS)
    expect(out.jobs[0].runs.map(r => r.id)).toEqual(['OWNED'])
    expect(out.jobs[0].lastRun?.id).toBe('OWNED')
  })

  it('sets lastRun to null when an owned job has no owned task at all', () => {
    const out = filterBackupRunsForTenant(raw([task('FOREIGN', 'pve1', replay(100), { start: 20 })], mineOnly), MINE, POOLS)
    expect(out.jobs[0].runs).toEqual([])
    expect(out.jobs[0].lastRun).toBeNull()
  })

  it('strips sharedWith from every run returned to a tenant', () => {
    const twin = { ...MINE_JOB, id: 'z-twin', pool: 'vdc-a' }
    const facts = [task('T', 'pve1', POOL_LINE, { start: 10 }, { guests: [{ vmid: 105, status: 'ok', step: null, reason: null }], taskError: null })]
    const provider = buildBackupRunsResult(raw(facts, [MINE_JOB, twin]))
    expect(provider.jobs.find(j => j.jobId === 'mine')!.runs[0].sharedWith).toEqual(['z-twin'])

    const out = filterBackupRunsForTenant(raw(facts, [MINE_JOB, twin]), MINE, POOLS)
    expect(out.jobs.flatMap(j => j.runs).every(r => r.sharedWith === undefined)).toBe(true)
  })

  it('hides a foreign task of a job run from isTaskVisible', () => {
    const out = filterBackupRunsForTenant(raw([
      task('MIX-A', 'pve1', replay(105), { start: 10 }),
      task('MIX-B', 'pve4', replay(100), { start: 12 }),
    ], mineOnly), MINE, POOLS)
    expect(isTaskVisible(out, 'pve4', 'MIX-B')).toBe(false)
    expect(isTaskVisible(out, 'pve1', 'MIX-A')).toBe(true)
  })
})

// #1003 residual R2: a running --all / foreign --pool task only lists the
// guests started so far; its first guest being the tenant's proves nothing.
describe('tenant ownership of a running task', () => {
  const owns = tenantOwnsTask(MINE, POOLS)
  const started105: TaskLogSummary = { guests: [{ vmid: 105, status: 'running', step: null, reason: null }], taskError: null }
  const running = (line: string, log: TaskLogSummary | null = started105) => {
    const f = task('R', 'pve1', line, { start: 1 }, log)
    return { ...f, task: { ...f.task, status: undefined, endtime: undefined } }
  }

  it('does not own a running --all task, whatever guest came first', () => {
    expect(owns(running('--all 1 --storage x'))).toBe(false)
  })

  it('does not own a running --pool task of another pool', () => {
    expect(owns(running('--pool infra --storage x'))).toBe(false)
  })

  it('owns a running --pool task of its own pool once its known guests are its own', () => {
    expect(owns(running('--pool vdc-a --storage x'))).toBe(true)
  })

  it('owns a running vmid-list task of its own guests', () => {
    expect(owns(running('105 --storage x', null))).toBe(true)
  })

  it('owns the same --all task once it finished with only its guests', () => {
    expect(owns(task('F', 'pve1', '--all 1 --storage x', { start: 1 }, { ...started105, guests: [{ ...started105.guests[0], status: 'ok' }] }))).toBe(true)
  })
})

describe('tenantMaySeeTaskDetail', () => {
  const may = (detail: any) => tenantMaySeeTaskDetail(detail, MINE, POOLS)
  const guest = (vmid: number) => ({ vmid })
  const detail = (status: string, commandLine: string, vmids: number[]) =>
    ({ task: { status }, log: { commandLine: `INFO: starting new backup job: vzdump ${commandLine}`, guests: vmids.map(guest) } })

  it('serves a task whose every guest is the tenant’s', () => {
    expect(may(detail('OK', '105 --storage x', [105]))).toBe(true)
    expect(may(detail('running', '--pool vdc-a --storage x', [105]))).toBe(true)
  })

  it('refuses a log holding a foreign guest', () => {
    expect(may(detail('OK', '--pool vdc-a --storage x', [105, 100]))).toBe(false)
  })

  it('refuses a running --all task or a running task of a foreign pool', () => {
    expect(may(detail('running', '--all 1 --storage x', [105]))).toBe(false)
    expect(may(detail('running', '--pool infra --storage x', [105]))).toBe(false)
  })
})

describe('a VMID given again after its guest was deleted', () => {
  const ends = new Map([[105, 1000]])

  it('hides the runs of the former guest, keeps those of the present one', () => {
    const owns = tenantOwnsTask(MINE, POOLS, ends)
    expect(owns(task('A', 'pve1', '105 --storage x', { start: 900 }))).toBe(false)
    expect(owns(task('B', 'pve1', '105 --storage x', { start: 1001 }))).toBe(true)
    const runs = filterBackupRunsForTenant(raw([
      task('A', 'pve1', '105 --storage x', { start: 900 }), task('B', 'pve1', '105 --storage x', { start: 1001 }),
    ]), MINE, POOLS, ends)
    expect(runs.manual.runs.map(r => r.id)).toEqual(['B'])
  })
  it('refuses the log of a former guest', () => {
    const detail = (start: number) => ({
      task: { status: 'OK', start },
      log: { commandLine: 'INFO: starting new backup job: vzdump 105 --storage x', guests: [{ vmid: 105 }] },
    }) as any
    expect(tenantMaySeeTaskDetail(detail(900), MINE, POOLS, ends)).toBe(false)
    expect(tenantMaySeeTaskDetail(detail(1001), MINE, POOLS, ends)).toBe(true)
  })
})
