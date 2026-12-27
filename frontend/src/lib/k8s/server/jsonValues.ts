/**
 * Counts the values of a JSON text given piece by piece: an object, a list, or
 * one more item of either. That is what makes it heavy once read, far more
 * than its length does.
 */
export function valueCounter(): (chunk: Uint8Array) => number {
  let inString = false
  let escaped = false
  return chunk => {
    let values = 0
    for (const c of chunk) {
      if (inString) {
        if (escaped) escaped = false
        else if (c === 0x5c) escaped = true
        else if (c === 0x22) inString = false
      } else if (c === 0x22) inString = true
      else if (c === 0x2c || c === 0x7b || c === 0x5b) values++
    }
    return values
  }
}

/** An object or a list of its own, and the place one more item takes in it. */
const OBJECT_BYTES = 56
const ITEM_BYTES = 8

/**
 * About what a value read from JSON holds in memory. Stops counting once past
 * `limit`: the answer is then only "more than that".
 */
export function heldBytes(value: unknown, limit: number): number {
  let bytes = 0
  const left: unknown[] = [value]
  while (left.length > 0 && bytes <= limit) {
    const v = left.pop()
    if (typeof v === 'string') bytes += 2 * v.length + ITEM_BYTES
    else if (Array.isArray(v)) {
      bytes += OBJECT_BYTES + ITEM_BYTES * v.length
      if (bytes <= limit) for (const item of v) left.push(item)
    } else if (v !== null && typeof v === 'object') {
      bytes += OBJECT_BYTES
      for (const [name, item] of Object.entries(v)) {
        bytes += 2 * name.length + ITEM_BYTES
        left.push(item)
      }
    } else bytes += ITEM_BYTES
  }
  return bytes
}
