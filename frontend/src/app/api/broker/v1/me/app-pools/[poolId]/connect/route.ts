// POST /broker/v1/me/app-pools/{poolId}/connect (roadmap#285): opens a published
// application over RDP, or without `appId` resumes what the portal user has open on the
// pool, which starts nothing.
//
// A person is a domain account, by its SID: one place on one server of the pool
// (appPlaces.ts), reserved before anything long is done, and one open session. The
// sessions taken over are theirs, on this pool: a colleague on the same server is never
// touched.
//
// All of it is ready before the takeover, and what may have changed while Windows was
// busy is read again: the right, the server and what it holds, the place, the realm. A
// refusal leaves the sessions of the other devices open. A place that opened nothing
// ends by itself.
//
// Nobody is on a server that Proxmox says is off: its places are dropped, and another
// server is tried, once; as it is for somebody new when the VM is not ours. This route
// starts none: the reconciler does, and the portal asks again meanwhile (409
// desktop_starting).
//
// Neither the name of the server nor the path of a program is in an answer, nor in the
// audit row of a failure: the ticket has the name of the pool, and the alias. Only the
// watermark names the server, when the pool asks for it.
import type { VdiDesktop, VdiServerAccount } from '@prisma/client'

import { getConnectionById } from '@/lib/connections/getConnection'
import { prisma } from '@/lib/db/prisma'
import { letIn } from '@/lib/vdi/appAccounts'
import { dropPlacesOf, takePlace } from '@/lib/vdi/appPlaces'
import { entitledApps, holds, lacksProgram, type OpenableApp } from '@/lib/vdi/apps'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerError, readBody } from '@/lib/vdi/broker/http'
import { answerRefusal, answerTicket, bootAge, openingAddress, ownAccount, realmServed, type Refusal, refuse, STARTING } from '@/lib/vdi/broker/openSession'
import { AppConnectRequest } from '@/lib/vdi/broker/schemas'
import { ROUTE_DEADLINE_MS } from '@/lib/vdi/desktopAddress'
import { inAgentTurn, ownVm } from '@/lib/vdi/desktopVm'
import { REFUSED_STATUS } from '@/lib/vdi/domainAccount'
import { traceVdiFailure } from '@/lib/vdi/log'
import { redirectionsOf, toEnforce, watermarkOf } from '@/lib/vdi/poolRules'
import { endVdiSession, startServerSession, type VdiSessionActor } from '@/lib/vdi/sessions'
import { personSessions } from '@/lib/vdi/sessionState'

export const runtime = 'nodejs'

type Placed = { ok: true; server: VdiDesktop; account: VdiServerAccount; node: string; uptime: number | null }

