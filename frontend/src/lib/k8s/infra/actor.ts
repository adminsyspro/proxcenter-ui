import { getRBACContext } from '@/lib/rbac'

/** The name kept with what was done: the signed-in user, or the API token. */
export async function actorName(): Promise<string> {
  const principal = (await getRBACContext())?.principal
  return principal?.userEmail || (principal?.tokenId ? `API token ${principal.tokenId}` : 'unknown')
}
