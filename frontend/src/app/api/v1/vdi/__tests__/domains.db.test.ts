/**
 * roadmap#285: the Active Directories the provider describes and lends. The
 * audit rows are real ones, written by the real wrapper: no secret in them, nor
 * in any answer.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, pool, resetVdi } from './vdiFixtures'

vi.hoisted(() => { process.env.APP_SECRET ||= 'domains-route-test' })
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/vdi/guard', async (io) => {
  const real = await io<typeof import('@/lib/vdi/guard')>()
  const gate = async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user })
  return { ...real, requireVdiManage: gate }
})

const list = await import('../domains/route')
const one = await import('../domains/[domainId]/route')
const trial = await import('../domains/test/route')
const { decryptSecret } = await import('@/lib/crypto/secret')
const { withStoredDirectory } = await import('@/lib/vdi/directorySignIn')
const { privateKeyPem } = await import('@/lib/tls/x509')
const { BIND_PASSWORD, BIND_USER, DIRECTORY_TEXT, FakeDirectory, makeAuthority, makeCertificate, OU } = await import('@/lib/vdi/__tests__/fakeDirectory')

const ad = new FakeDirectory()
let ca: Awaited<ReturnType<typeof makeAuthority>>
let otherCa: typeof ca
const NEW_PASSWORD = 'An0ther-Secret?'
/** Every answer of a test, as text. */
let answers = ''

const call = async (handler: unknown, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown, domainId?: string) => {
  const text = body === undefined ? undefined : JSON.stringify(body)
  const res = await callRoute(handler as any, {
    method, ...(domainId && { params: { domainId } }),
    // With its length, as from a browser: the audit wrapper only reads such a body.
    ...(text !== undefined && { body: text, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } }),
  })
  const answer = await res.text()
  answers += answer
  return { status: res.status, json: JSON.parse(answer) }
}
const body = (over: Record<string, unknown> = {}) => ({
  name: 'Corp', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test'], caPem: ca.pem, bindUser: BIND_USER, bindPassword: BIND_PASSWORD, computersOu: OU, tenantIds: ['msp'], ...over,
})
const create = (over?: Record<string, unknown>) => call(list.POST, 'POST', body(over))
const patch = (id: string, change: unknown) => call(one.PATCH, 'PATCH', change, id)
const remove = (id: string) => call(one.DELETE, 'DELETE', undefined, id)
const attempt = (over?: Record<string, unknown>) => call(trial.POST, 'POST', body(over))
const get = async () => (await call(list.GET, 'GET')).json.data
const stored = () => prismaTest.vdiDomain.findFirstOrThrow({ include: { tenants: true } })
const audits = () => prismaTest.auditLog.findMany({ where: { action: { startsWith: 'vdi.domain.' } }, orderBy: { timestamp: 'asc' } })
const asTenant = () => { access.user = { id: 'mspadmin', tenantId: 'msp' } }

beforeAll(async () => {
  ;[ca, otherCa] = await Promise.all([makeAuthority('Corp CA'), makeAuthority('Another CA')])
  await ad.listen('dc1.corp.test', await makeCertificate(ca, 'dc1.corp.test'))
  await ad.listen('rogue.corp.test', await makeCertificate(ca, 'rogue.corp.test'))
  ad.hook({ connectTimeout: 400, timeout: 400 })
})
afterAll(async () => {
  await ad.close()
  await prismaTest.auditLog.deleteMany({ where: { action: { startsWith: 'vdi.domain.' } } })
})
beforeEach(async () => {
  answers = ''
  ad.reset()
  await prismaTest.auditLog.deleteMany({ where: { action: { startsWith: 'vdi.domain.' } } })
  await resetVdi()
})
// Whatever the test did.
afterEach(async () => {
  const told = answers + JSON.stringify(await prismaTest.auditLog.findMany())
  for (const secret of [BIND_PASSWORD, NEW_PASSWORD, DIRECTORY_TEXT, 'PRIVATE KEY', 'bindPasswordEnc']) expect(told).not.toContain(secret)
})

