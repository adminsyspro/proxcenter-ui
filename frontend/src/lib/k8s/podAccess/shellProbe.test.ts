import { describe, it, expect, vi, beforeEach } from 'vitest'

const runMock = vi.fn()
vi.mock('./podExec', () => ({ runInPod: (...a: any[]) => runMock(...a) }))

import { probeShells, runningContainers, resetShellCache } from './shellProbe'

const cred: any = {}
const ok = () => ({ stdout: Buffer.alloc(0), stderr: '', exitCode: 0, truncated: false })
const missing = (shell: string) => ({ stdout: Buffer.alloc(0), stderr: '', exitCode: -1, truncated: false, failure: `OCI runtime exec failed: exec failed: unable to start container process: exec: "${shell}": executable file not found in $PATH` })
const c = (pod: string, container: string, imageId: string) => ({ namespace: 'web', pod, container, imageId })

beforeEach(() => {
  runMock.mockReset()
  resetShellCache()
})

describe('probeShells', () => {
  it('runs nothing but sh -c "exit 0", once per image', async () => {
    runMock.mockResolvedValue(ok())
    const r = await probeShells(cred, [c('a', 'app', 'sha256:1'), c('b', 'app', 'sha256:1')])
    expect(r).toEqual({ 'web/a/app': 'sh', 'web/b/app': 'sh' })
    expect(runMock).toHaveBeenCalledTimes(1)
    expect(runMock.mock.calls[0][2]).toEqual(['sh', '-c', 'exit 0'])
  })

  it('keeps what an image holds: the same image is never probed twice', async () => {
    runMock.mockResolvedValue(ok())
    await probeShells(cred, [c('a', 'app', 'sha256:1')])
    expect(await probeShells(cred, [c('z', 'web', 'sha256:1')])).toEqual({ 'web/z/web': 'sh' })
    expect(runMock).toHaveBeenCalledTimes(1)
  })

  it('says none for a distroless image, bash when only bash is there', async () => {
    runMock.mockImplementation(async (_c: any, t: any, cmd: string[]) => {
      if (cmd[0] === 'sh') return missing('sh')
      return t.container === 'withbash' ? ok() : missing('bash')
    })
    const r = await probeShells(cred, [c('a', 'distroless', 'sha256:2'), c('a', 'withbash', 'sha256:3')])
    expect(r).toEqual({ 'web/a/distroless': 'none', 'web/a/withbash': 'bash' })
  })

  it('says nothing of a probe that could not tell, and tries again next time', async () => {
    runMock.mockResolvedValueOnce({ ...ok(), exitCode: -1, failure: 'timeout' }).mockResolvedValueOnce({ ...ok(), exitCode: -1, failure: 'forbidden' })
    expect(await probeShells(cred, [c('a', 'app', 'sha256:4')])).toEqual({})
    expect(await probeShells(cred, [c('a', 'app', 'sha256:4')])).toEqual({})
    expect(runMock).toHaveBeenCalledTimes(2)
  })

  it('probes four images at a time at most', async () => {
    let running = 0
    let peak = 0
    runMock.mockImplementation(async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise(r => setTimeout(r, 5))
      running--
      return ok()
    })
    await probeShells(cred, Array.from({ length: 10 }, (_, i) => c(`p${i}`, 'app', `sha256:${100 + i}`)))
    expect(runMock).toHaveBeenCalledTimes(10)
    expect(peak).toBeLessThanOrEqual(4)
  })
})

describe('runningContainers', () => {
  const pod = (name: string, statuses: any[]) => ({ metadata: { name, namespace: 'web' }, status: { containerStatuses: statuses } })
  it('keeps the running containers of the pods asked, with their image', () => {
    const pods = [
      pod('a', [{ name: 'app', imageID: 'sha256:1', state: { running: {} } }, { name: 'side', imageID: 'sha256:2', state: { waiting: {} } }, { name: 'noid', imageID: '', state: { running: {} } }]),
      pod('b', [{ name: 'app', imageID: 'sha256:1', state: { running: {} } }]),
    ]
    expect(runningContainers(pods as any, new Set(['a']))).toEqual([c('a', 'app', 'sha256:1')])
  })
})
