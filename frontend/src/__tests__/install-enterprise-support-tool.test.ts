// install_support_tool of install-enterprise.sh, run on its own: the
// installer itself needs root, Docker and a registry token. curl is a stub
// that serves a body from FAKE_BODY, or fails with FAKE_CURL_RC.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const INSTALLER = join(__dirname, '..', '..', '..', 'install-enterprise.sh')

const FAKE_CURL = `#!/bin/bash
echo "curl $*" >> "$FAKE_ARGV_LOG"
[ "\${FAKE_CURL_RC:-0}" != 0 ] && exit "$FAKE_CURL_RC"
out=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; *) shift ;; esac; done
printf '%s' "$FAKE_BODY" > "$out"
`

let dir: string
let installDir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'install-support-tool-'))
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin', 'curl'), FAKE_CURL)
  chmodSync(join(dir, 'bin', 'curl'), 0o755)
  installDir = join(dir, 'opt', 'proxcenter')
  mkdirSync(installDir, { recursive: true })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** Sources the installer's configuration, log helpers and install_support_tool, then calls it. */
function runInstallSupportTool(env: Record<string, string>) {
  const harness = `
set -e
eval "$(sed -n '/^SUPPORT_TOOL_URL=/p; /^SUPPORT_TOOL_INSTALLED=/p' "${INSTALLER}")"
eval "$(sed -n '/^log_success() {/,/^}/p; /^log_warning() {/,/^}/p; /^install_support_tool() {/,/^}/p' "${INSTALLER}")"
GREEN=""; YELLOW=""; NC=""
INSTALL_DIR="${installDir}"
install_support_tool
echo "installed=$SUPPORT_TOOL_INSTALLED"
`
  return spawnSync('bash', ['-c', harness], {
    env: { NODE_ENV: 'test', PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, FAKE_ARGV_LOG: join(dir, 'argv.log'), ...env },
    encoding: 'utf8',
  })
}

describe('install-enterprise.sh install_support_tool', () => {
  it('fetches the tool from main and makes it root only', () => {
    const r = runInstallSupportTool({ FAKE_BODY: '#!/usr/bin/env bash\necho tool\n' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('installed=true')
    expect(r.stdout).toContain('Support bundle tool installed')
    expect(readFileSync(join(dir, 'argv.log'), 'utf8')).toContain('https://raw.githubusercontent.com/adminsyspro/proxcenter-ui/main/proxcenter-support-bundle.sh')
    const tool = join(installDir, 'proxcenter-support-bundle.sh')
    expect(readFileSync(tool, 'utf8')).toBe('#!/usr/bin/env bash\necho tool\n')
    expect(statSync(tool).mode & 0o777).toBe(0o700)
    expect(existsSync(`${tool}.new`)).toBe(false)
  })

  it('is not fatal when the download fails, and keeps the copy already there', () => {
    const tool = join(installDir, 'proxcenter-support-bundle.sh')
    writeFileSync(tool, '#!/usr/bin/env bash\necho previous\n')
    const r = runInstallSupportTool({ FAKE_CURL_RC: '22' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('installed=false')
    expect(r.stdout).toContain('Could not download the support bundle tool (optional)')
    expect(readFileSync(tool, 'utf8')).toBe('#!/usr/bin/env bash\necho previous\n')
    expect(existsSync(`${tool}.new`)).toBe(false)
  })

  it('refuses a body that is not a script, such as a proxy error page', () => {
    const r = runInstallSupportTool({ FAKE_BODY: '<html><body>Access denied</body></html>' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('installed=false')
    expect(existsSync(join(installDir, 'proxcenter-support-bundle.sh'))).toBe(false)
    expect(existsSync(join(installDir, 'proxcenter-support-bundle.sh.new'))).toBe(false)
  })
})
