/** The orchestrator stops: the users of the VDI go on with what it last said, and nothing else is granted. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))

const { getServerLicense, hasServerFeature } = await import('@/lib/auth/requireEnterprise')
const { forgetWritten } = await import('./heldTerms')

const until = '2027-12-29T00:00:00Z'
const answers = (body: Record<string, unknown>) => vi.stubGlobal('fetch', vi.fn(async () => Response.json({ licensed: true, edition: 'enterprise', options: [], ...body })))
const silent = () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fetch failed') }))

beforeEach(async () => {
  forgetWritten()
  await prismaTest.setting.deleteMany({ where: { key: 'license.vdi_term' } })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('the VDI option while the orchestrator is silent', () => {
  it('stays what it last said, in a process that never heard it too', async () => {
    answers({ option_terms: { vdi: { quantity: 50, until }, kubernetes: { quantity: 9, until } }, options: ['vdi', 'kubernetes'] })
    await getServerLicense()
    silent()
    forgetWritten()
    expect(await getServerLicense()).toMatchObject({ resolved: false, enterprise: false, licensed: false, optionTerms: { vdi: { quantity: 50, until } } })
    expect(await hasServerFeature('vdi')).toBe(true)
    expect(await hasServerFeature('kubernetes')).toBe(false)
    expect(await hasServerFeature('rbac')).toBe(false)
  })
  it('is none when the key was removed before, or never heard of', async () => {
    silent()
    expect(await hasServerFeature('vdi')).toBe(false)
    answers({ option_terms: { vdi: { quantity: 50, until } } })
    await getServerLicense()
    answers({ option_terms: {} })
    expect(await hasServerFeature('vdi')).toBe(false)
    silent()
    expect(await hasServerFeature('vdi')).toBe(false)
    expect((await getServerLicense()).optionTerms).toBeUndefined()
  })
  it('is what it last said too when the orchestrator could not read its keys', async () => {
    answers({ option_terms: { vdi: { quantity: 50, until } } })
    await getServerLicense()
    answers({ option_terms: null })
    expect(await getServerLicense()).toMatchObject({ resolved: true, optionTerms: { vdi: { quantity: 50 } } })
  })
})

it('holds the VDI while a key of it is present, ended or not, even with the licence itself ended', async () => {
  answers({ expired: true, option_terms: { vdi: { quantity: 50, until: '2020-01-01T00:00:00Z' } } })
  expect(await hasServerFeature('vdi')).toBe(true)
  expect(await hasServerFeature('rbac')).toBe(false)
})
