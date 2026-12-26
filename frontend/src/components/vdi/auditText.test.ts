/** roadmap#285: what the audit log says of a VDI refusal, for a code of the directory above all. */
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import en from '@/messages/en.json'

import { vdiAuditText } from './auditText'

const t = createTranslator({ locale: 'en', messages: en as any }) as any

describe('vdiAuditText', () => {
  it.each([
    ['vdi.desktop.domain_leave', 'ad_not_ours', /left in the domain/],
    ['vdi.desktop.domain_leave', 'ad_domain_unknown', /left in its domain/],
    ['vdi.desktop.domain_leave', 'ad_gone_elsewhere', /may still be in the domain/],
    ['vdi.desktop.domain_leave', 'ad_forgotten', /stays enabled in the domain/],
    ['vdi.desktop.prepare', 'rdp_domain_not_found', /does not find the domain/],
    ['vdi.domain.test', 'ad_bind_refused', /refuses the service account/],
    ['vdi.domain.test', 'ad_unreachable', /No controller answers/],
    ['vdi.domain.update', 'password_required', /typed again/],
    ['vdi.domain.create', 'name_taken', /^A domain already/],
    ['vdi.realm.create', 'name_taken', /^A realm of this tenant already/],
    ['vdi.realm.delete', 'realm_in_use', /still has a desktop/],
    ['vdi.portal.create', 'name_taken', /^A portal already/],
    ['vdi.template.build', 'name_taken', /^A VM or a preparation already/],
    ['vdi.template.build', 'clone_refused', /refused the copy/],
    ['vdi.template.build', 'source_running', /Shut the VM down/],
    ['vdi.pool.create', 'name_taken', /^A pool already/],
    ['vdi.desktop.provision', 'clone_refused', /network of the pool/],
  ])('puts in words what %s says with %s', (action, code, text) => {
    expect(vdiAuditText(t, { action, error_message: code })).toMatch(text)
  })

  it('says of a test what its failed step means, as the dialog does', () => {
    const row = (step: string) => ({ action: 'vdi.domain.test', error_message: 'ad_refused', details: { steps: [{ step: 'connect', ok: true }, { step, ok: false, code: 'ad_refused' }] } })
    expect(vdiAuditText(t, row('create'))).toMatch(/may not create a computer/)
    expect(vdiAuditText(t, row('delete'))).toMatch(/could not delete the trial computer/)
    expect(vdiAuditText(t, { ...row('create'), details: JSON.stringify(row('create').details) })).toMatch(/may not create a computer/)
  })

  it('leaves the rest as it is written', () => {
    expect(vdiAuditText(t, { action: 'vdi.entitlement.create', error_message: 'name_taken' })).toBe('name_taken')
    expect(vdiAuditText(t, { action: 'vdi.domain.test', error_message: 'from_the_future' })).toBe('from_the_future')
    expect(vdiAuditText(t, { action: 'login_failed', error_message: 'name_taken' })).toBe('name_taken')
  })

  it('names the pools in the way', () => {
    const row = { action: 'vdi.domain.update', error_message: 'domain_in_use' }
    expect(vdiAuditText(t, { ...row, details: { pools: ['sales', 'dev'] } })).toContain('sales, dev')
    expect(vdiAuditText(t, { ...row, details: '{"pools":["sales"]}' })).toContain('sales')
    expect(vdiAuditText(t, { ...row, details: 'cut {' })).toMatch(/Pools use this domain: -\./)
  })
})
