import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"

import { authOptions } from "@/lib/auth/config"
import { prisma } from "@/lib/db/prisma"
import { audit } from "@/lib/audit"
import { isEnrollmentRequiredFor } from "@/lib/auth/enforce-2fa"
import { clearUserTotp, requireSuperAdminCaller } from "@/lib/auth/totp-admin"
import { withAudit } from "@/lib/audit/withAudit"
import { userLocked } from "@/lib/k8s/userAccess/hooks"

export const runtime = "nodejs"

async function handlePost(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await requireSuperAdminCaller()
  if (denied) return denied

  const session = await getServerSession(authOptions)
  const { id: targetId } = await ctx.params

  // requireSuperAdminCaller just read this session: losing it here stays a 500.
  if (!session) throw new Error("Session lost after the super admin check")

  if (targetId === session.user.id && (await isEnrollmentRequiredFor(session.user.id))) {
    return NextResponse.json({ error: "POLICY_LOCK" }, { status: 409 })
  }

  const target = await prisma.user.findUnique({
    where: { id: targetId },
    select: { email: true, totpEnabled: true },
  })

  if (!target?.totpEnabled) {
    return NextResponse.json({ error: "2FA is not enabled on this user" }, { status: 400 })
  }

  await prisma.$transaction(async (tx) => {
    await clearUserTotp(tx, targetId)
  })
  // A personal kubectl access needs a second factor: it goes with it.
  await userLocked(targetId, "second factor removed")

  await audit({
    action: "2fa_disabled",
    category: "auth",
    userId: session.user.id,
    userEmail: session.user.email ?? undefined,
    resourceType: "user",
    resourceId: targetId,
    resourceName: target.email,
    status: "success",
    details: { by: "admin" },
  })

  return NextResponse.json({ data: { ok: true } })
}

export const POST = withAudit({ category: "users", resourceType: "user", resourceParam: "id" }, handlePost)
