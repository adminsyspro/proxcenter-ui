/** roadmap#285: what the rules of a pool ask for, and when (poolRules.ts). */
import { describe, expect, it } from 'vitest'

import { AT_ONCE_MS, CLOSING_LIMIT_MS, filesHaveClipboard, isClosing, NEW_POOL_REDIRECTIONS, readServerRules, restricts, toEnforce, watermarkOf, ruleStep, windowsDelays, writtenSettings } from './poolRules'

const MIN = 60_000
const LEFT = new Date(1_800_000_000_000)
const at = (ms: number) => new Date(LEFT.getTime() + ms)
const pool = { signOutMinutes: 15 as number | null, powerPolicy: 'none' }
const desktop = { state: 'assigned', lastSessionEndAt: LEFT as Date | null, signedOutAt: null as Date | null, shutDownAt: null as Date | null }
const OFF = { ...pool, powerPolicy: 'off_after_sign_out' }

describe('ruleStep', () => {
  it.each([
    ['nothing before the delay', pool, desktop, 15 * MIN - 1, null],
    ['the sign-out at the delay', pool, desktop, 15 * MIN, 'sign_out'],
    ['nothing while it is in use', pool, { ...desktop, state: 'in_use' }, 60 * MIN, null],
    ['nothing without any rule', { ...pool, signOutMinutes: null }, desktop, 1_000 * MIN, null],
    ['nothing for a desktop nobody ever left', OFF, { ...desktop, lastSessionEndAt: null }, 1_000 * MIN, null],
    ['nothing once signed out', pool, { ...desktop, signedOutAt: at(1) }, 60 * MIN, null],
    ['the shutdown once signed out', OFF, { ...desktop, signedOutAt: at(1) }, 60 * MIN, 'shut_down'],
    ['nothing once shut down', OFF, { ...desktop, signedOutAt: at(1), shutDownAt: at(1) }, 60 * MIN, null],
    ['the sign-out again, when the user came back since the last one', OFF, { ...desktop, signedOutAt: at(-1), shutDownAt: at(-1) }, 15 * MIN, 'sign_out'],
    ['a look before the delay, for a user who signed out', OFF, desktop, AT_ONCE_MS, 'look'],
  ] as const)('is %s', (_what, p, d, after, step) => {
    expect(ruleStep(p, d, at(after).getTime())).toBe(step)
  })
})

describe('isClosing', () => {
  it('ends by itself: a process that is gone keeps nobody out', () => {
    expect(isClosing({ closingAt: null })).toBe(false)
    expect(isClosing({ closingAt: new Date(Date.now() - 1_000) })).toBe(true)
    expect(isClosing({ closingAt: new Date(Date.now() - CLOSING_LIMIT_MS - 1_000) })).toBe(false)
  })
})

describe('the delay given to a server of applications', () => {
  it('is 0 at once, and no value at all for never', () => {
    expect([0, null, 1].map(appsSignOutMinutes => windowsDelays({ appsSignOutMinutes }).appsSignOutMs)).toEqual([0, '', MIN])
  })

  it('is kept as it was written, and read back; what is not one is nothing', () => {
    for (const [appsSignOutMinutes, kept] of [[1, '1'], [null, 'never'], [0, '0']] as const) {
      expect(writtenSettings({ licenseServer: null, appsSignOutMinutes }).sessionRules).toBe(kept)
      expect(readServerRules(kept)).toEqual({ appsSignOutMinutes })
    }
    for (const odd of [null, '', '120/1', 'mallory']) expect(readServerRules(odd)).toBeNull()
  })
})

describe('what goes in and out of a session', () => {
  const all = { clipboardToDesktop: true, clipboardFromDesktop: true, filesToDesktop: true, filesFromDesktop: true, printing: true }

  it('is for the portal to hold as soon as one thing is blocked', () => {
    expect([restricts(all), restricts({ ...all, printing: false }), restricts(NEW_POOL_REDIRECTIONS)]).toEqual([false, true, true])
  })

  it('names each kind of rule the portal has to apply', () => {
    expect(toEnforce({ ...all, watermark: [] })).toEqual([])
    expect(toEnforce({ ...all, printing: false, watermark: ['date'] })).toEqual(['redirections', 'watermark'])
  })

  it('writes over a session what the pool asks for, and somebody without a name by what is known', () => {
    const alice = { displayName: 'Alice Martin', email: 'alice@corp.test', subject: 's1' }
    expect(watermarkOf({ watermark: [] }, alice, 'srv-1')).toBeNull()
    expect(watermarkOf({ watermark: ['user', 'address'] }, alice, 'srv-1')).toEqual({ user: 'Alice Martin', machine: null, address: true, date: false })
    const user = (over: object) => watermarkOf({ watermark: ['user'] }, { ...alice, ...over }, 'srv-1')?.user
    expect(user({ displayName: '\u200b\u202e \u0007' })).toBe('alice@corp.test')
    expect([user({ displayName: null }), user({ displayName: '', email: '' }), user({ displayName: 'x'.repeat(300) })?.length]).toEqual(['alice@corp.test', 's1', 256])
  })

  it('has no files where the clipboard does not go', () => {
    expect([all, NEW_POOL_REDIRECTIONS, { ...all, clipboardToDesktop: false }, { ...all, clipboardFromDesktop: false }].map(filesHaveClipboard)).toEqual([true, true, false, false])
  })
})
