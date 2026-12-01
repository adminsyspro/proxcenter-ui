import { describe, expect, it } from 'vitest'
import type { ContainerInfo } from './types'
import { containerIssue, podHeadline } from './drawerStatus'

const c = (over: Partial<ContainerInfo>): ContainerInfo => ({ name: 'app', image: 'x', ready: true, restartCount: 0, state: 'running', ports: [], ...over })

describe('podHeadline', () => {
  it('names what keeps a container from running, rather than the phase', () => {
    expect(podHeadline('Running', [c({ ready: false, waiting: { reason: 'CrashLoopBackOff' } })])).toEqual({ label: 'CrashLoopBackOff', tone: 'bad' })
    expect(podHeadline('Running', [c({ ready: false, state: 'terminated:Error', lastExit: { reason: 'Error', exitCode: 1 }, restartCount: 4 })])).toEqual({ label: 'Error', tone: 'bad' })
    expect(podHeadline('Pending', [c({ ready: false, waiting: { reason: 'ContainerCreating' } })])).toEqual({ label: 'ContainerCreating', tone: 'warn' })
  })

  it('keeps the phase for a healthy or finished pod, ignoring finished init containers', () => {
    expect(podHeadline('Running', [c({}), c({ init: true, ready: false, state: 'terminated:Completed' })])).toEqual({ label: 'Running', tone: 'ok' })
    expect(podHeadline('Succeeded', [c({ ready: false, state: 'terminated:Completed' })])).toEqual({ label: 'Succeeded', tone: 'ok' })
    expect(podHeadline('Failed', [])).toEqual({ label: 'Failed', tone: 'bad' })
  })
})

describe('containerIssue', () => {
  it('says why a container is not ready, with the message when there is one', () => {
    expect(containerIssue(c({ ready: false, waiting: { reason: 'ImagePullBackOff', message: 'pull access denied' } }))).toEqual({ name: 'app', reason: 'ImagePullBackOff', message: 'pull access denied' })
    expect(containerIssue(c({ ready: false, state: 'terminated:Error', lastExit: { reason: 'Error', exitCode: 1 } }))).toEqual({ name: 'app', reason: 'Error', exitCode: 1 })
    expect(containerIssue(c({}))).toBeNull()
    expect(containerIssue(c({ init: true, ready: false, state: 'terminated:Completed' }))).toBeNull()
  })
})

describe('review fixes', () => {
  it('takes the reason the list gives first (Unschedulable, Evicted, OOMKilled)', () => {
    expect(podHeadline('Pending', [], 'Unschedulable')).toEqual({ label: 'Unschedulable', tone: 'warn' })
    expect(podHeadline('Failed', [], 'Evicted')).toEqual({ label: 'Evicted', tone: 'bad' })
    expect(podHeadline('Running', [c({ ready: false, waiting: { reason: 'CrashLoopBackOff' } })], 'OOMKilled')).toEqual({ label: 'OOMKilled', tone: 'bad' })
  })

  it('warns about a running pod whose container is not ready, and says so in the issues', () => {
    const notReady = c({ ready: false, state: 'running' })
    expect(podHeadline('Running', [notReady])).toEqual({ label: 'Running', tone: 'warn' })
    expect(containerIssue(notReady)).toEqual({ name: 'app', reason: 'running', notReady: true })
    expect(containerIssue(c({ init: true, ready: false, state: 'running' }))).toBeNull()
  })
})