describe('describing a domain', () => {
  it('stores it, its password encrypted, and never gives the password back', async () => {
    const r = await create({ dnsName: 'Corp.TEST', controllers: ['DC1.corp.test', 'dc2.corp.test', 'dc1.corp.test'], computersOu: 'ou=VDI, dc=corp, dc=test' })
    expect(r.status).toBe(201)
    const row = await stored()
    expect(r.json.data).toEqual({
      id: row.id, name: 'Corp', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test', 'dc2.corp.test'], caPem: `${ca.pem.trim()}\n`,
      bindUser: BIND_USER, hasPassword: true, computersOu: 'OU=VDI,DC=corp,DC=test', tenants: [{ id: 'msp', name: 'MSP' }], state: { status: 'unknown', unusable: [] },
    })
    expect(row.bindPasswordEnc).not.toContain(BIND_PASSWORD)
    expect(decryptSecret(row.bindPasswordEnc)).toBe(BIND_PASSWORD)
    expect(await get()).toEqual([r.json.data])
    expect(await audits()).toMatchObject([{ action: 'vdi.domain.create', category: 'vdi', resourceType: 'vdi_domain', resourceId: row.id, resourceName: 'Corp', status: 'success' }])
  })

  it.each([
    ['no controller', { controllers: [] }],
    ['nine controllers', { controllers: Array.from({ length: 9 }, (_, i) => `dc${i}.corp.test`) }],
    ['a controller with a port', { controllers: ['dc1.corp.test:636'] }],
    ['a controller as a URL', { controllers: ['ldaps://dc1.corp.test'] }],
    ['a controller as an address', { controllers: ['10.0.0.1'] }],
    ['a controller as a short address', { controllers: ['10.1'] }],
    ['a controller as an IPv6 address', { controllers: ['fe80::1'] }],
    ['a domain that is no DNS name', { dnsName: 'corp test' }],
    ['no NetBIOS name', { netbiosName: '' }],
    ['a long NetBIOS name', { netbiosName: 'ABCDEFGHIJKLMNOP' }],
    ...['\\', '/', ':', '*', '?', '"', '<', '>', '|', '@', ' ', '.'].map(c => [`a NetBIOS name with ${c}`, { netbiosName: `A${c}B` }] as [string, object]),
    ['an OU that is no name', { computersOu: 'VDI' }],
    ['a CA that is no certificate', { caPem: 'hello' }],
    ['no password', { bindPassword: '' }],
    ['a user that is a sign-in mechanism', { bindUser: 'EXTERNAL' }],
    ['something unknown', { verifyCertificate: false }],
  ])('refuses %s', async (_what, over) => {
    expect(await create(over as Record<string, unknown>)).toMatchObject({ status: 400, json: { error: 'invalid_input' } })
    expect(await prismaTest.vdiDomain.count()).toBe(0)
  })

  it('refuses an OU of another domain, a name in use and a tenant nobody knows, or that is the provider', async () => {
    expect(await create({ computersOu: 'OU=VDI,DC=other,DC=test' })).toEqual({ status: 400, json: { error: 'ou_outside_domain' } })
    for (const id of ['nobody', 'default']) expect(await create({ tenantIds: [id] })).toEqual({ status: 400, json: { error: 'tenant_not_found' } })
    expect((await create()).status).toBe(201)
    expect(await create()).toEqual({ status: 409, json: { error: 'name_taken' } })
  })

  it('refuses a private key pasted with the CA, and keeps it out of the journal', async () => {
    const key = await privateKeyPem(ca.keys.privateKey)
    expect((await create({ caPem: `${ca.pem}\n${key}` })).status).toBe(400)
    expect(JSON.stringify(await prismaTest.auditLog.findMany())).not.toContain(key.split('\n')[1])
    expect(await audits()).toMatchObject([{ action: 'vdi.domain.create', status: 'failure', errorMessage: 'invalid_input', details: { fields: ['caPem'] } }])
  })
})

describe('the generic row of the audit wrapper', () => {
  /** A request as sent, a private key in the wrong field. */
  const requests = async () => {
    const pasted = { caPem: `${ca.pem}\n${await privateKeyPem(ca.keys.privateKey)}` }
    return [() => create(pasted), () => patch('x', body(pasted)), () => attempt(pasted)]
  }
  const rows = async () => {
    const written = await audits()
    // `afterEach` looks for the key in every row.
    for (const row of written) expect(Object.keys(row.details as object).sort()).toEqual(['httpStatus', 'method', 'params', 'query', 'route'])
    return written.map(r => [r.action, r.status, (r.details as any).httpStatus])
  }
  const each = (status: number) => ['create', 'update', 'test'].map(a => [`vdi.domain.${a}`, 'failure', status])

  it('says a 403 without the request', async () => {
    asTenant()
    for (const send of await requests()) expect((await send()).status).toBe(403)
    expect(await rows()).toEqual(each(403))
  })

  it('says a 500 without the request', async () => {
    for (const send of await requests()) {
      Object.defineProperty(access, 'denied', { configurable: true, get: () => { throw new Error('boom') } })
      try {
        await expect(send()).rejects.toThrow('boom')
      } finally {
        Object.defineProperty(access, 'denied', { configurable: true, writable: true, enumerable: true, value: null })
      }
    }
    expect(await rows()).toEqual(each(500))
  })
})

