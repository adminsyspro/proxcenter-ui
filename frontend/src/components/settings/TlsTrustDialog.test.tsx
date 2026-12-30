import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, userEvent, within } from '@/__tests__/setup/renderWithProviders'
import frMessages from '@/messages/fr.json'

import TlsTrustDialog, { type TlsDialogState } from './TlsTrustDialog'
import ConnectionTlsLock, { dialogStateOf, shortFingerprint } from './ConnectionTlsLock'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

afterEach(cleanup)

const AUTH_FP = '5C:B6:85:B6:3C:78:86:83:C8:F1:17:40:8A:9E:EF:11:E4:9D:0C:F1:8F:75:EA:F9:4F:E0:4C:56:42:78:BD:4F'
const NODE_FP = 'D3:77:14:8A:1F:4D:75:19:23:3A:4C:21:2C:9E:AF:B0:30:A5:16:B1:87:53:00:67:F4:2F:0C:24:05:2B:B6:31'

const presented = {
  commonName: 'pve1-dr.test.com', issuerCommonName: 'Proxmox Virtual Environment', issuerOrganization: 'PVE Cluster Manager CA',
  clusterId: '8e5ba621', fingerprint: NODE_FP, validTo: '2028-08-31T08:22:19.000Z', selfSigned: false, pveNode: true,
}
const authority = {
  commonName: 'Proxmox Virtual Environment', issuerCommonName: 'Proxmox Virtual Environment', issuerOrganization: 'PVE Cluster Manager CA',
  clusterId: '8e5ba621', fingerprint: AUTH_FP, validTo: '2036-08-29T08:22:19.000Z', selfSigned: true, pveNode: true,
}
const view = (over: Record<string, unknown> = {}) => ({
  address: 'https://10.42.0.111:8006', nameMatches: true, presented, authority: null, proposedKind: 'cluster_ca' as const,
  confirmFingerprint: NODE_FP, changedFrom: null, authorityUnreadable: false, ...over,
})

function renderDialog(state: TlsDialogState, props: Partial<Parameters<typeof TlsTrustDialog>[0]> = {}) {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  renderWithProviders(
    <TlsTrustDialog open subject='PVE-DR' kind='pve' isNew={false} state={state} onConfirm={onConfirm} onClose={onClose} {...props} />,
  )
  return { onConfirm, onClose }
}

