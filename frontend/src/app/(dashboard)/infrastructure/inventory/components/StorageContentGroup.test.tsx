/**
 * StorageContentGroup: a card of the storage panel's scrolling column. It
 * keeps its height (never cropped), lists the volumes in the app font,
 * offers the template and OCI actions and confirms a delete in a modal.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, userEvent } from '@/__tests__/setup/renderWithProviders'

import StorageContentGroup from './StorageContentGroup'

afterEach(() => cleanup())

const group = {
  label: 'CT Templates',
  icon: 'ri-file-copy-line',
  contentType: 'vztmpl',
  items: [
    { volid: 'local:vztmpl/alpine-3.24-default_20261105_amd64.tar.xz', format: 'txz', size: 3460064 },
    { volid: 'local:vztmpl/nginx_latest.tar', format: 'tar', size: 2048 },
  ],
}
const fmt = (n: number) => `${n} B`

function renderGroup(props: Partial<React.ComponentProps<typeof StorageContentGroup>> = {}) {
  return renderWithProviders(<StorageContentGroup group={group} formatBytes={fmt} {...props} />)
}

describe('StorageContentGroup', () => {
  it('keeps its height in the scrolling column and shows no stray text', () => {
    const { container } = renderGroup()
    const card = container.querySelector('.MuiCard-root') as HTMLElement
    expect(getComputedStyle(card).flexShrink).toBe('0')
    expect(container.textContent).not.toMatch(/\/\/|never cropped/)
    expect(screen.getByText('CT Templates (2)')).toBeInTheDocument()
  })

  it('lists the file names in the app font, not a monospace one', () => {
    renderGroup()
    const name = screen.getByText('nginx_latest.tar')
    expect(getComputedStyle(name).fontFamily).not.toMatch(/mono/i)
  })

  it('offers the repository and OCI actions only when given', async () => {
    const onDownloadTemplate = vi.fn()
    const onPullOci = vi.fn()
    renderGroup({ onDownloadTemplate, onPullOci, pullOciLabel: 'Pull from OCI registry' })
    await userEvent.click(screen.getByRole('button', { name: 'Download a template from the repository' }))
    await userEvent.click(screen.getByRole('button', { name: 'Pull from OCI registry' }))
    expect(onDownloadTemplate).toHaveBeenCalledTimes(1)
    expect(onPullOci).toHaveBeenCalledTimes(1)
    cleanup()
    renderGroup()
    expect(screen.queryByRole('button', { name: 'Pull from OCI registry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Upload' })).toBeNull()
  })

  it('filters on the search field and says when nothing matches', async () => {
    renderGroup()
    await userEvent.type(screen.getByPlaceholderText('Search...'), 'zzz')
    expect(screen.getByText('No results')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.getByText('nginx_latest.tar')).toBeInTheDocument()
  })

  it('confirms a delete in a translated modal and calls onDelete with the volume', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    renderGroup({ onDelete })
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[1])
    expect(screen.getByText('Delete file')).toBeInTheDocument()
    expect(screen.getByText('nginx_latest.tar', { selector: 'strong' })).toBeInTheDocument()
    expect(screen.getByText('Size: 2048 B')).toBeInTheDocument()
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!)
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith('local:vztmpl/nginx_latest.tar'))
  })

  it('warns that an attached volume may belong to a guest', async () => {
    renderGroup({
      group: { label: 'VM Disks', icon: 'ri-hard-drive-3-line', contentType: 'images', items: [{ volid: 'local-lvm:vm-101-disk-0', vmid: 101, size: 10 }] },
      onDelete: vi.fn(),
    })
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByText(/attached to a VM or a container \(101\)/)).toBeInTheDocument()
  })
})
