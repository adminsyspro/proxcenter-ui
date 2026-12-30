'use client'

import { useRBAC } from '@/contexts/RBACContext'

/**
 * `url` when the caller holds `permission`, else null: an SWR key that fetches
 * nothing. A route that would refuse is not called (a user with Kubernetes
 * rights only sent a dozen 403 per page), nor before the rights are known.
 */
export function usePermittedUrl(url: string | null, permission: string): string | null {
  const { hasPermission } = useRBAC()
  return url && hasPermission(permission) ? url : null
}
