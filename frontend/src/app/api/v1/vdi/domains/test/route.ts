// Tries an Active Directory domain as the dialog holds it, saved or not
// (roadmap#285). Provider tenant only. 200 with the steps, whatever they gave;
// 400 password_required when the stored password may not go where it is asked to.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { domainTestSchema } from "@/lib/vdi/api"
import { domainToTry, domainWorks, refuseDomain, refuseInput, tryDomain } from "@/lib/vdi/domains"
import { requireProvider } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

async function handlePost(req: Request) {
  const denied = await requireProvider()
  if (denied) return denied

  const parsed = domainTestSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return refuseInput("vdi.domain.test", parsed.error)
  const subject = { id: parsed.data.id ?? undefined, name: parsed.data.dnsName }
  let domain
  try {
    domain = await domainToTry(parsed.data)
  } catch (e) {
    return refuseDomain("vdi.domain.test", e, subject)
  }
  const report = await tryDomain(domain)
  const { ok, controller, steps, leftover } = report
  if (ok && subject.id) await domainWorks(subject.id, domain)
  const last = steps.at(-1)
  await audit({
    action: "vdi.domain.test", category: "vdi", resourceType: "vdi_domain", resourceId: subject.id, resourceName: subject.name,
    status: ok ? "success" : "failure", errorMessage: last?.ok === false ? last.code : undefined, details: { controller, steps, leftover },
  })
  return NextResponse.json({ data: report })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_domain", action: "vdi.domain.test", omitRequest: true }, handlePost)