export async function POST(req: Request, ctx: { params: Promise<{ poolId: string }> }) {
  const routeStart = Date.now()
  // The portal gives up at 40 s: nothing goes on for nobody much longer than that.
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(ROUTE_DEADLINE_MS)])
  const res = await requireBrokerCall(req, { user: true, limit: 'connect' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, principal, vdiUser } = res
  const actor: VdiSessionActor = { call, vdiUser }
  const { poolId } = await ctx.params

  const theirs = await appsOf(principal.groups)
  if (theirs.length === 0) return brokerError('not_found', 404)
  const body = await readBody(req, AppConnectRequest)
  if (!body) return brokerError('invalid_input', 400)
  const { appId, takeover, replaces, passwordFor, enforces } = body
  const wanted = appId === undefined ? null : theirs.find(a => a.id === appId)
  if (wanted === undefined) return brokerError('not_found', 404)
  const app: OpenableApp | null = wanted
  const { pool } = theirs[0]
  if (pool.desktopNetworks.length === 0) return brokerError('pool_networks_missing', 409)
  // An older portal would open it as if the pool had no such rule.
  if (toEnforce(pool).some(rule => !enforces.includes(rule))) return brokerError('portal_outdated', 409)

  // Nothing is reserved for somebody who cannot sign in, or has not typed a password.
  if (pool.domainId === null) throw new Error(`the pool of applications ${pool.id} has no domain`)
  const signIn = await ownAccount(pool.domainId, actor, passwordFor, signal)
  if (signIn.ok === false) return signIn.answer
  const { own } = signIn

  // `replaces` counts only when it is an open session of the caller: anything else is ignored without a word.
  const mayOpen = (others: { id: string; vdiUserId: string }[]) => takeover || others.every(s => s.id === replaces && s.vdiUserId === vdiUser.id)
  const person = { poolId: pool.id, sid: own.sid, vdiUserId: vdiUser.id }
  if (!mayOpen(await personSessions(person))) return brokerError('session_elsewhere', 409)

  const answer = (r: Refusal) => answerRefusal(r, vdiUser.id)
  const conn = await getConnectionById(pool.connectionId)
  const placed = await place()
  if (placed.ok === false) return answer(placed)
  const { server, account, node, uptime } = placed
  /** What a portal and the audit row of a failure may read. */
  const machine = { id: server.id, vmid: server.vmid, name: pool.name }

  const { justStarted, upForLong } = bootAge(uptime)
  const address = await inAgentTurn(server.id, signal, () => openingAddress({ pool, machine, conn, node, justStarted, upForLong, routeStart, signal, actor })).catch((e: unknown) => {
    if (signal.aborted) return STARTING
    throw e
  })
  if (address.ok === false) return answer(address)

  // It takes the turn of the server itself.
  const inside = await letIn({ pool, server, account, domain: own.domain, target: { conn, node, vmid: server.vmid }, signal, audit: entry => auditVdiPortal(entry, call, vdiUser) })
  if (inside.ok === false) {
    if (inside.code !== 'slow') return answer(refuse(inside.code, REFUSED_STATUS[inside.code]))
    if (upForLong && signal.reason?.name === 'TimeoutError') traceVdiFailure(`accounts on server ${server.id} (VMID ${server.vmid})`, 'no answer from Windows before the end of the request')
    return answer(STARTING)
  }

  const now = await stillOpens()
  if (now.ok === false) return answer(now)
  if (!(await realmServed(actor))) return brokerError('realm_not_served', 403)

  // Nobody is cut off for a portal that has left.
  if (signal.aborted) return answer(STARTING)

  const started = await startServerSession(
    { desktopId: server.id, vdiUserId: vdiUser.id, portalId: call.portalId, protocol: 'rdp', clientIp: call.ip || null, serverAccountId: account.id, apps: now.app ? [now.app.name] : [] },
    person,
    mayOpen,
    actor,
    { windowsAccount: own.accountName, windowsAccountSid: own.sid, domain: own.domain.name, ...(now.app && { app: now.app.name }) },
  )
  if (started === 'elsewhere') return brokerError('session_elsewhere', 409)
  // Found off by somebody else, or its rights are gone: the next try begins with the place.
  if (started === 'no_place') return answer(STARTING)

  return answerTicket(started.session, machine, {
    host: address.host, certFingerprint: now.certFingerprint,
    // No program is a resume: a portal must not take it for a full desktop, which has no remoteApp.
    remoteApp: { program: now.app ? `||${now.app.alias}` : null, args: null, dir: null },
    app: now.app && { id: now.app.id, name: now.app.name },
    idleMinutes: pool.idleMinutes,
    redirections: redirectionsOf(pool),
    watermark: watermarkOf(pool, vdiUser, server.name),
  }, actor, async () => {
    for (const s of started.others) await endVdiSession(s.id, 'replaced', actor)
  })

  /** The applications of the pool that the caller may open, with these groups. */
  async function appsOf(groups: string[]) {
    return (await entitledApps({ ...principal, groups })).filter(a => a.poolId === poolId)
  }

  /** The place of the caller, on a server of ours that Proxmox says is on. */
  async function place(): Promise<Placed | Refusal> {
    let refused = refuse(app ? 'apps_unavailable' : 'signed_out', 409)
    let except: string | undefined
    let comesBack = false
    for (let tries = 0; tries < 2; tries++) {
      const taken = await takePlace({ pool, person: { ...person, accountName: own.accountName }, app, except })
      if (taken.ok === false) refused = refuse(taken.code, 409)
      // One that lacks the application may only be waiting to be started.
      const server = taken.ok === true ? taken.server : taken.code === 'app_not_ready' ? taken.server : undefined
      if (!server) break
      const vm = await ownVm(conn, pool.connectionId, server, signal)
      if (vm.own === false || vm.status !== 'stopped') {
        if (taken.ok === false) break
        if (vm.own === true) return { ok: true, server, account: taken.account, node: vm.node, uptime: vm.uptime }
        if (!vm.foreign) return STARTING
        refused = refuse('apps_unavailable', 409)
        // Whoever was at work there has it all there, once the VM is ours again.
        if (taken.account.usedAt) break
        except = server.id
        continue
      }
      await dropPlacesOf(server.id)
      except = server.id
      comesBack ||= await startsAgain(server)
    }
    return comesBack ? STARTING : refused
  }

  /**
   * Will a pass of the reconciler start this server, found off, and give it the application?
   * Its rules are those of `scheduleServerStarts`. Nothing to resume comes back with it.
   */
  async function startsAgain({ id }: VdiDesktop): Promise<boolean> {
    if (!app) return false
    const server = await prisma.vdiDesktop.findFirst({ where: { id, state: 'ready', maintenanceAt: null, pool: { enabled: true, deletingAt: null } }, select: { publishedApps: true } })
    return server !== null && !lacksProgram(server, app)
  }

  /** What may have changed since: the last state of the rights wins, and only this very version of the application opens. */
  async function stillOpens(): Promise<{ ok: true; certFingerprint: string; app: OpenableApp | null } | Refusal> {
    const user = await prisma.vdiUser.findFirst({ where: { id: vdiUser.id, disabled: false, realm: { enabled: true } }, select: { groups: true } })
    const left = user ? await appsOf(user.groups) : []
    const current = app && left.find(a => a.id === app.id)
    if (left.length === 0 || current === undefined) return refuse('not_found', 404)
    const ready = await prisma.vdiDesktop.findFirst({ where: { id: server.id, state: 'ready' }, select: { rdpCertFingerprint: true, publishedApps: true } })
    if (!ready?.rdpCertFingerprint) return refuse('apps_unavailable', 409)
    if (current && !holds(ready, current)) return refuse('app_not_ready', 409)
    return { ok: true, certFingerprint: ready.rdpCertFingerprint, app: current }
  }
}
