import { describe, expect, it } from 'vitest'
import { Message, ProtobufError, Writer, fields } from './protobuf'

describe('protobuf wire format', () => {
  it('reads back what the writer wrote, nested messages and repeated fields included', () => {
    const inner = new Writer().string(1, 'cart').string(2, 'Deployment')
    const buf = new Writer().varint(1, 300).varint(2, 2 ** 40).string(3, 'pxc-shop').message(6, inner).message(6, new Writer().string(1, 'b')).finish()
    const m = new Message(buf)
    expect(m.int(1)).toBe(300)
    expect(m.int(2)).toBe(2 ** 40)
    expect(m.string(3)).toBe('pxc-shop')
    expect(m.messages(6).map(w => w.string(1))).toEqual(['cart', 'b'])
    expect(m.message(6)?.string(1)).toBe('b')
    expect(m.strings(3)).toEqual(['pxc-shop'])
    expect(m.has(4)).toBe(false)
    expect(m.int(4)).toBe(0)
    expect(m.string(4)).toBe('')
    expect(m.message(4)).toBeNull()
    expect(m.bytes(4)).toBeNull()
    expect(m.bool(1)).toBe(true)
  })

  it('skips fixed 32 and 64 bit fields', () => {
    // field 1 fixed64, field 2 fixed32, field 3 varint 7
    const buf = Uint8Array.from([0x09, 1, 2, 3, 4, 5, 6, 7, 8, 0x15, 1, 2, 3, 4, 0x18, 7])
    expect(fields(buf).map(f => f.no)).toEqual([3])
    expect(new Message(buf).int(3)).toBe(7)
  })

  it('refuses truncated or malformed input', () => {
    expect(() => fields(Uint8Array.from([0x08]))).toThrow(ProtobufError)
    expect(() => fields(Uint8Array.from([0x0a, 5, 1]))).toThrow(ProtobufError)
    expect(() => fields(Uint8Array.from([0x09, 1, 2]))).toThrow(ProtobufError)
    expect(() => fields(Uint8Array.from([0x0b]))).toThrow(/wire type 3/)
    expect(() => fields(Uint8Array.from([0x00, 1]))).toThrow(/field number/)
    expect(() => fields(Uint8Array.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]))).toThrow(/too long/)
  })

  it('writes only non-negative safe integers', () => {
    expect(() => new Writer().varint(1, -1)).toThrow(ProtobufError)
    expect(() => new Writer().varint(1, 1.5)).toThrow(ProtobufError)
  })
})
