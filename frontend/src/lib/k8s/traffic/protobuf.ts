// The protobuf wire format, the little of it Hubble's API needs: read the
// fields of a message (varints, length-delimited bytes, fixed 32/64 skipped
// over) and write a request of a few varint and string fields. Unknown fields
// are skipped, as protobuf requires, so a newer Cilium adding fields still
// decodes. Pure: no I/O.

export const WIRE_VARINT = 0
export const WIRE_FIXED64 = 1
export const WIRE_BYTES = 2
export const WIRE_FIXED32 = 5

export interface Field {
  no: number
  wire: number
  /** The value of a varint (as a number: Hubble's are ports, enums, counts and seconds, well below 2^53). */
  int?: number
  /** The bytes of a length-delimited field: a string, a nested message or a packed list. */
  bytes?: Uint8Array
}

export class ProtobufError extends Error {}

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let value = 0
  let factor = 1
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new ProtobufError('truncated varint')
    const b = buf[pos++]
    value += (b & 0x7f) * factor
    if ((b & 0x80) === 0) return [value, pos]
    factor *= 128
  }
  throw new ProtobufError('varint too long')
}

/** The field at `pos`, and where the next one starts. */
function readField(buf: Uint8Array, start: number): { field: Field | null; next: number } {
  const [key, pos] = readVarint(buf, start)
  const no = Math.floor(key / 8)
  const wire = key % 8
  if (no < 1) throw new ProtobufError('invalid field number')
  if (wire === WIRE_VARINT) {
    const [v, next] = readVarint(buf, pos)
    return { field: { no, wire, int: v }, next }
  }
  if (wire === WIRE_BYTES) {
    const [len, at] = readVarint(buf, pos)
    if (at + len > buf.length) throw new ProtobufError('truncated field')
    return { field: { no, wire, bytes: buf.subarray(at, at + len) }, next: at + len }
  }
  if (wire === WIRE_FIXED64 || wire === WIRE_FIXED32) {
    const next = pos + (wire === WIRE_FIXED64 ? 8 : 4)
    if (next > buf.length) throw new ProtobufError('truncated field')
    return { field: null, next }
  }
  throw new ProtobufError(`unsupported wire type ${wire}`)
}

/** The fields of a message, in order, repeated fields once per occurrence (fixed-size ones skipped). */
export function fields(buf: Uint8Array): Field[] {
  const out: Field[] = []
  let pos = 0
  while (pos < buf.length) {
    const { field, next } = readField(buf, pos)
    if (field) out.push(field)
    pos = next
  }
  return out
}

const decoder = new TextDecoder('utf-8')

/** The fields of a message by number: the last scalar wins, every occurrence kept for repeated ones. */
export class Message {
  private readonly byNo = new Map<number, Field[]>()

  constructor(buf: Uint8Array) {
    for (const f of fields(buf)) {
      const list = this.byNo.get(f.no)
      if (list) list.push(f)
      else this.byNo.set(f.no, [f])
    }
  }

  has(no: number): boolean {
    return this.byNo.has(no)
  }

  int(no: number): number {
    const list = this.byNo.get(no)
    return list?.at(-1)?.int ?? 0
  }

  bool(no: number): boolean {
    return this.int(no) !== 0
  }

  string(no: number): string {
    const b = this.byNo.get(no)?.at(-1)?.bytes
    return b ? decoder.decode(b) : ''
  }

  strings(no: number): string[] {
    return (this.byNo.get(no) ?? []).flatMap(f => (f.bytes ? [decoder.decode(f.bytes)] : []))
  }

  bytes(no: number): Uint8Array | null {
    return this.byNo.get(no)?.at(-1)?.bytes ?? null
  }

  message(no: number): Message | null {
    const b = this.byNo.get(no)?.at(-1)?.bytes
    return b ? new Message(b) : null
  }

  messages(no: number): Message[] {
    return (this.byNo.get(no) ?? []).flatMap(f => (f.bytes ? [new Message(f.bytes)] : []))
  }
}

function varintBytes(v: number): number[] {
  const out: number[] = []
  let n = v
  while (n >= 128) {
    out.push((n % 128) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return out
}

/** Writes a message field by field. */
export class Writer {
  private readonly parts: number[] = []

  varint(no: number, v: number): this {
    if (!Number.isSafeInteger(v) || v < 0) throw new ProtobufError('varint out of range')
    this.parts.push(...varintBytes(no * 8 + WIRE_VARINT), ...varintBytes(v))
    return this
  }

  bytes(no: number, b: Uint8Array): this {
    this.parts.push(...varintBytes(no * 8 + WIRE_BYTES), ...varintBytes(b.length), ...b)
    return this
  }

  string(no: number, s: string): this {
    return this.bytes(no, new TextEncoder().encode(s))
  }

  message(no: number, w: Writer): this {
    return this.bytes(no, w.finish())
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.parts)
  }
}
