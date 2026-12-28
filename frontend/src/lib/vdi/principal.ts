import type { VdiUser } from '@prisma/client'

/**
 * Who asks for a desktop (roadmap#285): a desktop user known by a portal
 * (VdiUser), with its realm and the groups its IdP sent at the last sign-in. The domain
 * (entitlements, assignment, sessions) works on this and never on a ProxCenter
 * User.
 */
export type VdiPrincipal = { vdiUserId: string; tenantId: string; realmId: string; groups: string[] }

/** How the journal names a desktop user: many have no email in Active Directory. */
export const journalName = ({ email, displayName, subject }: Pick<VdiUser, 'email' | 'displayName' | 'subject'>): string => email || displayName || subject
