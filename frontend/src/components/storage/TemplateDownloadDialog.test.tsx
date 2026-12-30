/**
 * TemplateDownloadDialog: one row per architecture with its chip, the
 * theme-aware OS logo, the search field and the download call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, userEvent } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import TemplateDownloadDialog from './TemplateDownloadDialog'

const APLINFO = '*/api/v1/connections/conn-1/nodes/pve1/aplinfo'
const row = (pkg: string, arch: string, os: string, extra: Record<string, string> = {}) => ({
  template: `${pkg}_${arch}.tar.xz`, type: 'lxc', package: pkg, headline: `${pkg} headline`, os, section: 'system', version: '20261105', architecture: arch, ...extra,
})

let downloads: any[]

beforeEach(() => {
  downloads = []
  server.use(
    http.get(APLINFO, () => HttpResponse.json({ data: [
      row('alpine-3.24-default', 'arm64', 'alpine'),
      row('alpine-3.24-default', 'amd64', 'alpine'),
      row('gentoo-current-openrc', 'amd64', 'gentoo'),
      row('debian-12-turnkey-gitea', 'amd64', 'debian-12', { section: 'turnkeylinux' }),
    ] })),
    http.post(APLINFO, async ({ request }) => {
      downloads.push(await request.json())
      return HttpResponse.json({ success: true, data: 'UPID' })
    }),
  )
})

afterEach(() => cleanup())

function renderDialog() {
  const onDownloaded = vi.fn()
  const onClose = vi.fn()
  renderWithProviders(<TemplateDownloadDialog open onClose={onClose} connId="conn-1" node="pve1" storage="local" onDownloaded={onDownloaded} />)
  return { onDownloaded, onClose }
}

describe('TemplateDownloadDialog', () => {
  it('tells the two builds of a package apart by their architecture', async () => {
    renderDialog()
    await waitFor(() => expect(screen.getAllByText('alpine-3.24-default')).toHaveLength(2))
    const rows = screen.getAllByText('alpine-3.24-default').map(el => el.closest('tr')!)
    expect(within(rows[0]).getByText('arm64')).toBeInTheDocument()
    expect(within(rows[1]).getByText('amd64')).toBeInTheDocument()
  })

  it('draws the brand logo, and a neutral icon for an OS without one', async () => {
    renderDialog()
    await waitFor(() => expect(screen.getByText('gentoo-current-openrc')).toBeInTheDocument())
    const alpine = screen.getAllByText('alpine-3.24-default')[0].closest('tr')!
    expect(within(alpine).getByTestId('guest-os-logo')).toHaveAttribute('src', '/images/vendors/alpine.svg')
    const gentoo = screen.getByText('gentoo-current-openrc').closest('tr')!
    expect(within(gentoo).queryByTestId('guest-os-logo')).toBeNull()
    expect(gentoo.querySelector('.ri-terminal-box-line')).not.toBeNull()
  })

  it('filters on the search field and clears it', async () => {
    renderDialog()
    await waitFor(() => expect(screen.getByText('4 / 4')).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText('Search templates...'), 'gitea')
    expect(screen.getByText('1 / 4')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.getByText('4 / 4')).toBeInTheDocument()
  })

  it('downloads the chosen build into the storage', async () => {
    const { onDownloaded, onClose } = renderDialog()
    await waitFor(() => expect(screen.getAllByText('alpine-3.24-default')).toHaveLength(2))
    const arm = screen.getAllByText('alpine-3.24-default')[0].closest('tr')!
    await userEvent.click(within(arm).getByRole('button', { name: /Download/ }))
    await waitFor(() => expect(downloads).toEqual([{ storage: 'local', template: 'alpine-3.24-default_arm64.tar.xz' }]))
    expect(onDownloaded).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })
})
