import { describe, expect, it, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'

const getConnectionByIdMock = vi.fn()
const pveFetchMock = vi.fn()
const locateVmInClusterMock = vi.fn()
const checkPermissionMock = vi.fn()
const executeSSHMock = vi.fn()
const getNodeIpMock = vi.fn()

// The vDC guest guard (lib/vdc/guestGuard.ts) has its own tests: pass-through
// here, as for a provider session.
vi.mock('@/lib/vdc/guestGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vdc/guestGuard')>()),
  guardSessionGuest: async () => null,
}))
vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: (...args: unknown[]) => getConnectionByIdMock(...args),
}))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: (...args: unknown[]) => pveFetchMock(...args),
}))

vi.mock('@/lib/proxmox/locateVm', () => ({
  locateVmInCluster: (...args: unknown[]) => locateVmInClusterMock(...args),
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: (...args: unknown[]) => checkPermissionMock(...args),
  buildVmResourceId: (id: string, node: string, type: string, vmid: string) =>
    `${id}/${node}/${type}/${vmid}`,
  PERMISSIONS: { VM_CONSOLE: 'vm.console' },
}))

vi.mock('@/lib/ssh/exec', () => ({
  executeSSH: (...args: unknown[]) => executeSSHMock(...args),
}))

vi.mock('@/lib/ssh/node-ip', () => ({
  getNodeIp: (...args: unknown[]) => getNodeIpMock(...args),
}))

import { GET, pruneScreenshotCaches } from './route'

// A minimal valid P6 PPM (2x1: red, green) as the node would return it over
// SSH: base64-encoded. The route re-encodes this to JPEG.
const PPM_B64 = Buffer.concat([
  Buffer.from('P6\n2 1\n255\n', 'ascii'),
  Buffer.from([255, 0, 0, 0, 255, 0]),
]).toString('base64')

// Each test uses a unique id/vmid so the module-level screenshot and
// framebuffer caches (keyed by `id:node:vmid`) never bleed across cases.
let seq = 0
function makeCtx(over: Partial<{ id: string; type: string; node: string; vmid: string }> = {}) {
  seq += 1
  const params = {
    id: over.id ?? `conn-${seq}`,
    type: over.type ?? 'qemu',
    node: over.node ?? 'pve1',
    vmid: over.vmid ?? `${100 + seq}`,
  }
  return { params: Promise.resolve(params) }
}

beforeEach(() => {
  getConnectionByIdMock.mockReset()
  pveFetchMock.mockReset()
  locateVmInClusterMock.mockReset()
  checkPermissionMock.mockReset()
  executeSSHMock.mockReset()
  getNodeIpMock.mockReset()

  checkPermissionMock.mockResolvedValue(null) // allow by default
  getConnectionByIdMock.mockResolvedValue({ id: 'c', baseUrl: 'https://pve:8006', apiToken: 't' })
  getNodeIpMock.mockResolvedValue('10.0.0.1')
})

