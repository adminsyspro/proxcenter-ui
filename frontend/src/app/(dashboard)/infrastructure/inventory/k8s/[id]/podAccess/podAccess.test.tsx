import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'
import type { ResourceListItem } from '@/lib/k8s/types'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'

vi.mock('next/dynamic', () => ({
  default: () => (props: { sessionId: string; wsRoute?: string; host: string }) => <div data-testid="xterm">{`${props.wsRoute}:${props.sessionId}:${props.host}`}</div>,
}))

import { PodTerminalDialog } from './PodTerminalDialog'
import { PodFilesDialog } from './PodFilesDialog'
import { breadcrumbs, containerCanOpen, containersOf, joinPath, opensAsDirectory, parentPath, podCanOpen, podErrorKey, podIsRunning, filesQuery } from './podAccessUi'
import { ResourceTable } from '../ResourceTable'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const pod = (over: Partial<ResourceListItem['summary']> = {}): ResourceListItem => ({
  kind: 'Pod', namespace: 'web', name: 'shop-1', uid: 'u1', createdAt: '2026-11-29T10:00:00Z', summary: { phase: 'Running', containers: 'app,sidecar', ...over },
})

type Answer = { status?: number; body: unknown }
function stub(routes: Record<string, Answer>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const hit = Object.entries(routes).filter(([k]) => key.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]
    const a = hit?.[1] ?? { status: 404, body: { error: 'not_found' } }
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('podAccessUi', () => {
  it('reads the containers and the phase of a pod row', () => {
    expect(containersOf(pod())).toEqual(['app', 'sidecar'])
    expect(containersOf(pod({ containers: '' }))).toEqual([])
    expect(podIsRunning(pod())).toBe(true)
    expect(podIsRunning(pod({ phase: 'Pending' }))).toBe(false)
  })
  it('walks paths', () => {
    expect(breadcrumbs('/etc/nginx')).toEqual([{ name: '/', path: '/' }, { name: 'etc', path: '/etc' }, { name: 'nginx', path: '/etc/nginx' }])
    expect(joinPath('/', 'etc')).toBe('/etc')
    expect(joinPath('/etc', 'nginx')).toBe('/etc/nginx')
    expect(parentPath('/etc/nginx')).toBe('/etc')
    expect(parentPath('/etc')).toBe('/')
    expect(opensAsDirectory('symlink')).toBe(true)
    expect(opensAsDirectory('file')).toBe(false)
    expect(podErrorKey('no_shell')).toBe('no_shell')
    expect(podErrorKey('weird')).toBe('failed')
    expect(filesQuery({ namespace: 'web', pod: 'p', container: 'c' }, '/a b')).toBe('namespace=web&pod=p&container=c&path=%2Fa+b')
  })
})

describe('shells known in advance', () => {
  it('opens the files only with sh, the terminal with any shell, and anything the probe could not tell', () => {
    expect([containerCanOpen('files', 'sh'), containerCanOpen('files', 'bash'), containerCanOpen('files', 'none'), containerCanOpen('files', undefined)]).toEqual([true, false, false, true])
    expect([containerCanOpen('terminal', 'sh'), containerCanOpen('terminal', 'bash'), containerCanOpen('terminal', 'none'), containerCanOpen('terminal', undefined)]).toEqual([true, true, false, true])
    const shells = { 'web/shop-1/app': 'none', 'web/shop-1/sidecar': 'bash' } as const
    expect(podCanOpen('terminal', pod(), shells)).toBe(true)
    expect(podCanOpen('files', pod(), shells)).toBe(false)
    expect(podCanOpen('files', pod(), {})).toBe(true)
  })
})

describe('PodTerminalDialog', () => {
  it('offers only the containers with a shell, and the shell they have', async () => {
    const fetchMock = stub({ 'POST /api/v1/k8s/clusters/c1/exec': { body: { sessionId: 's-1' } } })
    renderWithProviders(<PodTerminalDialog clusterId="c1" pod={pod()} shells={{ 'web/shop-1/app': 'none', 'web/shop-1/sidecar': 'bash' }} onClose={vi.fn()} />)
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Container' }))
    expect((await screen.findByRole('option', { name: /app/ })).getAttribute('aria-disabled')).toBe('true')
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Open the terminal' }))
    await screen.findByTestId('xterm')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body))).toEqual({ namespace: 'web', pod: 'shop-1', container: 'sidecar', shell: 'bash' })
  })

  it('opens a session for the chosen container and shell, then shows the terminal', async () => {
    const fetchMock = stub({ 'POST /api/v1/k8s/clusters/c1/exec': { body: { sessionId: 's-1' } } })
    renderWithProviders(<PodTerminalDialog clusterId="c1" pod={pod()} onClose={vi.fn()} />)
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Container' }))
    fireEvent.click(await screen.findByRole('option', { name: 'sidecar' }))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Shell' }))
    fireEvent.click(await screen.findByRole('option', { name: 'bash' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open the terminal' }))
    expect((await screen.findByTestId('xterm')).textContent).toBe('k8s-exec:s-1:shop-1 / sidecar (bash)')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body))).toEqual({ namespace: 'web', pod: 'shop-1', container: 'sidecar', shell: 'bash' })
    fireEvent.click(screen.getByRole('button', { name: 'New session' }))
    expect(screen.getByRole('button', { name: 'Open the terminal' })).toBeTruthy()
  })
  it('shows why a session could not open', async () => {
    stub({ 'POST /api/v1/k8s/clusters/c1/exec': { status: 403, body: { error: 'pod_access_disabled' } } })
    renderWithProviders(<PodTerminalDialog clusterId="c1" pod={pod()} onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open the terminal' }))
    expect(await screen.findByText('The terminal and the files of the pods are turned off for this platform.')).toBeTruthy()
  })
})

