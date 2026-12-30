// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as https from 'node:https'
import type { AddressInfo } from 'node:net'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

const { opened, refuseAfter } = vi.hoisted(() => ({ opened: [] as { name: string; bytes: number; end: string }[], refuseAfter: { bytes: Infinity } }))
vi.mock('@/lib/k8s/server/answerBudget', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/server/answerBudget')>()),
  openAnswer: (name: string) => {
    const seen = { name, bytes: 0, end: '' }
    opened.push(seen)
    return {
      add: (c: Uint8Array) => { seen.bytes += c.length; if (seen.bytes > refuseAfter.bytes) throw new Error('Kubernetes answer refused: too much was read from the clusters at once') },
      read: () => { seen.end ||= 'read' },
      drop: () => { seen.end ||= 'drop' },
    }
  },
}))

import { REGISTRY_MAX_BYTES, registryRequest } from './http'

const dir = mkdtempSync(path.join(tmpdir(), 'registry-http-'))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
const key = readFileSync(path.join(dir, 'k.pem'))
const cert = readFileSync(path.join(dir, 'c.pem'))
rmSync(dir, { recursive: true, force: true })

let answer: (res: import('node:http').ServerResponse) => void
const server = https.createServer({ key, cert }, (_req, res) => answer(res))
const agent = new https.Agent({ ca: cert })
let url = ''

beforeAll(async () => {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/v2/`
})
afterAll(() => { agent.destroy(); server.closeAllConnections(); server.close() })
beforeEach(() => { opened.length = 0; refuseAfter.bytes = Infinity })
afterEach(() => vi.useRealTimers())

const code = async (p: Promise<unknown>) => { try { await p } catch (e) { return (e as { code?: string }).code } return 'read' }

describe('registryRequest', () => {
  it('counts the answer with those of the clusters, under the name of its host', async () => {
    answer = res => { res.writeHead(200); res.write('{"a":'); res.end('1}') }
    expect((await registryRequest(agent, url)).text).toBe('{"a":1}')
    expect(opened).toEqual([{ name: new URL(url).host, bytes: 7, end: 'read' }])
  })

  it('counts it under the name it is given', async () => {
    answer = res => res.end('{}')
    await registryRequest(agent, url, { countedAs: 'k:6443' })
    expect(opened[0].name).toBe('k:6443')
  })

  it('ends an answer the count refuses, and holds nothing of it', async () => {
    refuseAfter.bytes = 100_000
    answer = res => { res.writeHead(200); res.end('['.repeat(1_000_000)) }
    expect(await code(registryRequest(agent, url))).toBe('too_large')
    expect(opened[0].end).toBe('drop')
  })

  it('holds nothing of an answer that is too long or cut short', async () => {
    answer = res => { res.writeHead(200); res.end(Buffer.alloc(REGISTRY_MAX_BYTES + 1, 32)) }
    expect(await code(registryRequest(agent, url))).toBe('too_large')
    answer = res => { res.writeHead(200, { 'content-length': '100' }); res.write('{'); setTimeout(() => res.destroy(), 20) }
    expect(await code(registryRequest(agent, url))).toBe('unreachable')
    expect(opened.map(o => o.end)).toEqual(['drop', 'drop'])
  })

  it('ends an answer that comes without end, however regularly', async () => {
    answer = res => { res.writeHead(200); const t = setInterval(() => res.write(' '), 10); res.on('close', () => clearInterval(t)) }
    expect(await code(registryRequest(agent, url, { deadlineMs: 150 }))).toBe('timeout')
    expect(opened[0].end).toBe('drop')
  })
})
