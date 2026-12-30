import { describe, it, expect, vi, beforeEach } from 'vitest'
import path from 'node:path'
import { Agent, getGlobalDispatcher } from 'undici'

const importDiskAssetsMock = vi.fn()
const sweepMock = vi.fn()
const startSamplerMock = vi.fn()
const startBatchPumpMock = vi.fn()
const startVdcMoveReconcilerMock = vi.fn()
const warmCleanupMock = vi.fn(async () => {})
const sealPbsSecretsMock = vi.fn(async () => 0)
const loadKeyringMock = vi.fn(async () => {})
const startKeyringHeartbeatMock = vi.fn()

vi.mock('@/lib/crypto/keyring/keyring', () => ({ loadKeyring: loadKeyringMock, startKeyringHeartbeat: startKeyringHeartbeatMock }))
const startKeyMigrationMock = vi.fn()
vi.mock('@/lib/crypto/keyring/migrationScheduler', () => ({ startKeyMigration: startKeyMigrationMock }))

vi.mock('@/lib/branding/importDiskAssets', () => ({
  importDiskAssets: importDiskAssetsMock,
}))

vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/db/vdcPbsBindings', () => ({ sealLegacyPbsTokenSecrets: sealPbsSecretsMock }))

vi.mock('@/lib/vdc/usageHistory/sampler', () => ({ startVdcUsageSampler: startSamplerMock }))
vi.mock('@/lib/gpu/billing/sampler', () => ({ startGpuUsageSampler: vi.fn() }))
const startVdiReconcilerMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ startVdiReconciler: startVdiReconcilerMock }))

vi.mock('@/lib/migration/orphan-sweep', () => ({
  sweepOrphanedMigrationJobs: sweepMock,
  resolveInstanceId: () => 'node-a',
}))

vi.mock('@/lib/migration/batch-scheduler', () => ({ startBatchPump: startBatchPumpMock }))
vi.mock('@/lib/vdc/move/runner', () => ({ startVdcMoveReconciler: startVdcMoveReconcilerMock }))
vi.mock('@/lib/migration/warm/orphan-cleanup', () => ({ cleanupOrphanedWarmSources: warmCleanupMock }))

const { register } = await import('./instrumentation')

describe('instrumentation register (startup disk-asset import)', () => {
  beforeEach(() => {
    importDiskAssetsMock.mockReset()
    sweepMock.mockReset()
    sweepMock.mockResolvedValue({ owned: 0, foreign: 0, total: 0 })
    vi.unstubAllEnvs()
  })

  it('imports disk assets from <cwd>/data/uploads on the nodejs runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    importDiskAssetsMock.mockResolvedValue({ imported: 2, skipped: 1 })
    await register()
    expect(importDiskAssetsMock).toHaveBeenCalledTimes(1)
    const root: string = importDiskAssetsMock.mock.calls[0][0]
    expect(root.endsWith(path.join('data', 'uploads'))).toBe(true)
  })

  it('pins the undici global dispatcher to HTTP/1.1 (undici 8 defaults to h2)', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    await register()
    const dispatcher = getGlobalDispatcher()
    expect(dispatcher).toBeInstanceOf(Agent)
    const options = Object.getOwnPropertySymbols(dispatcher).find((s) => s.description === 'options')!
    expect((dispatcher as any)[options].allowH2).toBe(false)
  })

  it('does nothing on the edge runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge')
    await register()
    expect(importDiskAssetsMock).not.toHaveBeenCalled()
  })

  it('does nothing in demo mode (no DB behind the demo image)', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    vi.stubEnv('DEMO_MODE', 'true')
    await register()
    expect(importDiskAssetsMock).not.toHaveBeenCalled()
  })

  it('never throws when the import fails (boot must not depend on it)', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    importDiskAssetsMock.mockRejectedValue(new Error('db down'))
    await expect(register()).resolves.toBeUndefined()
  })
})

// #608: a migration runs in an unsupervised after() continuation, so the only
// moment we can be sure a job of ours is dead is our own boot.
describe('instrumentation register (orphaned migration sweep)', () => {
  beforeEach(() => {
    importDiskAssetsMock.mockReset()
    importDiskAssetsMock.mockResolvedValue({ imported: 0, skipped: 0 })
    sweepMock.mockReset()
    sweepMock.mockResolvedValue({ owned: 0, foreign: 0, total: 0 })
    vi.unstubAllEnvs()
  })

  it('sweeps orphaned migration jobs under this instance identity', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    sweepMock.mockResolvedValue({ owned: 1, foreign: 2, total: 3 })
    await register()
    expect(sweepMock).toHaveBeenCalledTimes(1)
    expect(sweepMock.mock.calls[0][0]).toMatchObject({ instanceId: 'node-a' })
  })

  it('never throws when the sweep fails (boot must not depend on it)', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    sweepMock.mockRejectedValue(new Error('db down'))
    await expect(register()).resolves.toBeUndefined()
  })

  it('does not sweep on the edge runtime or in demo mode', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge')
    await register()
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    vi.stubEnv('DEMO_MODE', 'true')
    await register()
    expect(sweepMock).not.toHaveBeenCalled()
  })
})

