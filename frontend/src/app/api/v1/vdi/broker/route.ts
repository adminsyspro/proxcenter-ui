// State of the broker (roadmap#285): the fingerprint of its certificate (what a
// portal pins), the configured port and whether the listener is alive. Provider
// tenant only. The listener is "active" while its last broker-config call is
// under 90 s old; the certificate is created here if no call has made it yet.
import { NextResponse } from "next/server"

import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { brokerIdentity } from "@/lib/vdi/broker/identity"
import { readBrokerListener } from "@/lib/vdi/broker/listenerState"
import { providerOnly } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const notProvider = providerOnly(access.user as VdiUser)
  if (notProvider) return notProvider

  const identity = await brokerIdentity()
  const { port, listener, seenAt } = readBrokerListener()

  return NextResponse.json({ data: { fingerprint: identity.fingerprint, port, listener, lastConfigAt: seenAt } }, { headers: { "Cache-Control": "no-store" } })
}
