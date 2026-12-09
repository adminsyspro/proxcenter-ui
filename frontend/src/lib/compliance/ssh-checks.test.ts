import { execFileSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import { buildSSHAuditCommand, firstLinesOr, parseSSHAuditOutput, runAllSSHChecks, type SSHHardeningData } from './ssh-checks'

const SBIN_LINE = 'PATH="${PATH:+$PATH:}/usr/local/sbin:/usr/sbin:/sbin"'

describe('buildSSHAuditCommand', () => {
  const cmd = buildSSHAuditCommand()
  const lines = cmd.split('\n')

  it('still starts with a section marker, the prefix the orchestrator allowlists', () => {
    expect(cmd.startsWith('echo "###CIS_SECTION:kernel_modules###"\n')).toBe(true)
  })

  it('puts /usr/sbin on the PATH once, before the first sysctl', () => {
    const pathLine = lines.indexOf(SBIN_LINE)
    expect(pathLine).toBe(1)
    expect(lines.filter(l => l === SBIN_LINE)).toHaveLength(1)
    expect(lines.findIndex(l => l.includes('sysctl '))).toBeGreaterThan(pathLine)
  })

  // The first two lines of the real command, run by a real shell under the PATH
  // an account other than root gets from sshd.
  const pathAfterHead = (startPath: string) => {
    const script = [...lines.slice(0, 2), String.raw`printf '\n%s' "$PATH"`].join('\n')

    return execFileSync('/bin/sh', ['-c', script], { env: { NODE_ENV: 'test', PATH: startPath }, encoding: 'utf8' })
  }

  it('lets the shell of an account other than root find the sbin directories', () => {
    const out = pathAfterHead('/usr/local/bin:/usr/bin:/bin:/usr/games')

    expect(out).toBe('###CIS_SECTION:kernel_modules###\n\n/usr/local/bin:/usr/bin:/bin:/usr/games:/usr/local/sbin:/usr/sbin:/sbin')
    expect(Object.keys(parseSSHAuditOutput(out))).toEqual(['kernel_modules'])
  })

  it('adds no empty entry, the current directory, when the PATH starts empty', () => {
    expect(pathAfterHead('').split('\n').pop()).toBe('/usr/local/sbin:/usr/sbin:/sbin')
  })
})

describe('kernel parameter check', () => {
  const node = (sections: Record<string, string>): SSHHardeningData => ({
    nodes: [{ node: 'pve1', available: true, sections }],
  })
  const check = (data: SSHHardeningData, id: string) => runAllSSHChecks(data).find(c => c.id === id)

  it('passes when every parameter holds the hardened value', () => {
    const data = node({ sysctl_security: ['1', '1', '0', '1', '2', '0', '1', '1'].join('\n') })
    expect(check(data, 'os_sysctl_hardening')?.status).toBe('pass')
  })

  it('names sysrq when it is the one parameter left at the Debian default', () => {
    const data = node({ sysctl_security: ['1', '1', '438', '1', '2', '0', '1', '1'].join('\n') })
    expect(check(data, 'os_sysctl_hardening')?.details).toBe('pve1: sysrq=438')
  })
})

describe('a setting found nowhere', () => {
  const sh = (script: string) => execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8' }).trim()

  it('prints the marker when the search finds nothing', () => {
    expect(sh(firstLinesOr('printf ""', 5, 'NO_FORWARDING'))).toBe('NO_FORWARDING')
  })

  it('prints the first lines found, without the marker', () => {
    expect(sh(firstLinesOr(String.raw`printf 'a\nb\nc\n'`, 2, 'NO_FORWARDING'))).toBe('a\nb')
  })

  it.each([
    ['syslog_forwarding', 'NO_FORWARDING'],
    ['pam_faillock', 'NOT_CONFIGURED'],
    ['pw_quality', 'NOT_CONFIGURED'],
    ['shell_timeout', 'NOT_SET'],
  ])('lets the %s section print %s', (key, marker) => {
    const section = buildSSHAuditCommand().split(`echo "###CIS_SECTION:${key}###"\n`)[1].split('\necho "###CIS_SECTION:')[0]

    expect(section.endsWith(`| grep . || echo "${marker}"`)).toBe(true)
  })

  it.each([
    ['log_syslog_forwarding', { syslog_forwarding: 'NO_FORWARDING' }, 'pve1: no remote syslog'],
    ['access_pam_faillock', { pam_faillock: 'NOT_CONFIGURED' }, 'pve1: no PAM faillock/tally'],
    ['access_pw_quality', { pw_quality: 'INSTALLED\nNOT_CONFIGURED' }, 'pve1: PAM pwquality not configured'],
    ['access_shell_timeout', { shell_timeout: 'NOT_SET' }, 'pve1: TMOUT not set'],
  ])('reports %s as a warning when its marker comes back', (id, sections, details) => {
    const check = runAllSSHChecks({ nodes: [{ node: 'pve1', available: true, sections }] }).find(c => c.id === id)

    expect(check?.status).toBe('warning')
    expect(check?.details).toBe(details)
  })
})
