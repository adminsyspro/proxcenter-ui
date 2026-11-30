import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeResponse, dropReasonName, FIELD_MASK, getFlowsRequest } from './hubble'
import { Message, Writer } from './protobuf'

/** An address of the test data, written by its bytes. */
const ip = (...bytes: number[]) => bytes.join('.')

/** Answers of Hubble Relay on the lab (Cilium 1.19.3), around namespace pxc-shop: 4-byte length, then the message. */
function answers(): Buffer[] {
  const raw = readFileSync(join(__dirname, '__fixtures__', 'getflows-pxc-shop.bin'))
  const out: Buffer[] = []
  for (let p = 0; p < raw.length;) {
    const n = raw.readUInt32BE(p)
    out.push(raw.subarray(p + 4, p + 4 + n))
    p += 4 + n
  }
  return out
}

describe('Hubble GetFlows', () => {
  it('asks for the latest flows with a field mask, around one namespace when given', () => {
    const all = new Message(getFlowsRequest(5000))
    expect(all.int(1)).toBe(5000)
    expect(all.messages(6)).toHaveLength(0)
    expect(all.message(10)?.strings(1)).toEqual(FIELD_MASK)
    const ns = new Message(getFlowsRequest(100, 'pxc-shop'))
    const [from, to] = ns.messages(6)
    expect(from.strings(2)).toEqual(['pxc-shop/'])
    expect(to.strings(4)).toEqual(['pxc-shop/'])
  })

  it('decodes the relay answers: flows, node status messages left aside', () => {
    const decoded = answers().map(decodeResponse)
    expect(decoded).toHaveLength(23)
    expect(decoded.filter(d => d.flow === null)).toHaveLength(1)
    const drop = decoded.find(d => d.flow?.verdict === 'dropped')?.flow
    expect(drop).toMatchObject({
      verdict: 'dropped',
      dropReason: 'Policy denied',
      protocol: 'TCP',
      port: 6379,
      source: { namespace: 'pxc-intruder', workload: { name: 'scanner', kind: 'Deployment' } },
      destination: { namespace: 'pxc-shop', workload: { name: 'cart', kind: 'Deployment' } },
      node: 'kubernetes/hub-cilium-worker-1',
    })
    expect(drop?.isReply).toBeUndefined()
    expect(drop?.time).toBe(1796019370533)
    const world = decoded.find(d => d.flow?.destination.reserved === 'world')?.flow
    expect(world).toMatchObject({ verdict: 'forwarded', port: 80, isReply: false, destination: { ip: ip(1, 1, 1, 1), pod: '' } })
    const reply = decoded.find(d => d.flow?.isReply === true)?.flow
    expect(reply?.source.reserved).toBe('world')
  })

  it('reads HTTP, denying policies and lost events', () => {
    const endpoint = new Writer().string(3, 'shop').string(5, 'web-1').message(6, new Writer().string(1, 'web').string(2, 'Deployment'))
    const policy = new Writer().string(1, 'deny-all').string(2, 'shop')
    const flow = new Writer()
      .message(1, new Writer().varint(1, 1_700_000_000).varint(2, 250_000_000))
      .varint(2, 2)
      .varint(25, 133)
      .message(5, new Writer().string(1, ip(10, 0, 0, 1)).string(2, ip(10, 0, 0, 2)))
      .message(6, new Writer().message(2, new Writer().varint(1, 40000).varint(2, 53)))
      .message(8, endpoint)
      .message(9, new Writer().varint(4, 0).string(4, 'reserved:host'))
      .message(15, new Writer().varint(2, 1_234_567).message(101, new Writer().varint(1, 503).string(2, 'GET')))
      .message(21005, policy)
      .message(26, new Writer().varint(1, 0))
    const d = decodeResponse(new Writer().message(1, flow).finish()).flow
    expect(d).toMatchObject({
      time: 1_700_000_000_250,
      verdict: 'dropped',
      dropReason: 'Policy denied',
      protocol: 'UDP',
      port: 53,
      isReply: false,
      deniedBy: ['shop/deny-all'],
      http: { code: 503, method: 'GET', latencyMs: 1.23 },
      source: { workload: { name: 'web', kind: 'Deployment' }, ip: ip(10, 0, 0, 1) },
      destination: { reserved: 'host', ip: ip(10, 0, 0, 2) },
    })
    const icmp = decodeResponse(new Writer().message(1, new Writer().varint(2, 1).message(6, new Writer().message(3, new Writer().varint(1, 8)))).finish()).flow
    expect(icmp).toMatchObject({ protocol: 'ICMPv4', verdict: 'forwarded' })
    expect(icmp?.port).toBeUndefined()
    expect(decodeResponse(new Writer().message(3, new Writer().varint(1, 1).varint(2, 42)).finish())).toEqual({ flow: null, lost: 42 })
  })

  it('names drop reasons the way Cilium does, readable', () => {
    expect(dropReasonName(133)).toBe('Policy denied')
    expect(dropReasonName(0)).toBe('Drop reason unknown')
    expect(dropReasonName(9999)).toBe('Drop reason 9999')
  })
})
