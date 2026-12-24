/**
 * roadmap#285: the SSH host key of a desktop, read through the QEMU guest
 * agent. PVE is mocked at pveFetch, so the commands and paths are the real ones.
 */
import { createHash, generateKeyPairSync } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ pveFetch: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))

import { fingerprintOf, readHostKey } from './hostKey'

/** One field of the SSH wire format: its length on 4 bytes, then its bytes. */
const field = (b: Buffer | string) => {
  const bytes = Buffer.from(b as any)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

/** A public key line as ssh-keygen writes it, with the fingerprint the portal computes for it. */
function keyLine(type = 'ssh-ed25519') {
  const raw = Buffer.from(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  const blob = Buffer.concat([field(type), field(raw)])
  return {
    line: `${type} ${blob.toString('base64')} root@vdi-1\n`,
    fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`,
  }
}

const target = { conn: { id: 'c1' } as any, node: 'pve1', vmid: 28601 }
const FILES = ['ed25519', 'ecdsa', 'rsa'].map(k => `/etc/ssh/ssh_host_${k}_key.pub`)
const GONE = new Error("PVE 500: Agent error: Guest agent command failed, error was 'failed to open file: No such file or directory'")

/** A guest whose `cloud-init status` answers `status`, holding `files`. */
function guest(status: { out?: string; err?: string; code?: number } | Error, files: Record<string, string | Error> = {}) {
  m.pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
    if (path.endsWith('/agent/exec')) {
      if (status instanceof Error) throw status
      return { pid: 7 }
    }
    if (path.includes('/agent/exec-status')) {
      const s = status as { out?: string; err?: string; code?: number }
      return { exited: 1, exitcode: s.code ?? 0, 'out-data': s.out ?? '', 'err-data': s.err ?? '' }
    }
    const file = new URL(path, 'http://pve').searchParams.get('file') as string
    const content = files[file] ?? GONE
    if (content instanceof Error) throw content
    return { content }
  })
}
const read = () => readHostKey(target, new AbortController().signal)
const filesRead = () => m.pveFetch.mock.calls.map(c => c[1] as string).filter(p => p.includes('/agent/file-read'))

beforeEach(() => { m.pveFetch.mockReset() })

describe('fingerprintOf', () => {
  it('is the SHA-256 of the key, as the portal writes it', () => {
    const k = keyLine()
    expect(fingerprintOf(k.line)).toBe(k.fingerprint)
    expect(k.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
    // The comment is not part of the key.
    expect(fingerprintOf(k.line.replace(' root@vdi-1\n', ''))).toBe(k.fingerprint)
  })

  it('is null on anything that is not a public key line', () => {
    const { line } = keyLine()
    const [, blob] = line.split(' ')
    for (const odd of ['', 'garbage', 'ssh-ed25519', 'ssh-ed25519 ????', `ssh-rsa ${blob}`, `ssh-ed25519 ${blob.slice(0, 12)}`, `ssh-ed25519 ${blob.slice(0, -8)}`, '-----BEGIN OPENSSH PRIVATE KEY-----']) {
      expect(fingerprintOf(odd), odd).toBeNull()
    }
  })
})

describe('readHostKey', () => {
  it('reads the ed25519 key once cloud-init is done', async () => {
    const k = keyLine()
    guest({ out: 'status: done\n' }, { [FILES[0]]: k.line, [FILES[2]]: keyLine('ssh-rsa').line })
    expect(await read()).toEqual({ status: 'ok', fingerprint: k.fingerprint })
    expect(JSON.parse(m.pveFetch.mock.calls[0][2].body)).toEqual({ command: ['cloud-init', 'status'] })
    expect(filesRead()).toEqual([`/nodes/pve1/qemu/28601/agent/file-read?file=${encodeURIComponent(FILES[0])}`])
  })

  it('judges the printed status, not the exit code (2 with a recoverable error)', async () => {
    const k = keyLine()
    for (const out of ['status: done\n', 'status: degraded done\n']) {
      guest({ out, code: 2 }, { [FILES[0]]: k.line })
      expect(await read()).toEqual({ status: 'ok', fingerprint: k.fingerprint })
    }
  })

  it('takes the first key file present: ed25519, then ecdsa, then rsa', async () => {
    const ecdsa = keyLine('ecdsa-sha2-nistp256')
    const rsa = keyLine('ssh-rsa')
    guest({ out: 'status: done' }, { [FILES[1]]: ecdsa.line, [FILES[2]]: rsa.line })
    expect(await read()).toEqual({ status: 'ok', fingerprint: ecdsa.fingerprint })
    guest({ out: 'status: done' }, { [FILES[2]]: rsa.line })
    expect(await read()).toEqual({ status: 'ok', fingerprint: rsa.fingerprint })
  })

  it('fails when no key file is present, or when the first one present holds no key', async () => {
    guest({ out: 'status: done' })
    expect(await read()).toEqual({ status: 'failed', code: 'host_key_missing' })
    expect(filesRead()).toHaveLength(3)
    // The daemon would offer that ed25519 key: pinning another one would lock the user out.
    guest({ out: 'status: done' }, { [FILES[0]]: '', [FILES[2]]: keyLine('ssh-rsa').line })
    expect(await read()).toEqual({ status: 'failed', code: 'host_key_missing' })
  })

  it('waits while cloud-init has not finished', async () => {
    for (const out of ['status: running', 'status: degraded running', 'status: not run', 'status: not started', '....\nstatus: running', '']) {
      guest({ out }, { [FILES[0]]: keyLine().line })
      expect(await read(), out).toEqual({ status: 'pending' })
    }
    expect(filesRead()).toEqual([])
  })

  it('waits while the agent does not answer', async () => {
    for (const msg of ['QEMU guest agent is not running', 'No QEMU guest agent configured', "VM 28601 qga command 'guest-exec' failed - got timeout", 'VM 28601 is not running', 'Agent error: Command guest-exec has been disabled']) {
      guest(new Error(`PVE 500 /nodes/pve1/qemu/28601/agent/exec: ${msg}`))
      expect(await read(), msg).toEqual({ status: 'pending' })
    }
  })

  it('throws when the question never reached the guest: that says nothing of it', async () => {
    for (const msg of ['connect ECONNREFUSED', 'The operation was aborted due to timeout', 'PVE 595 /nodes/pve1/qemu/28601/agent/exec: No route to host', 'PVE 403 /nodes/pve1/qemu/28601/agent/exec: Permission check failed']) {
      guest(new Error(msg))
      await expect(read(), msg).rejects.toThrow(msg)
      guest({ out: 'status: done' }, { [FILES[0]]: new Error(msg), [FILES[2]]: keyLine('ssh-rsa').line })
      await expect(read(), msg).rejects.toThrow(msg)
    }
  })

  it('waits when the agent drops between cloud-init and the key file', async () => {
    guest({ out: 'status: done' }, { [FILES[0]]: new Error('QEMU guest agent is not running'), [FILES[2]]: keyLine('ssh-rsa').line })
    expect(await read()).toEqual({ status: 'pending' })
  })

  it('fails on a cloud-init in error', async () => {
    for (const out of ['status: error', 'status: error - done', 'status: error - running']) {
      guest({ out, code: 1 }, { [FILES[0]]: keyLine().line })
      expect(await read(), out).toEqual({ status: 'failed', code: 'host_key_cloud_init' })
    }
  })

  it('fails without cloud-init: disabled, or no such program', async () => {
    guest({ out: 'status: disabled' })
    expect(await read()).toEqual({ status: 'failed', code: 'host_key_no_cloud_init' })
    guest(new Error(`PVE 500: Agent error: Guest agent command failed, error was 'Failed to execute child process "cloud-init" (No such file or directory)'`))
    expect(await read()).toEqual({ status: 'failed', code: 'host_key_no_cloud_init' })
  })
})
