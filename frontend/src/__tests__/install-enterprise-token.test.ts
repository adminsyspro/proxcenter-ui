// validate_token of install-enterprise.sh, run on its own. GHCR answers a raw
// token sent as a Bearer on its API with 403 whatever the token, so the check
// must trade the token for a pull token of the private orchestrator image.
// curl is a stub: it logs its arguments and its stdin, and prints FAKE_HTTP_CODE.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const INSTALLER = join(__dirname, '..', '..', '..', 'install-enterprise.sh')
const TOKEN = 'fake-registry-token-for-the-installer-test'

const FAKE_CURL = `#!/bin/bash
echo "argv: $*" >> "$FAKE_LOG"
[ -t 0 ] || sed 's/^/stdin: /' >> "$FAKE_LOG"
printf '%s' "\${FAKE_HTTP_CODE:-200}"
`

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'install-token-'))
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin', 'curl'), FAKE_CURL)
  chmodSync(join(dir, 'bin', 'curl'), 0o755)
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function runValidateToken(httpCode: string) {
  const harness = `
eval "$(sed -n '/^step() {/,/^}/p; /^log_success() {/,/^}/p; /^log_warning() {/,/^}/p; /^log_error() {/,/^}/p; /^validate_token() {/,/^}/p' "${INSTALLER}")"
GHCR_TOKEN="${TOKEN}"; TOTAL_STEPS=6
validate_token </dev/null
echo "validated"
`
  const r = spawnSync('bash', ['-c', harness], {
    env: { NODE_ENV: 'test', PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, FAKE_LOG: join(dir, 'curl.log'), FAKE_HTTP_CODE: httpCode },
    encoding: 'utf8',
  })
  return { ...r, log: readFileSync(join(dir, 'curl.log'), 'utf8') }
}

describe('install-enterprise.sh validate_token', () => {
  it('trades the token for a pull token of the private orchestrator image', () => {
    const r = runValidateToken('200')
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('Token validated')
    expect(r.log).toContain('https://ghcr.io/token?scope=repository:adminsyspro/proxcenter-orchestrator:pull')
    expect(r.log).not.toContain('/v2/adminsyspro/proxcenter-frontend/tags/list')
  })

  it('never puts the token on the command line, where ps shows it', () => {
    const r = runValidateToken('200')
    const argv = r.log.split('\n').filter(l => l.startsWith('argv: ')).join('\n')
    expect(argv).not.toContain(TOKEN)
    expect(r.log).toContain(`stdin: user = "token:${TOKEN}"`)
  })

  it.each(['401', '403'])('stops on a refused token (%s)', code => {
    const r = runValidateToken(code)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('Invalid token')
    expect(r.stdout).not.toContain('validated\n')
  })

  it('goes on with a warning when the registry cannot be reached', () => {
    const r = runValidateToken('000')
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('Could not validate token (HTTP 000)')
  })
})
