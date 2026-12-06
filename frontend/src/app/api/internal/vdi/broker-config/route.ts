// Server-to-server endpoint (roadmap#285): the broker listener pulls here, at
// start and every 30 s, the certificate it serves and the portals it accepts.
// Gated by APP_SECRET via requireInternalCaller. The time of each call is kept
// for the admin UI ("listener active").
import { NextResponse } from "next/server"

import { hasServerFeature } from "@/lib/auth/requireEnterprise"
import { decryptSecret } from "@/lib/crypto/secret"
import { prisma } from "@/lib/db/prisma"
import { Features } from "@/lib/license/features"
import { requireInternalCaller } from "@/lib/internal-auth"
import { brokerIdentity } from "@/lib/vdi/broker/identity"
import { markBrokerConfigSeen } from "@/lib/vdi/broker/listenerState"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The licence verdict; anything but a clear yes is a no. */
async function licensed(): Promise<boolean> {
  try {
    return (await hasServerFeature(Features.VDI)) === true
  } catch {
    return false
  }
}

export async function GET(req: Request) {
  const denied = requireInternalCaller(req)
  if (denied) return denied

  const identity = await brokerIdentity()
  const portals = await prisma.vdiPortal.findMany({
    where: { enabled: true },
    select: { id: true, publicKey: true, allowedCidrs: true },
    orderBy: { id: "asc" },
  })

  markBrokerConfigSeen()

  return NextResponse.json({
    enabled: Number.parseInt(process.env.VDI_BROKER_PORT || "", 10) > 0,
    licensed: await licensed(),
    certPem: identity.certPem,
    keyPem: decryptSecret(identity.keyEnc),
    fingerprint: identity.fingerprint,
    portals: portals.map((p) => ({ id: p.id, publicKeyPem: p.publicKey, allowedCidrs: p.allowedCidrs })),
  }, { headers: { "Cache-Control": "no-store" } })
}
