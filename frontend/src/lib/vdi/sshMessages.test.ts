/** roadmap#285: the ends of portal-relayed sessions and the SSH protocol are named in every locale. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { VDI_SESSION_CLOSE_REASONS } from './sessions'

const LOCALES = ['en', 'fr', 'de', 'es', 'ko', 'zh-CN']
const NEW_REASONS = ['exit', 'auth_failed', 'unreachable', 'host_key_changed', 'logout', 'shutdown']
const load = (l: string) => JSON.parse(readFileSync(join(__dirname, '../../messages', `${l}.json`), 'utf8'))

describe('SSH labels', () => {
  it('accepts the new close reasons', () => {
    for (const r of NEW_REASONS) expect(VDI_SESSION_CLOSE_REASONS).toContain(r)
  })

  for (const l of LOCALES) {
    it(`${l} names every close reason, the SSH protocol and the SSH port`, () => {
      const vdi = load(l).vdi
      for (const r of VDI_SESSION_CLOSE_REASONS) expect(typeof vdi.sessions.reasons[r], `${l} reason ${r}`).toBe('string')
      expect(typeof vdi.protocols.ssh).toBe('string')
      expect(typeof vdi.dialog.sshPort).toBe('string')
    })
  }

  for (const l of LOCALES) {
    it(`${l} names the desktop networks, their refusals and their warnings`, () => {
      const vdi = load(l).vdi
      for (const k of ['desktopNetworks', 'desktopNetworksHelp', 'desktopNetworksLimit', 'desktopNetworksNoSubnet']) expect(typeof vdi.dialog[k], `${l} dialog ${k}`).toBe('string')
      for (const k of ['networksMissing', 'overlaps_portal_sources']) expect(typeof vdi.pools[k], `${l} pools ${k}`).toBe('string')
      for (const c of ['networks_required', 'network_invalid', 'network_too_wide', 'network_outside_vdc', 'network_contains_infrastructure', 'ssh_windows_template']) {
        expect(typeof vdi.errors[c], `${l} error ${c}`).toBe('string')
      }
    })
  }

  for (const l of LOCALES) {
    it(`${l} names the host key step, its errors and where a key comes from`, () => {
      const vdi = load(l).vdi
      const text = (v: unknown, what: string) => expect(typeof v === 'string' && v.trim().length > 0, `${l} ${what}`).toBe(true)
      text(vdi.desktops.hostKeyReading, 'hostKeyReading')
      text(vdi.desktops.hostKey, 'hostKey')
      for (const s of ['provisioning', 'first_use']) text(vdi.desktops.hostKeySources?.[s], `source ${s}`)
      for (const c of ['boot_failed', 'timeout', 'cloud_init', 'no_cloud_init', 'missing', 'shared', 'stop_timeout']) text(vdi.errors[`host_key_${c}`], `error ${c}`)
    })
  }

  it('says in every locale that new cloud-init settings change the key of an existing desktop', () => {
    // cloud-init is named for the template, then for its settings.
    for (const l of LOCALES) expect(load(l).vdi.dialog.sshPortHelp.split('cloud-init').length - 1, l).toBe(2)
    expect(load('en').vdi.dialog.sshPortHelp).toContain('Changing the cloud-init settings of an existing desktop changes its SSH key: the desktop must then be rebuilt.')
    expect(load('fr').vdi.dialog.sshPortHelp).toContain('Changer les réglages cloud-init d\'un poste existant change sa clé SSH : il faut alors reconstruire le poste.')
  })

  it('names the host key step and origins in French as agreed', () => {
    const { desktops } = load('fr').vdi
    expect(desktops.hostKeyReading).toBe('Lecture de la clé SSH')
    expect(desktops.hostKeySources).toEqual({ provisioning: 'Lue à la création', first_use: 'Première connexion' })
  })

  it('names the desktop networks in French as agreed', () => {
    const vdi = load('fr').vdi
    expect(vdi.dialog.desktopNetworks).toBe('Réseaux des postes')
    expect(vdi.dialog.desktopNetworksHelp).toBe("CIDR, un par ligne. Le portail ne se connecte qu'aux postes dont l'adresse est dans ces réseaux.")
    expect(vdi.pools.networksMissing).toBe('Réseaux à déclarer')
  })

  it('names the reasons in French as agreed', () => {
    const r = load('fr').vdi.sessions.reasons
    expect(r).toMatchObject({
      exit: 'Terminée sur le poste', auth_failed: "Échec d'authentification", unreachable: 'Poste injoignable',
      host_key_changed: "Clé d'hôte changée", logout: 'Déconnexion du portail', shutdown: 'Arrêt du portail',
    })
  })
})
