/**
 * The VDI licence, by the number of people connected at the same time, and the
 * only thing it ever refuses: creating a pool, or growing one, when it has been
 * exceeded for long or has ended (lib/license/usage/levels has the rules).
 * Nobody is kept from a desktop by it. Every route asks here.
 */
import { _impl as licenseImpl } from "@/lib/auth/requireEnterprise"
import { vdiLicence, type VdiLicence } from "@/lib/license/usage/levels"
import { vdiTerm } from "@/lib/license/usage/read"
import { connectedPeople, readUsage, type UsageHistory } from "@/lib/license/usage/store"

import { vdiCode } from "./guard"

export type VdiLicenceNow = VdiLicence & Pick<UsageHistory, "now" | "highest">

/** Null when nothing says what the installation holds, now or before: then nothing is refused either. */
export async function readVdiLicence(): Promise<VdiLicenceNow | null> {
  const term = vdiTerm(await licenseImpl.getServerLicense())
  if (!term) return null
  const { now, highest, days } = await readUsage("vdi", "", await connectedPeople())
  return { ...vdiLicence(term, { now, days }, new Date()), now, highest }
}

/** What a caller may read of it: a tenant learns that the licence is exceeded, never the figures of the others. */
export type VdiLicenceView = ({ provider: true } & VdiLicenceNow) | { provider: false; over: boolean }

export function licenceViewFor(provider: boolean, licence: VdiLicenceNow): VdiLicenceView {
  return provider ? { provider, ...licence } : { provider, over: licence.level === "over" || licence.growthRefused === "licence_over" }
}

/** The refusal of a pool that would be created, or grow; null when it may. */
export async function growthRefusal(): Promise<Response | null> {
  const refused = (await readVdiLicence())?.growthRefused
  return refused ? vdiCode(refused, 403) : null
}
