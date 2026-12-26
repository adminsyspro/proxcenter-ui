/**
 * The account of a desktop opened over RDP (roadmap#285), on Windows or on
 * Linux: made when its user connects, never shown to them. The password is drawn
 * here, kept encrypted in the desktop's row and given once per session to the
 * gateway.
 */
import { randomInt } from 'node:crypto'

import { decryptSecret, encryptSecret } from '@/lib/crypto/secret'
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'

import { HELD_STATES } from './assign'
import { _impl } from './desktopAddress'
import { desktopSystem, ensureLinuxAccount } from './linuxGuest'
import { LINUX_ADMIN_GROUPS } from './linuxScripts'
import { logVdiFailure } from './log'
import { AGENT_SILENT, ensureAccount } from './windowsGuest'
import { ACCOUNT_NAME_MAX, LOCK_WORDS } from './windowsScripts'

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
  return trimmed(trimmed(plain).slice(0, ACCOUNT_NAME_MAX))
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
    for (const name of [base, ...VARIANTS.map(n => `${trimmed(base.slice(0, ACCOUNT_NAME_MAX - 2))}-${n}`)]) {
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name)
    }
  }
  return [...names.values()]
}

/** At most 20 characters too: the portal takes no longer name from ProxCenter. */
function linuxAccountName(text: string): string {
  const plain = text.normalize('NFKD').toLowerCase().replace(/[\s._-]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-{2,}/g, '-')
  return plain.replace(/^[^a-z]+/, '').slice(0, ACCOUNT_NAME_MAX).replace(/-+$/, '')
}

/**
 * The same for Linux, from the same sources. The accounts and groups of the
 * desktop are passed over there; the name of a group of administrators never is
 * offered, even where that group is not: sudo may already know it.
 */
