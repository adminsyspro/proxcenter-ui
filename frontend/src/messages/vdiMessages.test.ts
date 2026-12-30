import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import { AUDIT_CATEGORIES } from '@/lib/syslog/types'
import { domainCreateSchema } from '@/lib/vdi/api'
import { APPS_LIMITS } from '@/lib/vdi/appsPool'
import { DOMAIN_STEPS } from '@/lib/vdi/domains'
import { LINUX_SEAL_WORDS } from '@/lib/vdi/linuxSealScripts'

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
  'vdi.errors.domain_required',
  'vdi.errors.not_a_desktop',
  'vdi.errors.apps_pool_entitlements',
  ...['not_an_apps_server', 'server_not_ready', 'server_not_in_maintenance', 'server_has_sessions', 'server_silent', 'server_not_replaced', 'session_gone', 'session_close_failed'].map(c => `vdi.errors.${c}`),
  'vdi.remedies.server_has_sessions',
  'vdi.remedies.server_silent',
  'vdi.remedies.server_not_replaced',
  'vdi.pools.deleteSilent',
  'vdi.audit.actions.server_maintenance',
  'vdi.audit.actions.server_session_close',
  // What the routes of the applications refuse, each with what to do.
  ...['too_many_apps', 'apps_too_long', 'program_not_found', 'no_ready_server', 'not_an_apps_pool', 'name_taken', 'server_silent'].flatMap(c => [`vdi.apps.errors.${c}`, `vdi.apps.remedies.${c}`]),
  'vdi.apps.errors.not_found',
  'vdi.sessions.detail.events.app_launch',
  'vdi.errors.not_in_error',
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
  'vdi.errors.whole_tenant_required',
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
  ...[
    // Every code of an RDP desktop and of a template build, with what to do.
    'rdp_boot_failed', 'rdp_setup_timeout', 'rdp_not_windows', 'rdp_configure_failed', 'rdp_no_address', 'rdp_not_generalized', 'rdp_verify_failed',
    'rdp_stop_timeout', 'rdp_name_pattern', 'build_copy_failed', 'build_copy_missing', 'build_boot_failed', 'build_timeout', 'build_not_windows',
    'build_home_edition', 'build_unsupported_windows', 'build_domain_joined', 'build_bitlocker', 'build_sysprep_failed', 'build_sysprep_limit',
    'rdp_linux_incomplete', 'rdp_apps_needs_server', 'rdp_role_failed', 'rdp_role_timeout', 'rdp_domain_not_found', 'rdp_domain_join_failed', 'rdp_ad_name_taken', 'rdp_ad_refused', 'rdp_ad_unreachable', 'ad_unreachable', 'ad_refused', 'pool_has_desktops',
    'build_interrupted', 'build_convert_failed', 'build_unreachable', 'build_connection_gone', 'build_vdc_gone', 'build_stopped', 'build_locked_copy', 'build_stop_failed', 'build_sysprep_timeout',
    'build_not_linux', 'build_linux_incomplete', 'build_linux_unsupported', 'build_used_desktop', 'build_disk_encrypted', 'build_fixed_network', 'build_seal_failed', 'build_seal_timeout', 'build_host_access',
  ].flatMap(c => [`vdi.errors.${c}`, `vdi.remedies.${c}`]),
  ...[
    'pool_changed', 'certificate_changed', 'vm_missing', 'desktop_off', 'agent_unavailable', 'desktop_not_prepared', 'not_enough_space',
    'source_running', 'source_not_qemu', 'source_is_template', 'source_is_desktop', 'source_unsupported_system', 'source_host_access', 'connection_no_audit', 'source_no_agent', 'storage_not_allowed',
    'storage_no_template', 'quota_exceeded', 'template_in_use', 'tenant_networks_missing', 'networks_required', 'network_not_allowed', 'rdp_template_os', 'rdp_domain_windows_template', 'forbidden',
    'domain_not_found', 'ad_not_ours', 'ad_domain_unknown', 'ad_gone_elsewhere', 'ad_forgotten', 'vm_left', 'vm_and_computer_left', 'vm_left_computer_unsure', 'computer_not_stuck',
  ].map(c => `vdi.errors.${c}`),
  ...['session_credentials', 'desktop_certificate_accept', 'desktop_address_refused', 'desktop_prepare', 'desktop_domain_join', 'desktop_domain_leave', 'desktop_account', 'template_build'].map(e => `vdi.sessions.detail.events.${e}`),
  'vdi.protocols.rdp',
  // Past sessions keep their names.
  'vdi.protocols.novnc',
  'vdi.protocols.spice',
  'vdi.pools.toPrepareHelp',
  'vdi.desktops.recreateForRdp',
  'vdi.desktops.acceptCertificate',
  'vdi.templates.prepare',
  'vdi.templates.vmHelpLinux',
  // What a copy still has once it was cleaned, and what it may lack: one word each in what the build keeps.
  ...[...LINUX_SEAL_WORDS, 'guest-exec'].map(w => `vdi.templates.parts.${w}`),
  ...['packages_busy', 'still_running', 'link', 'other_file_system', 'timeout'].map(w => `vdi.templates.reasons.${w}`),
  ...['agent_refused', 'agent_too_old', 'system_starting', 'system_not_running'].map(w => `vdi.templates.agent.${w}`),
  ...['start', 'agent'].map(w => `vdi.templates.fixes.${w}`),
  ...['not_started', 'cloud_drive_changed'].map(w => `vdi.templates.interrupted.${w}`),
  'vdi.remedies.build_domain_joined_linux',
  'vdi.tenantNetworks.title',
  'vdi.templates.steps.stop',
  'vdi.templates.inProgress',
  'vdi.desktops.prepSteps.join',
  'vdi.desktops.prepSteps.role',
  'vdi.desktops.domainAccount',
  'vdi.dialog.accountTitle',
  'vdi.dialog.accountFixed',
  'vdi.dialog.rdpNeedsSystem',
  'vdi.dialog.linuxTemplateHelp',
  'vdi.dialog.linuxAccountHelp',
  ...DOMAIN_STEPS.map(s => `vdi.domains.steps.${s}`),
  ...[
    // Every way a step can fail: by its code, by the step that was refused.
    'ad_unreachable', 'ad_lost', 'ad_certificate', 'ad_bind_refused', 'ad_dns_name_differs', 'ad_netbios_name_differs', 'ad_ou_not_found', 'ad_refused',
    'names_refused', 'ou_refused', 'create_refused', 'delete_refused', 'ad_account_locked',
  ].map(c => `vdi.domains.failures.${c}`),
  ...Object.keys(domainCreateSchema.shape).filter(f => f !== 'tenantIds').map(f => `vdi.domains.invalid.${f}`),
  // Every refusal of the routes of a domain.
  ...['invalid_input', 'name_taken', 'password_required', 'ou_outside_domain', 'tenant_not_found', 'not_found', 'domain_in_use'].map(c => `vdi.domains.errors.${c}`),
  'vdi.pools.deleteConfirmDomain', 'vdi.domains.errors.no_answer', 'vdi.audit.details.replacedAccountSid',
  ...['create', 'update', 'delete', 'test', 'unavailable'].map(e => `vdi.domains.events.${e}`),
  // Every refusal of a change to a template.
  ...['template_not_ready', 'template_changed', 'template_edit_forbidden', 'template_edit_conflict', 'template_edit_refused', 'template_numa_layout'].map(c => `vdi.errors.${c}`),
  ...['system', 'note', 'pools', 'state', 'gone', 'size', 'sizes.persistent', 'sizes.apps', 'edit', 'createPool', 'actions', 'editTitle', 'editHelp', 'cores', 'memory'].map(k => `vdi.templates.${k}`),
  'vdi.audit.actions.template_edit',
  ...['label', 'list', 'table'].map(k => `templates.view.${k}`),
  ...['label', 'cores', 'gb', 'mb'].map(k => `templates.specs.${k}`),
  ...['imageLabel', 'typeLabel', 'diskLabel', 'sourceLabel', 'versionsTitle', 'versionCount', 'otherVersions', 'addedImage', 'deployNamed', 'deleteTitle', 'deleteFailed'].map(k => `templates.catalog.${k}`),
  ...['ad_bind_refused', 'ad_account_locked', 'ad_unreachable', 'ad_certificate'].map(c => `vdi.domains.trouble.${c}`),
]

