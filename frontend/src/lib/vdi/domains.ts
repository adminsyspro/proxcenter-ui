/**
 * The Active Directories the desktops of a pool may join (roadmap#285): the
 * provider describes one, tries it and lends it to tenants.
 *
 * The stored password only goes where it was typed for: with other controllers,
 * another CA or another account, it has to be typed again. What a pool stands
 * on, the domain's name, its OU and the loan to its tenant, does not change
 * while the pool uses it.
 */
import { randomBytes, randomUUID } from 'node:crypto'

import type { Prisma } from '@prisma/client'
import { NextResponse } from 'next/server'
import type { z } from 'zod'

import { audit, type AuditAction } from '@/lib/audit'
import { decryptSecret, encryptSecret } from '@/lib/crypto/secret'
import { prisma } from '@/lib/db/prisma'
import { DEFAULT_TENANT_ID } from '@/lib/tenant'

import type { DomainCreate, DomainPatch, DomainTest } from './api'
import { computerMarker, type Directory, type DirectoryDomain, DirectoryError, type DirectoryErrorCode, ouInDomain, withDirectory } from './directory'
import { domainState } from './domainState'
import { newWindowsPassword } from './windowsAccount'

export const withTenants = { tenants: { select: { tenant: { select: { id: true, name: true } } }, orderBy: { tenant: { name: 'asc' } } } } as const

type DomainRow = Prisma.VdiDomainGetPayload<{ include: typeof withTenants }>

/** For the provider. The password never leaves: only whether there is one. `state`: what is known already, no directory is asked for it. */
export function domainView(d: DomainRow) {
  const { id, name, dnsName, netbiosName, controllers, caPem, bindUser, computersOu } = d
  return { id, name, dnsName, netbiosName, controllers, caPem, bindUser, hasPassword: d.bindPasswordEnc !== '', computersOu, tenants: d.tenants.map(l => l.tenant), state: domainState(d) }
}

// ---- refusals --------------------------------------------------------------------------

/** Thrown inside a transaction to undo it. `pools`: the names of those in the way. */
export class DomainRefusal extends Error {
  constructor(readonly code: string, readonly status: number, readonly pools?: string[]) {
    super(code)
  }
}

type Subject = { id?: string; name?: string }

/** The answer to a refusal, journaled here with what the audit wrapper does not say: the fields, the pools. */
async function refused(action: AuditAction, code: string, status: number, subject: Subject, more: { details?: Record<string, unknown>; body?: Record<string, unknown> } = {}) {
  await audit({ action, category: 'vdi', resourceType: 'vdi_domain', resourceId: subject.id, resourceName: subject.name, status: 'failure', errorMessage: code, details: more.details })
  return NextResponse.json({ error: code, ...more.body }, { status })
}

export function refuseInput(action: AuditAction, error: z.ZodError, subject: Subject = {}) {
  const fields = [...new Set(error.issues.map(i => String(i.path[0] ?? '')))].filter(Boolean)
  return refused(action, 'invalid_input', 400, subject, { details: { fields }, body: { details: error.flatten() } })
}

/** Answers a DomainRefusal, and what the database refuses in its place when two changes meet. Anything else is thrown again. */
export function refuseDomain(action: AuditAction, e: unknown, subject: Subject = {}) {
  if (e instanceof DomainRefusal) return refused(action, e.code, e.status, subject, e.pools && { details: { pools: e.pools }, body: { pools: e.pools } })
  const { code } = (e ?? {}) as { code?: unknown }
  if (code === 'P2002') return refused(action, 'name_taken', 409, subject)
  // A tenant deleted since it was looked for.
  if (code === 'P2003') return refused(action, 'tenant_not_found', 400, subject)
  throw e
}

// ---- describing ------------------------------------------------------------------------

function checkOu(d: { computersOu: string; dnsName: string }) {
  if (!ouInDomain(d.computersOu, d.dnsName)) throw new DomainRefusal('ou_outside_domain', 400)
}

/** The provider has every domain: it is lent none. */
async function checkTenants(tx: Prisma.TransactionClient, ids: string[]) {
  if (ids.includes(DEFAULT_TENANT_ID) || (await tx.tenant.count({ where: { id: { in: ids } } })) !== ids.length) throw new DomainRefusal('tenant_not_found', 400)
}

async function checkUnused(tx: Prisma.TransactionClient, where: Prisma.VdiPoolWhereInput) {
  const pools = await tx.vdiPool.findMany({ where, select: { name: true }, orderBy: { name: 'asc' } })
  if (pools.length > 0) throw new DomainRefusal('domain_in_use', 409, pools.map(p => p.name))
}

