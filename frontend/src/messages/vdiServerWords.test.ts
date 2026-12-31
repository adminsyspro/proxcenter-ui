import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { closeReasonText, sessionEventText, vdiErrorText, vdiRemedyText } from '@/components/vdi/types'

import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ko from './ko.json'
import zhCN from './zh-CN.json'

// roadmap#285: an application server is never called a desktop.
const locales: Record<string, any> = { en, fr, de, es, ko, 'zh-CN': zhCN }
const DESKTOP: Record<string, RegExp> = { en: /desktop/i, fr: /poste|bureau/i, de: /desktop|arbeitsplatz/i, es: /escritorio|puesto/i, ko: /데스크[톱탑]/, 'zh-CN': /桌面/ }

/** What holds one of these words without speaking of a desktop, one by one. */
const NAMES: Record<string, string[]> = {
  // The role of Windows, by the name its Server Manager gives it: it has to be found there.
  en: ['Remote Desktop Session Host'],
  fr: ['Hôte de session Bureau à distance'],
  de: ['Remotedesktop-Sitzungshost'],
  es: ['Host de sesión de Escritorio remoto'],
  ko: ['원격 데스크톱 세션 호스트'],
  'zh-CN': ['远程桌面会话主机'],
}
/** A package of Linux, to be installed under this very name. */
const PACKAGE = 'gnome-remote-desktop'

const VDI = 'src/lib/vdi/'
const POOLS = 'src/app/api/v1/vdi/pools/'
/** All that writes an error in a server or its pool, or refuses what is asked of them. */
const SOURCES = [
  ...['reconciler', 'rdpSteps', 'reconcilerRuntime', 'domainJoin', 'stuck', 'forgetComputers', 'serverActions', 'poolDomain', 'networks', 'api', 'guard', 'desktopVm'].map(f => `${VDI}${f}.ts`),
  `${POOLS}route.ts`, `${POOLS}[poolId]/route.ts`, `${POOLS}[poolId]/desktops/route.ts`, `${POOLS}[poolId]/desktops/[desktopId]/sessions/route.ts`,
]
/** Of a desktop that is given to a user or taken back: a server is asked neither (`not_a_desktop` before anything else). */
const OF_ASSIGNMENT = ['already_assigned', 'desktop_not_prepared', 'not_ready', 'in_use', 'not_assigned']
/** Of the desktops that a pool keeps on: a pool of applications has no such rule. */
const OF_POWER = ['node_memory_full']

const written = new Set(SOURCES.flatMap(f => [...readFileSync(f, 'utf8').matchAll(/["'`]([a-z][a-z0-9_]+)["'`]/g)].map(m => m[1])))
const codes = Object.keys(en.vdi.errors).filter(c => written.has(c) && ![...OF_ASSIGNMENT, ...OF_POWER].includes(c))

const translate = (messages: any) => {
  const find = (key: string) => key.split('.').reduce((node, k) => node?.[k], messages.vdi)
  return Object.assign((key: string): string => find(key), { has: (key: string) => typeof find(key) === 'string' })
}
const namesDesktop = (locale: string, text: string) => DESKTOP[locale].test([...NAMES[locale], PACKAGE].reduce((rest, name) => rest.replaceAll(name, ''), text))

describe('the errors of an application server', () => {
  it('are read in the code of the server', () => {
    // One of each kind: a step, the pool, a clone, a deletion, a refusal.
    expect(codes).toEqual(expect.arrayContaining(['rdp_boot_failed', 'rdp_role_timeout', 'rdp_name_pattern', 'template_missing', 'clone_failed', 'vm_missing', 'ad_refused', 'destroy_failed', 'provisioning', 'not_in_error', 'server_silent', 'networks_required', 'pool_has_desktops']))
  })

  it.each(Object.keys(locales))('never name a desktop, nor do their remedies (%s)', locale => {
    const t = translate(locales[locale])
    const said = codes.flatMap(code => [[code, vdiErrorText(t, code, 'server')], [`remedy of ${code}`, vdiRemedyText(t, code, 'server') ?? '']])
    expect(said.filter(([, text]) => namesDesktop(locale, text))).toEqual([])
  })

  it('have a text of their own only where the shared one names a desktop somewhere', () => {
    const own = (en.vdi.servers as any)
    for (const section of ['errors', 'remedies']) {
      const needed = codes.filter(code => Object.entries(locales).some(([locale, m]) => namesDesktop(locale, m.vdi[section][code] ?? '')))
      expect(Object.keys(own[section]).sort()).toEqual(needed.sort())
    }
  })

  it('leave those of the desktops as they are', () => {
    const t = translate(fr)
    expect(vdiErrorText(t, 'rdp_boot_failed')).toBe("Le poste n'a pas démarré")
    expect(vdiErrorText(t, 'rdp_boot_failed', 'server')).toBe("Le serveur n'a pas démarré")
    expect(vdiRemedyText(t, 'vm_missing')).toBe('Si la VM revient, le poste revient avec elle. Sinon, supprimez le poste.')
    expect(vdiRemedyText(t, 'vm_missing', 'server')).toBe('Si la VM revient, le serveur revient avec elle. Sinon, supprimez le serveur.')
    expect(vdiRemedyText(t, 'rdp_name_pattern', 'server')).toContain('Modifiez les noms des serveurs du pool.')
    expect(vdiRemedyText(t, 'name_taken', 'server')).toBeNull()
  })

  it('are said in the overview and after a saved pool with their own texts too', () => {
    for (const [locale, m] of Object.entries(locales)) {
      expect(namesDesktop(locale, m.vdi.overview.alert.server_error)).toBe(false)
      expect(namesDesktop(locale, m.vdi.servers.warnings.overlaps_portal_sources)).toBe(false)
      expect(Object.values<string>(m.vdi.desktops.prepSteps).filter(text => namesDesktop(locale, text))).toEqual([])
    }
  })

  it('count with the desktops in words that say both, where one text serves all the pools', () => {
    for (const [locale, m] of Object.entries(locales)) {
      const said: string[] = [m.vdi.overview.loadMissing, ...Object.values<string>(m.settings.vdiPoolsLeft)].map(text => text.replaceAll('{desktops', '{count'))
      expect(said).toHaveLength(5)
      expect(said.filter(text => namesDesktop(locale, text)), locale).toEqual([])
    }
  })

  it('have the end of a session and its events in their own words', () => {
    // All that a session on a server can show and that names a desktop for the others.
    const own = { reasons: ['exit', 'unreachable'], events: ['desktop_address_refused', 'session_credentials'] }
    for (const [locale, m] of Object.entries(locales)) {
      expect({ reasons: Object.keys(m.vdi.servers.reasons).sort(), events: Object.keys(m.vdi.servers.events).sort() }).toEqual(own)
      const t = translate(m)
      const said = [
        ...Object.keys(m.vdi.sessions.reasons).map(reason => closeReasonText(t, reason, 'server')),
        ...['session_start', 'session_end', 'session_disconnect', 'app_launch', ...own.events].map(e => sessionEventText(t, `vdi.${e.replace('_', '.')}`, 'server')),
      ]
      expect(said.filter(text => text === null || namesDesktop(locale, text)), locale).toEqual([])
    }
  })
})