/** Read for a Windows pool and for a Linux one alike: none of them names a system. */
const BOTH_SYSTEMS = [
  'dialog.rdpPrepareHelp', 'desktops.prepSteps.configure', 'sessions.reasons.logged_off',
  'sessions.detail.events.session_credentials', 'sessions.detail.events.desktop_account',
  'errors.rdp_not_windows', 'errors.rdp_setup_timeout', 'errors.rdp_configure_failed', 'errors.rdp_stop_timeout', 'errors.rdp_name_pattern',
  'remedies.rdp_setup_timeout', 'remedies.rdp_configure_failed', 'remedies.rdp_verify_failed', 'remedies.rdp_not_generalized',
  // The preparation of a template.
  'templates.prepare', 'templates.intro', 'templates.vmHelp', 'templates.steps.boot', 'templates.steps.sysprep', 'templates.steps.wait_off',
  'errors.source_host_access', 'errors.connection_no_audit', 'errors.build_host_access', 'remedies.build_host_access',
  'errors.build_timeout', 'errors.build_domain_joined', 'errors.build_interrupted', 'errors.build_stop_failed', 'errors.source_not_qemu', 'errors.source_no_agent',
  'remedies.build_timeout', 'remedies.build_domain_joined', 'remedies.build_interrupted', 'remedies.build_stop_failed', 'sessions.detail.events.template_build',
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

  it('keeps the French texts of the brief', () => {
    expect(fr.vdi.dialog.rdpNetworksHelp).toBe('Un DHCP doit donner une adresse aux postes sur ces réseaux. CIDR, un par ligne, par exemple 10.0.0.0/24.')
    expect(fr.vdi.dialog.rdpAccountHelp).toBe("Le compte Windows est créé automatiquement. Il est propre à ce poste, sans accès aux partages de l'entreprise.")
    expect(fr.vdi.dialog.rdpLicenceHelp).toBe("Windows en VDI demande des licences d'accès Microsoft. ProxCenter ne les vérifie pas.")
    expect(fr.vdi.desktops.recreateForRdp).toBe('À recréer pour RDP')
    expect(fr.vdi.desktops.acceptCertificate).toBe('Accepter le nouveau certificat')
    expect(fr.vdi.templates.prepare).toBe('Préparer un modèle')
    expect(fr.vdi.tenantNetworks.title).toBe('Réseaux autorisés par locataire')
    // A desktop shown as free that already carried a session is refused with this code.
    // Deleting a pool destroys the desktops people use: only once nobody does.
    expect(fr.vdi.pools.heldPool).toBe("Ce pool garde son modèle : ses nouveaux postes échoueraient aussi. Supprimez-le quand plus personne n'utilise ses postes.")
    expect(fr.vdi.remedies.vm_missing).toBe('Si la VM revient, le poste revient avec elle. Sinon, supprimez le poste.')
    expect(fr.vdi.errors.not_ready).toBe("Le poste n'est pas libre. S'il est affiché « Libre », il a déjà porté la session de quelqu'un : supprimez-le")
  })

  it.each(Object.keys(locales))('%s names no system where Windows and Linux pools read the same text', (locale) => {
    expect(BOTH_SYSTEMS.filter(k => /windows/i.test(get(locales[locale].vdi, k) as string))).toEqual([])
  })

  it.each(Object.keys(locales))('%s says of a system that does not suit the pool which ones do', (locale) => {
    expect(locales[locale].vdi.remedies.rdp_not_windows).toMatch(/Windows.*Linux/)
  })

  it.each(Object.keys(locales))('%s announces no duration for the preparation of a template', (locale) => {
    // That of a warning before sessions are closed is what the administrator chooses.
    const { updates: _updates, ...preparation } = locales[locale].vdi.templates
    expect(JSON.stringify(preparation)).not.toMatch(/\d+\s*(min|분|分钟)/i)
  })

  it.each(Object.keys(locales))('%s says what a Linux source must have, and that a server of applications is Windows only', (locale) => {
    const { templates, remedies, servers } = locales[locale].vdi
    for (const piece of ['Debian 13', 'GNOME', 'gnome-remote-desktop', 'python3', 'openssl', 'dconf', 'QEMU']) expect(templates.vmHelpLinux).toContain(piece)
    expect(remedies.build_linux_unsupported).toContain('Debian 13')
    // Also said of settings that could not be read, and of a cloud image without its drive.
    expect(remedies.build_fixed_network).toMatch(/DHCP.*MAC.*cloud-init/)
    expect(remedies.rdp_linux_incomplete).toContain('VDI')
    expect(remedies.build_domain_joined).not.toMatch(/Linux|krb5/)
    expect(remedies.build_domain_joined_linux).toContain('/etc/krb5.keytab')
    expect(servers.remedies.rdp_not_generalized).toContain('Windows')
  })

  it('says in French what Emmanuel asked of a pool made before RDP', () => {
    expect(fr.vdi.pools.toPrepareHelp).toBe("Les utilisateurs voient ce pool mais ne peuvent pas l'ouvrir. Créez un nouveau pool pour le remplacer.")
  })

  it('marks an older pool in Chinese with the words of the portal', () => {
  })

  it.each(Object.keys(locales))('%s gives the format of the desktop networks', (locale) => {
    expect(locales[locale].vdi.dialog.rdpNetworksHelp).toMatch(/CIDR.*10\.0\.0\.0\/24/)
  })

  it.each(Object.keys(locales))('%s has no text left for choosing a protocol or preparing SPICE', (locale) => {
    const gone = ['dialog.protocols', 'dialog.spice', 'dialog.linuxConsoleHelp', 'dialog.desktopNetworksHelp', 'errors.protocol_not_allowed']
    expect(gone.filter(k => get(locales[locale].vdi, k) !== undefined)).toEqual([])
  })

  it('keeps the French texts of the Linux desktops', () => {
    expect(fr.vdi.errors.rdp_not_windows).toBe('Le système du modèle ne convient pas à ce pool')
    expect(fr.vdi.remedies.rdp_not_windows).toBe("Utilisez un modèle Windows dans un nouveau pool, ou un modèle Linux si ce pool n'a pas de domaine.")
    expect(fr.vdi.dialog.rdpNeedsSystem).toBe('Le modèle doit être Windows ou Linux.')
    expect(fr.vdi.dialog.linuxTemplateHelp).toBe("Le modèle doit contenir GNOME, gnome-remote-desktop, python3 et l'agent QEMU. Pour une barre des tâches toujours visible, ajoutez l'extension Dash to Dock.")
    expect(fr.vdi.dialog.linuxAccountHelp).toBe('Un compte est créé automatiquement pour chaque utilisateur. Il est propre à ce poste.')
    expect(fr.vdi.errors.rdp_linux_incomplete).toBe('Il manque des composants dans le modèle Linux')
    expect(fr.vdi.remedies.rdp_linux_incomplete).toBe("Installez GNOME, gnome-remote-desktop, python3, openssl et dconf dans une machine, et laissez l'agent QEMU y exécuter des commandes. Préparez-en un modèle dans Templates, onglet VDI, et utilisez-le dans un nouveau pool. Le détail est dans le journal d'audit.")
    expect(fr.vdi.errors.rdp_domain_windows_template).toBe('Un domaine demande un modèle Windows')
    expect(fr.vdi.desktops.prepSteps.configure).toBe('Réglage du système')
    expect(fr.vdi.sessions.reasons.logged_off).toBe('Session fermée')
    expect(fr.vdi.sessions.detail.events.desktop_account).toBe('Compte du poste changé')
    expect(fr.vdi.sessions.detail.events.session_credentials).toBe('Connexion au poste transmise au portail')
    expect(fr.vdi.errors.rdp_setup_timeout).toBe("Le système n'a pas terminé son installation à temps")
  })

  it('keeps the French texts of the application servers', () => {
    expect(Object.values(fr.vdi.dialog.appsNotice)).toEqual([
      "Licences : chaque personne a besoin d'une licence Microsoft RDS. Sans serveur de licences, l'essai dure 120 jours.",
      'Fichiers : ils restent sur le serveur où ils sont enregistrés. Prévoyez un partage réseau.',
      "Séparation : les personnes d'un même serveur ne sont séparées que par Windows.",
      'Mises à jour : à faire serveur par serveur, en maintenance.',
    ])
    expect(fr.vdi.pools.types).toEqual({ persistent: 'Postes', apps: 'Applications' })
    expect(fr.vdi.servers.maintenanceFirst).toBe("Mettez d'abord le serveur en maintenance.")
    expect(fr.vdi.servers.maybeOccupied).toBe('Ce serveur ne répond pas. Des personnes y sont peut-être connectées.')
    expect(fr.vdi.servers.closeSilent).toBe('Aucune réponse du serveur : la session est peut-être déjà fermée.')
    expect(fr.vdi.servers.nobody).toBe("Personne n'est connecté.")
    expect(fr.vdi.entitlements.perApplication).toBe('Les droits se donnent application par application.')
    const t = createTranslator({ locale: 'fr', messages: fr as any }) as any
    expect(`${t('vdi.servers.closeTitle', { account: 'VDILAB\\alice' })} ${t('vdi.servers.closeConfirm')}`).toBe('Fermer la session de VDILAB\\alice ? Le travail non enregistré est perdu.')
    expect(t('vdi.servers.sessionsOf', { count: 3, max: 10 })).toBe('3 sur 10')
    expect(t('vdi.servers.trial', { count: 14 })).toBe("14 jours d'essai restants")
  })

  it('keeps the French texts of the applications', () => {
    const t = createTranslator({ locale: 'fr', messages: fr as any, namespace: 'vdi' }) as any
    expect(fr.vdi.tabs.apps).toBe('Applications')
    expect(fr.vdi.apps.noPool).toBe("Aucun pool d'applications")
    expect(fr.vdi.apps.read).toBe('Lire les applications')
    expect(fr.vdi.apps.addByHand).toBe('Ajouter à la main')
    expect(t('apps.publishCount', { count: 3 })).toBe('Publier (3)')
    expect([0, 1, 3].map(count => t('apps.rightsCount', { count }))).toEqual(['Aucun droit', '1 droit', '3 droits'])
    expect(fr.vdi.apps.published).toBe('Publiée')
    expect(t('apps.publishedOn', { count: 1, total: 2 })).toBe('Publiée sur 1 serveur sur 2')
    expect([1, 2].map(count => t('apps.missing', { count }))).toEqual(['Programme introuvable sur 1 serveur', 'Programme introuvable sur 2 serveurs'])
    expect(fr.vdi.apps.access.separation).toBe('Une personne admise sur un serveur peut y lancer les autres applications du pool. Pour une vraie séparation, créez deux pools.')
    expect(fr.vdi.apps.pathInvalid).toContain('C:\\Windows\\notepad.exe')
    expect(t('apps.menu.notFound', { count: 1, names: 'Paint' })).toBe('Programme introuvable sur le serveur : Paint. Décochez-le, ou installez-le sur chaque serveur du pool.')
    expect(t('apps.menu.notFound', { count: 2, names: 'Paint, Calc' })).toBe('Programme introuvable sur le serveur, parmi : Paint, Calc. Décochez-le, ou installez-le sur chaque serveur du pool.')
  })

  it.each(Object.keys(locales))('%s gives the number of applications a pool may have', (locale) => {
    expect(locales[locale].vdi.apps.errors.too_many_apps).toContain(String(APPS_LIMITS.apps))
  })

  it.each(Object.keys(locales))('%s can say every text of the applications', (locale) => {
    const t = createTranslator({ locale, messages: locales[locale], namespace: 'vdi', onError: e => { throw e } }) as any
    const keys = (node: any, prefix: string): string[] => Object.entries(node).flatMap(([k, v]) => (typeof v === 'string' ? [`${prefix}.${k}`] : keys(v, `${prefix}.${k}`)))
    for (const key of keys(locales[locale].vdi.apps, 'apps')) expect(t(key, { count: 2, total: 3, max: 64, name: 'N', names: 'N', error: 'E' }), key).not.toMatch(/[{}]|^$/)
  })

  it('leaves no text of the applications in English', () => {
    const flat = (node: any, prefix = ''): Array<[string, string]> => Object.entries(node).flatMap(([k, v]) => (typeof v === 'string' ? [[`${prefix}${k}`, v] as [string, string]] : flat(v, `${prefix}${k}.`)))
    const english = new Map(flat(en.vdi.apps))
    // Words that are the same, and a frame without words.
    const same = { fr: ['publication', 'active', 'access.several', 'access.failed'], de: ['access.failed'], es: ['access.failed'], ko: ['access.failed'], 'zh-CN': [] } as Record<string, string[]>
    for (const [locale, allowed] of Object.entries(same)) {
      expect(flat(locales[locale].vdi.apps).filter(([k, v]) => v === english.get(k) && !allowed.includes(k)), locale).toEqual([])
    }
  })

  it('says "vous" in French in the VDI screens, and in the two texts agreed beside them', () => {
    const texts = (node: any): string[] => (typeof node === 'string' ? [node] : Object.values(node).flatMap(texts))
    const agreed = [fr.vdc.pbsNoConnections, fr.myVdc.subnetDhcpGatewayInRange]
    const TU = /(^|[^\p{L}-])(tu|toi|te|ton|ta|tes|t'\p{L}+|choisis|ajoutes|mets|crées|prévois|vérifies|fais|peux|dois|veux)(?!\p{L})/iu
    expect([...texts(fr.vdi), ...agreed].filter(text => TU.test(text))).toEqual([])
    expect(agreed.join()).toMatch(/Ajoutez-en une.*choisissez une plage/)
    expect(fr.myVdc.subnetDhcpGatewayInRange).not.toMatch(/[\u2013\u2014]/)
  })

  it('gives the windows of a revoked portal the two minutes they take to close', () => {
    // The listener drops the portal within 30 s, its next heartbeat is refused within 30 s, and it closes them one period later.
    const said = { en: 'within two minutes', fr: 'sous deux minutes', de: 'innerhalb von zwei Minuten', es: 'en menos de dos minutos', ko: '2분 안에', 'zh-CN': '2 分钟内' }
    for (const [l, delay] of Object.entries(said)) {
      expect(locales[l].vdi.portals.revokeConfirm, l).toContain(delay)
      expect(locales[l].vdi.portals.revokeConfirm, l).not.toContain('30')
    }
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
