import { beforeEach, describe, expect, it, vi } from 'vitest'

const { migrateOnceMock } = vi.hoisted(() => ({ migrateOnceMock: vi.fn() }))
vi.mock('./migrate', () => ({ migrateOnce: migrateOnceMock, UNREADABLE: 'unreadable' }))
const { activeKidMock } = vi.hoisted(() => ({ activeKidMock: vi.fn(() => 'aaaaaaaa') }))
vi.mock('./state', () => ({ activeKid: activeKidMock }))

const { migrationTick, resetMigrationTicks } = await import('./migrationScheduler')

beforeEach(() => {
  activeKidMock.mockReturnValue('aaaaaaaa')
  migrateOnceMock.mockReset()
  resetMigrationTicks()
})

describe('migrationTick', () => {
  it('runs every tick while values are left, then one tick in ten once nothing is', async () => {
    migrateOnceMock.mockResolvedValueOnce({ resealed: 200, remaining: { legacy: 50 } })
    migrateOnceMock.mockResolvedValue({ resealed: 0, remaining: { legacy: 0, unreadable: 2 } })
    for (let i = 0; i < 12; i++) await migrationTick()
    // tick 1 (work left), tick 2 (idle), skipped 3 to 11, tick 12 runs again
    expect(migrateOnceMock).toHaveBeenCalledTimes(3)
  })

  it('runs at once when the active key changed, however idle it was', async () => {
    migrateOnceMock.mockResolvedValue({ resealed: 0, remaining: { legacy: 0 } })
    await migrationTick() // idle from now on
    await migrationTick() // skipped
    expect(migrateOnceMock).toHaveBeenCalledTimes(1)
    activeKidMock.mockReturnValue('bbbbbbbb') // a rotation activated a new key
    await migrationTick()
    expect(migrateOnceMock).toHaveBeenCalledTimes(2)
  })

  it('never throws: a failed pass is logged and retried at the next tick', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    migrateOnceMock.mockRejectedValueOnce(new Error('db down'))
    migrateOnceMock.mockResolvedValue({ resealed: 1, remaining: { legacy: 1 } })
    await expect(migrationTick()).resolves.toBeUndefined()
    await migrationTick()
    expect(migrateOnceMock).toHaveBeenCalledTimes(2)
    error.mockRestore()
  })
})
