/**
 * The hint under a failed node preparation (ui#1486): folded by default, it
 * names the Proxmox proxy setting and lists each file, where it goes on the
 * node and its checksum, ready to copy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'

import NodeDownloadsHint, { nodeDownloadsText } from './NodeDownloadsHint'
import { COLD_NODE_DOWNLOADS } from '@/lib/migration/node-download-catalog'
import { MINGW_SRVANY_RPM, VIRTIO_WIN_ISO } from '@/lib/migration/node-downloads'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('nodeDownloadsText', () => {
  it('gives each file its URL, its place on the node and its checksum when pinned', () => {
    expect(nodeDownloadsText([MINGW_SRVANY_RPM, VIRTIO_WIN_ISO])).toBe([
      MINGW_SRVANY_RPM.url,
      `  -> /root/${MINGW_SRVANY_RPM.file}`,
      `  sha256 ${MINGW_SRVANY_RPM.sha256}`,
      VIRTIO_WIN_ISO.url,
      '  -> /usr/share/virtio-win/virtio-win.iso',
    ].join('\n'))
  })
})

describe('NodeDownloadsHint', () => {
  it('stays folded under the error until asked, then explains and lists the files', async () => {
    renderWithProviders(<NodeDownloadsHint downloads={COLD_NODE_DOWNLOADS} testId="hint" />)
    expect(screen.queryByText(/Datacenter > Options > HTTP proxy/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Node without direct Internet access?' }))
    expect(await screen.findByText(/Datacenter > Options > HTTP proxy/)).toBeTruthy()
    expect(screen.getByTestId('hint').querySelector('pre')?.textContent).toBe(nodeDownloadsText(COLD_NODE_DOWNLOADS))
  })

  it('copies the list', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderWithProviders(<NodeDownloadsHint downloads={[VIRTIO_WIN_ISO]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Node without direct Internet access?' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(nodeDownloadsText([VIRTIO_WIN_ISO])))
  })

  it('shows nothing without a file', () => {
    const { container } = renderWithProviders(<NodeDownloadsHint downloads={[]} />)
    expect(container.textContent).toBe('')
  })
})
