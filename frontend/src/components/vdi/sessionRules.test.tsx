/** roadmap#285: the rules of the sessions in the form of a pool, and a desktop they cannot be applied to. */
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { renderWithProviders } from '@/__tests__/setup/renderWithProviders'
import { poolPatchSchema } from '@/lib/vdi/api'

import PoolDialog from './PoolDialog'
import type { VdiOptions, VdiPoolRow } from './types'

const OPTIONS = {
  templates: [{ connectionId: 'c1', vmid: 28600, name: 'win2025-tpl', node: 'pve1', vdcId: null, os: { type: 'windows', name: 'Windows' } }],
  vdcs: [], connections: [{ id: 'c1', name: 'PVE-LAB' }], domains: [{ id: 'dom1', name: 'Corp' }], allowedNetworks: ['10.1.0.0/24'],
} as unknown as VdiOptions
const POOL = {
  id: 'p1', type: 'persistent', name: 'sales', connectionId: 'c1', vdcId: null, templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 0, maxSize: 5, spareCount: 1,
  maxConcurrentPerNode: 2, protocols: ['rdp'], desktopNetworks: ['10.1.0.0/24'], domainId: null, enabled: true, counts: { total: 0, deleting: 0 },
  idleMinutes: 30, signOutMinutes: 120, appsSignOutMinutes: null, powerPolicy: 'always_on', allowRestart: false,
} as unknown as VdiPoolRow

const open = (pool: VdiPoolRow | null) => {
  const onSubmit = vi.fn(async (_body: unknown): Promise<string | null> => null)
  renderWithProviders(<PoolDialog open pool={pool} options={OPTIONS} onClose={vi.fn()} onSubmit={onSubmit} />)
  return onSubmit
}
const sessions = () => fireEvent.click(screen.getByRole('tab', { name: /^Sessions/ }))
const shown = (label: string) => screen.getByRole('combobox', { name: label }).textContent
const pick = (label: string, option: string) => {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: label }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}
const sent = async (onSubmit: ReturnType<typeof open>) => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalled())
  return onSubmit.mock.calls[0][0]
}

describe('the sessions of a pool, in its form', () => {
  it('are a part of their own, which the list sums up', async () => {
    const onSubmit = open(POOL)
    expect(screen.getAllByRole('tab').map(x => x.textContent)).toEqual(['General5 desktops, 1 spare', 'SessionsSigned out after 2 hours'])
    sessions()
    expect(['Disconnect after inactivity', 'Sign out after disconnection', 'Power of the desktops'].map(shown)).toEqual(['After 30 minutes', 'After 2 hours', 'Always on'])
    expect((screen.getByLabelText('Allow users to restart their desktop') as HTMLInputElement).checked).toBe(false)
    expect(screen.queryByRole('combobox', { name: 'Sign out when all applications are closed' })).toBeNull()

    pick('Disconnect after inactivity', 'Never')
    pick('Sign out after disconnection', 'Immediately')
    pick('Power of the desktops', 'Shut down after sign-out')
    fireEvent.click(screen.getByLabelText('Allow users to restart their desktop'))
    expect(screen.getByRole('tab', { name: /Signed out immediately/ })).toBeTruthy()
    const body = await sent(onSubmit)
    expect(body).toMatchObject({ idleMinutes: null, signOutMinutes: 0, powerPolicy: 'off_after_sign_out', allowRestart: true })
    expect(body).not.toHaveProperty('appsSignOutMinutes')
    expect(poolPatchSchema.safeParse(body).success).toBe(true)
  })

  it('are those of servers for applications, with what these had before', async () => {
    const onSubmit = open(null)
    fireEvent.click(screen.getByRole('button', { name: 'Applications' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'office' } })
    sessions()
    expect(['Disconnect after inactivity', 'Sign out after disconnection', 'Sign out when all applications are closed'].map(shown)).toEqual(['Never', 'After 2 hours', 'After 1 minute'])
    expect(screen.queryByRole('combobox', { name: 'Power of the desktops' })).toBeNull()
    expect(screen.queryByLabelText('Allow users to restart their desktop')).toBeNull()
    pick('Sign out when all applications are closed', 'Never')
    const body = await sent(onSubmit)
    expect(body).toMatchObject({ type: 'apps', name: 'office', idleMinutes: null, signOutMinutes: 120, appsSignOutMinutes: null })
    expect(body).not.toHaveProperty('powerPolicy')
    expect(body).not.toHaveProperty('allowRestart')
  })

  it('keep a delay set through the API that the list does not have', async () => {
    const onSubmit = open({ ...POOL, signOutMinutes: 47 })
    sessions()
    expect(shown('Sign out after disconnection')).toBe('After 47 minutes')
    expect(await sent(onSubmit)).toMatchObject({ signOutMinutes: 47 })
  })

  it('are not there for a pool made before RDP, which is sent none of them', async () => {
    const onSubmit = open({ ...POOL, protocols: [] })
    expect(screen.queryByRole('tab')).toBeNull()
    const body = await sent(onSubmit)
    for (const rule of ['idleMinutes', 'signOutMinutes', 'powerPolicy', 'allowRestart']) expect(body).not.toHaveProperty(rule)
  })
})