describe('PodFilesDialog', () => {
  const root = { entries: [
    { name: 'etc', type: 'directory', size: 4096, modifiedAt: '2026-11-29T10:00:00Z', mode: 'drwxr-xr-x' },
    { name: 'lib64', type: 'symlink', size: 5, modifiedAt: null, mode: 'lrwxrwxrwx' },
    { name: 'hello.txt', type: 'file', size: 2048, modifiedAt: null, mode: '-rw-r--r--' },
  ], truncated: false }
  const etc = { entries: [{ name: 'hostname', type: 'file', size: 12, modifiedAt: null, mode: '-rw-r--r--' }], truncated: true }

  it('lists the root, opens a directory, goes back by the breadcrumb, downloads a file', async () => {
    const fetchMock = stub({
      'GET /api/v1/k8s/clusters/c1/files?namespace=web&pod=shop-1&container=app&path=%2F': { body: root },
      'GET /api/v1/k8s/clusters/c1/files?namespace=web&pod=shop-1&container=app&path=%2Fetc': { body: etc },
    })
    renderWithProviders(<PodFilesDialog clusterId="c1" pod={pod()} onClose={vi.fn()} />)
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('hello.txt')).toBeTruthy()
    expect(within(dialog).getByText('2 KiB')).toBeTruthy()
    const readOnly = 'Read only: files can be browsed and downloaded (20 MB at most), never changed.'
    expect(within(dialog).queryByText(readOnly)).toBeNull()
    expect(within(dialog).getByLabelText(readOnly)).toBeTruthy()
    const download = within(dialog).getByRole('link', { name: 'Download' })
    expect(download.getAttribute('href')).toBe('/api/v1/k8s/clusters/c1/files/download?namespace=web&pod=shop-1&container=app&path=%2Fhello.txt')
    fireEvent.click(within(dialog).getByText('etc'))
    expect(await within(dialog).findByText('hostname')).toBeTruthy()
    expect(within(dialog).getByText('Only the first 1,000 entries are shown.')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Parent directory' }))
    expect(await within(dialog).findByText('hello.txt')).toBeTruthy()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Filter this directory' }), { target: { value: 'lib' } })
    expect(within(dialog).queryByText('hello.txt')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
  it('opens the first container with sh, the others greyed', async () => {
    const fetchMock = stub({ 'GET /api/v1/k8s/clusters/c1/files': { body: root } })
    renderWithProviders(<PodFilesDialog clusterId="c1" pod={pod()} shells={{ 'web/shop-1/app': 'none', 'web/shop-1/sidecar': 'sh' }} onClose={vi.fn()} />)
    expect(await screen.findByText('hello.txt')).toBeTruthy()
    expect(String(fetchMock.mock.calls[0][0])).toContain('container=sidecar')
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Container' }))
    expect((await screen.findByRole('option', { name: /app/ })).getAttribute('aria-disabled')).toBe('true')
  })
  it('shows a container without a shell', async () => {
    stub({ 'GET /api/v1/k8s/clusters/c1/files': { status: 409, body: { error: 'no_shell' } } })
    renderWithProviders(<PodFilesDialog clusterId="c1" pod={pod()} onClose={vi.fn()} />)
    expect(await screen.findByText(/has no shell/)).toBeTruthy()
  })
})

describe('ResourceTable pod access', () => {
  it('shows terminal and files on a running pod only, when the explorer allows them', () => {
    const onPodAccess = vi.fn()
    const kind = kindByApiKind('pod')!
    renderWithProviders(<ResourceTable kind={kind} items={[pod(), { ...pod({ phase: 'Pending' }), name: 'shop-2', uid: 'u2' }]} onRowClick={vi.fn()} onPodAccess={onPodAccess} />)
    const buttons = screen.getAllByRole('button', { name: 'Terminal' })
    expect(buttons).toHaveLength(1)
    fireEvent.click(buttons[0])
    fireEvent.click(screen.getByRole('button', { name: 'Files' }))
    expect(onPodAccess.mock.calls.map(c => c[0])).toEqual(['terminal', 'files'])
    cleanup()
    renderWithProviders(<ResourceTable kind={kind} items={[pod()]} onRowClick={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull()
  })
  it('greys the terminal and the files of a pod whose containers have no shell', () => {
    const onPodAccess = vi.fn()
    const kind = kindByApiKind('pod')!
    const items = [pod(), { ...pod({ containers: 'app' }), name: 'shop-2', uid: 'u2' }, { ...pod({ containers: 'app' }), name: 'shop-3', uid: 'u3' }]
    const shells = { 'web/shop-1/app': 'none', 'web/shop-1/sidecar': 'none', 'web/shop-2/app': 'bash' } as const
    const onRowClick = vi.fn()
    renderWithProviders(<ResourceTable kind={kind} items={items} onRowClick={onRowClick} onPodAccess={onPodAccess} podShells={shells} />)
    const state = (name: string) => screen.getAllByRole('button', { name }).map(b => (b as HTMLButtonElement).disabled)
    expect(state('Terminal')).toEqual([true, false, false])
    expect(state('Files')).toEqual([true, true, false])
    fireEvent.click(screen.getAllByRole('button', { name: 'Files' })[0].parentElement!)
    expect(onPodAccess).not.toHaveBeenCalled()
    expect(onRowClick).not.toHaveBeenCalled()
  })
})
