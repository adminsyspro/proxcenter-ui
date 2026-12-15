import { beforeEach, describe, expect, it, vi } from 'vitest'

// The long-running ssh2 path of the migrations goes through the same barrier
// as every other path (roadmap#107): a command without an operation never
// reaches a connection.
const h = vi.hoisted(() => ({ audit: vi.fn(async (_e: any) => 'id') }))
vi.mock('@/lib/audit', () => ({ audit: h.audit }))
vi.mock('@/lib/ssh/host-key-store', () => ({ hostKeyAlgorithms: async () => [], makeHostVerifier: () => () => {} }))

import { executeSSHWithTimeout } from './ssh-long-exec'

const db = (sshEnabled: boolean) => ({ connection: { findUnique: vi.fn(async () => ({ sshEnabled, sshPort: 22, sshUser: 'root', sshAuthMethod: 'password', sshKeyEnc: null, sshPassEnc: null, sshUseSudo: false })) } })

beforeEach(() => { h.audit.mockClear() })

describe('executeSSHWithTimeout and the SSH command barrier', () => {
  it('refuses a command without an operation before reading the connection, and records it', async () => {
    const d = db(true)
    const r = await executeSSHWithTimeout(d, 'c1', '10.0.0.9', 'id', 30_000, undefined as never)
    expect(r).toMatchObject({ success: false, code: 'SSH_COMMAND_REFUSED' })
    expect(d.connection.findUnique).not.toHaveBeenCalled()
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ssh_command_refused' }))
  })

  it('lets a migration command through to the connection', async () => {
    const d = db(false)
    expect(await executeSSHWithTimeout(d, 'c1', '10.0.0.9', 'qemu-img convert a b', 30_000, 'migration.vmware'))
      .toEqual({ success: false, error: 'SSH not enabled for this connection' })
    expect(d.connection.findUnique).toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })
})
