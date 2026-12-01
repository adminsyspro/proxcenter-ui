// proxcenter-support-bundle.sh runs for real under bash: docker, hostname,
// journalctl and timedatectl are stubs answering from canned data, openssl is
// the real one. Every bundle is decrypted with a throwaway key and searched for
// the secrets the stubs planted. No root, no daemon, no network.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = join(__dirname, '..', '..', '..', 'proxcenter-support-bundle.sh')

// Throwaway values assembled at run time, so that no literal in this file
// reads as a credential to a secret scanner.
const fake = (...parts: string[]) => parts.join('')

// A private key block, header and footer only.
const PEM = (kind: string, edge: 'BEGIN' | 'END') => `-----${edge} ${kind}${kind ? ' ' : ''}${['PRIVATE', 'KEY'].join(' ')}-----`

// Values the stubs plant: none may reach a bundle.
const SECRETS = {
  appSecret: fake('a1b2c3d4', 'e5f6a7b8', 'c9d0e1f2', 'a3b4c5d6'),
  pgPassword: fake('PgPass', 'w0rdXyz987'),
  apiKey: 'f00dfeedcafebabe0123456789abcdef',
  ghcrToken: 'ghp_SecretGhcrToken123456',
  peerToken: 'pveTokenUuid-1111-2222-3333',
  bearer: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyMTIzNDU2In0', 'c2lnbmF0dXJlMTIzNDU2'].join('.'),
  proxyPassword: 'Pr0xyP4ss',
  logPassword: 'hunter2hunter2',
  pxcToken: 'pxc_AbCdEfGhIjKlMnOpQrSt',
  // A password with the delimiters a pattern would stop at.
  smtpPassword: 'Tr0ub,ador&3xyz;end}99',
  // Known to no variable: only its shape gives it away.
  jsonPassword: 'my secret pass',
  bcrypt: '$2b$10$N9qo8uLOickgx2ZMRZoMye',
  // Credentials inside the value of settings that are otherwise printed.
  schemelessProxyPassword: 'Passw0rd9zz',
  feedToken: 'ghp_FeedTokenAbcdef12345',
  catalogKey: fake('Cat', 'Key', 'abcdef', '123456'),
  // A value that runs over three lines.
  keyLine1: 'MULTILINEKEYSTART0001',
  keyLine2: fake('TWlkZGxlTGlu', 'ZU9mS2V5MDAwMg'),
  keyLine3: 'MULTILINEKEYEND0003',
}

const CONTAINERS = ['proxcenter-frontend', 'proxcenter-orchestrator', 'proxcenter-postgres']

const ENV_FILE = `# ProxCenter
VERSION=1.5.3
HTTP_BIND=80
POSTGRES_USER=proxcenter
POSTGRES_PASSWORD=${SECRETS.pgPassword}
APP_SECRET=${SECRETS.appSecret}
ORCHESTRATOR_API_KEY=${SECRETS.apiKey}
GHCR_TOKEN=${SECRETS.ghcrToken}
LICENSE_KEY=
NEXTAUTH_URL=https://proxcenter.corp.example.com
APP_URL=https://proxcenter.corp.example.com
HTTPS_PROXY=http://proxyuser:${SECRETS.proxyPassword}@proxy.corp.example.com:3128
PEER1_IP=10.20.30.41
CUSTOM_THING=some-unknown-value
SMTP_PASSWORD=${SECRETS.smtpPassword}
HTTP_PROXY=svc:${SECRETS.schemelessProxyPassword}@proxy.corp.example.com:3128
CVE_FEED_URL=https://${SECRETS.feedToken}@mirror.corp.example.com/feed
TEMPLATE_CATALOG_URL=https://cat.corp.example.com/list?key=${SECRETS.catalogKey}
SSO_SIGNING_KEY="${SECRETS.keyLine1}
${SECRETS.keyLine2}=
${SECRETS.keyLine3}"
TZ=Europe/Paris
`

