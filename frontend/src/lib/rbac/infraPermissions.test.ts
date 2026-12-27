import { describe, expect, it } from 'vitest'

import { INFRA_VIEW_PERMISSIONS } from './infraPermissions'
import { deriveRbacInfraScope } from './infraScope'
import { PERMISSIONS } from './index'

const grant = (scopeType: string, scopeTarget: string | null, ...permissions: string[]) => ({ scopeType, scopeTarget, permissions: new Set(permissions) })
const scopeOf = (...byScope: ReturnType<typeof grant>[]) => deriveRbacInfraScope({ superAdmin: false, byScope }, INFRA_VIEW_PERMISSIONS)
const onOneVm = grant('vm', 'c1:pve1:qemu:101', PERMISSIONS.VM_VIEW)

describe('the permissions that open the infrastructure tree', () => {
  it('are permissions of the catalogue', () => {
    const known = new Set<string>(Object.values(PERMISSIONS))
    expect(INFRA_VIEW_PERMISSIONS.filter(p => !known.has(p))).toEqual([])
  })

  // A role granted everywhere for something else must not lift the perimeter
  // of a role granted on one guest.
  it.each(['k8s.view', 'alerts.view', 'reports.view'])('a global role with %s only leaves the other grants their scope', permission => {
    const scope = scopeOf(onOneVm, grant('global', null, permission))
    expect(scope).not.toBeNull()
    expect([...scope!.fullConnections]).toEqual([])
    expect([...scope!.nodesByConnection.get('c1')!]).toEqual(['pve1'])
  })

  it.each([...INFRA_VIEW_PERMISSIONS])('a global role with %s sees the whole tree', permission => {
    expect(scopeOf(onOneVm, grant('global', null, permission))).toBeNull()
  })
})
