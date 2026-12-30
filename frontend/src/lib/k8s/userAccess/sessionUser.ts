import { prisma } from '@/lib/db/prisma'
import { getPrincipal } from '@/lib/auth/principal'

export interface KubectlSessionUser { id: string; email: string; password: string | null; totpEnabled: boolean }

/**
 * The signed-in person behind the request: a kubectl credential (a personal
 * access, a relay token) is never handed to an API token or a service account.
 */
export async function kubectlSessionUser(): Promise<KubectlSessionUser | null> {
  const r = await getPrincipal()
  const p = r.ok ? r.principal : null
  if (!p || p.kind !== 'session' || !p.userId) return null
  const u = await prisma.user.findUnique({ where: { id: p.userId }, select: { id: true, email: true, password: true, totpEnabled: true, enabled: true, serviceAccount: true } })
  if (!u || !u.enabled || u.serviceAccount) return null
  return { id: u.id, email: u.email, password: u.password, totpEnabled: u.totpEnabled }
}
