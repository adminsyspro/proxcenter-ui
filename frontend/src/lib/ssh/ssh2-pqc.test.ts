// The installed ssh2 carries mlkem768x25519-sha256 (scripts/ssh2-pqc/apply.mts,
// run after every `npm ci`). A failure here means that step was skipped: every
// SSH connection to a Proxmox node would quietly fall back to curve25519-sha256.

import type { AddressInfo } from 'node:net'

import { Client, Server } from 'ssh2'
import type { Algorithms } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ed25519HostKey } from './hostKey.test-helpers'

const { DEFAULT_KEX } = require('ssh2/lib/protocol/constants.js') as { DEFAULT_KEX: string[] }

const HYBRID = 'mlkem768x25519-sha256'
// @types/ssh2 predates the hybrid: its KexAlgorithm union does not list it.
const ONLY_HYBRID = { kex: [HYBRID] } as unknown as Algorithms

// Real handshakes: slower than the 5 s default on shared CI runners.
vi.setConfig({ testTimeout: 30_000 })

let server: Server | null = null

afterEach(async () => {
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()))
  server = null
})

/** A server that accepts any password and answers `echo` with its argument. */
async function startServer(algorithms?: Algorithms): Promise<number> {
  server = new Server({ hostKeys: [ed25519HostKey()], algorithms }, client => {
    client.on('authentication', ctx => (ctx.method === 'password' ? ctx.accept() : ctx.reject(['password'])))
    client.on('ready', () => client.on('session', accept => {
      accept().on('exec', (acceptExec, _reject, info) => {
        const stream = acceptExec()
        stream.write(info.command.replace(/^echo /, ''))
        stream.exit(0)
        stream.end()
      })
    }))
    client.on('error', () => {})
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return (server!.address() as AddressInfo).port
}

/** Connect, run `echo <word>`, and say which key exchange the session used. */
function run(port: number, algorithms?: Algorithms): Promise<{ kex: string; output: string }> {
  return new Promise((resolve, reject) => {
    const conn = new Client()
    let kex = ''
    conn.on('handshake', negotiated => { kex = negotiated.kex })
    conn.on('ready', () => conn.exec('echo quantum', (err, stream) => {
      if (err) return reject(err)
      let output = ''
      stream.on('data', (d: Buffer) => { output += d.toString() })
      stream.on('close', () => { conn.end(); resolve({ kex, output }) })
    }))
    conn.on('error', reject)
    conn.connect({ host: '127.0.0.1', port, username: 'root', password: 'x', algorithms })
  })
}

describe('ssh2 with the ML-KEM hybrid key exchange', () => {
  it('offers the hybrid first, as OpenSSH 10 does', () => {
    expect(DEFAULT_KEX[0]).toBe(HYBRID)
  })

  it('runs a command over a session keyed by the hybrid', async () => {
    const port = await startServer()
    await expect(run(port)).resolves.toEqual({ kex: HYBRID, output: 'quantum' })
  })

  it('still works when both ends allow nothing but the hybrid', async () => {
    const port = await startServer(ONLY_HYBRID)
    await expect(run(port, ONLY_HYBRID)).resolves.toEqual({ kex: HYBRID, output: 'quantum' })
  })

  it('falls back to curve25519 against a server without it (PVE 8, ESXi)', async () => {
    const port = await startServer({ kex: ['curve25519-sha256'] })
    await expect(run(port)).resolves.toEqual({ kex: 'curve25519-sha256', output: 'quantum' })
  })
})