export function linuxAccountNames(user: { email: string; displayName: string | null }): string[] {
  const names = new Set<string>()
  for (const text of [user.email.split('@')[0], user.displayName ?? '', 'user']) {
    const base = linuxAccountName(text)
    if (!base || LINUX_ADMIN_GROUPS.includes(base)) continue
    for (const name of [base, ...VARIANTS.map(n => `${base.slice(0, ACCOUNT_NAME_MAX - 2).replace(/-+$/, '')}-${n}`)]) names.add(name)
  }
  return [...names]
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

/** Windows put the stored password back: the user lost the secrets it protected (saved passwords, certificates). */
export const PASSWORD_RESET = 'password_reset'
const WARNING = /^password_(reset|not_checked_-?\d+)$/
/** What may still lock Windows. */
const LOCK = new RegExp(`^${LOCK_WORDS}$`)

/**
 * `warning`: done all the same, and logged; one of the codes of the script,
 * nothing else a guest may say.
 * `slow`: the desktop had no time to answer, asking again is all there is to do.
 * `why`: what a Linux one last said it was waiting for, a step and a code.
 * `signedOut`: its user closed the session, on Linux, and it was not to be opened again.
 * Else it failed, and the log says why. */
export type AccountResult = { ok: true; warning?: string } | { ok: false; slow: boolean; why?: string; signedOut?: undefined } | { ok: false; slow: false; signedOut: true }

const RETRY_PAUSE_MS = 2_000
/**
 * Proxmox was cut off, or answered for itself (5xx) and not for the guest: the
 * command may or may not have run, and all of it can be run again. A 4xx is an
 * answer, whatever its text says.
 */
function isTransportError(e: unknown): boolean {
  const text = e instanceof Error ? e.message : String(e)
  const status = /^PVE (\d{3}) /.exec(text)
  if (status) return Number(status[1]) >= 500
  return /time(d )?out|aborted|\bE(CONN|HOSTUNREACH|NETUNREACH|NOTFOUND|AI_AGAIN|TIMEDOUT|PIPE)|socket|other side closed|terminated/i.test(text)
}

/**
 * `ask`, a change that can be made twice, again and again while Windows or Proxmox
 * does not answer. Null once `signal` has fired without an answer.
 */
export async function untilAnswered<R extends { ok: true } | { ok: false; detail: string }>(what: string, ask: () => Promise<R>, signal: AbortSignal): Promise<R | null> {
  let logged = ''
  for (;;) {
    try {
      const r = await ask()
      if (r.ok || (r as { detail: string }).detail !== AGENT_SILENT) return r
    } catch (e: unknown) {
      if (signal.aborted || !isTransportError(e)) throw e
      const text = String((e as Error | undefined)?.message ?? e)
      if (text !== logged) logVdiFailure(`${what}: Proxmox did not answer, asked again`, e)
      logged = text
    }
    await _impl.sleep(RETRY_PAUSE_MS, signal)
    if (signal.aborted) return null
  }
}

const decrypted = (stored: string) => {
  try {
    return decryptSecret(stored)
  } catch {
    return null
  }
}

/** Throws unless APP_SECRET still reads the token of the connection: then the key is right, and what it cannot read is lost. */
async function assertKeyWorks(connectionId: string): Promise<void> {
  const { apiTokenEnc } = await prisma.connection.findUniqueOrThrow({ where: { id: connectionId }, select: { apiTokenEnc: true } })
  decryptSecret(apiTokenEnc)
}
const FULL_NAME_MAX = 256

/**
 * Makes sure the desktop has the account of its row. The password is stored
 * before Windows is asked and the account's name after: a death in between
 * leaves a password without a name, and the next call then resets the account
 * to that password. With a name stored, no reset is asked for, but an account
 * deleted or disabled from inside is made again. A stored password that cannot
 * be read any more is replaced the same way, once the key has proved right. If
 * that call is cut short, the next one finds the password wrong and puts it back.
 *
 * Linux needs no word of a reset: its script asks GNOME for the password it has,
 * and sets ours when it differs. It opens the session as well, unless its user
 * closed it and `start` is false. Which system the desktop runs is told by what
 * was stored when it was prepared: without that, nothing is run in it.
 *
 * Call it in the desktop's agent turn (desktopVm.ts). Two processes at once
 * agree on one password: it is only stored where there is none, then read back.
 */
export async function ensureDesktopAccount(
  desktop: { id: string; machineSid: string | null }, vdiUser: { id: string; email: string; displayName: string | null }, target: AgentTarget, start: boolean, signal: AbortSignal,
): Promise<AccountResult> {
  const system = desktopSystem(desktop.machineSid)
  const what = `${system === 'linux' ? 'Linux' : 'Windows'} account of desktop ${desktop.id} (VMID ${target.vmid})`
  const failed = (e: unknown): AccountResult => {
    logVdiFailure(`${what} failed`, e)
    return { ok: false, slow: false }
  }
  if (!system) return failed('its system is not known: it was not prepared')
  const theirs = { id: desktop.id, assignedVdiUserId: vdiUser.id, state: { in: HELD_STATES } }
  let why: string | undefined
  const read = () => prisma.vdiDesktop.findFirst({ where: theirs, select: { windowsAccount: true, windowsPasswordEnc: true } })
  try {
    const names = system === 'linux' ? linuxAccountNames(vdiUser) : accountNames(vdiUser)
    const fullName = (vdiUser.displayName || vdiUser.email).replace(/[\x00-\x1f\x7f]/g, '').slice(0, FULL_NAME_MAX)

    let row = await read()
    const before = row?.windowsPasswordEnc ?? null
    let resetPassword = false
    if (row && (before === null || decrypted(before) === null)) {
      if (before !== null) {
        await assertKeyWorks(target.conn.id)
        logVdiFailure(what, 'its stored password cannot be read, a new one replaces it')
      }
      const windowsPasswordEnc = encryptSecret(newWindowsPassword(names, fullName))
      // Only over what was read: another process may have been first. The name stays, by which the account is known if this call is cut short.
      await prisma.vdiDesktop.updateMany({ where: { ...theirs, windowsPasswordEnc: before }, data: { windowsPasswordEnc } })
      resetPassword = true
      row = await read()
    }
    if (!row?.windowsPasswordEnc) return failed('the desktop is no longer assigned to this user')

    const input = { marker: `ProxCenter VDI ${desktop.id}`, names, fullName, password: decryptSecret(row.windowsPasswordEnc), storedName: row.windowsAccount }
    const named = async (name: string) => name === input.storedName || (await prisma.vdiDesktop.updateMany({ where: theirs, data: { windowsAccount: name } })).count === 1
    if (system === 'linux') {
      const r = await untilAnswered(what, async () => {
        const said = await ensureLinuxAccount(target, { ...input, start }, signal)
        why = said.ok === false ? said.why : undefined
        return said
      }, signal)
      if (!r) return { ok: false, slow: true, why }
      if (r.ok === false) return failed(r.detail)
      if (!(await named(r.name))) return failed('the desktop was released meanwhile')
      return r.signedOut ? { ok: false, slow: false, signedOut: true } : { ok: true }
    }
    const asked = { ...input, resetPassword: resetPassword || row.windowsAccount === null }
    const r = await untilAnswered(what, () => ensureAccount(target, asked, signal), signal)
    if (!r) return { ok: false, slow: true }
    if (r.ok === false) return failed(r.detail)
    const warning = r.warning === undefined ? undefined : WARNING.test(r.warning) ? r.warning : 'unknown_warning'
    if (warning) logVdiFailure(what, warning)
    if (r.lock !== undefined) logVdiFailure(`Windows of desktop ${desktop.id} (VMID ${target.vmid}) may still lock`, LOCK.test(r.lock) ? r.lock : 'unknown_reason')
    return (await named(r.name)) ? { ok: true, warning } : failed('the desktop was released meanwhile')
  } catch (e: unknown) {
    return signal.aborted ? { ok: false, slow: true, why } : failed(e)
  }
}
