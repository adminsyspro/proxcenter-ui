/**
 * OciPullDialog: the tag lookup and the pull go to the OCI routes of the
 * storage, a bad reference never leaves the browser, and the dialog follows
 * the pull task (status only) until it ends. Routes are served by MSW.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, userEvent } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import OciPullDialog from './OciPullDialog'

const BASE = '*/api/v1/connections/conn-1/nodes/pve1/storage/local'
const UPID = 'UPID:pve1:0001:ociregistrypull:nginx_latest.tar:root@pam:'

type Seen = { tagQueries: string[]; pulls: any[]; statusQueries: string[] }
let seen: Seen
let taskStatus: { status: string; exitstatus?: string | null; failureReason?: string | null }

beforeEach(() => {
  seen = { tagQueries: [], pulls: [], statusQueries: [] }
  taskStatus = { status: 'stopped', exitstatus: 'OK' }
  server.use(
    http.get(`${BASE}/oci-tags`, ({ request }) => {
      seen.tagQueries.push(new URL(request.url).searchParams.get('reference') || '')
      return HttpResponse.json({ data: ['1.27', 'latest'] })
    }),
    http.post(`${BASE}/oci-pull`, async ({ request }) => {
      seen.pulls.push(await request.json())
      return HttpResponse.json({ success: true, data: UPID })
    }),
    http.get('*/api/v1/tasks/conn-1/pve1/*', ({ request }) => {
      seen.statusQueries.push(new URL(request.url).search)
      return HttpResponse.json(taskStatus)
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function renderDialog(onPulled = vi.fn(), onClose = vi.fn()) {
  renderWithProviders(<OciPullDialog open onClose={onClose} connId="conn-1" node="pve1" storage="local" onPulled={onPulled} />)
  return { onPulled, onClose }
}

const referenceInput = () => screen.getByRole('textbox', { name: 'Reference' })
const tagInput = () => screen.getByRole('combobox', { name: 'Tag' })
const pullButton = () => screen.getByRole('button', { name: 'Pull' })

describe('OciPullDialog', () => {
  it('queries the tags of the repository and preselects latest', async () => {
    renderDialog()
    await userEvent.type(referenceInput(), 'docker.io/library/nginx')
    await userEvent.click(screen.getByRole('button', { name: 'Query tags' }))
    await waitFor(() => expect(screen.getByText('2 tags found')).toBeInTheDocument())
    expect(seen.tagQueries).toEqual(['docker.io/library/nginx'])
    expect(tagInput()).toHaveValue('latest')
  })

  it('keeps an invalid reference in the browser', async () => {
    renderDialog()
    await userEvent.type(referenceInput(), 'Not A Repo')
    expect(screen.getByText(/Enter a repository without its tag/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Query tags' })).toBeDisabled()
    expect(pullButton()).toBeDisabled()
    expect(seen.tagQueries).toEqual([])
  })

  it('says when the repository has no tag, and shows a route error', async () => {
    server.use(http.get(`${BASE}/oci-tags`, () => HttpResponse.json({ data: [] })))
    renderDialog()
    await userEvent.type(referenceInput(), 'nginx{Enter}')
    await waitFor(() => expect(screen.getByText('No tag found for this repository')).toBeInTheDocument())

    server.use(http.get(`${BASE}/oci-tags`, () => HttpResponse.json({ error: "Node 'pve1' cannot pull from an OCI registry: this needs Proxmox VE 9.1 or later." }, { status: 501 })))
    await userEvent.click(screen.getByRole('button', { name: 'Query tags' }))
    await waitFor(() => expect(screen.getByText(/needs Proxmox VE 9.1 or later/)).toBeInTheDocument())
  })

  it('pulls repository:tag with the file name, then follows the task until it ends', async () => {
    const { onPulled } = renderDialog()
    await userEvent.type(referenceInput(), 'nginx')
    await userEvent.type(tagInput(), '1.27')
    await userEvent.type(screen.getByRole('textbox', { name: /File name/ }), 'web')
    await userEvent.click(pullButton())

    await waitFor(() => expect(seen.pulls).toEqual([{ reference: 'nginx:1.27', filename: 'web' }]))
    expect(screen.getByText(/Pulling the image on node pve1/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Image pulled: the template is now in this storage.')).toBeInTheDocument(), { timeout: 5000 })
    expect(onPulled).toHaveBeenCalledTimes(1)
    // Status only: the task log is never read while polling.
    expect(seen.statusQueries.every(q => q === '?log=0')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Pull' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
  })

  it('shows why the pull task failed and does not report it pulled', async () => {
    taskStatus = { status: 'stopped', exitstatus: 'command failed', failureReason: 'manifest unknown' }
    const { onPulled } = renderDialog()
    await userEvent.type(referenceInput(), 'nginx')
    await userEvent.type(tagInput(), 'nope')
    await userEvent.click(pullButton())
    await waitFor(() => expect(screen.getByText('The pull failed: manifest unknown')).toBeInTheDocument(), { timeout: 5000 })
    expect(onPulled).not.toHaveBeenCalled()
  })

  it('shows the route error when the pull is refused', async () => {
    server.use(http.post(`${BASE}/oci-pull`, () => HttpResponse.json({ error: 'forbidden' }, { status: 403 })))
    renderDialog()
    await userEvent.type(referenceInput(), 'nginx')
    await userEvent.type(tagInput(), 'latest')
    await userEvent.click(pullButton())
    await waitFor(() => expect(screen.getByText('forbidden')).toBeInTheDocument())
    expect(pullButton()).toBeEnabled()
  })

  it('refuses a file name Proxmox would not take', async () => {
    renderDialog()
    await userEvent.type(referenceInput(), 'nginx')
    await userEvent.type(tagInput(), 'latest')
    await userEvent.type(screen.getByRole('textbox', { name: /File name/ }), '../x')
    expect(screen.getByText(/Use only letters, digits/)).toBeInTheDocument()
    expect(pullButton()).toBeDisabled()
  })
})
