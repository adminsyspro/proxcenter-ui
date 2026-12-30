import type { CredentialsAnswer } from '@/lib/auth/credentialsNotice'
import type { UserRoleEntry } from '@/lib/rbac/userRoleSummary'

/** One membership of a user, as GET /api/v1/users lists it. */
export interface UserTenant {
  id: string
  name: string
  isDefault: boolean
}

/** One row of GET /api/v1/users. */
export interface UserRow {
  id: string
  email: string
  name: string | null
  role: string
  auth_provider: string
  local_login_allowed: boolean
  enabled: boolean
  totp_enabled: boolean
  require_2fa_enrollment: boolean
  last_login_at: string | null
  created_at: string
  updated_at: string
  is_super_admin: boolean
  active_session_count: number
  tenants: UserTenant[]
}

export interface UsersResponse {
  data?: UserRow[]
}

/** What the role picker needs of a role: an option of GET /api/v1/rbac/roles, or a role the user holds. */
export interface RoleChoice {
  id: string
  name: string
  color: string | null
  is_system: boolean
  description?: string | null
}

/** One row of GET /api/v1/rbac/assignments. */
export interface RoleAssignmentRow {
  id: string
  user: { id: string; email: string; name: string | null }
  role: { id: string; name: string; color: string | null; is_system: boolean }
  tenant_id: string
  tenant_name: string | null
  scope_type: string
  scope_target: string | null
}

/** A role a user holds, read from its assignment. */
export interface UserRole extends RoleChoice, Omit<UserRoleEntry, keyof RoleChoice> {
  scope_type: string
  scope_target: string | null
}

export type UserWithRoles = UserRow & { roles: UserRole[] }

/** Answer of POST /api/v1/users and PATCH /api/v1/users/[id]. */
export interface SaveUserResponse {
  data?: { id: string; email?: string } & NonNullable<CredentialsAnswer>
  error?: string
}

/** The error body of the 2FA admin routes. */
export interface TwoFactorError {
  error?: string
  code?: string
}

/** One row of GET /api/v1/users/[id]/api-tokens. */
export interface CreatorApiToken {
  id: string
  name: string
  token_prefix: string
  last_used_at: string | null
}

/** One row of GET /api/v1/admin/sessions. */
export interface AdminSessionRow {
  id: string
  userId: string
  userEmail: string
  tenantName: string
  createdAt: string
  lastSeenAt: string
  ipAddress: string | null
  browser: string | null
  os: string | null
  current: boolean
}

export interface AdminSessionsResponse {
  data?: AdminSessionRow[]
  truncated?: boolean
}