export async function createDomain(input: DomainCreate): Promise<DomainRow> {
  const { tenantIds, bindPassword, ...fields } = input
  checkOu(fields)
  return prisma.$transaction(async tx => {
    await checkTenants(tx, tenantIds)
    return tx.vdiDomain.create({
      data: { id: randomUUID(), ...fields, bindPasswordEnc: encryptSecret(bindPassword), tenants: { create: tenantIds.map(tenantId => ({ tenantId })) } },
      include: withTenants,
    })
  })
}

type Reach = Pick<DirectoryDomain, 'controllers' | 'caPem' | 'bindUser'>

/** Would the password go elsewhere, or be checked otherwise, than when it was typed? */
const reachChanged = (stored: Reach, now: Partial<Reach>) =>
  (now.controllers !== undefined && now.controllers.join() !== stored.controllers.join())
  || (now.caPem !== undefined && now.caPem !== stored.caPem)
  || (now.bindUser !== undefined && now.bindUser !== stored.bindUser)

/** Changes a domain. `changes` is for the journal: what differs, without the password nor the certificate. */
export async function updateDomain(id: string, patch: DomainPatch): Promise<{ domain: DomainRow; changes: Record<string, unknown> }> {
  const { tenantIds, lendTo = [], withdrawFrom = [], bindPassword, ...fields } = patch
  return prisma.$transaction(async tx => {
    // Written first: it locks the row, and two changes follow one another.
    if ((await tx.vdiDomain.updateMany({ where: { id }, data: { updatedAt: new Date() } })).count === 0) throw new DomainRefusal('not_found', 404)
    const stored = await tx.vdiDomain.findUniqueOrThrow({ where: { id }, include: withTenants })

    checkOu({ ...stored, ...fields })
    if (!bindPassword && reachChanged(stored, fields)) throw new DomainRefusal('password_required', 400)
    const differs = (key: keyof typeof fields) => fields[key] !== undefined && String(fields[key]) !== String(stored[key])
    if (differs('dnsName') || differs('computersOu')) await checkUnused(tx, { domainId: id })

    const lent = stored.tenants.map(l => l.tenant.id)
    const loans = [...new Set([...(tenantIds ?? lent).filter(t => !withdrawFrom.includes(t)), ...lendTo])]
    const loansDiffer = [...loans].sort().join() !== [...lent].sort().join()
    if (loansDiffer) {
      await checkTenants(tx, loans)
      await checkUnused(tx, { domainId: id, tenantId: { in: lent.filter(t => !loans.includes(t)) } })
      await tx.vdiDomainTenant.deleteMany({ where: { domainId: id, tenantId: { notIn: loans } } })
      await tx.vdiDomainTenant.createMany({ data: loans.map(tenantId => ({ domainId: id, tenantId })), skipDuplicates: true })
    }
    const domain = await tx.vdiDomain.update({
      where: { id },
      data: { ...fields, ...(bindPassword && { bindPasswordEnc: encryptSecret(bindPassword) }) },
      include: withTenants,
    })

    const changes: Record<string, unknown> = Object.fromEntries(Object.entries(fields).filter(([key]) => differs(key as keyof typeof fields)))
    if ('caPem' in changes) changes.caPem = changes.caPem ? 'replaced' : 'removed'
    if (bindPassword) changes.bindPassword = 'replaced'
    if (loansDiffer) changes.tenantIds = loans
    return { domain, changes }
  })
}

export async function deleteDomain(id: string): Promise<{ id: string; name: string }> {
  try {
    return await prisma.$transaction(async tx => {
      const domain = await tx.vdiDomain.findUnique({ where: { id }, select: { id: true, name: true } })
      if (!domain) throw new DomainRefusal('not_found', 404)
      await checkUnused(tx, { domainId: id })
      await tx.vdiDomain.delete({ where: { id } })
      return domain
    })
  } catch (e) {
    // The database refuses too, when a pool chose it since the check above.
    if (!(e instanceof DomainRefusal)) await checkUnused(prisma, { domainId: id })
    throw e
  }
}

// ---- trying ----------------------------------------------------------------------------

export const DOMAIN_STEPS = ['connect', 'certificate', 'sign_in', 'names', 'ou', 'create', 'delete'] as const
export type DomainStep = (typeof DOMAIN_STEPS)[number]
export type DomainTestCode = DirectoryErrorCode | 'ad_dns_name_differs' | 'ad_netbios_name_differs' | 'ad_ou_not_found'

export type DomainReport = {
  ok: boolean
  /** The one that answered. */
  controller: string | null
  /** In order, up to the first that failed. */
  steps: ({ step: DomainStep; ok: true } | { step: DomainStep; ok: false; code: DomainTestCode })[]
  /** As the domain gives them, also when they are not those expected. */
  names: { dnsName: string; netbiosName: string } | null
  /** Name of a trial computer that may still be in the OU. */
  leftover: string | null
}

