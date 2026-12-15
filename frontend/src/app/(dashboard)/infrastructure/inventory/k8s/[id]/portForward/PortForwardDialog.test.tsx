import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

import { PortForwardDialog } from './PortForwardDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const status = (over: Record<string, unknown> = {}) => ({ enabled: true, https: true, token: null, ...over })

function stub(reply: { ok?: boolean; body?: unknown } = {}) {
  const f = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: reply.ok ?? true, status: reply.ok === false ? 500 : 200, json: async () => reply.body ?? status() }))

  vi.stubGlobal('fetch', f)

  return f
}

const HTTP = { port: 8080, name: 'http' }
const ALT = { port: 443, name: '' }

function show(over: Partial<Parameters<typeof PortForwardDialog>[0]> = {}) {
  const onClose = vi.fn()
  const onOpenUserAccess = vi.fn()

  renderWithProviders(
    <PortForwardDialog
      clusterId="c1" clusterName="lab-rke2" kind="service" namespace="shop" name="web" ports={[HTTP, ALT]}
      onClose={onClose} onOpenUserAccess={onOpenUserAccess} {...over}
    />,
  )

  return { onClose, onOpenUserAccess }
}

const command = async () => (await screen.findByTestId('pf-command')).textContent

describe('PortForwardDialog', () => {
  it('reads the relay access of the cluster and writes the command for the first port', async () => {
    const f = stub()

    show()
    expect(screen.getByRole('heading', { name: 'Port-forward to web' })).toBeTruthy()
    expect(await command()).toBe('kubectl --kubeconfig lab-rke2-proxcenter.kubeconfig -n shop port-forward svc/web 8080:8080')
    expect(f.mock.calls[0][0]).toBe('/api/v1/k8s/clusters/c1/relay')
    expect(screen.getByText(/your rights are checked at every call/)).toBeTruthy()
  })

  it('follows the port chosen, and offers a local port a user may bind', async () => {
    stub()
    show()
    await command()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Port of the Service' }))
    fireEvent.click(await screen.findByRole('option', { name: '443' }))
    expect(await command()).toBe('kubectl --kubeconfig lab-rke2-proxcenter.kubeconfig -n shop port-forward svc/web 8443:443')
  })

  it('keeps the local port the user typed when the port changes, and refuses what is not a port', async () => {
    stub()
    show()
    await command()
    const local = screen.getByRole('textbox', { name: 'Local port' })

    fireEvent.change(local, { target: { value: '18080' } })
    expect(await command()).toContain(' 18080:8080')
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Port of the Service' }))
    fireEvent.click(await screen.findByRole('option', { name: '443' }))
    expect(await command()).toContain(' 18080:443')

    fireEvent.change(local, { target: { value: '99999' } })
    expect(screen.getByText('A port number from 1 to 65535.')).toBeTruthy()
    expect(screen.queryByTestId('pf-command')).toBeNull()
  })

  it('shows a single port without a list, and names a pod as kubectl does', async () => {
    stub()
    show({ kind: 'pod', name: 'web-7d4b9c-x2k', ports: [{ port: 80, name: 'http' }] })
    expect(await command()).toBe('kubectl --kubeconfig lab-rke2-proxcenter.kubeconfig -n shop port-forward pod/web-7d4b9c-x2k 8080:80')
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByText('Port of the pod')).toBeTruthy()
    expect(screen.getByText('80 (http)')).toBeTruthy()
  })

  it('copies the command', async () => {
    const writeText = vi.fn(async () => {})

    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    stub()
    show()
    await command()
    fireEvent.click(screen.getByRole('button', { name: 'Copy the command' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('kubectl --kubeconfig lab-rke2-proxcenter.kubeconfig -n shop port-forward svc/web 8080:8080'))
  })

  it('says whether the user holds a kubeconfig, and opens the kubectl access to get one', async () => {
    stub({ body: status() })
    const { onOpenUserAccess, onClose } = show()
    const row = within(await screen.findByTestId('pf-kubeconfig'))

    expect(row.getByText('You hold no kubeconfig for this cluster yet.')).toBeTruthy()
    fireEvent.click(row.getByRole('button', { name: 'Get my kubeconfig' }))
    expect(onOpenUserAccess).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows until when the kubeconfig held is valid', async () => {
    stub({ body: status({ token: { expiresAt: '2026-12-15T16:00:00.000Z' } }) })
    show()
    expect(within(await screen.findByTestId('pf-kubeconfig')).getByText(/^Active until /)).toBeTruthy()
  })

  it('warns when the relay went off or ProxCenter is not served over HTTPS', async () => {
    stub({ body: status({ enabled: false }) })
    show()
    expect(await screen.findByText(/The kubectl relay is off for this cluster\./)).toBeTruthy()
    cleanup()

    stub({ body: status({ https: false }) })
    show()
    expect(await screen.findByText(/not served over HTTPS/)).toBeTruthy()
  })

  it('says so when the relay access could not be read, and still closes', async () => {
    stub({ ok: false })
    const { onClose } = show()

    expect(await screen.findByText('The relay access could not be read.')).toBeTruthy()
    expect(screen.queryByTestId('pf-command')).toBeNull()
    // The cross of the title and the button of the actions both close.
    for (const button of screen.getAllByRole('button', { name: 'Close' })) fireEvent.click(button)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