describe('GET .../screenshot — display detection', () => {
  it('returns reason=no_display for a serial-only VM and never runs SSH', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'serial0' })

    const res = await GET(new Request('http://localhost'), makeCtx())
    const body = await res.json()

    expect(body).toEqual({ data: null, reason: 'no_display' })
    expect(executeSSHMock).not.toHaveBeenCalled()
  })

  it('treats vga: none (e.g. GPU passthrough) as no_display', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'none' })

    const res = await GET(new Request('http://localhost'), makeCtx())
    const body = await res.json()

    expect(body.reason).toBe('no_display')
    expect(executeSSHMock).not.toHaveBeenCalled()
  })

  it('captures a screenshot for a graphical VM (vga: std) and returns image/jpeg', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'std' })
    executeSSHMock.mockResolvedValueOnce({ success: true, output: `${PPM_B64}\n` })

    const res = await GET(new Request('http://localhost'), makeCtx())

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('image/jpeg')
    const bytes = new Uint8Array(await res.arrayBuffer())
    // JPEG Start-Of-Image marker.
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8])
    expect(executeSSHMock).toHaveBeenCalledTimes(1)
    // The screendump only reads, so a cluster outside the license keeps its pictures (roadmap#58).
    expect(executeSSHMock.mock.calls[0][4]).toEqual({ op: 'guest.screenshot', readOnly: true })
  })

  it('treats an absent vga (default std) as graphical and proceeds to SSH', async () => {
    pveFetchMock.mockResolvedValueOnce({})
    executeSSHMock.mockResolvedValueOnce({ success: true, output: PPM_B64 })

    const res = await GET(new Request('http://localhost'), makeCtx())

    expect(res.headers.get('content-type')).toContain('image/jpeg')
    expect(executeSSHMock).toHaveBeenCalledTimes(1)
  })

  it('retries on the relocated node and reports it via X-Screenshot-Moved-To', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'std' })
    // First node has no such VM (migrated away); locate finds it on pve2.
    executeSSHMock.mockResolvedValueOnce({ success: false, error: 'no such vm' })
    locateVmInClusterMock.mockResolvedValueOnce({ node: 'pve2' })
    executeSSHMock.mockResolvedValueOnce({ success: true, output: PPM_B64 })

    const res = await GET(new Request('http://localhost'), makeCtx({ node: 'pve1' }))

    expect(res.headers.get('content-type')).toContain('image/jpeg')
    expect(res.headers.get('x-screenshot-moved-to')).toBe('pve2')
    expect(executeSSHMock).toHaveBeenCalledTimes(2)
  })

  it('returns reason=decode_failed when the capture is not a valid PPM', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'std' })
    // 'QkFTRTY0' decodes to "BASE64" — not a P6 PPM, so JPEG encoding fails.
    executeSSHMock.mockResolvedValueOnce({ success: true, output: 'QkFTRTY0\n' })

    const res = await GET(new Request('http://localhost'), makeCtx())
    const body = await res.json()

    expect(res.headers.get('content-type')).toContain('application/json')
    expect(body.reason).toBe('decode_failed')
  })

  it('serves the cached frame as image/jpeg on the second poll without re-running SSH', async () => {
    const ctxArgs = { id: 'screenshot-cache', node: 'pve1', vmid: '999' }
    pveFetchMock.mockResolvedValue({ vga: 'std' })
    executeSSHMock.mockResolvedValueOnce({ success: true, output: PPM_B64 })

    const first = await GET(new Request('http://localhost'), makeCtx(ctxArgs))
    const second = await GET(new Request('http://localhost'), makeCtx(ctxArgs))

    expect(first.headers.get('content-type')).toContain('image/jpeg')
    expect(second.headers.get('content-type')).toContain('image/jpeg')
    expect(second.headers.get('x-screenshot-cache')).toBe('hit')
    // Second poll hit the cache, so SSH ran exactly once.
    expect(executeSSHMock).toHaveBeenCalledTimes(1)
  })

  it('caches the no_display verdict: a second poll does not re-probe the config', async () => {
    const ctxArgs = { id: 'cached-conn', node: 'pve1', vmid: '777' }
    pveFetchMock.mockResolvedValueOnce({ vga: 'serial0' })

    const first = await (await GET(new Request('http://localhost'), makeCtx(ctxArgs))).json()
    const second = await (await GET(new Request('http://localhost'), makeCtx(ctxArgs))).json()

    expect(first.reason).toBe('no_display')
    expect(second.reason).toBe('no_display')
    // Config probed once; the second call is served from hasFramebufferCache.
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls through to the screendump path when the config probe fails', async () => {
    pveFetchMock.mockRejectedValueOnce(new Error('node down'))
    executeSSHMock.mockResolvedValueOnce({ success: true, output: PPM_B64 })

    const res = await GET(new Request('http://localhost'), makeCtx())

    expect(res.headers.get('content-type')).toContain('image/jpeg')
    expect(executeSSHMock).toHaveBeenCalledTimes(1)
  })

  it('short-circuits LXC guests before any display probe', async () => {
    const res = await GET(new Request('http://localhost'), makeCtx({ type: 'lxc' }))
    const body = await res.json()

    expect(body).toEqual({ data: null, reason: 'lxc' })
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('pruneScreenshotCaches evicts stale entries so the VM is re-probed', async () => {
    const ctxArgs = { id: 'prune-conn', node: 'pve1', vmid: '888' }
    pveFetchMock.mockResolvedValue({ vga: 'serial0' })

    // First poll populates the framebuffer cache.
    await GET(new Request('http://localhost'), makeCtx(ctxArgs))
    expect(pveFetchMock).toHaveBeenCalledTimes(1)

    // Far-future "now" makes every entry older than 2x its TTL → evicted.
    pruneScreenshotCaches(Date.now() + 10 * 60_000)

    // Cache miss now, so the config is probed again rather than served stale.
    await GET(new Request('http://localhost'), makeCtx(ctxArgs))
    expect(pveFetchMock).toHaveBeenCalledTimes(2)
  })
})

// The [vmid] segment is interpolated into `qm monitor ${vmid}` / the tmp file
// path in the SSH command, so a non-numeric vmid must be rejected up front —
// before the config probe or any SSH runs.
describe('GET .../screenshot — vmid validation (command injection)', () => {
  const MALICIOUS = ['1; touch /tmp/pwn', '$(id)', '`whoami`', '1 && reboot', '100abc', '../../etc']

  for (const vmid of MALICIOUS) {
    it(`rejects ${JSON.stringify(vmid)} with 400 and never probes or runs SSH`, async () => {
      const res = await GET(new Request('http://localhost'), makeCtx({ vmid }))
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body).toEqual({ data: null, reason: 'invalid_vmid' })
      expect(pveFetchMock).not.toHaveBeenCalled()
      expect(executeSSHMock).not.toHaveBeenCalled()
    })
  }
})

