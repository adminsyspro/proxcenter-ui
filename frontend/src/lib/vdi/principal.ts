/**
 * Who asks for a desktop (roadmap#285): a desktop user known by a portal
 * (VdiUser), with its realm and the groups its IdP sent at the last sign-in. The domain
 * (entitlements, assignment, sessions) works on this and never on a ProxCenter
 * User.
 */
export type VdiPrincipal = { vdiUserId: string; tenantId: string; realmId: string; groups: string[] }