// vDC PBS token secrets stored in clear by an earlier version are encrypted at boot.
describe('instrumentation register (legacy PBS token secrets)', () => {
  beforeEach(() => {
    importDiskAssetsMock.mockReset()
    importDiskAssetsMock.mockResolvedValue({ imported: 0, skipped: 0 })
    sweepMock.mockReset()
    sweepMock.mockResolvedValue({ owned: 0, foreign: 0, total: 0 })
    sealPbsSecretsMock.mockReset()
    sealPbsSecretsMock.mockResolvedValue(0)
    vi.unstubAllEnvs()
  })

  it('encrypts them on the nodejs runtime and says how many', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    sealPbsSecretsMock.mockResolvedValue(2)
    await register()
    expect(sealPbsSecretsMock).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('[startup] vDC PBS token secrets encrypted: 2')
    log.mockRestore()
  })

  it('never throws when it fails (boot must not depend on it)', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    sealPbsSecretsMock.mockRejectedValue(new Error('db down'))
    await expect(register()).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith('[startup] vDC PBS token secret encryption failed (non-fatal):', expect.any(Error))
    error.mockRestore()
  })

  it('does not run on the edge runtime or in demo mode', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge')
    await register()
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    vi.stubEnv('DEMO_MODE', 'true')
    await register()
    expect(sealPbsSecretsMock).not.toHaveBeenCalled()
  })
})

// roadmap#311: the data keys are in memory before anything decrypts.
describe('instrumentation register (keyring)', () => {
  beforeEach(() => {
    importDiskAssetsMock.mockReset()
    importDiskAssetsMock.mockResolvedValue({ imported: 0, skipped: 0 })
    sweepMock.mockReset()
    sweepMock.mockResolvedValue({ owned: 0, foreign: 0, total: 0 })
    sealPbsSecretsMock.mockClear()
    loadKeyringMock.mockReset()
    startKeyringHeartbeatMock.mockReset()
    vi.unstubAllEnvs()
  })

  it('loads the keyring before sealing the vDC PBS secrets, and keeps it fresh', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    await register()
    expect(loadKeyringMock).toHaveBeenCalledTimes(1)
    expect(loadKeyringMock.mock.invocationCallOrder[0]).toBeLessThan(sealPbsSecretsMock.mock.invocationCallOrder[0])
    expect(startKeyringHeartbeatMock).toHaveBeenCalledTimes(1)
    expect(startKeyMigrationMock).toHaveBeenCalled()
  })

  it('keeps booting when the keyring cannot load, and retries through the heartbeat', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    loadKeyringMock.mockRejectedValueOnce(new Error('KEK unavailable'))
    await expect(register()).resolves.toBeUndefined()
    expect(startKeyringHeartbeatMock).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith('[startup] keyring load failed:', 'KEK unavailable')
    error.mockRestore()
  })

  it('does not load the keyring in demo mode', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    vi.stubEnv('DEMO_MODE', 'true')
    await register()
    expect(loadKeyringMock).not.toHaveBeenCalled()
  })
})

// #902: the vDC usage history is collected whether or not anybody opens a page.
describe('instrumentation register (vDC usage sampler)', () => {
  beforeEach(() => {
    importDiskAssetsMock.mockReset()
    importDiskAssetsMock.mockResolvedValue({ imported: 0, skipped: 0 })
    sweepMock.mockReset()
    sweepMock.mockResolvedValue({ owned: 0, foreign: 0, total: 0 })
    startSamplerMock.mockReset()
    vi.unstubAllEnvs()
  })

  it('starts the sampler on the nodejs runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    await register()
    expect(startSamplerMock).toHaveBeenCalledTimes(1)
  })

  it('never throws when the sampler cannot start', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    startSamplerMock.mockImplementation(() => { throw new Error('boom') })
    await expect(register()).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith('[startup] vDC usage sampler failed to start (non-fatal):', expect.any(Error))
    error.mockRestore()
  })

  it('does not start in demo mode', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    vi.stubEnv('DEMO_MODE', 'true')
    await register()
    expect(startSamplerMock).not.toHaveBeenCalled()
  })
})

// roadmap#53: the queue of a bulk migration lives in the database; something
// has to start its jobs after a restart, and clean what a killed warm run left.
describe('instrumentation register (bulk migration batches)', () => {
  beforeEach(() => {
    importDiskAssetsMock.mockReset()
    importDiskAssetsMock.mockResolvedValue({ imported: 0, skipped: 0 })
    sweepMock.mockReset()
    startBatchPumpMock.mockReset()
    warmCleanupMock.mockClear()
    vi.unstubAllEnvs()
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
  })

  it('starts the batch pump', async () => {
    sweepMock.mockResolvedValue({ owned: 0, foreign: 0, total: 0, jobIds: [] })
    await register()
    expect(startBatchPumpMock).toHaveBeenCalledTimes(1)
    // #1335: the moves between vDCs resume after a restart too.
    expect(startVdcMoveReconcilerMock).toHaveBeenCalled()
    expect(warmCleanupMock).not.toHaveBeenCalled()
  })

  it('cleans the sources of the jobs the sweep failed', async () => {
    sweepMock.mockResolvedValue({ owned: 1, foreign: 1, total: 2, jobIds: ['j1', 'j2'] })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await register()
    expect(warmCleanupMock).toHaveBeenCalledWith(['j1', 'j2'])
  })

  it('boots when the pump cannot start', async () => {
    sweepMock.mockResolvedValue({ owned: 0, foreign: 0, total: 0, jobIds: [] })
    startBatchPumpMock.mockImplementation(() => { throw new Error('boom') })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(register()).resolves.toBeUndefined()
    expect(err).toHaveBeenCalled()
  })
})

describe('instrumentation register (VDI reconciler, roadmap#285)', () => {
  it('starts the VDI reconciler on the nodejs runtime', async () => {
    startVdiReconcilerMock.mockReset()
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    await register()
    expect(startVdiReconcilerMock).toHaveBeenCalledTimes(1)
    vi.unstubAllEnvs()
  })
})