describe('GET .../screenshot: failures keep the SSH detail server-side (roadmap#99)', () => {
  it('answers reason=ssh_failed without the raw SSH error', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'std' })
    executeSSHMock.mockResolvedValue({ success: false, error: 'connect ECONNREFUSED 10.42.0.250:22' })
    locateVmInClusterMock.mockResolvedValue(null)

    const body = await (await GET(new Request('http://localhost'), makeCtx())).json()

    expect(body).toMatchObject({ data: null, reason: 'ssh_failed' })
    expect(body).not.toHaveProperty('error')
  })

  it('answers reason=error without the exception message', async () => {
    pveFetchMock.mockRejectedValueOnce(new Error('fetch failed https://10.42.0.101:8006'))

    const body = await (await GET(new Request('http://localhost'), makeCtx())).json()

    expect(body).toEqual({ data: null, reason: 'error' })
  })
})

// roadmap#223: vm.console on the URL node does not cover the VM's real node.
describe('GET .../screenshot — permission on the node the VM really runs on', () => {
  const denied = () => NextResponse.json({ error: 'Permission denied: vm.console' }, { status: 403 })

  it('re-checks vm.console on the located node before the retry', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'std' })
    executeSSHMock.mockResolvedValueOnce({ success: false, error: 'no such vm' })
    locateVmInClusterMock.mockResolvedValueOnce({ node: 'pve3' })
    executeSSHMock.mockResolvedValueOnce({ success: true, output: PPM_B64 })

    const res = await GET(new Request('http://localhost'), makeCtx({ id: 'perm-ok', node: 'pve1', vmid: '501' }))

    expect(res.headers.get('content-type')).toContain('image/jpeg')
    expect(checkPermissionMock.mock.calls).toEqual([
      ['vm.console', 'vm', 'perm-ok/pve1/qemu/501'],
      ['vm.console', 'vm', 'perm-ok/pve3/qemu/501'],
    ])
  })

  it('answers like a failed capture, without naming the real node, when that right is missing', async () => {
    pveFetchMock.mockResolvedValueOnce({ vga: 'std' })
    executeSSHMock.mockResolvedValueOnce({ success: false, error: 'no such vm' })
    locateVmInClusterMock.mockResolvedValueOnce({ node: 'pve3' })
    checkPermissionMock.mockResolvedValueOnce(null).mockResolvedValueOnce(denied())

    const res = await GET(new Request('http://localhost'), makeCtx({ id: 'perm-no', node: 'pve1', vmid: '502' }))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: null, reason: 'ssh_failed', movedTo: null })
    expect(res.headers.get('x-screenshot-moved-to')).toBeNull()
    expect(executeSSHMock).toHaveBeenCalledTimes(1)
  })

  it('does not serve a frame cached through a stale URL to a caller without the right on the real node', async () => {
    const ctxArgs = { id: 'perm-cache', node: 'pve1', vmid: '503' }
    pveFetchMock.mockResolvedValue({ vga: 'std' })
    executeSSHMock.mockResolvedValueOnce({ success: false, error: 'no such vm' })
    locateVmInClusterMock.mockResolvedValueOnce({ node: 'pve3' })
    executeSSHMock.mockResolvedValueOnce({ success: true, output: PPM_B64 })
    const first = await GET(new Request('http://localhost'), makeCtx(ctxArgs))
    expect(first.headers.get('content-type')).toContain('image/jpeg')

    checkPermissionMock.mockReset()
    checkPermissionMock.mockImplementation(async (_p: string, _t: string, id: string) => (id.includes('/pve3/') ? denied() : null))
    const second = await GET(new Request('http://localhost'), makeCtx(ctxArgs))

    expect(second.headers.get('content-type')).toContain('application/json')
    expect(await second.json()).toEqual({ data: null, reason: 'ssh_failed', movedTo: null })
    expect(executeSSHMock).toHaveBeenCalledTimes(2)
  })

  it('still serves that cached frame to a caller holding the right on the real node', async () => {
    const ctxArgs = { id: 'perm-cache-ok', node: 'pve1', vmid: '504' }
    pveFetchMock.mockResolvedValue({ vga: 'std' })
    executeSSHMock.mockResolvedValueOnce({ success: false, error: 'no such vm' })
    locateVmInClusterMock.mockResolvedValueOnce({ node: 'pve3' })
    executeSSHMock.mockResolvedValueOnce({ success: true, output: PPM_B64 })
    await GET(new Request('http://localhost'), makeCtx(ctxArgs))

    const second = await GET(new Request('http://localhost'), makeCtx(ctxArgs))

    expect(second.headers.get('content-type')).toContain('image/jpeg')
    expect(second.headers.get('x-screenshot-cache')).toBe('hit')
    expect(checkPermissionMock).toHaveBeenLastCalledWith('vm.console', 'vm', 'perm-cache-ok/pve3/qemu/504')
  })
})