describe('changing a domain', () => {
  let id = ''
  beforeEach(async () => { id = (await create()).json.data.id })

  it('changes what is sent, keeps the password when none is typed, and journals the change', async () => {
    const before = (await stored()).bindPasswordEnc
    // As the dialog sends it: everything, the password left empty.
    const { tenantIds: _, ...typed } = body({ name: 'Corp 2', netbiosName: 'CORP2' })
    const r = await patch(id, { ...typed, withdrawFrom: ['msp'], bindPassword: '' })
    expect(r).toMatchObject({ status: 200, json: { data: { name: 'Corp 2', netbiosName: 'CORP2', hasPassword: true, tenants: [] } } })
    expect((await stored()).bindPasswordEnc).toBe(before)
    expect((await audits()).at(-1)).toMatchObject({ action: 'vdi.domain.update', resourceId: id, details: { changes: { name: 'Corp 2', netbiosName: 'CORP2', tenantIds: [] } } })
  })

  it('takes a new password and says so without it', async () => {
    expect((await patch(id, { bindPassword: NEW_PASSWORD })).status).toBe(200)
    expect(decryptSecret((await stored()).bindPasswordEnc)).toBe(NEW_PASSWORD)
    expect((await audits()).at(-1)?.details).toEqual({ changes: { bindPassword: 'replaced' } })
  })

  it.each([
    ['controllers', () => ({ controllers: ['dc1.corp.test', 'rogue.corp.test'] })],
    ['CA', () => ({ caPem: otherCa.pem })],
    ['absence of a CA', () => ({ caPem: null })],
    ['bind user', () => ({ bindUser: 'other@corp.test' })],
  ])('wants the password again for other %s', async (_what, change) => {
    const before = await stored()
    for (const typed of [{}, { bindPassword: '' }]) expect(await patch(id, { ...change(), ...typed })).toEqual({ status: 400, json: { error: 'password_required' } })
    expect(await stored()).toEqual(before)
    expect((await patch(id, { ...change(), bindPassword: NEW_PASSWORD })).status).toBe(200)
    expect(decryptSecret((await stored()).bindPasswordEnc)).toBe(NEW_PASSWORD)
  })

  it('checks the OU against the domain as they would be stored', async () => {
    expect(await patch(id, { dnsName: 'other.test' })).toEqual({ status: 400, json: { error: 'ou_outside_domain' } })
    expect((await patch(id, { dnsName: 'other.test', computersOu: 'OU=VDI,DC=other,DC=test' })).status).toBe(200)
  })

  it('refuses a name in use, a tenant nobody knows and a domain that is not there', async () => {
    await create({ name: 'Other' })
    expect(await patch(id, { name: 'Other' })).toEqual({ status: 409, json: { error: 'name_taken' } })
    expect(await patch('nothing', { name: 'x' })).toEqual({ status: 404, json: { error: 'not_found' } })
    expect(await remove('nothing')).toEqual({ status: 404, json: { error: 'not_found' } })
  })

  it('lends to some and withdraws from others, whatever loans were made meanwhile', async () => {
    await prismaTest.tenant.create({ data: { id: 'other', name: 'Other', slug: 'other', operatingModel: 'iaas', createdAt: new Date(), updatedAt: new Date() } as any })
    // Another admin, since the dialog was opened.
    await patch(id, { lendTo: ['other'] })
    const r = await patch(id, { lendTo: ['other'], withdrawFrom: ['msp', 'nobody'] })
    expect(r.json.data.tenants.map((x: any) => x.id)).toEqual(['other'])
    expect((await audits()).at(-1)?.details).toEqual({ changes: { tenantIds: ['other'] } })
    expect(await patch(id, { lendTo: ['nobody'] })).toEqual({ status: 400, json: { error: 'tenant_not_found' } })
    expect(await patch(id, { lendTo: ['default'] })).toEqual({ status: 400, json: { error: 'tenant_not_found' } })
    await pool({ id: 'p2', name: 'support', tenantId: 'other', domainId: id })
    expect(await patch(id, { withdrawFrom: ['other'] })).toEqual({ status: 409, json: { error: 'domain_in_use', pools: ['support'] } })
    await resetVdi()
    await prismaTest.tenant.delete({ where: { id: 'other' } })
  })

  it('takes no whole set of loans: it would undo what another admin has just lent', async () => {
    expect(await patch(id, { tenantIds: [] })).toMatchObject({ status: 400, json: { error: 'invalid_input' } })
    expect((await stored()).tenants.map(l => l.tenantId)).toEqual(['msp'])
  })

  it('keeps what a pool stands on while it uses the domain', async () => {
    await pool({ id: 'p2', name: 'support', tenantId: 'msp', vdcId: 'vdc-msp', domainId: id })
    await pool({ id: 'p1', name: 'sales', domainId: id })
    await pool({ id: 'p3', name: 'elsewhere' })
    const inUse = (...pools: string[]) => ({ status: 409, json: { error: 'domain_in_use', pools } })
    expect(await remove(id)).toEqual(inUse('sales', 'support'))
    expect(await patch(id, { computersOu: 'OU=New,DC=corp,DC=test' })).toEqual(inUse('sales', 'support'))
    expect(await patch(id, { dnsName: 'other.test', computersOu: 'OU=VDI,DC=other,DC=test' })).toEqual(inUse('sales', 'support'))
    expect(await patch(id, { withdrawFrom: ['msp'] })).toEqual(inUse('support'))
    // Everything else, and the same values again, may change.
    const { tenantIds, ...typed } = body({ name: 'Corp 2' })
    expect((await patch(id, { ...typed, lendTo: tenantIds, bindPassword: '' })).status).toBe(200)

    await prismaTest.vdiPool.deleteMany({})
    expect((await patch(id, { withdrawFrom: ['msp'] })).status).toBe(200)
    expect(await remove(id)).toEqual({ status: 200, json: { data: { id } } })
    expect(await prismaTest.vdiDomain.count()).toBe(0)
    expect((await audits()).at(-1)).toMatchObject({ action: 'vdi.domain.delete', resourceId: id, resourceName: 'Corp 2', status: 'success' })
  })
})