describe('TlsTrustDialog', () => {
  it('new address: the node certificate, nothing sent yet, confirm sends its fingerprint', async () => {
    const { onConfirm } = renderDialog({ status: 'confirm', view: view() }, { isNew: true, subject: 'https://10.42.0.111:8006' })
    expect(screen.getByText('Certificate not recognized: https://10.42.0.111:8006')).toBeInTheDocument()
    expect(screen.getByText(/Nothing has been sent to this server yet/)).toBeInTheDocument()
    expect(screen.getByText(NODE_FP)).toBeInTheDocument()
    expect(screen.getByText('10.42.0.111 is in the certificate')).toBeInTheDocument()
    expect(screen.getByText(/sends the API token to this server only/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Trust and save' }))
    expect(onConfirm).toHaveBeenCalledWith(NODE_FP)
  })

  it('existing connection: the cluster authority and its fingerprint', async () => {
    const { onConfirm } = renderDialog({ status: 'confirm', view: view({ authority, confirmFingerprint: AUTH_FP }) })
    expect(screen.getByText(/does not verify the certificate of this connection yet/)).toBeInTheDocument()
    expect(screen.getByText(AUTH_FP)).toBeInTheDocument()
    expect(screen.getByText('pve1-dr.test.com, signed by this authority')).toBeInTheDocument()
    expect(screen.getByText(/One confirmation for the whole cluster/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Trust this authority' }))
    expect(onConfirm).toHaveBeenCalledWith(AUTH_FP)
  })

  it('address absent from the certificate: warns that the name will not be checked', () => {
    renderDialog({ status: 'confirm', view: view({ nameMatches: false, address: 'https://pve.lan:8006' }) }, { isNew: true })
    expect(screen.getByText('pve.lan is not in the certificate')).toBeInTheDocument()
    expect(screen.getByText('NAT, DNS alias or virtual address')).toBeInTheDocument()
    expect(screen.getByText(/without checking the name/)).toBeInTheDocument()
  })

  it('PBS: a self-signed certificate pinned as is, its name aside', async () => {
    const pbs = { ...presented, commonName: 'pbs.test.com', selfSigned: true, pveNode: false, clusterId: null, issuerOrganization: 'Proxmox Backup Server' }
    renderDialog({ status: 'confirm', view: view({ presented: pbs, nameMatches: false, proposedKind: 'certificate' }) }, { kind: 'pbs' })
    expect(screen.getByText('Self-signed')).toBeInTheDocument()
    expect(screen.queryByText('Issued by')).not.toBeInTheDocument()
    expect(screen.getByText(/Dashboard › Show Fingerprint/)).toBeInTheDocument()
    expect(screen.getByText(/No effect here/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Trust this certificate' })).toBeInTheDocument()
  })

  it('changed certificate: says so and shows the fingerprint confirmed before', () => {
    renderDialog({ status: 'confirm', view: view({ changedFrom: 'AA:BB' }), changed: true })
    expect(screen.getByText(/no longer presents the certificate confirmed/)).toBeInTheDocument()
    expect(screen.getByText('AA:BB')).toBeInTheDocument()
  })

  it('authority unreadable: warns that failover will be refused', () => {
    renderDialog({ status: 'confirm', view: view({ authorityUnreadable: true, proposedKind: 'certificate' }) }, { isNew: true })
    expect(screen.getByText(/cannot read the cluster authority/)).toBeInTheDocument()
  })

  it('verified: what is trusted, by whom, a single Close button', async () => {
    const { onClose } = renderDialog({
      status: 'verified',
      current: { kind: 'cluster_ca', fingerprint: AUTH_FP, checkName: false, confirmedBy: 'admin@lab.test', confirmedAt: '2026-12-15T09:00:00Z', anchor: authority },
    })
    expect(screen.getByText('The cluster authority')).toBeInTheDocument()
    expect(screen.getByText('PVE Cluster Manager CA')).toBeInTheDocument()
    expect(screen.getByText(/Not checked/)).toBeInTheDocument()
    expect(screen.getByText(/By admin@lab.test/)).toBeInTheDocument()
    expect(screen.getAllByRole('button')).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('system, system available, loading and error states', async () => {
    renderDialog({ status: 'system' })
    expect(screen.getByText(/verified with the system authorities/)).toBeInTheDocument()
    cleanup()
    const { onConfirm } = renderDialog({ status: 'systemAvailable' })
    await userEvent.click(screen.getByRole('button', { name: 'Verify the certificate' }))
    expect(onConfirm).toHaveBeenCalledWith(null)
    cleanup()
    renderDialog({ status: 'loading' })
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    cleanup()
    renderDialog({ status: 'error', error: 'boom' }, { error: 'save failed' })
    expect(screen.getByText('boom')).toBeInTheDocument()
    expect(screen.getByText('save failed')).toBeInTheDocument()
  })

  it('reads in French', () => {
    renderWithProviders(
      <TlsTrustDialog open subject='PVE-DR' kind='pve' isNew={false} state={{ status: 'confirm', view: view({ authority, confirmFingerprint: AUTH_FP }) }} onConfirm={vi.fn()} onClose={vi.fn()} />,
      { locale: 'fr', messages: frMessages as Record<string, unknown> },
    )
    expect(screen.getByRole('button', { name: 'Faire confiance à cette autorité' })).toBeInTheDocument()
    expect(screen.getByText('Autorité du cluster')).toBeInTheDocument()
  })
})

describe('ConnectionTlsLock', () => {
  const conn = { id: 'c1', name: 'PVE-DR', type: 'pve', insecureTLS: true }

  it('helpers', () => {
    expect(shortFingerprint(AUTH_FP)).toBe('5C:B6:…:BD:4F')
    expect(shortFingerprint('AA:BB')).toBe('AA:BB')
    expect(shortFingerprint(null)).toBe('')
    expect(dialogStateOf({ status: 'system' })).toEqual({ status: 'system' })
    expect(dialogStateOf({ status: 'insecure', current: null, confirmation: null, systemTrusted: true })).toEqual({ status: 'systemAvailable' })
  })

  it('renders nothing for another hypervisor', () => {
    const { container } = renderWithProviders(<ConnectionTlsLock connection={{ ...conn, type: 'vmware' }} />)
    expect(container.querySelector('i')).toBeNull()
  })

  it('not verified: open lock; the window reads the status, confirming posts the fingerprint', async () => {
    let posted: unknown = null
    server.use(
      http.get('/api/v1/connections/:id/tls', () => HttpResponse.json({ data: { status: 'insecure', current: null, systemTrusted: false, confirmation: view({ authority, confirmFingerprint: AUTH_FP }) } })),
      http.post('/api/v1/connections/:id/tls', async ({ request }) => {
        posted = await request.json()
        return HttpResponse.json({ data: { status: 'verified' } })
      }),
    )
    const onChanged = vi.fn()
    const { container } = renderWithProviders(<ConnectionTlsLock connection={conn} onChanged={onChanged} />)
    expect(container.querySelector('i.ri-lock-unlock-line')).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Certificate not verified: click to verify it' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(AUTH_FP)).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Trust this authority' }))
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(posted).toEqual({ fingerprint: AUTH_FP })
  })

  it('a certificate changed meanwhile: the window shows the new one with a warning', async () => {
    server.use(
      http.get('/api/v1/connections/:id/tls', () => HttpResponse.json({ data: { status: 'insecure', current: null, systemTrusted: false, confirmation: view({ authority, confirmFingerprint: AUTH_FP }) } })),
      http.post('/api/v1/connections/:id/tls', () => HttpResponse.json({ code: 'tls_confirmation_required', tls: view({ confirmFingerprint: 'NEW' }) }, { status: 409 })),
    )
    renderWithProviders(<ConnectionTlsLock connection={conn} />)
    await userEvent.click(screen.getByRole('button', { name: 'Certificate not verified: click to verify it' }))
    const dialog = await screen.findByRole('dialog')
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Trust this authority' }))
    expect(await within(dialog).findByText(/changed in the meantime/)).toBeInTheDocument()
  })

  it('a read that fails shows the error', async () => {
    server.use(http.get('/api/v1/connections/:id/tls', () => HttpResponse.json({ error: 'Unable to reach' }, { status: 502 })))
    renderWithProviders(<ConnectionTlsLock connection={conn} />)
    await userEvent.click(screen.getByRole('button', { name: 'Certificate not verified: click to verify it' }))
    expect(await screen.findByText('Unable to reach')).toBeInTheDocument()
  })

  it('verified: closed lock whose label says so', () => {
    const { container } = renderWithProviders(
      <ConnectionTlsLock connection={{ ...conn, insecureTLS: false, tlsTrustKind: 'cluster_ca', tlsTrustFingerprint: AUTH_FP, tlsConfirmedBy: 'a@b', tlsConfirmedAt: '2026-12-15T09:00:00Z' }} />,
    )
    expect(container.querySelector('i.ri-lock-line')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Certificate verified' })).toBeInTheDocument()
  })

  it('system authorities: closed lock too', () => {
    renderWithProviders(<ConnectionTlsLock connection={{ ...conn, type: 'pbs', insecureTLS: false }} />)
    expect(screen.getByRole('button', { name: 'Certificate verified' })).toBeInTheDocument()
  })
})
