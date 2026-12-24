import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import { AUDIT_CATEGORIES } from '@/lib/syslog/types'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'

// roadmap#285: every VDI label exists in the six locales.
const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN }

const requiredKeys = [
  'rbac.categories.vdi',
  'rbac.permDesc.vdi.manage',
  'audit.categories.vdi',
  'settings.syslog.categories.vdi',
  'settings.featureLabels.vdi',
  'vdi.errors.power_failed',
  'vdi.errors.not_in_error',
  'vdi.errors.protocol_not_allowed',
  'vdi.errors.inventory_unavailable',
  'vdi.errors.template_not_qemu',
  'vdi.errors.min_above_max',
  'vdi.errors.pool_deleting',
  'vdi.errors.not_ready',
  'vdi.errors.not_assigned',
  'vdi.errors.provisioning',
  'vdi.errors.desktop_unavailable',
  'vdi.errors.desktop_off',
  'vdi.errors.clone_failed',
  'vdi.errors.clone_refused',
  'vdi.errors.clone_timeout',
  'vdi.errors.destroy_failed',
  'vdi.errors.not_found',
  'vdi.errors.feature_required',
  'vdi.errors.session_only',
  'vdi.sessions.detail.title',
  'vdi.sessions.detail.disconnect',
  'vdi.sessions.detail.disconnectTitle',
  'vdi.sessions.detail.disconnectConfirm',
  'vdi.sessions.detail.viewDesktop',
  'vdi.sessions.detail.browserLine',
  'vdi.sessions.detail.timeline',
  'vdi.sessions.detail.reason',
  'vdi.sessions.detail.events.session_start',
  'vdi.sessions.detail.events.desktop_assign',
  'vdi.sessions.reasons.replaced',
  'vdi.sessions.reasons.disconnected',
  'vdi.errors.invalid_input',
  'vdi.errors.bad_public_key',
  'vdi.errors.realm_in_use',
  'vdi.tabs.portals',
  'vdi.sessions.portal',
  'vdi.portals.brokerTitle',
  'vdi.portals.fingerprint',
  'vdi.portals.pairTitle',
  'vdi.portals.revokeConfirm',
  'vdi.portals.noSource',
  'vdi.portals.allAddresses',
  'vdi.portals.realms',
  'vdi.portals.detachConfirm',
  'vdi.portals.realmsLoading',
  'vdi.portals.realmsError',
  'vdi.portals.cidrMapped',
  'vdi.realms.noPortal',
  'vdi.portals.stateSeen',
  'vdi.realms.title',
  'vdi.tabs.realms',
  'vdi.realms.add',
  'vdi.realms.copyId',
  'vdi.realms.deleteConfirm',
  'vdi.realms.nameTaken',
  'vdi.portals.portalId',
  'vdi.portals.copyId',
  'vdi.portals.pairedTitle',
  'vdi.portals.pairedDelay',
  'vdi.portals.copyYaml',
  'vdi.realms.kinds.ldap',
  'vdi.realms.kinds.oidc',
  'vdi.dialog.spice.title',
  'vdi.dialog.spice.ready',
  'vdi.dialog.spice.toFix',
  'vdi.dialog.spice.notChecked',
  'vdi.dialog.spice.display',
  'vdi.dialog.spice.memory',
  'vdi.dialog.spice.memoryHelp',
  'vdi.dialog.spice.sound',
  'vdi.dialog.spice.soundHelp',
  'vdi.dialog.spice.agent',
  'vdi.dialog.spice.agentValue',
  'vdi.dialog.spice.agentHelp',
  'vdi.dialog.spice.copy',
  'vdi.dialog.sshPortHelp',
]

function get(messages: any, path: string): unknown {
  return path.split('.').reduce((node, key) => (node ? node[key] : undefined), messages)
}

describe('VDI messages', () => {
  it('forwards the vdi audit category to syslog', () => {
    expect(AUDIT_CATEGORIES).toContain('vdi')
  })

  it.each(Object.keys(locales))('%s has every VDI key', (locale) => {
    const missing = requiredKeys.filter(k => typeof get(locales[locale], k) !== 'string' || !(get(locales[locale], k) as string).trim())
    expect(missing).toEqual([])
  })

  it('tells under the SSH port what the template must contain and that it must regenerate its host keys', () => {
    expect(fr.vdi.dialog.sshPortHelp).toBe("Le modèle doit contenir l'agent invité QEMU et cloud-init. Il doit régénérer ses clés d'hôte SSH au premier démarrage, sinon tous les postes du pool partagent la même. Changer les réglages cloud-init d'un poste existant change sa clé SSH : il faut alors reconstruire le poste.")
    expect(en.vdi.dialog.sshPortHelp).toBe('The template must contain the QEMU guest agent and cloud-init. It must regenerate its SSH host keys on first boot, otherwise every desktop of the pool shares the same one. Changing the cloud-init settings of an existing desktop changes its SSH key: the desktop must then be rebuilt.')
  })

  it('says what a portal without sources or realms does, and what detaching a realm closes', () => {
    expect(fr.vdi.portals.noSource).toBe('Aucune source : le portail est refusé')
    expect(fr.vdi.portals.allAddresses).toBe('Toutes les adresses acceptées')
    expect(fr.vdi.portals.noRealm).toBe('Aucun realm')
    expect(fr.vdi.realms.noPortal).toBe('Servi par aucun portail')
    expect(createTranslator({ locale: 'fr', messages: fr as any })('vdi.portals.detachConfirm', { count: 1 })).toBe('Les sessions ouvertes de ce realm par ce portail seront fermées.')
  })

  it.each(Object.keys(locales))('%s no longer says that an empty list of sources means any source', (locale) => {
    expect(locales[locale].vdi.portals.anySource).toBeUndefined()
    expect(locales[locale].vdi.portals.cidrsHelp).not.toMatch(/Vide :|Empty|Leer|Vacío|비워|留空/)
  })

  it.each(Object.keys(locales))('%s has no em dash or en dash in the VDI screens', (locale) => {
    expect(JSON.stringify(locales[locale].vdi)).not.toMatch(/[\u2013\u2014]/)
  })

  it.each(Object.keys(locales).filter(l => l !== 'en'))('%s carries every key of the VDI screens', (locale) => {
    const keys = (node: any, prefix = ''): string[] =>
      Object.entries(node ?? {}).flatMap(([k, v]) => (typeof v === 'string' ? [`${prefix}${k}`] : keys(v, `${prefix}${k}.`)))
    expect(keys(locales[locale].vdi).sort()).toEqual(keys(en.vdi).sort())
    expect(locales[locale].vdi.my).toBeUndefined()
    expect(locales[locale].navigation.myDesktops).toBeUndefined()
    expect(typeof locales[locale].navigation.vdi).toBe('string')
  })
})
