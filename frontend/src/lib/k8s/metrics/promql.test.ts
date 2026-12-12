import { describe, expect, it } from 'vitest'
import {
  cpuByContainer, cpuByPod, cpuSum, hasCadvisor, memByContainer, memSum, ooms, podSelector, rangeOf, starts, topPods, workloadPodRegex, withMatchers,
} from './promql'

const now = 1_700_000_000_000

describe('rangeOf', () => {
  it('keeps about 240 points with a window covering every sample', () => {
    const e1 = Math.floor(now / 1000 / 15) * 15
    expect(rangeOf('1h', now)).toEqual({ start: e1 - 3600, end: e1, step: 15, window: 300 })
    const e7 = Math.floor(now / 1000 / 2520) * 2520
    expect(rangeOf('7d', now)).toEqual({ start: e7 - 7 * 86400, end: e7, step: 2520, window: 2520 })
  })

  it('ends on a whole step, so requests a few seconds apart share their answer', () => {
    const r = rangeOf('6h', now)
    expect(r.end % r.step).toBe(0)
    // 6 h: step of 90 s; `now` sits 80 s into one, so a second later is the same range.
    expect(rangeOf('6h', now + 1000)).toEqual(r)
  })
})

describe('selectors', () => {
  it('selects the containers of a pod, never the pause container', () => {
    expect(podSelector('shop', 'web-1')).toBe('namespace="shop",pod="web-1",container!="",container!="POD"')
    expect(() => podSelector('Shop', 'web')).toThrow()
    expect(() => podSelector('shop', 'web"} or vector(1) #')).toThrow()
    expect(() => podSelector('a'.repeat(64), 'web')).toThrow()
    expect(() => podSelector('shop', 'a'.repeat(254))).toThrow()
    expect(podSelector('shop', 'a'.repeat(253))).toContain('pod="')
  })

  it('adds the configured label matchers', () => {
    expect(withMatchers('namespace="a"', 'cluster="prod"')).toBe('namespace="a",cluster="prod"')
    expect(withMatchers('namespace="a"')).toBe('namespace="a"')
  })

  it('matches the pods of a workload through the objects that own them, its name escaped', () => {
    const alpha = '[bcdfghjklmnpqrstvwxz2456789]{5}'
    expect(workloadPodRegex('deployment', 'web', ['web-7d4b9c', 'web-5f6d8'])).toBe(`(web-7d4b9c-|web-5f6d8-)${alpha}`)
    expect(workloadPodRegex('statefulset', 'db', [])).toBe('db-[0-9]+')
    // A dot is matched literally, in a form PromQL's string accepts (`\\.` is refused by its lexer).
    expect(workloadPodRegex('daemonset', 'node.agent', [])).toBe(`node[.]agent-${alpha}`)
    expect(workloadPodRegex('job', 'migrate', [])).toBe(`migrate-${alpha}`)
    expect(workloadPodRegex('job', 'shard', [], { indexed: true })).toBe(`shard-[0-9-]*${alpha}`)
    expect(workloadPodRegex('cronjob', 'nightly', ['nightly-28912345', 'nightly-28912346'])).toBe(`(nightly-28912345-|nightly-28912346-)${alpha}`)
    expect(workloadPodRegex('deployment', 'web', [])).toBeNull()
  })

  it('follows Kubernetes when it cuts a long owner name to 58 characters before the random suffix', () => {
    const alpha = '[bcdfghjklmnpqrstvwxz2456789]{5}'
    const rs = `${'a'.repeat(50)}-7d4b9c5f6d`
    expect(rs.length).toBe(61)
    expect(workloadPodRegex('deployment', 'x', [rs])).toBe(`(${rs.slice(0, 58)})${alpha}`)
    const ds = 'd'.repeat(60)
    expect(workloadPodRegex('daemonset', ds, [])).toBe(`${ds.slice(0, 58)}${alpha}`)
    const pod = `${rs.slice(0, 58)}x2k7q`
    expect(new RegExp(`^${workloadPodRegex('deployment', 'x', [rs])}$`).test(pod)).toBe(true)
  })
})

describe('queries', () => {
  const sel = 'namespace="shop",pod="web-1",container!="",container!="POD"'
  it('reads CPU as a rate and memory as the peak over each step', () => {
    expect(cpuByContainer(sel, 300)).toBe(`sum by (container) (rate(container_cpu_usage_seconds_total{${sel}}[300s]))`)
    expect(memByContainer(sel, 300)).toBe(`sum by (container) (max_over_time(container_memory_working_set_bytes{${sel}}[300s]))`)
    expect(cpuByPod(sel, 300)).toBe(`sum by (pod) (rate(container_cpu_usage_seconds_total{${sel}}[300s]))`)
    expect(cpuSum(sel, 300)).toBe(`sum(rate(container_cpu_usage_seconds_total{${sel}}[300s]))`)
    expect(memSum(sel, 300)).toBe(`sum(max_over_time(container_memory_working_set_bytes{${sel}}[300s]))`)
  })

  it('marks restarts and out-of-memory kills, and ranks the pods', () => {
    // Each restart is a new series whose value is its start time: every instance of the period, read at once.
    expect(starts(sel, 3600)).toBe(`last_over_time(container_start_time_seconds{${sel}}[3600s])`)
    expect(ooms(sel, 300)).toBe(`sum by (pod, container) (increase(container_oom_events_total{${sel}}[300s])) > 0`)
    expect(topPods('cpu')).toBe('topk(10, sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!="",container!="POD"}[5m])))')
    expect(topPods('memory', 'cluster="prod"')).toBe('topk(10, sum by (namespace, pod) (container_memory_working_set_bytes{container!="",container!="POD",cluster="prod"}))')
    expect(hasCadvisor('cluster="prod"')).toBe('count(container_cpu_usage_seconds_total{cluster="prod"})')
    expect(hasCadvisor()).toBe('count(container_cpu_usage_seconds_total)')
  })
})