const FAKE_DOCKER = `#!/bin/bash
echo "docker $*" >> "$FAKE_ARGV_LOG"
svc() { case "$1" in *frontend*) echo frontend ;; *orchestrator*) echo orchestrator ;; *postgres*) echo postgres ;; esac; }
case "$1" in
  info)
    [ "\${FAKE_DOCKER_DOWN:-0}" = 1 ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
    echo "Server 27.0 | storage overlay2"; exit 0 ;;
  version) echo "Client: 27.0 Server: 27.0"; exit 0 ;;
  compose) echo "Docker Compose version v2.29.7"; exit 0 ;;
  system) echo "TYPE TOTAL ACTIVE SIZE"; exit 0 ;;
  ps)
    case "$*" in
      *"--format {{.Names}}"*) printf '%s\\n' $FAKE_CONTAINERS ;;
      *) printf 'NAMES\\tIMAGE\\tSTATUS\\n'; for c in $FAKE_CONTAINERS; do printf '%s\\tghcr.io/x\\tUp 2 days\\n' "$c"; done ;;
    esac
    exit 0 ;;
  stats) echo "NAME CPU% MEM"; for c in $FAKE_CONTAINERS; do echo "$c 1.2% 300MiB"; done; exit 0 ;;
  image) printf 'digests: ["ghcr.io/adminsyspro/x@sha256:abc"]\\nversion label: 1.5.3\\n'; exit 0 ;;
  inspect)
    fmt="$3"; c="$4"
    case "$fmt" in
      *println*)
        echo "PATH=/usr/bin"
        echo "APP_SECRET=${SECRETS.appSecret}"
        echo "DATABASE_URL=postgresql://proxcenter:${SECRETS.pgPassword}@postgres:5432/proxcenter?schema=public"
        echo "NEXTAUTH_URL=https://proxcenter.corp.example.com"
        echo "PROXCENTER_API_API_KEY=${SECRETS.apiKey}"
        exit 0 ;;
      *split*)
        echo "name: /$c"
        echo "service: $(svc "$c")"
        echo "restart count: 3 | policy: unless-stopped"
        echo "environment (names only): PATH APP_SECRET DATABASE_URL NEXTAUTH_URL PROXCENTER_API_API_KEY"
        echo "networks: proxcenter 172.18.0.5;"
        exit 0 ;;
      *compose.service*) svc "$c"; exit 0 ;;
      *'{{.Image}}'*) echo "sha256:1234"; exit 0 ;;
    esac
    exit 0 ;;
  logs)
    case "\${@: -1}" in
      *frontend*)
        echo "2026-12-01T06:00:00Z [auth] login ok for alice@corp.example.com from 10.20.30.99"
        echo "2026-12-01T06:00:01Z calling https://pve1.corp.example.com:8006/api2/json with PVEAPIToken=root@pam!pxc=${SECRETS.peerToken}"
        echo "2026-12-01T06:00:02Z header Authorization: Bearer ${SECRETS.bearer}"
        echo "2026-12-01T06:00:03Z connect postgres://proxcenter:${SECRETS.pgPassword}@postgres:5432/proxcenter"
        echo "2026-12-01T06:00:04Z {\\"user\\":\\"bob\\",\\"password\\":\\"${SECRETS.logPassword}\\"}"
        echo "2026-12-01T06:00:05Z leaked app secret ${SECRETS.appSecret} in a stack trace"
        echo "2026-12-01T06:00:06Z api token ${SECRETS.pxcToken} used by PVE-PROD"
        echo "${PEM('RSA', 'BEGIN')}"
        echo "MIIEowIBAAKCAQEAsecretkeymaterial"
        echo "${PEM('RSA', 'END')}"
        echo "2026-12-01T06:00:07Z after the key, node pve1 answered from fe80::1:2:3"
        echo '2026-12-01T06:00:09Z smtp login failed password=${SECRETS.smtpPassword} host=mail'
        echo '2026-12-01T06:00:10Z request body {"user":"carol","password":"${SECRETS.jsonPassword}","remember":true}'
        echo '2026-12-01T06:00:11Z stored hash password=${SECRETS.bcrypt}'
        echo '2026-12-01T06:00:12Z key material ${SECRETS.keyLine2}= seen, proxy auth ${SECRETS.schemelessProxyPassword} refused'
        echo '2026-12-01T06:00:13Z fetch https://${SECRETS.feedToken}@mirror.corp.example.com/feed and https://cat.corp.example.com/list?key=${SECRETS.catalogKey}&page=2'
        echo "2026-12-01T06:00:14Z peer host:fd00:10::7 joined"
        echo "2026-12-01T06:00:08Z migration source https://vcenter.site-b.internal/sdk, host esx1.site-b.internal ready, image from https://ghcr.io/adminsyspro"
        ;;
      *orchestrator*)
        printf '\\033[32mINF\\033[0m DRS tick cluster=PVE-PROD node=pve1 ip=10.20.30.41\\n'
        ;;
      *) echo "2026-12-01T06:00:00Z LOG: database system is ready" ;;
    esac
    exit 0 ;;
  exec)
    case "$*" in
      *psql*)
        input=$(cat)
        [ "\${FAKE_PSQL_RC:-0}" != 0 ] && { echo "psql: error: connection refused" >&2; exit "$FAKE_PSQL_RC"; }
        case "$input" in
          *'"Connection"'*) printf 'PVE-PROD\\nhttps://pve1.corp.example.com:8006\\nParis DC\\npve1\\n\\n10.20.30.41\\n'; [ -n "\${FAKE_SHORT_NODE:-}" ] && echo "$FAKE_SHORT_NODE" ;;
          *) echo "----- version"; echo "PostgreSQL 16.4"; echo "----- unfinished"; echo "m1 | failed: password=${SECRETS.logPassword}" ;;
        esac ;;
      *wget*3000*) echo '{"status":"healthy","db":"reachable"}' ;;
      *system/status*) echo '{"version":"1.5.3","hostname":"pve-host","tasks":[]}' ;;
    esac
    exit 0 ;;
esac
exit 0
`

