/**
 * roadmap#285: the names an automatic Windows account may take, and its
 * password, without any Windows.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

const { accountNames, linuxAccountNames, newWindowsPassword } = await import('./windowsAccount')

const names = (email: string, displayName: string | null = null) => accountNames({ email, displayName })
const variants = (base: string) => [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => `${base}-${n}`)]

describe('accountNames', () => {
  it('takes the local part of the address, then the display name, then user, each with its variants', () => {
    expect(names('jean.dupont@corp.test', 'Jean Dupont-Martin')).toEqual([...variants('jean.dupont'), ...variants('Jean.Dupont-Martin').slice(0, 1), ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => `Jean.Dupont-Martin-${n}`), ...variants('user')])
  })

  it('removes accents and what Windows or a profile folder would not take', () => {
    expect(names('héloïse.müller@x')[0]).toBe('heloise.muller')
    expect(names('a"b/c\\d[e]:f;g|h=i,j+k*l?m<n>o@x')[0]).toBe('abcdefghijklmno')
    expect(names('.dots.and-@x')[0]).toBe('dots.and')
  })

  it('never offers a name twice, whatever its case', () => {
    const list = names('Alice@x', 'ALICE').map(n => n.toLowerCase())
    expect(new Set(list).size).toBe(list.length)
    expect(list).toEqual([...variants('alice'), ...variants('user')])
  })

  it('falls back on the display name, then on user, when nothing is left', () => {
    expect(names('소영@x', '김소영')).toEqual(variants('user'))
    expect(names('소영@x', 'Kim 소영')[0]).toBe('Kim')
    expect(names('...@x', '   ')).toEqual(variants('user'))
  })

  it('cuts to 20 characters, variants included, and never ends with a dot', () => {
    const list = names(`${'marie-antoinette.de.la.tour'.padEnd(60, 'x')}@corp.test`)
    expect(list[0]).toBe('marie-antoinette.de')
    expect(list[1]).toBe('marie-antoinette.d-2')
    for (const n of list) expect(n, n).toMatch(/^[A-Za-z0-9]([A-Za-z0-9._-]{0,18}[A-Za-z0-9])?$/)
  })

  it.each([
    'Administrateur', 'ADMINISTRATOR', 'guest', 'invité', 'DefaultAccount', 'WDAGUtilityAccount', 'system', 'Système', 'krbtgt', 'none', 'aucun',
    'con', 'NUL', 'com1', 'lpt9', 'con.dupont', 'aux.backup',
  ])('%s is never a candidate, nor a variant of it', name => {
    expect(names(`${name}@x`, name)).toEqual(variants('user'))
  })

  it('takes a name that only starts like a reserved one', () => {
    expect(names('constance@x')[0]).toBe('constance')
    expect(names('guesthouse@x')[0]).toBe('guesthouse')
  })
})

describe('linuxAccountNames', () => {
  const linux = (email: string, displayName: string | null = null) => linuxAccountNames({ email, displayName })

  it('takes the same sources as Windows, in lower case, with dashes', () => {
    expect(linux('Jean.Dupont@corp.test', 'Jean  Dupont-Martin')).toEqual([...variants('jean-dupont'), ...variants('jean-dupont-martin'), ...variants('user')])
    expect(linux('h\u00e9lo\u00efse_m\u00fcller@x')[0]).toBe('heloise-muller')
    expect(linux('a."(b)-.-@x')[0]).toBe('a-b')
  })

  it('falls back when nothing is left: digits only, another alphabet', () => {
    expect(linux('12345@x', 'Kim \uc18c\uc601')).toEqual([...variants('kim'), ...variants('user')])
    expect(linux('\uc18c\uc601@x', '42')).toEqual(variants('user'))
    expect(linux('1.alice@x')[0]).toBe('alice')
  })

  it.each(['root', 'sudo', 'wheel', 'Admin', 'adm', 'docker', 'lxd', 'libvirt'])('never offers %s, whose group would give the administration', name => {
    expect(linux(`${name}@x`, name)).toEqual(variants('user'))
  })

  it('gives each name once, that Linux and the portal take, variants included', () => {
    const list = linux(`${'marie-antoinette.de.la.tour'.padEnd(60, 'x')}@corp.test`, 'MARIE ANTOINETTE DE LA TOUR')
    expect(list.slice(0, 2)).toEqual(['marie-antoinette-de', 'marie-antoinette-d-2'])
    expect(new Set(list).size).toBe(list.length)
    for (const n of list) expect(n, n).toMatch(/^[a-z][a-z0-9-]{0,18}[a-z0-9]$/)
  })
})

describe('newWindowsPassword', () => {
  it('over many draws: 32 plain characters, always of the four kinds Windows wants, each anywhere', () => {
    const seen = new Set<string>()
    const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[-_.]/]
    const places = kinds.map(() => new Set<number>())
    const used = new Set<string>()
    for (let i = 0; i < 5_000; i++) {
      const p = newWindowsPassword([], '')
      // Nothing PowerShell, JSON or a dead key could turn into something else.
      expect(p).toMatch(/^[A-Za-z0-9._-]{32}$/)
      kinds.forEach((kind, k) => {
        expect(p).toMatch(kind)
        for (let c = 0; c < 32; c++) if (kind.test(p[c])) places[k].add(c)
      })
      for (const c of p) used.add(c)
      seen.add(p)
    }
    expect(seen.size).toBe(5_000)
    expect(used.size).toBe(65)
    expect(places.map(s => s.size)).toEqual([32, 32, 32, 32])
  })

  it('draws every character as often as the others, near enough', () => {
    const count = new Map<string, number>()
    for (let i = 0; i < 5_000; i++) for (const c of newWindowsPassword([], '')) count.set(c, (count.get(c) ?? 0) + 1)
    const even = (5_000 * 32) / 65
    // The symbols and digits come a little more often: a draw without any is drawn again.
    for (const [c, n] of count) expect(n / even, c).toSatisfy((r: number) => r > 0.8 && r < 1.45)
  })

  it('never holds the account name, nor a part of the full name, whatever their case', () => {
    // Every three-letter word made of these letters: a plain draw would soon hit one.
    const letters = 'abcdefgh'.split('')
    const words = letters.flatMap(a => letters.flatMap(b => letters.map(c => a + b + c)))
    for (let i = 0; i < 200; i++) {
      const p = newWindowsPassword(['Al'], [words.slice(0, 256).join(' '), words.slice(256).join('-')].join(',')).toLowerCase()
      expect(p).not.toContain('al')
      expect(words.filter(w => p.includes(w))).toEqual([])
    }
  })
})
