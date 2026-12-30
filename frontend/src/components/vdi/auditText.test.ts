/** roadmap#285: what the audit log says of a VDI refusal, for a code of the directory above all. */
import { readFileSync } from 'node:fs'

import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import de from '@/messages/de.json'
import en from '@/messages/en.json'
import es from '@/messages/es.json'
import fr from '@/messages/fr.json'
import ko from '@/messages/ko.json'
import zhCN from '@/messages/zh-CN.json'

import { vdiActionText, vdiAuditText } from './auditText'

const t = createTranslator({ locale: 'en', messages: en as any }) as any

describe('vdiAuditText', () => {
  it.each([
    ['vdi.desktop.domain_leave', 'ad_not_ours', /left in the domain/],
    ['vdi.desktop.domain_leave', 'ad_domain_unknown', /left in its domain/],
    ['vdi.desktop.domain_leave', 'ad_gone_elsewhere', /may still be in the domain/],
    ['vdi.desktop.domain_leave', 'ad_forgotten', /stays enabled in the domain/],
    ['vdi.desktop.abandon', 'vm_left', /^The VM stays in Proxmox: somebody/],
    ['vdi.desktop.abandon', 'vm_and_computer_left', /stays enabled in the domain: somebody/],
    ['vdi.desktop.abandon', 'vm_left_computer_unsure', /may be in the domain/],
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
    ['vdi.template.edit', 'name_taken', /^A VM or a preparation already/],
    ['vdi.template.edit', 'template_changed', /another VM has its number/],
    ['vdi.template.build', 'source_running', /Shut the VM down/],
    ['vdi.pool.create', 'name_taken', /^A pool already/],
    ['vdi.app.create', 'name_taken', /^An application of this pool already/],
    ['vdi.app.update', 'server_silent', /^No server of the pool answered/],
    ['vdi.app.create', 'program_not_found', /not found on the server/],
    ['vdi.app.entitle', 'user_not_found', /^User not found/],
    ['vdi.server.session_close', 'server_silent', /^Cannot tell whether/],
    ['vdi.desktop.provision', 'clone_refused', /network of the pool/],
  ])('puts in words what %s says with %s', (action, code, text) => {
    expect(vdiAuditText(t, { action, error_message: code })).toMatch(text)
  })

  it('speaks of a server where the row says that it is one, and of a desktop elsewhere', () => {
    const row = (error_message: string, details?: unknown) => vdiAuditText(t, { action: 'vdi.desktop.provision', error_message, details })
    for (const [code, server, desktop] of [['rdp_boot_failed', 'The server did not start', 'The desktop did not start'], ['clone_failed', /clone the server/, /clone the desktop/]] as const) {
      for (const details of [{ server: true }, '{"vmid":131,"server":true}']) expect(row(code, details)).toMatch(server)
      for (const details of [undefined, {}, { server: false }, { server: 'yes' }, 'cut {"server":true']) expect(row(code, details)).toMatch(desktop)
    }
    // One text for both: it names neither.
    expect(row('rdp_role_failed', { server: true })).toBe(row('rdp_role_failed'))
    expect(row('from_the_future', { server: true })).toBe('from_the_future')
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

describe('vdiActionText', () => {
  const actions = [...readFileSync('src/lib/audit/index.ts', 'utf8').matchAll(/\| "(vdi\.[a-z_.]+)"/g)].map(m => m[1])

  it.each(Object.entries({ en, fr, de, es, ko, 'zh-CN': zhCN }))('names every action of the VDI in %s, each its own way', (locale, messages) => {
    expect(actions.length).toBeGreaterThan(35)
    const say = createTranslator({ locale, messages: messages as any }) as any
    const names = actions.map(a => vdiActionText(say, a))
    expect(names.filter(n => n.includes('vdi.'))).toEqual([])
    expect(new Set(names).size).toBe(actions.length)
  })

  it('uses the words of the timeline of a session and of the domains', () => {
    expect(vdiActionText(t, 'vdi.desktop.domain_join')).toBe('Desktop joined to the domain')
    expect(vdiActionText(t, 'vdi.domain.update')).toBe('Domain changed')
    expect(vdiActionText(t, 'vdi.from.the_future')).toBe('vdi.from.the_future')
  })
})