const FAKE_HOSTNAME = `#!/bin/bash
case "$1" in -f) echo "pve-host.corp.example.com" ;; *) echo "pve-host" ;; esac
`

const FAKE_JOURNALCTL = `#!/bin/bash
echo "Dec 01 05:00:00 pve-host kernel: Out of memory: Killed process 4242 (node)"
`

interface Sandbox { dir: string; installDir: string; out: string; env: NodeJS.ProcessEnv; argvLog: string }

let keyDir: string
let cert: string
let key: string

beforeAll(() => {
  keyDir = mkdtempSync(join(tmpdir(), 'support-bundle-key-'))
  cert = join(keyDir, 'support.pem')
  key = join(keyDir, 'support.key')
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=Test Support'], { encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
})

afterAll(() => { rmSync(keyDir, { recursive: true, force: true }) })

let sb: Sandbox

function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'support-bundle-test-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const [name, body] of [['docker', FAKE_DOCKER], ['hostname', FAKE_HOSTNAME], ['journalctl', FAKE_JOURNALCTL], ['timedatectl', '#!/bin/bash\necho "System clock synchronized: yes"\n']] as const) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const installDir = join(dir, 'opt', 'proxcenter')
  mkdirSync(join(installDir, 'config', 'tls'), { recursive: true })
  writeFileSync(join(installDir, '.env'), ENV_FILE)
  writeFileSync(join(installDir, 'docker-compose.yml'), 'services:\n  frontend:\n    environment:\n      - DATABASE_URL=postgresql://${POSTGRES_USER:-proxcenter}:${POSTGRES_PASSWORD}@postgres:5432/x\n      - SESSION_IDLE_TIMEOUT=${SESSION_IDLE_TIMEOUT:-}\n      - POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}\n      SMTP_PASSWORD: ' + SECRETS.smtpPassword + '\n      LDAP_BIND_PASSWORD: Unkn0wn,pass word\n')
  writeFileSync(join(installDir, 'config', 'tls', 'server.key'), `${PEM('', 'BEGIN')}\nTLSKEYMATERIAL\n${PEM('', 'END')}\n`)
  writeFileSync(join(installDir, 'install-airgap.log'), `2026-11-30 OK: installed, token ${SECRETS.ghcrToken}\n`)
  const argvLog = join(dir, 'argv.log')
  return {
    dir,
    installDir,
    out: join(dir, 'out'),
    argvLog,
    env: {
      NODE_ENV: 'test',
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: dir,
      FAKE_ARGV_LOG: argvLog,
      FAKE_CONTAINERS: CONTAINERS.join(' '),
      TERM: 'dumb',
    },
  }
}

beforeEach(() => { sb = makeSandbox() })
afterEach(() => { rmSync(sb.dir, { recursive: true, force: true }) })

function run(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT, '--dir', sb.installDir, '--output', sb.out, '--recipient', cert, ...args], {
    env: { ...sb.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 120_000,
  })
}

