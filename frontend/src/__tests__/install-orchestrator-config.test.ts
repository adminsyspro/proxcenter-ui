// orchestrator.yaml is bind-mounted into a container that runs as a non-root
// user, so it stays readable by every user of the host: no installer may
// write a secret in it, and an upgrade removes the ones an earlier installer
// left there.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')
const ENTERPRISE = readFileSync(join(ROOT, 'install-enterprise.sh'), 'utf8')
const AIRGAP = readFileSync(join(ROOT, 'install-airgap.sh'), 'utf8')

function functionBody(script: string, name: string): string {
  const start = script.indexOf(`${name}() {`)
  expect(start, name).toBeGreaterThan(-1)
  const end = script.indexOf('\n}\n', start)

  return script.slice(start, end + 3)
}

/** Body of the here-document that follows `cat > ".../orchestrator.yaml"`. */
function yamlHeredoc(script: string): { quoted: boolean; body: string } {
  const m = /cat > "\$INSTALL_DIR\/config\/orchestrator\.yaml" <<\s*('?)(\w+)'?\n([\s\S]*?)\n\2\n/.exec(script)
  expect(m).not.toBeNull()

  return { quoted: m![1] === "'", body: m![3] }
}

describe.each([
  ['install-enterprise.sh', ENTERPRISE],
  ['install-airgap.sh', AIRGAP],
])('%s orchestrator.yaml', (_name, script) => {
  it('is written from a quoted here-document, so nothing is expanded into it', () => {
    const { quoted, body } = yamlHeredoc(script)
    expect(quoted).toBe(true)
    expect(body).not.toContain('$')
  })

  it('names no secret key', () => {
    const { body } = yamlHeredoc(script)
    expect(body).not.toMatch(/^\s*(app_secret|dsn|key|api_key|password):/m)
    expect(body).toContain('driver: postgres')
  })

  it('creates .env under a private umask before writing to it', () => {
    const created = script.indexOf('( umask 077; : > "$INSTALL_DIR/.env" )')
    expect(created).toBeGreaterThan(-1)
    const firstWrite = script.search(/(cat >|>) "\$INSTALL_DIR\/\.env"/)
    expect(firstWrite).toBeGreaterThan(-1)
    expect(created).toBeLessThanOrEqual(firstWrite)
  })

  it('cleans an older file on upgrade', () => {
    const calls = script.split('scrub_orchestrator_config "$INSTALL_DIR/config/orchestrator.yaml" "$INSTALL_DIR/.env"').length - 1
    expect(calls).toBe(1)
  })
})

it('both installers carry the same cleanup function', () => {
  expect(functionBody(ENTERPRISE, 'scrub_orchestrator_config')).toBe(functionBody(AIRGAP, 'scrub_orchestrator_config'))
})
