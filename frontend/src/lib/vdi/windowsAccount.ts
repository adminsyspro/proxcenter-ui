/**
 * The Windows account of a desktop opened over RDP (roadmap#285): made when its
 * user connects, never shown to them. The password is drawn here, kept
 * encrypted in the desktop's row and given once per session to the gateway.
 */
import { randomInt } from 'node:crypto'

import { decryptSecret, encryptSecret } from '@/lib/crypto/secret'
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'

import { HELD_STATES } from './assign'
import { _impl } from './desktopAddress'
import { logVdiFailure } from './log'
import { AGENT_SILENT, ensureAccount } from './windowsGuest'

/** What Windows takes for a local account. */
const NAME_MAX = 20
const VARIANTS = [2, 3, 4, 5, 6, 7, 8, 9]

/** Built-in accounts, groups and identities, in the languages met; compared in lower case, without accents. */
const RESERVED = new Set([
  'administrator', 'administrateur', 'administrador', 'administrators', 'administrateurs', 'guest', 'invite', 'gast', 'invitado', 'guests', 'invites',
  'defaultaccount', 'defaultuser0', 'default', 'public', 'wdagutilityaccount', 'krbtgt', 'users', 'utilisateurs',
  'system', 'systeme', 'localsystem', 'localservice', 'networkservice', 'network', 'service', 'interactive', 'everyone', 'none', 'aucun',
])
/** A profile folder cannot have the name of a device, also when something follows a dot. */
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/

function accountName(text: string): string {
  const plain = text.normalize('NFKD').replace(/\s+/g, '.').replace(/[^A-Za-z0-9._-]/g, '')
  return trimmed(trimmed(plain).slice(0, NAME_MAX))
}

const trimmed = (name: string) => name.replace(/^[._-]+/, '').replace(/[._-]+$/, '')

/**
 * The names to try, in order: the address before its @, the display name, then
 * `user`, each followed by its variants. Never the name of a built-in account.
 */
export function accountNames(user: { email: string; displayName: string | null }): string[] {
  const names = new Map<string, string>()
  for (const text of [user.email.split('@')[0], user.displayName ?? '', 'user']) {
    const base = accountName(text)
    const lower = base.toLowerCase()
    if (!base || RESERVED.has(lower) || DEVICE.test(lower)) continue
    // Windows does not tell apart two names that differ by their case.
    for (const name of [base, ...VARIANTS.map(n => `${trimmed(base.slice(0, NAME_MAX - 2))}-${n}`)]) {
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name)
    }
  }
  return [...names.values()]
}

const PASSWORD_LENGTH = 32
/** Nothing PowerShell, JSON or a keyboard layout could turn into something else. */
const PASSWORD_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-'
/** Windows refuses a password without enough of these kinds (0x800708c5). */
const KINDS = [/[A-Z]/, /[a-z]/, /\d/, /[._-]/]

/**
 * A password Windows takes, whatever its complexity rule: all four kinds of
 * characters, and neither an account name nor a word of the full name in it.
 * One that does not suit is drawn again whole, which leaves no bias.
 */
export function newWindowsPassword(names: string[], fullName: string): string {
  const words = fullName.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3)
  const forbidden = [...names.map(n => n.toLowerCase()), ...words]
  for (;;) {
    const password = Array.from({ length: PASSWORD_LENGTH }, () => PASSWORD_CHARS[randomInt(PASSWORD_CHARS.length)]).join('')
    const lower = password.toLowerCase()
    if (KINDS.every(k => k.test(password)) && !forbidden.some(w => lower.includes(w))) return password
  }
}

/** `slow`: Windows had no time to answer, asking again is all there is to do. Else it failed, and the log says why. */
export type AccountResult = { ok: true } | { ok: false; slow: boolean }

const RETRY_PAUSE_MS = 2_000
const FULL_NAME_MAX = 256

/**
 * Makes sure the desktop has the account of its row. The password is stored
 * before Windows is asked and the account's name after: a death in between
 * leaves a password without a name, and the next call then resets the account
 * to that password. With a name stored, nothing is reset, but an account
 * deleted or disabled from inside is made again.
 *
 * Call it in the desktop's agent turn (desktopVm.ts). Two processes at once
 * agree on one password: it is only stored where there is none, then read back.
 */
export async function ensureDesktopAccount(
  desktop: { id: string }, vdiUser: { id: string; email: string; displayName: string | null }, target: AgentTarget, signal: AbortSignal,
): Promise<AccountResult> {
  const failed = (e: unknown): AccountResult => {
    logVdiFailure(`Windows account of desktop ${desktop.id} (VMID ${target.vmid}) failed`, e)
    return { ok: false, slow: false }
  }
  const theirs = { id: desktop.id, assignedVdiUserId: vdiUser.id, state: { in: HELD_STATES } }
  const read = () => prisma.vdiDesktop.findFirst({ where: theirs, select: { windowsAccount: true, windowsPasswordEnc: true } })
  try {
    const names = accountNames(vdiUser)
    const fullName = (vdiUser.displayName || vdiUser.email).replace(/[\x00-\x1f\x7f]/g, '').slice(0, FULL_NAME_MAX)

    let row = await read()
    if (row && !row.windowsPasswordEnc) {
      const windowsPasswordEnc = encryptSecret(newWindowsPassword(names, fullName))
      await prisma.vdiDesktop.updateMany({ where: { ...theirs, windowsPasswordEnc: null }, data: { windowsPasswordEnc, windowsAccount: null } })
      row = await read()
    }
    if (!row?.windowsPasswordEnc) return failed('the desktop is no longer assigned to this user')

    const input = {
      marker: `ProxCenter VDI ${desktop.id}`, names, fullName,
      password: decryptSecret(row.windowsPasswordEnc), resetPassword: row.windowsAccount === null,
    }
    for (;;) {
      const r = await ensureAccount(target, input, signal)
      if (r.ok) {
        if (r.name === row.windowsAccount) return { ok: true }
        const { count } = await prisma.vdiDesktop.updateMany({ where: theirs, data: { windowsAccount: r.name } })
        return count === 1 ? { ok: true } : failed('the desktop was released meanwhile')
      }
      if (r.ok === false && r.detail !== AGENT_SILENT) return failed(r.detail)
      await _impl.sleep(RETRY_PAUSE_MS, signal)
      if (signal.aborted) return { ok: false, slow: true }
    }
  } catch (e: unknown) {
    return signal.aborted ? { ok: false, slow: true } : failed(e)
  }
}