describe('trying a domain', () => {
  it('tries what is typed, before anything is saved', async () => {
    const r = await attempt({ name: '', netbiosName: '' })
    expect(r).toMatchObject({ status: 200, json: { data: { ok: true, controller: 'dc1.corp.test', names: { dnsName: 'corp.test', netbiosName: 'CORP' }, leftover: null } } })
    expect(r.json.data.steps.at(-1)).toEqual({ step: 'delete', ok: true })
    expect(await prismaTest.vdiDomain.count()).toBe(0)
    expect(await audits()).toMatchObject([{ action: 'vdi.domain.test', resourceName: 'corp.test', status: 'success', details: { controller: 'dc1.corp.test', leftover: null } }])
  })

  it('answers 200 with the step that failed, journaled as a failure', async () => {
    const r = await attempt({ bindPassword: NEW_PASSWORD })
    expect(r).toMatchObject({ status: 200, json: { data: { ok: false } } })
    expect(r.json.data.steps.at(-1)).toEqual({ step: 'sign_in', ok: false, code: 'ad_bind_refused' })
    expect(await audits()).toMatchObject([{ status: 'failure', errorMessage: 'ad_bind_refused' }])
  })

  it('uses the stored password of a saved domain, for the address it was typed for only', async () => {
    const { id } = (await create()).json.data
    expect((await attempt({ id, bindPassword: '' })).json.data.ok).toBe(true)
    expect((await audits()).at(-1)).toMatchObject({ action: 'vdi.domain.test', resourceId: id })
    ad.binds = []
    for (const change of [{ controllers: ['rogue.corp.test'] }, { caPem: otherCa.pem }, { bindUser: 'other@corp.test' }]) {
      expect(await attempt({ id, bindPassword: '', ...change })).toEqual({ status: 400, json: { error: 'password_required' } })
    }
    expect(ad.binds).toEqual([])
    expect((await attempt({ id, controllers: ['rogue.corp.test'] })).json.data).toMatchObject({ ok: true, controller: 'rogue.corp.test' })
  })

  it('says a saved domain works again only when it was tried as it is saved: a refused account is not tried otherwise', async () => {
    await create()
    const before = await stored()
    const same = { id: before.id, bindPassword: '' }
    ad.fault = op => (op === 'bind' ? 49 : undefined)
    await attempt(same)
    ad.fault = () => undefined
    await attempt()
    await attempt({ ...same, bindPassword: BIND_PASSWORD })
    await attempt({ ...same, computersOu: `OU=Other,${OU}` })
    expect((await stored()).updatedAt).toEqual(before.updatedAt)
    expect((await attempt(same)).json.data.ok).toBe(true)
    const after = await stored()
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null })
  })

  it('wants a password when nothing is stored, or when what is stored cannot be read', async () => {
    const required = { status: 400, json: { error: 'password_required' } }
    expect(await attempt({ bindPassword: '' })).toEqual(required)
    const { id } = (await create()).json.data
    await prismaTest.vdiDomain.update({ where: { id }, data: { bindPasswordEnc: 'lost' } })
    expect(await attempt({ id, bindPassword: '' })).toEqual(required)
    expect(await attempt({ id: 'nothing', bindPassword: '' })).toEqual({ status: 404, json: { error: 'not_found' } })
  })

  it('refuses what could not be saved either', async () => {
    expect((await attempt({ controllers: ['dc1.corp.test:389'] })).status).toBe(400)
    expect(await attempt({ computersOu: 'OU=VDI,DC=other,DC=test' })).toEqual({ status: 400, json: { error: 'ou_outside_domain' } })
    expect(ad.binds).toEqual([])
  })
})

