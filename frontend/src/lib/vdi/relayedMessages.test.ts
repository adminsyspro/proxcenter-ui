/** roadmap#285: the ends of portal-relayed sessions and the desktop networks are named in every locale. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { VDI_SESSION_CLOSE_REASONS } from './sessions'

const LOCALES = ['en', 'fr', 'de', 'es', 'ko', 'zh-CN']
const RELAYED_REASONS = ['exit', 'auth_failed', 'unreachable', 'logout', 'shutdown']
const load = (l: string) => JSON.parse(readFileSync(join(__dirname, '../../messages', `${l}.json`), 'utf8'))

describe('labels of relayed sessions and desktop networks', () => {
  it('accepts the close reasons a portal reports', () => {
    for (const r of RELAYED_REASONS) expect(VDI_SESSION_CLOSE_REASONS).toContain(r)
  })

  for (const l of LOCALES) {
    it(`${l} names every close reason and the protocols a pool offers`, () => {
      const vdi = load(l).vdi
      for (const r of VDI_SESSION_CLOSE_REASONS) expect(typeof vdi.sessions.reasons[r], `${l} reason ${r}`).toBe('string')
      expect(Object.keys(vdi.protocols).sort()).toEqual(['novnc', 'rdp', 'spice'])
    })
  }

  for (const l of LOCALES) {
    it(`${l} names the desktop networks, their refusals and their warnings`, () => {
      const vdi = load(l).vdi
      for (const k of ['desktopNetworks', 'rdpNetworksHelp', 'desktopNetworksLimit', 'desktopNetworksNoSubnet']) expect(typeof vdi.dialog[k], `${l} dialog ${k}`).toBe('string')
      expect(typeof vdi.pools.overlaps_portal_sources, `${l} pools overlaps_portal_sources`).toBe('string')
      for (const c of ['network_invalid', 'network_too_wide', 'network_outside_vdc', 'network_contains_infrastructure']) {
        expect(typeof vdi.errors[c], `${l} error ${c}`).toBe('string')
      }
    })
  }

  it('names the desktop networks in French as agreed, and says what they need', () => {
    const { dialog } = load('fr').vdi
    expect(dialog.desktopNetworks).toBe('Réseaux des postes')
    expect(dialog.rdpNetworksHelp).toBe('Un DHCP doit donner une adresse aux postes sur ces réseaux. CIDR, un par ligne, par exemple 10.0.0.0/24.')
  })

  it('names the reasons in French as agreed', () => {
    expect(load('fr').vdi.sessions.reasons).toMatchObject({
      exit: 'Terminée sur le poste', auth_failed: "Échec d'authentification", unreachable: 'Poste injoignable',
      logout: 'Déconnexion du portail', shutdown: 'Arrêt du portail',
    })
  })
})
