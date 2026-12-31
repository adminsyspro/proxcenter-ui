/** roadmap#285: what a firewall that only knows ranges has to block (addressRanges.ts). */
import { describe, expect, it } from 'vitest'

import { outside } from './addressRanges'

const ALL6 = '0:0:0:0:0:0:0:0-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'

describe('outside', () => {
  it.each<[string, string[], string[]]>([
    ['one address', ['10.77.0.1/32'], ['0.0.0.0-10.77.0.0', '10.77.0.2-255.255.255.255', ALL6]],
    ['the first and the last', ['0.0.0.0/8', '255.0.0.0/8'], ['1.0.0.0-254.255.255.255', ALL6]],
    ['side by side, in any order', ['10.0.1.0/24', '10.0.0.0/24'], ['0.0.0.0-9.255.255.255', '10.0.2.0-255.255.255.255', ALL6]],
    ['one within another', ['10.0.0.0/8', '10.1.0.0/16'], ['0.0.0.0-9.255.255.255', '11.0.0.0-255.255.255.255', ALL6]],
    ['the bits of a host', ['10.0.0.7/24'], ['0.0.0.0-9.255.255.255', '10.0.1.0-255.255.255.255', ALL6]],
    ['IPv6', ['fd00::5/128'], ['0.0.0.0-255.255.255.255', '0:0:0:0:0:0:0:0-fd00:0:0:0:0:0:0:4', 'fd00:0:0:0:0:0:0:6-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff']],
    ['nobody', [], ['0.0.0.0-255.255.255.255', ALL6]],
  ])('%s', (_name, networks, ranges) => { expect(outside(networks)).toEqual(ranges) })

  it('refuses what is not a network', () => { expect(() => outside(['nope'])).toThrow('not a network') })
})
