import { normalizeNetwork } from "./networks"

const FAMILIES = [
  { bits: 32, groups: 4, size: 8, sep: ".", radix: 10 },
  { bits: 128, groups: 8, size: 16, sep: ":", radix: 16 },
] as const
type Family = (typeof FAMILIES)[number]

const NONE = BigInt(0)
const ONE = BigInt(1)

const written = (value: bigint, { groups, size, sep, radix }: Family) =>
  Array.from({ length: groups }, (_, i) => ((value >> BigInt(size * (groups - 1 - i))) & ((ONE << BigInt(size)) - ONE)).toString(radix)).join(sep)

/** The value of a normalised address, `::` included. */
function valueOf(address: string, { groups, size, sep, radix }: Family): bigint {
  const [head, tail] = address.split("::")
  const parts = (text?: string) => (text ? text.split(sep) : [])
  const all = tail === undefined ? parts(head) : [...parts(head), ...Array<string>(groups - parts(head).length - parts(tail).length).fill("0"), ...parts(tail)]
  return all.reduce((sum, part) => (sum << BigInt(size)) | BigInt(Number.parseInt(part, radix)), NONE)
}

/** Every address that is in none of these networks, IPv4 then IPv6, as `first-last`: Windows blocks what it is given, whatever else lets it in. */
export function outside(networks: string[]): string[] {
  return FAMILIES.flatMap(family => {
    const inside = networks.map(normalizeNetwork).flatMap(n => {
      if (n === null) throw new Error("not a network")
      const [address, length] = n.split("/")
      if (address.includes(":") !== (family.bits === 128)) return []
      const first = valueOf(address, family)
      return [{ first, last: first + (ONE << BigInt(family.bits - Number(length))) - ONE }]
    }).sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : 0))
    const ranges: string[] = []
    let next = NONE
    for (const { first, last } of inside) {
      if (first > next) ranges.push(`${written(next, family)}-${written(first - ONE, family)}`)
      if (last >= next) next = last + ONE
    }
    const end = (ONE << BigInt(family.bits)) - ONE
    if (next <= end) ranges.push(`${written(next, family)}-${written(end, family)}`)
    return ranges
  })
}