/** Decrypts the single .p7m of the output dir and returns its files, path relative to the bundle root. */
function openBundle(): Map<string, string> {
  const p7m = readdirSync(sb.out).filter(f => f.endsWith('.p7m'))
  expect(p7m).toHaveLength(1)
  const extract = join(sb.dir, 'extract')
  mkdirSync(extract)
  const dec = spawnSync('bash', ['-c', `openssl cms -decrypt -binary -inform DER -inkey "${key}" -in "${join(sb.out, p7m[0])}" | tar xz -C "${extract}"`], { encoding: 'utf8' })
  expect(dec.status, dec.stderr).toBe(0)
  const [root] = readdirSync(extract)
  const files = new Map<string, string>()
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name), `${rel}${e.name}/`)
      else files.set(`${rel}${e.name}`, readFileSync(join(d, e.name), 'utf8'))
    }
  }
  walk(join(extract, root), '')
  return files
}

const everything = (files: Map<string, string>) => [...files.values()].join('\n')

describe('proxcenter-support-bundle.sh', () => {
  it('is valid bash and prints its usage', () => {
    expect(spawnSync('bash', ['-n', SCRIPT]).status).toBe(0)
    const r = spawnSync('bash', [SCRIPT, '--help'], { encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Usage:')
    expect(r.stdout).toContain('--anonymize')
  })

  it('writes an encrypted bundle, private to root, that only the key opens', () => {
    const r = run([])
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const [p7m] = readdirSync(sb.out).filter(f => f.endsWith('.p7m'))
    expect(p7m).toMatch(/^proxcenter-support-pve-host-\d{8}T\d{6}Z\.p7m$/)
    expect(statSync(join(sb.out, p7m)).mode & 0o777).toBe(0o600)
    expect(statSync(sb.out).mode & 0o777).toBe(0o700)
    // Not a tarball: encrypted CMS.
    expect(spawnSync('tar', ['tzf', join(sb.out, p7m)]).status).not.toBe(0)
    // The work directory is gone, nothing unencrypted is left behind.
    expect(readdirSync(sb.out)).toEqual([p7m])
    expect(r.stdout).toContain('Encrypted for: CN=Test Support')

    const files = openBundle()
    expect([...files.keys()].sort()).toEqual([
      'MANIFEST.txt',
      'application/frontend-health.txt',
      'application/orchestrator-status.json',
      'containers/overview.txt',
      'containers/proxcenter-frontend/logs.txt',
      'containers/proxcenter-frontend/state.txt',
      'containers/proxcenter-orchestrator/logs.txt',
      'containers/proxcenter-orchestrator/state.txt',
      'containers/proxcenter-postgres/logs.txt',
      'containers/proxcenter-postgres/state.txt',
      'database/database.txt',
      'host/kernel-docker.txt',
      'host/system.txt',
      'install/docker-compose.yml',
      'install/env.txt',
      'install/install-airgap.log',
    ])
    expect(files.get('host/kernel-docker.txt')).toContain('Killed process 4242')
    expect(files.get('application/orchestrator-status.json')).toContain('"version":"1.5.3"')
    expect(files.get('database/database.txt')).toContain('PostgreSQL 16.4')
    expect(files.get('MANIFEST.txt')).toMatch(/anonymized: no/)
  })

  it('never lets a secret value through, and masks credential shapes in the logs', () => {
    expect(run([]).status).toBe(0)
    const files = openBundle()
    const all = everything(files)
    for (const [name, value] of Object.entries(SECRETS)) {
      expect(all, `secret ${name} leaked`).not.toContain(value)
    }
    expect(all).not.toContain('TLSKEYMATERIAL')
    expect(all).not.toContain('secretkeymaterial')

    const fe = files.get('containers/proxcenter-frontend/logs.txt')!
    expect(fe).toMatch(/PVEAPIToken=(root@pam!pxc=)?\[REDACTED\]/)
    expect(fe).toContain('postgres://proxcenter:[REDACTED]@postgres')
    expect(fe).toContain('[REDACTED PRIVATE KEY]')
    // What is not a secret stays readable.
    expect(fe).toContain('login ok for alice@corp.example.com from 10.20.30.99')
    expect(fe).toContain('after the key, node pve1 answered')
    // Terminal colours are stripped.
    expect(files.get('containers/proxcenter-orchestrator/logs.txt')).toContain('INF DRS tick cluster=PVE-PROD')
  })

  it('lists the container environment by name only', () => {
    expect(run([]).status).toBe(0)
    const state = openBundle().get('containers/proxcenter-frontend/state.txt')!
    expect(state).toContain('environment (names only): PATH APP_SECRET DATABASE_URL')
    expect(state).toContain('restart count: 3')
  })

  it('copies the .env values of harmless settings only', () => {
    expect(run([]).status).toBe(0)
    const env = openBundle().get('install/env.txt')!
    expect(env).toContain('VERSION=1.5.3\n')
    expect(env).toContain('HTTP_BIND=80\n')
    expect(env).toContain('PEER1_IP=10.20.30.41\n')
    // On the allowlist although its name says AUTH.
    expect(env).toContain('NEXTAUTH_URL=https://proxcenter.corp.example.com\n')
    expect(env).toContain('APP_URL=https://proxcenter.corp.example.com\n')
    // A URL keeps its host, not what it carries: userinfo, with or without a scheme, and query string.
    expect(env).toContain('HTTPS_PROXY=http://[REDACTED]@proxy.corp.example.com:3128\n')
    expect(env).toContain('HTTP_PROXY=[REDACTED]@proxy.corp.example.com:3128\n')
    expect(env).toContain('CVE_FEED_URL=https://[REDACTED]@mirror.corp.example.com/feed\n')
    expect(env).toContain('TEMPLATE_CATALOG_URL=https://cat.corp.example.com/list?[REDACTED]\n')
    // A value over several lines: its name once, none of its lines taken for a setting.
    expect(env).toContain('SSO_SIGNING_KEY=<set>\n')
    expect(env).toContain('TZ=Europe/Paris\n')
    const settings = env.slice(0, env.indexOf('# files of')).split('\n').filter(l => l && !l.startsWith('#'))
    for (const line of settings) expect(line).toMatch(/^[A-Z][A-Z0-9_]*=(<set>|<empty>|\S.*)$/)
    expect(settings.map(l => l.split('=')[0])).toEqual([
      'VERSION', 'HTTP_BIND', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'APP_SECRET', 'ORCHESTRATOR_API_KEY', 'GHCR_TOKEN', 'LICENSE_KEY', 'NEXTAUTH_URL',
      'APP_URL', 'HTTPS_PROXY', 'PEER1_IP', 'CUSTOM_THING', 'SMTP_PASSWORD', 'HTTP_PROXY', 'CVE_FEED_URL', 'TEMPLATE_CATALOG_URL', 'SSO_SIGNING_KEY', 'TZ',
    ])
    expect(env).toContain('POSTGRES_PASSWORD=<set>\n')
    expect(env).toContain('GHCR_TOKEN=<set>\n')
    expect(env).toContain('LICENSE_KEY=<empty>\n')
    // Unknown setting: name only, and its value is scrubbed everywhere.
    expect(env).toContain('CUSTOM_THING=<set>\n')
    expect(env).not.toContain('some-unknown-value')
  })

  it('keeps Compose placeholders readable', () => {
    expect(run([]).status).toBe(0)
    const compose = openBundle().get('install/docker-compose.yml')!
    expect(compose).toContain('postgresql://${POSTGRES_USER:-proxcenter}:${POSTGRES_PASSWORD}@postgres')
    expect(compose).toContain('SESSION_IDLE_TIMEOUT=${SESSION_IDLE_TIMEOUT:-}')
    expect(compose).toContain('POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}')
  })

  it('masks a hard-coded password whole, delimiters and spaces included', () => {
    expect(run([]).status).toBe(0)
    const files = openBundle()
    const compose = files.get('install/docker-compose.yml')!
    // Known from the .env: replaced as a whole, not up to its first comma.
    expect(compose).toContain('SMTP_PASSWORD: [REDACTED]\n')
    // Known to nothing: the rest of the line goes.
    expect(compose).toContain('LDAP_BIND_PASSWORD: [REDACTED]\n')
    expect(compose).not.toContain('pass word')
    const fe = files.get('containers/proxcenter-frontend/logs.txt')!
    expect(fe).toContain('smtp login failed password=[REDACTED] host=mail')
    expect(fe).toContain('{"user":"carol","password":"[REDACTED]","remember":true}')
    expect(fe).toContain('stored hash password=[REDACTED]')
    expect(fe).toContain('key material [REDACTED] seen, proxy auth [REDACTED] refused')
    expect(fe).toContain('fetch https://[REDACTED]@mirror.corp.example.com/feed and https://cat.corp.example.com/list?key=[REDACTED]&page=2')
  })

  it('keeps the orchestrator API key off every command line', () => {
    expect(run([]).status).toBe(0)
    const argv = readFileSync(sb.argvLog, 'utf8')
    expect(argv).not.toContain(SECRETS.apiKey)
    // Expanded by the shell inside the container, sent on nc's standard input.
    const status = argv.split('\n').find(l => l.includes('/api/v1/system/status'))!
    expect(status).toContain('printf "GET /api/v1/system/status HTTP/1.0')
    expect(status).toContain('X-API-Key: %s')
    expect(status).toContain('"${PROXCENTER_API_API_KEY:-}" | nc -w 10 127.0.0.1 8080')
    expect(status).not.toContain('wget')
    expect(openBundle().get('application/orchestrator-status.json')).toContain('"version":"1.5.3"')
  })

  it('takes days for --since and hands docker hours', () => {
    expect(run(['--since', '7d']).status).toBe(0)
    const argv = readFileSync(sb.argvLog, 'utf8')
    expect(argv).toContain('docker logs --timestamps --since 168h proxcenter-frontend')
    expect(openBundle().get('MANIFEST.txt')).toContain('logs since: 7d')
  })

  it.each(['3w', 'abc', 'h', '', '-1h'])('refuses --since %j', since => {
    const r = run(['--since', since])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('--since takes a number')
  })

  it('keeps only the last megabytes of a long log', () => {
    const big = `#!/bin/bash\nif [ "$1" = logs ]; then head -c 3000000 /dev/zero | tr '\\0' 'x' | fold -w 100; exit 0; fi\nexec ${join(sb.dir, 'bin', 'docker')}.real "$@"\n`
    const bin = join(sb.dir, 'bin')
    spawnSync('mv', [join(bin, 'docker'), join(bin, 'docker.real')])
    writeFileSync(join(bin, 'docker'), big)
    chmodSync(join(bin, 'docker'), 0o755)
    expect(run(['--max-log-mb', '1']).status).toBe(0)
    const log = openBundle().get('containers/proxcenter-frontend/logs.txt')!
    expect(log.startsWith('[truncated: kept the last 1 MB of the logs since 72h]')).toBe(true)
    expect(log.length).toBeLessThanOrEqual(1024 * 1024 + 200)
  })

  it('replaces addresses and names with stable aliases, the table staying outside the bundle', () => {
    const r = run(['--anonymize'])
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const names = readdirSync(sb.out)
    const aliasesFile = names.find(f => f.endsWith('-aliases.txt'))!
    const p7m = names.find(f => f.endsWith('.p7m'))!
    // The file name does not carry the host name either.
    expect(p7m).toMatch(/^proxcenter-support-[0-9a-f]{6}-\d{8}T\d{6}Z\.p7m$/)
    expect(statSync(join(sb.out, aliasesFile)).mode & 0o777).toBe(0o600)

    const files = openBundle()
    expect([...files.keys()].some(f => f.includes('aliases'))).toBe(false)
    const all = everything(files)
    for (const clear of ['10.20.30.41', '10.20.30.99', 'alice@corp.example.com', 'pve1.corp.example.com', 'corp.example.com', 'pve-host', 'PVE-PROD', 'Paris DC', 'fe80::1:2:3', 'fd00:10::7', 'vcenter.site-b.internal', 'esx1.site-b.internal', 'site-b.internal']) {
      expect(all, `${clear} left in clear`).not.toContain(clear)
    }
    for (const value of Object.values(SECRETS)) expect(all).not.toContain(value)

    const aliases = readFileSync(join(sb.out, aliasesFile), 'utf8')
    const aliasOf = (orig: string) => aliases.split('\n').find(l => l.endsWith(`\t${orig}`))?.split('\t')[0]
    const ip = aliasOf('10.20.30.41')
    expect(ip).toMatch(/^ip-\d+$/)
    // Same address, same alias, in every file.
    expect(files.get('install/env.txt')).toContain(`PEER1_IP=${ip}\n`)
    expect(files.get('containers/proxcenter-orchestrator/logs.txt')).toContain(`ip=${ip}`)
    expect(aliasOf('alice@corp.example.com')).toMatch(/^user-\d+$/)
    expect(files.get('containers/proxcenter-frontend/logs.txt')).toContain(`login ok for ${aliasOf('alice@corp.example.com')}@example.invalid`)
    expect(aliasOf('pve1.corp.example.com')).toMatch(/^host-\d+$/)
    // A public service says nothing about the site: left readable.
    expect(files.get('containers/proxcenter-frontend/logs.txt')).toContain('https://ghcr.io/adminsyspro')
    expect(files.get('MANIFEST.txt')).toMatch(/anonymized: yes/)
    expect(r.stdout).toContain('do not send it')
  })

  it('says so when the names of the connections and nodes could not be read', () => {
    const r = run(['--anonymize'], { FAKE_PSQL_RC: '2' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stderr).toContain('Anonymization is partial: the names of the Proxmox connections and nodes could not be read from the database')
    const manifest = openBundle().get('MANIFEST.txt')!
    expect(manifest).toContain('anonymized: partly\n')
    expect(manifest).toContain('could not be read from the database')
    expect(manifest).not.toMatch(/anonymized: yes/)
  })

  it('names the short names it leaves as they are, to the operator only', () => {
    const r = run(['--anonymize'], { FAKE_SHORT_NODE: 'pve' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stderr).toContain('Left as they are, too short to tell from ordinary words: pve')
    const manifest = openBundle().get('MANIFEST.txt')!
    expect(manifest).toContain('anonymized: partly\n')
    expect(manifest).toContain('1 name(s) of 3 characters or less left as they are')
  })

  it('keeps an unencrypted copy only when asked', () => {
    expect(run(['--keep-plaintext']).status).toBe(0)
    const plain = readdirSync(sb.out).find(f => f.endsWith('.tar.gz'))!
    expect(plain).toBeDefined()
    expect(statSync(join(sb.out, plain)).mode & 0o777).toBe(0o600)
    expect(spawnSync('tar', ['tzf', join(sb.out, plain)]).status).toBe(0)
  })

  it('still collects the host when no container of the installation is found', () => {
    const r = run([], { FAKE_CONTAINERS: '' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stderr).toContain('no ProxCenter container found')
    const files = openBundle()
    expect(files.get('host/system.txt')).toContain('===== os =====')
    expect(files.get('database/database.txt')).toContain('no database container')
  })

  it('stops when Docker cannot be reached', () => {
    const r = run([], { FAKE_DOCKER_DOWN: '1' })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/cannot reach (Docker|the Docker daemon)/)
    expect(existsSync(sb.out)).toBe(false)
  })

  it('encrypts for the ProxCenter support certificate it carries when no recipient is given', () => {
    const r = spawnSync('bash', [SCRIPT, '--dir', sb.installDir, '--output', sb.out], { env: sb.env, encoding: 'utf8', timeout: 120_000 })
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('Encrypted for: CN=ProxCenter Support,O=ProxCenter')
    expect(r.stdout).toContain('Send this file to ProxCenter support (support@proxcenter.io)')
    const [p7m] = readdirSync(sb.out).filter(f => f.endsWith('.p7m'))
    // CMS EnvelopedData for one recipient: that certificate, by issuer and serial.
    const info = spawnSync('openssl', ['cms', '-cmsout', '-print', '-inform', 'DER', '-in', join(sb.out, p7m)], { encoding: 'utf8' })
    expect(info.stdout).toContain('CN=ProxCenter Support')
    // The test key cannot open it.
    const dec = spawnSync('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-inkey', key, '-in', join(sb.out, p7m)])
    expect(dec.status).not.toBe(0)
  })

  it('refuses to run from a copy that lost its certificate', () => {
    const copy = join(sb.dir, 'no-cert.sh')
    const body = readFileSync(SCRIPT, 'utf8').replace(/^SUPPORT_CERT="[^"]*"$/m, 'SUPPORT_CERT=""')
    expect(body).toContain('SUPPORT_CERT=""')
    writeFileSync(copy, body)
    const r = spawnSync('bash', [copy, '--dir', sb.installDir, '--output', sb.out], { env: sb.env, encoding: 'utf8' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('carries no support certificate')
  })

  it('refuses a recipient that is not a certificate', () => {
    const bogus = join(sb.dir, 'bogus.pem')
    writeFileSync(bogus, 'not a certificate')
    const r = spawnSync('bash', [SCRIPT, '--dir', sb.installDir, '--output', sb.out, '--recipient', bogus], { env: sb.env, encoding: 'utf8' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('is not a PEM certificate')
  })
})
