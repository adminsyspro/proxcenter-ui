import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { SUPPORT_BUNDLE_PATH, SUPPORT_BUNDLE_URL, supportBundleCommand } from './supportBundle'

const REPO = join(__dirname, '..', '..', '..', '..')

describe('supportBundleCommand', () => {
  it('fetches the script from main on a connected instance', () => {
    expect(supportBundleCommand({ offline: false, since: '72h', anonymize: false })).toBe(
      'curl -fsSL https://raw.githubusercontent.com/adminsyspro/proxcenter-ui/main/proxcenter-support-bundle.sh | sudo bash -s -- --since 72h'
    )
  })

  it('runs the installed copy on an air-gapped instance', () => {
    expect(supportBundleCommand({ offline: true, since: '7d', anonymize: false })).toBe('sudo /opt/proxcenter/proxcenter-support-bundle.sh --since 7d')
  })

  it('adds --anonymize when asked', () => {
    expect(supportBundleCommand({ offline: true, since: '24h', anonymize: true })).toBe('sudo /opt/proxcenter/proxcenter-support-bundle.sh --since 24h --anonymize')
    expect(supportBundleCommand({ offline: false, since: '24h', anonymize: true })).toMatch(/ \| sudo bash -s -- --since 24h --anonymize$/)
  })

  it('points at the script of this repository and at the path the installers use', () => {
    const script = SUPPORT_BUNDLE_URL.replace('https://raw.githubusercontent.com/adminsyspro/proxcenter-ui/main/', '')
    expect(readFileSync(join(REPO, script), 'utf8')).toMatch(/^#!\/usr\/bin\/env bash/)
    expect(readFileSync(join(REPO, 'install-enterprise.sh'), 'utf8')).toContain(SUPPORT_BUNDLE_URL)
    expect(SUPPORT_BUNDLE_PATH).toBe(`/opt/proxcenter/${script}`)
    // The options the command passes are the ones the script takes.
    const help = readFileSync(join(REPO, script), 'utf8')
    for (const flag of ['--since', '--anonymize']) expect(help).toContain(flag)
  })
})
