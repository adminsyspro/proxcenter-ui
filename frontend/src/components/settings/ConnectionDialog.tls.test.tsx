/**
 * Certificate verification in the Add/Edit connection dialog (roadmap#226):
 * a new PVE/PBS connection verifies the certificate by default, and a save the
 * server refuses until the certificate is confirmed opens the confirmation
 * window, then saves again with the confirmed fingerprint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, fireEvent, waitFor, within } from '@/__tests__/setup/renderWithProviders'

const { useLicenseMock } = vi.hoisted(() => ({ useLicenseMock: vi.fn() }))

vi.mock('@/contexts/LicenseContext', () => ({
  useLicense: () => useLicenseMock(),
  Features: { VMWARE_MIGRATION: 'vmware_migration' },
}))
vi.mock('@/contexts/TenantContext', () => ({
  useTenant: () => ({ isProvider: true, currentTenant: { id: 'default' }, tenants: [] }),
}))

import ConnectionDialog from './ConnectionDialog'

const FP = Array(32).fill('D3').join(':')
const tlsView = {
  address: 'https://10.0.0.1:8006', nameMatches: true, authority: null, proposedKind: 'cluster_ca', confirmFingerprint: FP, changedFrom: null, authorityUnreadable: false,
  presented: { commonName: 'pve1', issuerCommonName: 'Proxmox Virtual Environment', issuerOrganization: 'PVE Cluster Manager CA', clusterId: 'c1', fingerprint: FP, validTo: '2028-01-01T00:00:00Z', selfSigned: false, pveNode: true },
}
const refused = (tls: unknown = tlsView) => Object.assign(new Error('confirm'), { body: { code: 'tls_confirmation_required', tls } })
const pve = { id: 'c1', name: 'PVE-PROD', type: 'pve', baseUrl: 'https://10.0.0.1:8006', insecureTLS: true }
const ignoreSwitch = () => screen.getByLabelText(/Ignore TLS certificate errors|ignoreTlsErrors/i) as HTMLInputElement

beforeEach(() => useLicenseMock.mockReturnValue({ hasFeature: () => false }))
afterEach(() => cleanup())

describe('ConnectionDialog certificate verification', () => {
  it('a new PVE or PBS connection verifies the certificate by default, the other hypervisors keep their default', () => {
    for (const type of ['pve', 'pbs'] as const) {
      renderWithProviders(<ConnectionDialog open onClose={vi.fn()} onSave={vi.fn()} type={type} mode="create" />)
      expect(ignoreSwitch().checked).toBe(false)
      cleanup()
    }
    renderWithProviders(<ConnectionDialog open onClose={vi.fn()} onSave={vi.fn()} type="vmware" mode="create" />)
    expect(ignoreSwitch().checked).toBe(true)
  })

  it('a refused save opens the confirmation window, confirming saves again with the fingerprint', async () => {
    const onSave = vi.fn<(d: any) => Promise<void>>().mockRejectedValueOnce(refused()).mockResolvedValueOnce(undefined)
    const onClose = vi.fn()
    renderWithProviders(<ConnectionDialog open onClose={onClose} onSave={onSave} type="pve" initialData={pve as any} mode="edit" />)
    fireEvent.click(screen.getByRole('button', { name: /save|update/i }))
    const confirm = await screen.findByRole('button', { name: 'Trust and save' })
    expect(screen.getByText(FP)).toBeInTheDocument()
    fireEvent.click(confirm)
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2))
    expect(onSave.mock.calls[1][0].tlsConfirmFingerprint).toBe(FP)
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('a certificate changed between the two saves shows the new one with a warning', async () => {
    const onSave = vi.fn<(d: any) => Promise<void>>().mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused())
    renderWithProviders(<ConnectionDialog open onClose={vi.fn()} onSave={onSave} type="pve" initialData={pve as any} mode="edit" />)
    fireEvent.click(screen.getByRole('button', { name: /save|update/i }))
    fireEvent.click(await screen.findByRole('button', { name: 'Trust and save' }))
    expect(await screen.findByText(/changed in the meantime/)).toBeInTheDocument()
  })

  it('another error during the confirmed save stays in the window; Cancel closes it', async () => {
    const onSave = vi.fn<(d: any) => Promise<void>>().mockRejectedValueOnce(refused()).mockRejectedValueOnce(new Error('PVE authentication failed'))
    renderWithProviders(<ConnectionDialog open onClose={vi.fn()} onSave={onSave} type="pve" initialData={pve as any} mode="edit" />)
    fireEvent.click(screen.getByRole('button', { name: /save|update/i }))
    fireEvent.click(await screen.findByRole('button', { name: 'Trust and save' }))
    const dialogs = await screen.findAllByRole('dialog')
    expect(await within(dialogs[dialogs.length - 1]).findByText('PVE authentication failed')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Trust and save' })).toBeNull())
  })

  it('a plain error stays in the dialog, no confirmation window', async () => {
    const onSave = vi.fn<(d: any) => Promise<void>>().mockRejectedValue(new Error('boom'))
    renderWithProviders(<ConnectionDialog open onClose={vi.fn()} onSave={onSave} type="pve" initialData={pve as any} mode="edit" />)
    fireEvent.click(screen.getByRole('button', { name: /save|update/i }))
    expect(await screen.findByText('boom')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Trust and save' })).toBeNull()
  })
})
