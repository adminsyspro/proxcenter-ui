// roadmap#311: the compose files read the optional kek.env through the long
// env_file syntax (required: false), which Docker Compose before 2.24 refuses
// to parse. Every installer checks the version before it touches the files,
// so an upgrade on an older Compose stops with a clear message instead of
// leaving ProxCenter down.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..', '..')
const SCRIPTS = ['install-enterprise.sh', 'install-community.sh', 'install-airgap.sh'].map(name => [name, readFileSync(join(ROOT, name), 'utf8')] as const)

function functionBody(script: string, name: string): string {
  const start = script.indexOf(`${name}() {`)
  expect(start, name).toBeGreaterThan(-1)
  return script.slice(start, script.indexOf('\n}\n', start) + 3)
}

/** Runs require_compose_2_24 with a docker that reports `version`. */
function run(script: string, version: string): { code: number; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'compose-'))
  const docker = join(dir, 'docker')
  writeFileSync(docker, `#!/bin/sh\n[ "$1 $2 $3" = "compose version --short" ] && { [ -n "${version}" ] && echo "${version}"; exit 0; }\nexit 1\n`)
  chmodSync(docker, 0o755)
  const program = `log_error() { echo "ERR: $1"; }\n${functionBody(script, 'require_compose_2_24')}\nrequire_compose_2_24 && echo OK`
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:/usr/bin:/bin` }
    const out = execFileSync('bash', ['-c', program], { env, encoding: 'utf8' })
    return { code: 0, out }
  } catch (err) {
    const e = err as { status: number; stdout: string }
    return { code: e.status, out: e.stdout }
  }
}

describe.each(SCRIPTS)('%s', (_name, script) => {
  it.each(['2.24.0', 'v2.24.0', '2.29.7', '2.30.0-desktop.1', 'v5.0.1'])('accepts Docker Compose %s', version => {
    expect(run(script, version)).toEqual({ code: 0, out: 'OK\n' })
  })

  it.each(['2.23.3', 'v2.21.0', '2.3.10'])('stops on Docker Compose %s, saying what to do', version => {
    const { code, out } = run(script, version)
    expect(code).toBe(1)
    expect(out).toContain('2.24')
  })

  it('stops when the compose plugin is missing', () => {
    expect(run(script, '').code).toBe(1)
  })
})

it('every installer checks before it fetches or writes a compose file', () => {
  const [enterprise, community, airgap] = SCRIPTS.map(([, s]) => s)
  expect(functionBody(enterprise, 'main')).toMatch(/install_docker\n\s+require_compose_2_24/)
  expect(functionBody(community, 'main')).toMatch(/install_docker\n\s+require_compose_2_24/)
  expect(functionBody(airgap, 'require_docker')).toContain('require_compose_2_24')
})

// Found in the lab test of roadmap#311: a key file mounted through
// docker-compose.override.yml is dropped by every `docker compose -f` run (the
// HA cluster and the update command the installers print), and the keys are
// then unavailable. Each service that reads kek.env mounts /opt/proxcenter/secrets
// itself, read-only, at /run/proxcenter.
describe.each(['docker-compose.community.yml', 'docker-compose.enterprise.yml', 'docker-compose.ha.yml'])('%s', file => {
  it('mounts the key file folder read-only in every service that reads kek.env', async () => {
    const { parse } = await import('yaml')
    const services = (parse(readFileSync(join(ROOT, file), 'utf8')) as { services: Record<string, { env_file?: { path: string }[]; volumes?: string[] }> }).services
    const readers = Object.entries(services).filter(([, s]) => s.env_file?.some(e => e.path === './kek.env'))
    expect(readers.length).toBeGreaterThan(0)
    for (const [name, s] of readers) expect(s.volumes, name).toContain('./secrets:/run/proxcenter:ro')
  })
})