describe('a tenant', () => {
  it('sees the id and the name of the domains lent to it, nothing else', async () => {
    const lent = (await create()).json.data
    await create({ name: 'Not lent', tenantIds: [] })
    asTenant()
    expect(await get()).toEqual([{ id: lent.id, name: 'Corp' }])
  })

  it('gets 403 for everything else, and changes nothing', async () => {
    const { id } = (await create()).json.data
    const before = await stored()
    ad.binds = []
    asTenant()
    const forbidden = { status: 403, json: { error: 'forbidden' } }
    expect(await create({ name: 'Mine' })).toEqual(forbidden)
    expect(await patch(id, { name: 'Mine' })).toEqual(forbidden)
    expect(await remove(id)).toEqual(forbidden)
    expect(await attempt()).toEqual(forbidden)
    expect(await attempt({ id, bindPassword: '' })).toEqual(forbidden)
    expect(await stored()).toEqual(before)
    expect(ad.binds).toEqual([])
  })

  it('hands back the guard refusal', async () => {
    const refusal = () => { access.denied = Response.json({ error: 'whole_tenant_required' }, { status: 403 }) }
    for (const asked of [() => call(list.GET, 'GET'), () => create(), () => patch('x', {}), () => remove('x'), () => attempt()]) {
      refusal()
      expect(await asked()).toEqual({ status: 403, json: { error: 'whole_tenant_required' } })
    }
  })
})

describe('the state of a domain', () => {
  const use = async () => {
    const { tenants: _t, ...d } = await stored()
    return withStoredDirectory(d, async () => 'in').catch(e => e.code)
  }

  it('is told to the provider alone, and never written in its row: that would lift the refusal, and lock the account', async () => {
    await create()
    ad.passwords.set(BIND_USER, 'changed in the directory')
    const before = await stored()
    expect(await use()).toBe('ad_bind_refused')
    await vi.waitFor(async () => expect((await audits()).map(a => [a.action, a.tenantId, a.status, a.errorMessage])).toContainEqual(['vdi.domain.unavailable', 'default', 'failure', 'ad_bind_refused']))
    expect((await get())[0].state).toMatchObject({ status: 'trouble', code: 'ad_bind_refused' })
    expect((await stored()).updatedAt).toEqual(before.updatedAt)
    // Read as often as one likes: the account is not tried for it.
    for (let i = 0; i < 3; i++) await get()
    expect(ad.binds).toHaveLength(1)
    asTenant()
    expect(await get()).toEqual([{ id: before.id, name: 'Corp' }])
  })
})
