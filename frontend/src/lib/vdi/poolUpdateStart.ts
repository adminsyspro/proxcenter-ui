/** Asks for the update of a pool to another version of its template, now or later, or gives it up (roadmap#285). The reconciler does it (poolUpdate.ts). */
import { randomUUID } from "node:crypto"

import type { VdiPool, VdiPoolUpdate } from "@prisma/client"
import { z } from "zod"

import { audit } from "@/lib/audit"
import { prisma } from "@/lib/db/prisma"

import { isApps } from "./appsPool"
import { auditOfUpdate, endUpdate, UPDATE_LOCALES } from "./poolUpdate"
import { ACTIVE, progress } from "./poolUpdateView"
import { offersRdp } from "./rdpSteps"
import { refuse, type Refusal } from "./templateBuildStart"

const YEAR_MS = 366 * 24 * 60 * 60_000

export const poolUpdateSchema = z.object({
  buildId: z.string().min(1).max(64),
  /** Null, or past: at once. */
  startAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /** Of a pool of applications only. */
  sessions: z.enum(["wait", "close"]).optional(),
  keepOpen: z.number().int().min(0).max(500).optional(),
  /** Of the administrator, for what the people signed in are told. */
  locale: z.string().max(16).optional(),
}).strict()

/** The version of its template that a pool clones, by its number in Proxmox: the newest, when a number was given again. */
export const versionOf = ({ connectionId, templateVmid }: Pick<VdiPool, "connectionId" | "templateVmid">) =>
  prisma.vdiTemplateBuild.findFirst({ where: { connectionId, vmid: templateVmid, step: "done" }, orderBy: { createdAt: "desc" } })

export async function askUpdate(user: { id: string; tenantId: string }, pool: VdiPool, input: z.infer<typeof poolUpdateSchema>, now = new Date()): Promise<Refusal | { ok: true; update: VdiPoolUpdate }> {
  if (pool.deletingAt) return refuse("pool_deleting", 409)
  if (!offersRdp(pool)) return refuse("pool_not_rdp", 409)
  const [build, current] = await Promise.all([prisma.vdiTemplateBuild.findFirst({ where: { id: input.buildId, tenantId: user.tenantId } }), versionOf(pool)])
  if (!build) return refuse("not_found", 404)
  if (build.step !== "done" || build.vmid === null) return refuse("template_not_ready", 409)
  if (!current || current.templateId !== build.templateId) return refuse("version_other_template", 400)
  const apps = isApps(pool)
  const { sessions = "wait", keepOpen = apps ? pool.maxSize - 1 : 0 } = input
  if (keepOpen > (apps ? pool.maxSize - 1 : 0) || (!apps && sessions !== "wait")) return refuse("invalid_input", 400)
  const startAt = input.startAt === null ? now : new Date(Math.max(Date.parse(input.startAt), now.getTime()))
  if (startAt.getTime() - now.getTime() > YEAR_MS) return refuse("invalid_input", 400)
  if (build.id === current.id) {
    // The end of one that was stopped, or cancelled: there must be something left to do.
    const desktops = await prisma.vdiDesktop.findMany({ where: { poolId: pool.id } })
    if (progress({ ...pool, desktops }).left === 0) return refuse("version_current", 409)
  }
  let update: VdiPoolUpdate
  try {
    update = await prisma.vdiPoolUpdate.create({
      data: {
        id: randomUUID(), poolId: pool.id, buildId: build.id, version: build.version, fromVmid: pool.templateVmid, fromVersion: current.version, startAt, sessions, keepOpen,
        locale: UPDATE_LOCALES.includes(input.locale ?? "") ? input.locale : "en", createdBy: user.id, createdAt: now,
      },
    })
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === "P2002") return refuse("update_exists", 409)
    if (code === "P2003") return refuse("not_found", 404)
    throw e
  }
  const entry = auditOfUpdate(pool, update, "scheduled")
  await audit({ ...entry, details: { ...entry.details, startAt: startAt.toISOString(), ...(apps && { sessions, keepOpen }) } })
  return { ok: true, update }
}

/** What it replaced stays so. False when there is none. */
export async function cancelUpdate(pool: VdiPool): Promise<boolean> {
  const update = await prisma.vdiPoolUpdate.findFirst({ where: { poolId: pool.id, state: { in: ACTIVE } } })
  if (!update || !(await endUpdate(update, "cancelled", null, new Date()))) return false
  await audit(auditOfUpdate(pool, update, "cancelled"))
  return true
}