/** The domain a dialog wants tried: with the password typed, else the stored one under the rule of a change. */
export async function domainToTry(input: DomainTest): Promise<DirectoryDomain & { netbiosName: string }> {
  const { id, bindPassword, ...domain } = input
  checkOu(domain)
  if (bindPassword) return { ...domain, bindPasswordEnc: encryptSecret(bindPassword) }
  if (!id) throw new DomainRefusal('password_required', 400)
  const stored = await prisma.vdiDomain.findUnique({ where: { id } })
  if (!stored) throw new DomainRefusal('not_found', 404)
  if (reachChanged(stored, domain) || !readable(stored.bindPasswordEnc)) throw new DomainRefusal('password_required', 400)
  return { ...domain, bindPasswordEnc: stored.bindPasswordEnc }
}

function readable(secret: string): boolean {
  try {
    return decryptSecret(secret) !== ''
  } catch {
    return false
  }
}

/** Tries all that the preparation of a desktop will need, with a computer made for the occasion. */
export async function tryDomain(domain: DirectoryDomain & { netbiosName: string }): Promise<DomainReport> {
  const report: DomainReport = { ok: false, controller: null, steps: [], names: null, leftover: null }
  const passed = (...steps: DomainStep[]) => report.steps.push(...steps.map(step => ({ step, ok: true as const })))
  const failed = (step: DomainStep, code: DomainTestCode) => { report.steps.push({ step, ok: false, code }) }

  /** The step under way, for what the directory refuses. */
  let step: DomainStep | null = null
  try {
    await withDirectory(domain, async d => {
      report.controller = d.controller
      passed('connect', 'certificate', 'sign_in')

      step = 'names'
      const names = report.names = await d.names()
      if (names.dnsName !== domain.dnsName) return failed(step, 'ad_dns_name_differs')
      if (domain.netbiosName && names.netbiosName.toLowerCase() !== domain.netbiosName.toLowerCase()) return failed(step, 'ad_netbios_name_differs')
      passed(step)

      step = 'ou'
      if (!(await d.hasComputersOu())) return failed(step, 'ad_ou_not_found')
      passed(step)

      // 15 characters, the most a computer name takes.
      const name = `PXC-TEST-${randomBytes(3).toString('hex').toUpperCase()}`
      const marker = computerMarker(`test ${randomUUID()}`)
      let removed = false
      /** Whether the directory said what became of the creation. */
      let answered = false
      try {
        step = 'create'
        const { guid } = await d.createComputer(name, marker, newWindowsPassword([name], ''))
        answered = true
        passed(step)
        step = 'delete'
        removed = (await d.deleteComputer(guid, marker)) === 'deleted'
        if (!removed) throw new DirectoryError('ad_refused')
        passed(step)
        report.ok = true
      } catch (e) {
        answered ||= e instanceof DirectoryError && e.code !== 'ad_unreachable'
        throw e
      } finally {
        // Also when the creation failed: it may have been done, and its answer
        // lost. Not found then, it may still appear.
        const left = removed ? 'removed' : await removeTrial(domain, d, name, marker)
        if (left === 'unknown' || (left === 'not_found' && !answered)) report.leftover = name
      }
    })
  } catch (e) {
    if (!(e instanceof DirectoryError)) throw e
    if (step) failed(step, e.code)
    else {
      const at = e.signingIn ? 'sign_in' : e.code === 'ad_certificate' ? 'certificate' : 'connect'
      passed(...DOMAIN_STEPS.slice(0, DOMAIN_STEPS.indexOf(at)))
      failed(at, e.code)
    }
  }
  return report
}

/**
 * A saved domain was just tried, and works. If that was with what is stored, it is
 * marked as changed: the desktops may use the service account again, which they do
 * not after a refusal until then (directorySignIn.ts).
 */
export async function domainWorks(id: string, { controllers, caPem, bindUser, bindPasswordEnc, dnsName, computersOu }: DirectoryDomain): Promise<void> {
  await prisma.vdiDomain.updateMany({ where: { id, controllers: { equals: controllers }, caPem, bindUser, bindPasswordEnc, dnsName, computersOu }, data: { updatedAt: new Date() } })
}

/** `removed` also when the name is somebody else's: the trial computer cannot be there. */
type Removal = 'removed' | 'not_found' | 'unknown'

/** Removes the trial computer, by its name since its GUID may not be known; over a new connection when this one has ended. */
async function removeTrial(domain: DirectoryDomain, d: Directory, name: string, marker: string): Promise<Removal> {
  const remove = async (on: Directory): Promise<Removal> => {
    const found = await on.findComputer(name)
    if (!found) return 'not_found'
    return found.marker !== marker || (await on.deleteComputer(found.guid, marker)) !== 'not_ours' ? 'removed' : 'unknown'
  }
  try {
    return await remove(d)
  } catch (e) {
    if (!(e instanceof DirectoryError) || e.code !== 'ad_unreachable') return 'unknown'
  }
  return withDirectory(domain, remove, { controller: d.controller }).catch(() => 'unknown')
}
