import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.fn()
const sync = vi.fn()
vi.mock('./repository', () => ({ getProject: (...a: unknown[]) => get(...a) }))
vi.mock('../server/networkIsolation', () => ({ syncProjectNetwork: (...a: unknown[]) => sync(...a) }))

import { resyncProject } from './network'

const input: any = { clusterId: 'c1' }
const project = { id: 'p1', name: 'shop', networkIsolation: true, namespaces: ['a1'] }

beforeEach(() => {
  get.mockReset().mockResolvedValue(project)
  sync.mockReset().mockResolvedValue({ errors: [{ namespace: 'a1', error: 'forbidden' }] })
})

describe('a project\'s network after a change', () => {
  it('reads the project again and keeps its namespaces in step', async () => {
    expect(await resyncProject('t1', 'c1', 'p1', input, { membershipChanged: true, removed: ['gone'] })).toEqual([{ namespace: 'a1', error: 'forbidden' }])
    expect(get).toHaveBeenCalledWith('t1', 'c1', 'p1')
    expect(sync).toHaveBeenCalledWith(input, project, { membershipChanged: true, removed: ['gone'] })
  })

  it('runs one resync of a project at a time, reading the project under the lock: the last change wins', async () => {
    const order: string[] = []
    let lists = [['a1'], ['a1', 'a2']]
    get.mockImplementation(async () => ({ ...project, namespaces: lists.shift() }))
    sync.mockImplementation(async (_i: unknown, p: { namespaces: string[] }) => {
      order.push(`start ${p.namespaces.join(',')}`)
      await new Promise(r => setTimeout(r, 5))
      order.push(`end ${p.namespaces.join(',')}`)
      return { errors: [] }
    })
    await Promise.all([resyncProject('t1', 'c1', 'p1', input), resyncProject('t1', 'c1', 'p1', input)])
    expect(order).toEqual(['start a1', 'end a1', 'start a1,a2', 'end a1,a2'])
    // A failure does not block the next one.
    sync.mockRejectedValueOnce(new Error('boom'))
    lists = [['a1'], ['a1']]
    await expect(resyncProject('t1', 'c1', 'p1', input)).rejects.toThrow('boom')
    sync.mockResolvedValue({ errors: [] })
    expect(await resyncProject('t1', 'c1', 'p1', input)).toEqual([])
  })

  it('does nothing for a project without isolation whose namespaces did not change, nor for a project gone', async () => {
    get.mockResolvedValue({ ...project, networkIsolation: false })
    expect(await resyncProject('t1', 'c1', 'p1', input)).toEqual([])
    expect(sync).not.toHaveBeenCalled()
    expect(await resyncProject('t1', 'c1', 'p1', input, { force: true })).toHaveLength(1)
    get.mockResolvedValue(null)
    expect(await resyncProject('t1', 'c1', 'p1', input, { membershipChanged: true })).toEqual([])
  })
})
