/**
 * The rights check behind the open consoles (roadmap#298): each condition the
 * opening route checked is read again for the named user, a refusal names its
 * cause, a lookup that fails keeps the console open, lookups are shared within
 * a batch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getPrincipal = vi.fn()
const getToken = vi.fn()
const audit = vi.fn()
const findFirst = vi.fn()
const connectionFindUnique = vi.fn()
const vdcFindFirst = vi.fn()
const userHoldsPermission = vi.fn()
const getTenantInfrastructureScope = vi.fn()
const getConnectionById = vi.fn()
const checkTenantGuestsScope = vi.fn()

vi.mock('@/lib/auth/principal', () => ({ getPrincipal: (...a: any[]) => getPrincipal(...a) }))
vi.mock('next-auth/jwt', () => ({ getToken: (...a: any[]) => getToken(...a) }))
vi.mock('@/lib/auth/cookies', () => ({ sessionCookieName: () => 'next-auth.session-token' }))
vi.mock('@/lib/auth/jwtContext', () => ({ loadJwtContext: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: {
  kubernetesCluster: { findFirst: (...a: any[]) => findFirst(...a) },
  connection: { findUnique: (...a: any[]) => connectionFindUnique(...a) },
  vdc: { findFirst: (...a: any[]) => vdcFindFirst(...a) },
} }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => audit(...a) }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: (...a: any[]) => getTenantInfrastructureScope(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionByIdOrNull: (...a: any[]) => getConnectionById(...a) }))
vi.mock('@/lib/vdc/guestScope', () => ({ checkTenantGuestsScope: (...a: any[]) => checkTenantGuestsScope(...a) }))
vi.mock('@/lib/k8s/podAccess/settings', () => ({ isPodAccessEnabled: vi.fn() }))
vi.mock('@/lib/k8s/namespaceScope', () => ({
  namespaceInScope: (scope: any, ns: string) => scope.all || scope.namespaces.has(ns),
}))
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { NODE_CONSOLE: 'node.console', VM_CONSOLE: 'vm.console', K8S_EXEC: 'k8s.exec', CONNECTION_VIEW: 'connection.view' },
  buildVmResourceId: (c: string, n: string, t: string, v: string) => `${c}:${n}:${t}:${v}`,
  userHoldsPermission: (...a: any[]) => userHoldsPermission(...a),
  kubernetesNamespaceScope: vi.fn(),
}))

const mod = await import('./rightsCheck')
const { checkConsoleGrants, parseConsoleGrant, createConsoleGrant, auditRevokedConsole, defaultCheckDeps } = mod

const now = new Date()
const liveSession = { id: 's1', userId: 'u1', createdAt: now, lastSeenAt: now, revokedAt: null, ipAddress: null, userAgent: null }
const ctx = (over: Record<string, unknown> = {}) => ({ enabled: true, tenantId: 'default', tenantEnabled: true, mustEnroll2fa: false, session: liveSession, ...over })

const node = { id: 'g-node', userId: 'u1', sid: 's1', tenantId: 'default', target: { kind: 'node', connectionId: 'c1', node: 'pve1' }, openedAt: 1 }
const guest = { id: 'g-vm', userId: 'u1', sid: 's1', tenantId: 'default', target: { kind: 'guest', connectionId: 'c1', node: 'pve1', type: 'qemu', vmid: '101' }, openedAt: 1 }
const pod = { id: 'g-pod', userId: 'u1', sid: 's1', tenantId: 'default', target: { kind: 'pod', clusterId: 'k1', namespace: 'web', pod: 'shop-1' }, openedAt: 1 }

function deps(over: Record<string, any> = {}) {
  return {
    loadContext: vi.fn(async () => ctx()),
    holdsPermission: vi.fn(async () => true),
    namespaceScope: vi.fn(async () => ({ all: true })),
    podAccessEnabled: vi.fn(async () => true),
    clusterInTenant: vi.fn(async () => true),
    connectionReachable: vi.fn(async () => true),
    tenantKind: vi.fn(async () => 'provider'),
    guestScope: vi.fn(async () => null),
    ...over,
  } as any
}

const verdicts = async (grants: unknown[], d = deps()) => Object.fromEntries(await checkConsoleGrants(grants, d))

beforeEach(() => vi.clearAllMocks())

describe('checkConsoleGrants: the account and the web session', () => {
  it('allows a console whose opener still holds everything', async () => {
    expect(await verdicts([node, guest, pod])).toEqual({
      'g-node': { verdict: 'allowed' }, 'g-vm': { verdict: 'allowed' }, 'g-pod': { verdict: 'allowed' },
    })
  })

  it.each([
    ['account_disabled', { enabled: false }],
    ['tenant_changed', { tenantEnabled: false }],
    ['tenant_changed', { tenantId: 'acme' }],
    ['session_ended', { session: null }],
    ['session_ended', { session: { ...liveSession, revokedAt: now } }],
    ['session_ended', { session: { ...liveSession, lastSeenAt: new Date(0) } }],
    ['enrollment_required', { mustEnroll2fa: true }],
  ])('refuses with %s', async (cause, over) => {
    const d = deps({ loadContext: vi.fn(async () => ctx(over)) })
    expect((await verdicts([node], d))['g-node']).toEqual({ verdict: 'refused', cause })
    expect(d.holdsPermission).not.toHaveBeenCalled()
  })

  it('reads the account once per user and web session in a batch', async () => {
    const d = deps()
    await verdicts([node, guest, pod, { ...node, id: 'other', sid: 's2' }], d)
    expect(d.loadContext).toHaveBeenCalledTimes(2)
  })

  it('keeps the console open when a lookup fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const d = deps({ loadContext: vi.fn(async () => { throw new Error('db down') }) })
    expect((await verdicts([node], d))['g-node']).toEqual({ verdict: 'unknown' })
    error.mockRestore()
  })

  it('refuses what is not a grant, and skips what has no id', async () => {
    expect(await verdicts([{ id: 'bad', userId: 'u1' }, { nope: 1 }, null])).toEqual({ bad: { verdict: 'refused', cause: 'invalid' } })
  })
})

describe('checkConsoleGrants: the target', () => {
  it('checks node.console on the connection, as the shell route does', async () => {
    const d = deps({ holdsPermission: vi.fn(async () => false) })
    expect((await verdicts([node], d))['g-node']).toEqual({ verdict: 'refused', cause: 'permission_removed' })
    expect(d.holdsPermission).toHaveBeenCalledWith('u1', 'default', 'node.console', 'connection', 'c1')
  })

  it('checks vm.console on the guest, then its vDC boundary', async () => {
    const d = deps()
    await verdicts([guest], d)
    expect(d.holdsPermission).toHaveBeenCalledWith('u1', 'default', 'vm.console', 'vm', 'c1:pve1:qemu:101')
    expect(d.guestScope).toHaveBeenCalledWith('default', guest.target)
    const out = deps({ holdsPermission: vi.fn(async () => false) })
    expect((await verdicts([guest], out))['g-vm'].cause).toBe('permission_removed')
  })

  it.each([[403, 'refused'], [404, 'refused'], [503, 'unknown']])('reads a vDC answer %s as %s', async (status, verdict) => {
    const d = deps({ guestScope: vi.fn(async () => status) })
    const v = (await verdicts([guest], d))['g-vm']
    expect(v.verdict).toBe(verdict)
    if (verdict === 'refused') expect(v.cause).toBe('guest_out_of_scope')
  })

  it('refuses a pod terminal on a removed cluster, a switched-off terminal, a lost right or namespace', async () => {
    expect((await verdicts([pod], deps({ clusterInTenant: vi.fn(async () => false) })))['g-pod'].cause).toBe('cluster_removed')
    expect((await verdicts([pod], deps({ podAccessEnabled: vi.fn(async () => false) })))['g-pod'].cause).toBe('pod_access_disabled')
    const none = deps({ namespaceScope: vi.fn(async () => ({ all: false, namespaces: new Set(), projects: [] })) })
    expect((await verdicts([pod], none))['g-pod'].cause).toBe('permission_removed')
    const elsewhere = deps({ namespaceScope: vi.fn(async () => ({ all: false, namespaces: new Set(['api']), projects: [{ id: 'p', name: 'p' }] })) })
    expect((await verdicts([pod], elsewhere))['g-pod'].cause).toBe('namespace_out_of_scope')
    const inside = deps({ namespaceScope: vi.fn(async () => ({ all: false, namespaces: new Set(['web']), projects: [{ id: 'p', name: 'p' }] })) })
    expect((await verdicts([pod], inside))['g-pod'].verdict).toBe('allowed')
    expect(inside.namespaceScope).toHaveBeenCalledWith('u1', 'k8s.exec', 'k1', 'default')
  })

  it('refuses a node shell to a vDC tenant, as the shell route does', async () => {
    const d = deps({ tenantKind: vi.fn(async () => 'iaas') })
    expect((await verdicts([node], d))['g-node']).toEqual({ verdict: 'refused', cause: 'permission_removed' })
    expect(d.holdsPermission).not.toHaveBeenCalled()
    const msp = deps({ tenantKind: vi.fn(async () => 'msp') })
    expect((await verdicts([node], msp))['g-node'].verdict).toBe('allowed')
  })

  it('refuses a node shell or a guest console once the connection is out of reach', async () => {
    const d = deps({ connectionReachable: vi.fn(async () => false) })
    expect(await verdicts([node, guest], d)).toEqual({
      'g-node': { verdict: 'refused', cause: 'connection_removed' },
      'g-vm': { verdict: 'refused', cause: 'connection_removed' },
    })
    expect(d.connectionReachable).toHaveBeenCalledWith('u1', 'default', 'c1')
    expect(d.guestScope).not.toHaveBeenCalled()
  })

  it('makes each lookup once per batch, whatever the number of consoles', async () => {
    const d = deps()
    await verdicts([node, { ...node, id: 'n2' }, guest, { ...guest, id: 'v2' }], d)
    expect(d.connectionReachable).toHaveBeenCalledTimes(1)
    expect(d.tenantKind).toHaveBeenCalledTimes(1)
    expect(d.holdsPermission).toHaveBeenCalledTimes(2)
    expect(d.guestScope).toHaveBeenCalledTimes(1)
  })

  it('reads the pod terminal switch once per batch', async () => {
    const d = deps()
    await verdicts([pod, { ...pod, id: 'p2' }, { ...pod, id: 'p3' }], d)
    expect(d.podAccessEnabled).toHaveBeenCalledTimes(1)
  })
})

describe('parseConsoleGrant', () => {
  it('keeps a well-formed grant and its target only', () => {
    expect(parseConsoleGrant({ ...guest, extra: 1, userEmail: 'a@b.c' })).toEqual({ ...guest, userEmail: 'a@b.c' })
  })

  it.each([
    ['an unknown kind', { ...node, target: { kind: 'storage' } }],
    ['a node without its node', { ...node, target: { kind: 'node', connectionId: 'c1' } }],
    ['a guest of an unknown type', { ...guest, target: { ...guest.target, type: 'vmware' } }],
    ['a guest with a non-numeric vmid', { ...guest, target: { ...guest.target, vmid: '1; rm' } }],
    ['a pod without namespace', { ...pod, target: { kind: 'pod', clusterId: 'k1', pod: 'x' } }],
    ['no sid', { ...node, sid: '' }],
    ['no user', { ...node, userId: undefined }],
  ])('refuses %s', (_label, raw) => {
    expect(parseConsoleGrant(raw)).toBeNull()
  })

  it('fills a missing openedAt', () => {
    expect(parseConsoleGrant({ ...node, openedAt: 'x' })?.openedAt).toEqual(expect.any(Number))
  })
})

describe('createConsoleGrant', () => {
  const req = new Request('http://localhost/api')

  it('names the session user, its web session and tenant', async () => {
    getPrincipal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', userEmail: 'a@b.c', tenantId: 'acme' } })
    getToken.mockResolvedValue({ sid: 's9' })
    const g = await createConsoleGrant(req, node.target as any)
    expect(g).toMatchObject({ userId: 'u1', userEmail: 'a@b.c', sid: 's9', tenantId: 'acme', target: node.target })
    expect(g?.id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('gives no grant to an API token, an anonymous caller or a cookie without sid', async () => {
    getPrincipal.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 'default' } })
    expect(await createConsoleGrant(req, node.target as any)).toBeNull()
    getPrincipal.mockResolvedValue({ ok: false })
    expect(await createConsoleGrant(req, node.target as any)).toBeNull()
    getPrincipal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 'default' } })
    getToken.mockResolvedValue({})
    expect(await createConsoleGrant(req, node.target as any)).toBeNull()
  })
})

describe('auditRevokedConsole', () => {
  it('writes the closing row of a node shell and of a guest console under the opener', async () => {
    await auditRevokedConsole({ ...node, userEmail: 'a@b.c' } as any, 'account_disabled')
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'console.close', category: 'nodes', resourceType: 'node', resourceId: 'pve1', userId: 'u1', userEmail: 'a@b.c', tenantId: 'default',
      details: expect.objectContaining({ reason: 'revoked', cause: 'account_disabled', connectionId: 'c1' }),
    }))
    await auditRevokedConsole({ ...guest, target: { ...guest.target, type: 'lxc' } } as any, 'permission_removed')
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'containers', resourceType: 'lxc', resourceId: '101' }))
  })

  it('leaves the pod terminal to its end report', async () => {
    await auditRevokedConsole(pod as any, 'permission_removed')
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('default lookups', () => {
  it('finds the cluster in the tenant', async () => {
    findFirst.mockResolvedValue({ id: 'k1' })
    expect(await defaultCheckDeps.clusterInTenant('k1', 'default')).toBe(true)
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'k1', tenantId: 'default' }, select: { id: true } })
    findFirst.mockResolvedValue(null)
    expect(await defaultCheckDeps.clusterInTenant('k1', 'default')).toBe(false)
  })

  it('reaches the connection as getConnectionById does at opening', async () => {
    const reach = (u: string, t: string) => defaultCheckDeps.connectionReachable(u, t, 'c1')
    connectionFindUnique.mockResolvedValue(null)
    expect(await reach('u1', 'acme')).toBe(false)
    connectionFindUnique.mockResolvedValue({ tenantId: 'acme' })
    expect(await reach('u1', 'acme')).toBe(true)
    connectionFindUnique.mockResolvedValue({ tenantId: null })
    expect(await reach('u1', 'default')).toBe(true)
    // Another tenant's connection: an enabled vDC on it, nothing else.
    connectionFindUnique.mockResolvedValue({ tenantId: 'default' })
    vdcFindFirst.mockResolvedValue(null)
    expect(await reach('u1', 'acme')).toBe(false)
    vdcFindFirst.mockResolvedValue({ id: 'vdc1' })
    expect(await reach('u1', 'acme')).toBe(true)
    expect(vdcFindFirst).toHaveBeenLastCalledWith({ where: { tenantId: 'acme', connectionId: 'c1', enabled: true }, select: { id: true } })
    // The provider on an MSP's connection: connection.view on it.
    connectionFindUnique.mockResolvedValue({ tenantId: 'msp-1' })
    userHoldsPermission.mockResolvedValue(false)
    expect(await reach('u1', 'default')).toBe(false)
    userHoldsPermission.mockResolvedValue(true)
    expect(await reach('u1', 'default')).toBe(true)
    expect(userHoldsPermission).toHaveBeenLastCalledWith('u1', 'default', 'connection.view', 'connection', 'c1')
  })

  it('hands the account, permission, namespace and switch lookups to their modules', async () => {
    const { loadJwtContext } = await import('@/lib/auth/jwtContext')
    const { kubernetesNamespaceScope } = await import('@/lib/rbac')
    const { isPodAccessEnabled } = await import('@/lib/k8s/podAccess/settings')
    vi.mocked(loadJwtContext).mockResolvedValue(ctx() as any)
    vi.mocked(kubernetesNamespaceScope).mockResolvedValue({ all: false, namespaces: new Set(['web']) } as any)
    vi.mocked(isPodAccessEnabled).mockResolvedValue(false)
    userHoldsPermission.mockResolvedValue(true)
    expect(await defaultCheckDeps.loadContext('u1', 's1')).toEqual(ctx())
    expect(loadJwtContext).toHaveBeenCalledWith('u1', 's1')
    expect(await defaultCheckDeps.holdsPermission('u1', 'default', 'node.console' as any, 'connection', 'c1')).toBe(true)
    expect(userHoldsPermission).toHaveBeenCalledWith('u1', 'default', 'node.console', 'connection', 'c1')
    expect(await defaultCheckDeps.namespaceScope('u1', 'k1', 'default')).toEqual({ all: false, namespaces: new Set(['web']) })
    expect(kubernetesNamespaceScope).toHaveBeenCalledWith('u1', 'k1', 'default')
    expect(await defaultCheckDeps.podAccessEnabled()).toBe(false)
  })

  it('reads the tenant kind', async () => {
    getTenantInfrastructureScope.mockResolvedValue({ kind: 'msp' })
    expect(await defaultCheckDeps.tenantKind('acme')).toBe('msp')
  })

  it('reads a connection gone from a vDC tenant as outside its scope', async () => {
    getTenantInfrastructureScope.mockResolvedValue({ kind: 'iaas' })
    getConnectionById.mockResolvedValue(null)
    expect(await defaultCheckDeps.guestScope('acme', guest.target as any)).toBe(404)
    expect(checkTenantGuestsScope).not.toHaveBeenCalled()
  })

  it('reads the vDC boundary only for a vDC tenant, node change accepted', async () => {
    getTenantInfrastructureScope.mockResolvedValue({ kind: 'provider' })
    expect(await defaultCheckDeps.guestScope('default', guest.target as any)).toBeNull()
    expect(getConnectionById).not.toHaveBeenCalled()
    const infra = { kind: 'iaas' }
    getTenantInfrastructureScope.mockResolvedValue(infra)
    getConnectionById.mockResolvedValue({ id: 'c1' })
    checkTenantGuestsScope.mockResolvedValue({ status: 404 })
    expect(await defaultCheckDeps.guestScope('acme', guest.target as any)).toBe(404)
    expect(checkTenantGuestsScope).toHaveBeenCalledWith('acme', { id: 'c1' }, 'c1', 'qemu', null, ['101'], true, infra)
    checkTenantGuestsScope.mockResolvedValue(null)
    expect(await defaultCheckDeps.guestScope('acme', guest.target as any)).toBeNull()
  })
})
