import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, userEvent, within } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import DeleteConnectionDialog, { usageConflictOf } from './DeleteConnectionDialog'

afterEach(cleanup)

const unused = { blocking: {}, apiTokens: [] }

function stubUsage(body: unknown, status = 200) {
  server.use(http.get('/api/v1/connections/:id/usage', () => HttpResponse.json(body as any, { status })))
}

function renderDialog(props: Partial<Parameters<typeof DeleteConnectionDialog>[0]> = {}) {
  const onCancel = vi.fn()
  const onConfirm = vi.fn()

  renderWithProviders(
    <DeleteConnectionDialog open connectionId='dr' typeName='PVE' deleting={false} conflict={null} error={null} onCancel={onCancel} onConfirm={onConfirm} {...props} />
  )

  return { onCancel, onConfirm }
}

describe('DeleteConnectionDialog', () => {
  it('asks for confirmation once nothing uses the connection, and deletes on confirm', async () => {
    stubUsage(unused)
    const { onConfirm } = renderDialog()

    expect(screen.getByText('Delete this PVE connection?')).toBeInTheDocument()
    const del = screen.getByRole('button', { name: 'Delete' })
    expect(del).toBeDisabled()
    expect(await screen.findByText(/Are you sure/)).toBeInTheDocument()
    expect(del).not.toBeDisabled()
    await userEvent.click(del)
    expect(onConfirm).toHaveBeenCalled()
  })

  it('lists every link in a subsection per kind, with its icon, count and items, and blocks the deletion (ui#1394)', async () => {
    stubUsage({
      blocking: { tenantOwner: ['MSP'], vdcs: ['MSP-DR (MSP)'], replicationJobs: ['Web', 'DB'], microseg: ['PVE-DR', 'PVE-PROD'] },
      apiTokens: [],
    })
    renderDialog()

    expect(await screen.findByText(/still in use/)).toBeInTheDocument()
    const jobs = screen.getByRole('group', { name: 'Site Recovery replication jobs' })
    expect(jobs.querySelector('.ri-refresh-line')).toBeInTheDocument()
    expect(within(jobs).getByText('2')).toBeInTheDocument()
    expect(within(jobs).getByText('Web')).toBeInTheDocument()
    expect(within(jobs).getByText('DB')).toBeInTheDocument()
    const vdcs = screen.getByRole('group', { name: 'Virtual datacenters' })
    expect(vdcs.querySelector('.ri-cloud-line')).toBeInTheDocument()
    expect(within(vdcs).getByText('MSP-DR (MSP)')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Owned by tenant' }).querySelector('.ri-building-line')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Micro-segmentation policy (clusters)' }).querySelector('.ri-shield-flash-line')).toBeInTheDocument()
    expect(screen.getAllByRole('group').map(g => g.getAttribute('aria-label'))).toEqual([
      'Owned by tenant', 'Virtual datacenters', 'Site Recovery replication jobs', 'Micro-segmentation policy (clusters)',
    ])
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
  })

  it('warns about API tokens limited to the connection in their own subsection, without blocking', async () => {
    stubUsage({ blocking: {}, apiTokens: ['ci'] })
    renderDialog()

    const tokens = await screen.findByRole('group', { name: 'API tokens limited to this connection' })
    expect(tokens.querySelector('.ri-code-box-line')).toBeInTheDocument()
    expect(within(tokens).getByText('ci')).toBeInTheDocument()
    expect(screen.getByText(/will no longer reach anything/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).not.toBeDisabled()
  })

  it('shows the links of a 409 even if they appeared after the dialog opened', async () => {
    stubUsage(unused)
    renderDialog({ conflict: { blocking: { migrations: ['web-01'] }, apiTokens: [] } })

    expect(within(await screen.findByRole('group', { name: 'Migrations in progress' })).getByText('web-01')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
  })

  it('lets the server decide when the links cannot be read', async () => {
    stubUsage({ error: 'boom' }, 500)
    renderDialog()

    expect(await screen.findByText(/Are you sure/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).not.toBeDisabled()
  })

  describe('with VDI pools (roadmap#285)', () => {
    const pools = [{ id: 'p2', name: 'Accounting', desktops: 1, domain: false }, { id: 'p1', name: 'Sales (MSP)', desktops: 4, domain: true }]
    const used = (over = {}) => ({ blocking: { vdiPools: ['Accounting', 'Sales (MSP)'], ...over }, apiTokens: [], vdiPools: pools })
    const accept = () => screen.getByRole('checkbox', { name: /Delete anyway/ })
    const del = () => screen.getByRole('button', { name: 'Delete' })

    it('deletes anyway once the administrator has accepted to leave them behind, naming those that were shown', async () => {
      stubUsage(used())
      const { onConfirm } = renderDialog()

      expect(await screen.findByText('2 VDI pools, 5 machines')).toBeInTheDocument()
      expect(screen.getByText(/stay in Proxmox, and their computers stay enabled in Active Directory/)).toBeInTheDocument()
      expect(accept()).not.toBeChecked()
      expect(del()).toBeDisabled()
      await userEvent.click(accept())
      await userEvent.click(del())
      expect(onConfirm).toHaveBeenCalledWith('p2,p1')
      await userEvent.click(accept())
      expect(del()).toBeDisabled()
    })

    it('says nothing of a directory when no pool has a domain', async () => {
      stubUsage({ ...used(), vdiPools: [pools[0]] })
      renderDialog()

      expect(await screen.findByText('1 VDI pool, 1 machine')).toBeInTheDocument()
      expect(screen.getByText(/stay in Proxmox: somebody/)).toBeInTheDocument()
      expect(screen.queryByText(/Active Directory/)).toBeNull()
    })

    it('has it accepted again when the pools have changed since', async () => {
      stubUsage(used())
      const props = { open: true, connectionId: 'dr', typeName: 'PVE', deleting: false, error: null, onCancel: vi.fn(), onConfirm: vi.fn() }
      const { rerender } = renderWithProviders(<DeleteConnectionDialog {...props} conflict={null} />)
      await screen.findByText('2 VDI pools, 5 machines')
      await userEvent.click(accept())
      expect(del()).not.toBeDisabled()
      rerender(<DeleteConnectionDialog {...props} conflict={{ ...used(), vdiPools: [...pools, { id: 'p3', name: 'New', desktops: 0, domain: false }] }} />)
      expect(await screen.findByText('3 VDI pools, 5 machines')).toBeInTheDocument()
      expect(accept()).not.toBeChecked()
      expect(del()).toBeDisabled()
    })

    it('has it accepted again after a cancellation', async () => {
      stubUsage(used())
      const { onCancel } = renderDialog()
      await screen.findByText('2 VDI pools, 5 machines')
      await userEvent.click(accept())
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(onCancel).toHaveBeenCalled()
      expect(accept()).not.toBeChecked()
    })

    it('offers nothing while something else uses the connection', async () => {
      stubUsage(used({ vdcs: ['MSP-DR'] }))
      renderDialog()

      expect(await screen.findByRole('group', { name: 'VDI pools' })).toBeInTheDocument()
      expect(screen.queryByRole('checkbox')).toBeNull()
      expect(del()).toBeDisabled()
    })
  })

  it('shows any other failure and cannot be cancelled while the deletion runs', async () => {
    stubUsage(unused)
    renderDialog({ error: 'boom', deleting: true })

    expect(screen.getByText('boom')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })
})

describe('usageConflictOf', () => {
  it('reads the links from a 409 body', () => {
    const usage = { blocking: { vdcs: ['A'] }, apiTokens: [] }

    expect(usageConflictOf({ code: 'CONNECTION_IN_USE', usage })).toEqual(usage)
  })

  it('returns null for any other error body', () => {
    expect(usageConflictOf({ error: 'boom' })).toBeNull()
    expect(usageConflictOf(null)).toBeNull()
  })
})
