// The rows of the SSO group mapping forms (roadmap#59).

import { pickRowExtras, PROTECTED_SSO_ROLE_IDS, type MappingRowExtras } from '@/lib/auth/groupMapping'

/**
 * A row with its group renamed. Typing a `*` makes it a pattern; a row saved
 * with one before patterns existed stays literal until someone edits it.
 */
export function renameMappingGroup<R extends { group: string } & MappingRowExtras>(row: R, group: string): R {
  return { ...row, group, pattern: group.includes('*') ? true : undefined }
}

/** Whether the role of a row can be narrowed: the wildcard roles ignore scopes. */
export function roleTakesScope(role: string): boolean {
  return !PROTECTED_SSO_ROLE_IDS.includes(role)
}

/** A row with another role, without the scope that role would ignore. */
export function changeMappingRole<R extends { role: string } & MappingRowExtras>(row: R, role: string): R {
  return roleTakesScope(role) ? { ...row, role } : { ...row, role, scope: undefined, target: undefined }
}

/** The extras of a row as saved, its target trimmed. */
export function savedExtras(row: MappingRowExtras): MappingRowExtras {
  return pickRowExtras({ ...row, target: row.target?.trim() })
}
