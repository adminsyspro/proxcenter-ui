import { describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const rbac = vi.hoisted(() => ({ held: [] as string[] }))
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: (p: string) => rbac.held.includes(p) }) }))

import { usePermittedUrl } from './usePermittedUrl'

describe('usePermittedUrl', () => {
  it('hands the url back with the permission', () => {
    rbac.held = ['connection.view']
    expect(renderHook(() => usePermittedUrl('/api/v1/tasks/running', 'connection.view')).result.current).toBe('/api/v1/tasks/running')
  })

  it('is null without it, or before the rights are known', () => {
    rbac.held = ['k8s.view']
    expect(renderHook(() => usePermittedUrl('/api/v1/tasks/running', 'connection.view')).result.current).toBeNull()
  })

  it('stays null for a key the caller already turned off', () => {
    rbac.held = ['connection.view']
    expect(renderHook(() => usePermittedUrl(null, 'connection.view')).result.current).toBeNull()
  })
})
