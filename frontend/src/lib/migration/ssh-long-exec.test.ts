import { beforeEach, describe, expect, it, vi } from 'vitest'

// The long-running ssh2 path of the migrations goes through the same barrier
// as every other path (roadmap#107): a command without an operation never
// reaches a connection.
const h = vi.hoisted(() => ({ audit: vi.fn(async (_e: any) => 'id') }))
vi.mock('@/lib/audit', () => ({ audit: h.audit }))
vi.mock('@/lib/ssh/host-key-store', () => ({ hostKeyAlgorithms: async () => [], makeHostVerifier: () => () => {} }))

const ssh = vi.hoisted(() => ({ close: [0] as unknown[] }))
vi.mock('ssh2', async () => {
  const { EventEmitter } = await import('node:events')
  class Client extends EventEmitter {
    connect() { queueMicrotask(() => this.emit('ready')) }
    end() {}
    exec(_cmd: string, cb: (e: undefined, s: unknown) => void) {
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter() })
      cb(undefined, stream)
      stream.emit('data', Buffer.from('half done'))
      stream.emit('close', ...ssh.close)
    }
  }
  return { Client }
})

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

describe('executeSSHWithTimeout exit status', () => {
  const run = () => executeSSHWithTimeout(db(true), 'c1', '10.0.0.9', 'qemu-img convert a b', 30_000, 'migration.vmware')

  it('succeeds on exit code 0 only', async () => {
    ssh.close = [0]
    expect(await run()).toEqual({ success: true, output: 'half done' })
    ssh.close = [1]
    expect(await run()).toMatchObject({ success: false, error: 'Exit code 1' })
  })

  // A disk copy killed by a node shutting down used to count as finished.
  it('fails when a signal killed the command', async () => {
    ssh.close = [null, 'SIGTERM', false, '']
    expect(await run()).toMatchObject({ success: false, error: 'Killed by signal SIGTERM' })
  })
})
