/**
 * The scripts of a Linux desktop's account and session, run for real by python3
 * in a folder that stands for its root, as in linuxScripts.test.ts. The guest is
 * one fake program under the names of all its commands: it keeps the accounts in
 * /etc/passwd, what systemd and GNOME know in a file, and writes down each call.
 * Its grdctl reads the password from the terminal it is given, and from nowhere else.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LINUX_ACCOUNT_SCRIPT, LINUX_ADMIN_GROUPS, LINUX_LOGOFF_SCRIPT, LINUX_SESSION_SCRIPT, LINUX_SIGN_OUT_CUT_SCRIPT } from './linuxScripts'

vi.setConfig({ testTimeout: 60_000 })

/** The accounts have the uid of whoever runs the tests: another could not be given its files. */
const UID = process.getuid!()
const DIR = '/etc/proxcenter-vdi'
const NOTE = '/run/proxcenter-vdi/session'
const CHANGED = '/run/proxcenter-vdi/rdp-changed'
const OVERRIDE = '/etc/systemd/system/proxcenter-vdi-session.service.d/user.conf'
const MARKER = 'ProxCenter VDI d1'
const PASSWORD = 'pA5s.word-of_THE.desktop-0123456'
const NEVER_RAN = { ActiveState: 'inactive', Result: 'success', InactiveExitTimestampMonotonic: '0' }
const SIGNED_OUT = { ActiveState: 'inactive', Result: 'success', InactiveExitTimestampMonotonic: '4200' }
const OPEN = { ActiveState: 'active', Result: 'success', InactiveExitTimestampMonotonic: '4200' }
const FAILED = { ActiveState: 'failed', Result: 'exit-code', InactiveExitTimestampMonotonic: '4200' }

const PROGRAMS = ['runuser', 'grdctl', 'systemctl', 'loginctl', 'getent', 'useradd', 'usermod', 'gpasswd', 'id']
const GUEST = String.raw`#!/usr/bin/python3 -I
import json, os, signal, sys, termios
ROOT, UID = '@ROOT@', @UID@
name, args = os.path.basename(sys.argv[0]), sys.argv[1:]
def load():
    with open(ROOT + '/guest.json') as f: return json.load(f)
def save(g):
    # Listens as GNOME does: only with a session, its server started, and RDP enabled.
    g['listening'] = (g['unit']['ActiveState'] == 'active' or bool(g.get('lingers'))) and g['rdp'] == 'active' and g['set']['Status'] == 'enabled' and not g.get('deaf')
    with open(ROOT + '/guest.json', 'w') as f: json.dump(g, f)
    table = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
    table += '   0: 0100007F:1F90 0100007F:0D3D 0A 00000000:00000000 00:00000000 00000000     0        0 1\n'
    if g['listening']: table += '   1: 00000000000000000000000000000000:0D3D 0:0000 0A 00000000:00000000 00:00000000 00000000  %d        0 2\n' % UID
    if g.get('other'): table += '   2: 00000000:0D3D 0:0000 0A 00000000:00000000 00:00000000 00000000  112        0 3\n'
    if g.get('watched'): table += '   3: 0000000000000000FFFF0000E600A80A:0D3D 0000000000000000FFFF00000500A80A:D431 01 00000000:00000000 00:00000000 00000000  1000        0 9\n'
    with open(ROOT + '/proc/net/tcp6', 'w') as f: f.write(table)
def rows(kind):
    with open(ROOT + '/etc/' + kind) as f: return [l.rstrip('\n') for l in f]
def add(kind, row):
    with open(ROOT + '/etc/' + kind, 'a') as f: f.write(row + '\n')
g = load()
call = {'name': name, 'args': args, 'env': dict(os.environ), 'tty': os.isatty(0)}
code = 0
line = ' '.join([name] + args)
if name != 'runuser' and g.get('hangs') and g['hangs'] in line:
    signal.pause()
if name != 'runuser' and g.get('floods') and g['floods'] in line:
    for _ in range(3): os.write(1, b'x' * 50000)
if name != 'runuser' and g.get('breaks') and g['breaks'] in line: sys.exit(1)
if name == 'runuser':
    if args[0] != '-u' or args[2] != '--': sys.exit(99)
    os.environ['PXC_AS'] = args[1]
    os.execvpe(args[3], args[3:], dict(os.environ))
if name == 'getent':
    kind, key = args
    found = [r for r in rows(kind) if key in (r.split(':')[0], r.split(':')[2])]
    if found: print(found[0])
    code = 0 if found else 2
elif name == 'id':
    own = [r.split(':')[0] for r in rows('group') if args[1] in r.split(':')[3].split(',')]
    print(' '.join([args[1]] + own))
elif name == 'gpasswd':
    changed = []
    for r in rows('group'):
        f = r.split(':')
        if f[0] == args[2]: f[3] = ','.join(u for u in f[3].split(',') if u != args[1])
        changed.append(':'.join(f))
    with open(ROOT + '/etc/group', 'w') as f: f.write('\n'.join(changed) + '\n')
elif name == 'useradd':
    uid = args[args.index('-u') + 1] if '-u' in args else str(g.get('nextUid', UID))
    home = args[args.index('-d') + 1]
    add('passwd', ':'.join([args[-1], 'x', uid, uid, args[args.index('-c') + 1], home, '/bin/bash']))
    add('group', ':'.join([args[-1], 'x', uid, '']))
    os.makedirs(ROOT + home, exist_ok=True)
elif name == 'loginctl':
    os.makedirs(ROOT + '/run/user/%d' % UID, exist_ok=True)
elif name == 'grdctl' and args == ['--headless', 'status', '--show-credentials']:
    print('Overall:\n\tUnit status: active\nRDP:')
    for k, v in g['set'].items(): print('\t%s: %s' % (k, v))
    print('VNC:\n\tStatus: disabled\n\tPassword: of-another-server')
    print('Init TPM credentials failed: tcti:IO failure, using GKeyFile as fallback', file=sys.stderr)
    code = g.get('statusCode', 0)
elif name == 'grdctl' and g.get('grdctl') == 'refuses' and args[-1] == 'set-credentials':
    code = 3
elif name == 'grdctl':
    assert args[:2] == ['--headless', 'rdp']
    what = args[2]
    if what == 'set-credentials':
        # The real one asks the same way, and stops echoing for the password.
        assert len(args) == 3 and os.isatty(0) and os.isatty(1)
        print('Init TPM credentials failed: tcti:IO failure', file=sys.stderr)
        def ask(prompt, hidden=False):
            os.write(1, prompt)
            if hidden:
                t = termios.tcgetattr(0); t[3] &= ~termios.ECHO; termios.tcsetattr(0, termios.TCSANOW, t)
            text = b''
            while not text.endswith(b'\n'): text += os.read(0, 1)
            return text[:-1].decode()
        g['set']['Username'] = ask(b'Username: ')
        g['set']['Password'] = ask(b'Password: ', True)
        call['read'] = [g['set']['Username'], g['set']['Password']]
    elif what == 'set-tls-cert': g['set']['TLS certificate'] = args[3]
    elif what == 'set-tls-key': g['set']['TLS key'] = args[3]
    elif what == 'set-port': g['set']['Port'] = args[3]
    elif what == 'disable-view-only': g['set']['View-only'] = 'no'
    elif what == 'enable': g['set']['Status'] = 'enabled'
    else: code = 64
elif name == 'systemctl':
    user = '--user' in args
    masked = g.get('masked') or g.get('maskedUntilRestart')
    a = [x for x in args if x not in ('--user', '--no-block', '--runtime')]
    verb, what = a[0], a[1] if len(a) > 1 else ''
    if user and os.environ.get('XDG_RUNTIME_DIR') != ROOT + '/run/user/%d' % UID: sys.exit(98)
    if verb == 'is-system-running':
        print(g.get('system', 'running'))
    elif verb == 'show' and user:
        print(g['rdp'])
    elif verb == 'show' and what.startswith('user@'):
        if g['manager'] == 'active': open(ROOT + '/run/user/%d/bus' % UID, 'w').close()
        print(g['manager'])
    elif verb == 'show':
        for k, v in g['unit'].items(): print('%s=%s' % (k, v))
        # What systemd says the next times.
        if g.get('next'):
            g['unit'].update(g['next'].pop(0))
    elif verb == 'is-enabled':
        print('masked' if g.get('masked') else 'masked-runtime' if g.get('maskedUntilRestart') else 'enabled' if g['enabled'] else 'disabled')
        code = 0 if g['enabled'] and not masked else 1
    # Each takes away the mask of its own folder only.
    elif verb == 'unmask': g['maskedUntilRestart' if '--runtime' in args else 'masked'] = False
    elif user and masked and verb in ('enable', 'start', 'restart'): code = 1
    elif verb == 'enable': g['enabled'] = True
    elif user and verb in ('start', 'restart'):
        g['rdp'] = 'active'
        # It reads its password then, and only then.
        g['serves'] = g['set']['Password']
    elif user and verb == 'stop': g['rdp'] = 'inactive'
    elif verb == 'start' and what.startswith('user@'): g['manager'] = g.get('managerStarts', 'active')
    elif verb == 'start':
        g['unit'] = {'ActiveState': g.get('starts', 'active'), 'Result': 'success' if g.get('starts', 'active') == 'active' else 'exit-code', 'InactiveExitTimestampMonotonic': '9000'}
        if g['enabled'] and g['rdp'] != 'active': g.update(rdp='active', serves=g['set']['Password'])
    elif verb == 'stop': g['unit'].update({'ActiveState': 'inactive', **g.get('stops', {})})
save(g)
with open(ROOT + '/calls', 'a') as f: f.write(json.dumps(call) + '\n')
try:
    with open(ROOT + '/kill') as f: at = f.read()
except FileNotFoundError: at = None
if at and at in line:
    os.unlink(ROOT + '/kill')
    os.kill(os.getppid(), signal.SIGKILL)
sys.exit(code)
`

let root: string
const at = (path: string) => join(root, path)
const read = (path: string) => readFileSync(at(path), 'utf8')
function put(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), text, { mode })
}
type Call = { name: string; args: string[]; env: Record<string, string>; tty: boolean; read?: string[] }
const calls = (): Call[] => (existsSync(at('calls')) ? read('calls').trim().split('\n').map(l => JSON.parse(l)) : [])
const said = () => calls().map(c => [c.name, ...c.args].join(' '))
const forget = () => rmSync(at('calls'), { force: true })
const guest = () => JSON.parse(read('guest.json'))
const set = (over: object) => put('guest.json', JSON.stringify({ ...guest(), ...over }))
const settings = (over: object) => set({ set: { ...guest().set, ...over } })
const passwd = () => read('/etc/passwd').trim().split('\n').map(l => l.split(':'))
const names = () => passwd().map(f => f[0])

/** `extra`: one line of Python, for what a test without root cannot make. */
function run(script: string, input?: object, prefix: string[] = [], extra = '') {
  expect(script.match(/^ROOT = ''$/gm)).toHaveLength(1)
  const [program, ...args] = [...prefix, '/usr/bin/python3', '-I', '-c', script.replace(/^ROOT = ''$/m, `ROOT = ${JSON.stringify(root)}${extra && `; ${extra}`}`)]
  const r = spawnSync(program, args, { input: input ? JSON.stringify(input) : '', encoding: 'utf8', env: {} as NodeJS.ProcessEnv })
  expect(r.stdout + r.stderr).not.toContain(PASSWORD)
  return { ...r, answer: () => {
    expect(r.stderr).toBe('')
    expect(r.stdout).toMatch(/^[\x20-\x7e]+\n$/)
    return JSON.parse(r.stdout)
  } }
}
const input = (over: object = {}) => ({ marker: MARKER, names: ['alice', 'alice-2', 'user'], fullName: 'Alice Martin', password: PASSWORD, start: true, ...over })
const open = (over: object = {}, prefix?: string[], extra?: string) => run(LINUX_ACCOUNT_SCRIPT, input(over), prefix, extra)
const reconnect = () => open({ start: false }).answer()
const logoff = () => run(LINUX_LOGOFF_SCRIPT).answer()
const OK = { ok: true, name: 'alice', signedOut: false }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pxc-linux-session-'))
  put('/usr/bin/runuser', GUEST.replace('@ROOT@', root).replace('@UID@', String(UID)), 0o755)
  for (const name of PROGRAMS.slice(1)) linkSync(at('/usr/bin/runuser'), at(`/usr/bin/${name}`))
  put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nbackup:x:34:34:backup:/var/backups:/usr/sbin/nologin\n')
  put('/etc/group', 'root:x:0:\nbackup:x:34:\nsudo:x:27:\ndocker:x:998:\naudio:x:29:\n')
  put('/proc/net/tcp6', '')
  put('/proc/net/tcp', '')
  mkdirSync(at('/home'))
  put(`${DIR}/rdp.crt`, 'the certificate')
  put(`${DIR}/rdp.key`, 'the key', 0o600)
  put('guest.json', JSON.stringify({
    unit: NEVER_RAN, rdp: 'inactive', manager: 'inactive', enabled: false,
    set: { Status: 'disabled', Port: '3389', 'TLS certificate': '', 'TLS fingerprint': '(null)', 'TLS key': '', 'View-only': 'yes', 'Negotiate port': 'no', Username: '(null)', Password: '(null)' },
  }))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Every file of the guest that the scripts write, with its rights. */
function files(folder = ''): Record<string, string> {
  const all: Record<string, string> = {}
  for (const name of readdirSync(at(folder || '/')).sort()) {
    const path = `${folder}/${name}`
    if (['/calls', '/kill', '/usr', '/proc'].includes(path)) continue
    const s = lstatSync(at(path))
    if (s.isDirectory()) Object.assign(all, files(path))
    else all[path] = `${(s.mode & 0o777).toString(8)} ${readFileSync(at(path), 'utf8')}`
  }
  return all
}

describe('the first opening', () => {
  it('makes an account without a password, and opens its session', () => {
    expect(open().answer()).toEqual(OK)
    expect(passwd().at(-1)).toEqual(['alice', 'x', String(UID), String(UID), `Alice Martin,,,,${MARKER}`, '/home/alice', '/bin/bash'])
    expect(said().find(c => c.startsWith('useradd'))).toBe(`useradd -m -d /home/alice -s /bin/bash -U -c Alice Martin,,,,${MARKER} alice`)
    expect(JSON.parse(read(`${DIR}/account.json`))).toEqual({ marker: MARKER, name: 'alice', uid: UID })
    expect(statSync(at(`${DIR}/account.json`)).mode & 0o777).toBe(0o600)
    expect(read(OVERRIDE)).toBe('[Service]\nUser=alice\n')
    expect(existsSync(at(`${DIR}/session.env`))).toBe(true)
    expect(said().indexOf('systemctl daemon-reload')).toBeLessThan(said().indexOf('systemctl start proxcenter-vdi-session.service'))
    expect(guest()).toMatchObject({ listening: true, serves: PASSWORD, enabled: true })
    // Nothing is left to open, nor to restart.
    expect(existsSync(at(NOTE)) || existsSync(at(CHANGED))).toBe(false)
  })

  it('gives the server its settings in the order of the trial, the password through the terminal alone', () => {
    open().answer()
    expect(said().filter(c => c.startsWith('grdctl'))).toEqual([
      'grdctl --headless status --show-credentials', `grdctl --headless rdp set-tls-cert ${at(`${DIR}/user.crt`)}`, `grdctl --headless rdp set-tls-key ${at(`${DIR}/user.key`)}`,
      'grdctl --headless rdp set-credentials', 'grdctl --headless rdp disable-view-only', 'grdctl --headless rdp enable',
    ])
    expect(calls().find(c => c.read)).toMatchObject({ read: ['alice', PASSWORD], tty: true })
    for (const { args, env } of calls()) expect(JSON.stringify([args, env])).not.toContain(PASSWORD)
    for (const [path, text] of Object.entries(files())) if (path !== '/guest.json') expect(text, path).not.toContain(PASSWORD)
  })

  it('runs what concerns the user as the user, in an environment of its own', () => {
    open().answer()
    const theirs = calls().filter(c => c.name === 'grdctl' || c.args.includes('--user'))
    expect(theirs.length).toBeGreaterThan(8)
    for (const { env } of theirs) {
      const { LC_CTYPE: _, ...rest } = env
      expect(rest).toEqual({ PXC_AS: 'alice', PATH: expect.any(String), LC_ALL: 'C', HOME: at('/home/alice'), USER: 'alice', LOGNAME: 'alice', XDG_RUNTIME_DIR: at(`/run/user/${UID}`), DBUS_SESSION_BUS_ADDRESS: `unix:path=${at(`/run/user/${UID}/bus`)}` })
    }
  })

  it('gives the server a copy of the certificate, its key read by the user alone', () => {
    open().answer()
    expect(read(`${DIR}/user.crt`)).toBe('the certificate')
    expect(read(`${DIR}/user.key`)).toBe('the key')
    expect(statSync(at(`${DIR}/user.key`))).toMatchObject({ uid: UID, mode: 0o100400 })
  })

  it('leaves nothing for GNOME to ask: keyring, screen lock, first run', () => {
    open().answer()
    expect(read('/home/alice/.local/share/keyrings/Default.keyring')).toBe('[keyring]\ndisplay-name=Default\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n')
    expect(read('/home/alice/.local/share/keyrings/default')).toBe('Default')
    expect(read('/home/alice/.local/share/gnome-shell/lock-warning-shown')).toBe('')
    expect(existsSync(at('/home/alice/.config/gnome-initial-setup-done'))).toBe(true)
    expect(statSync(at('/home/alice/.local/share/keyrings')).mode & 0o777).toBe(0o700)
  })

  it('takes the first name that is no account, no group and no home', () => {
    put('/home/dora/file', 'of somebody who left')
    expect(open({ names: ['backup', 'sudo', 'dora', 'dora-2'] }).answer()).toEqual({ ...OK, name: 'dora-2' })
    expect(readdirSync(at('/home/dora'))).toEqual(['file'])
  })

  it('makes nothing without a free name, a certificate, or a useradd', () => {
    expect(open({ names: ['root', 'backup'] }).answer()).toEqual({ ok: false, detail: 'create: no_free_name 0x00000000' })
    rmSync(at('/usr/bin/useradd'))
    expect(open().answer()).toEqual({ ok: false, detail: 'create: FileNotFoundError 0x00000002' })
    rmSync(at(`${DIR}/rdp.key`))
    expect(open().answer()).toEqual({ ok: false, detail: 'certificate: not_there 0x00000000' })
    expect(names()).toEqual(['root', 'backup'])
  })

  it('takes any full name', () => {
    expect(open({ fullName: 'Kim:\n \uae40\uc18c\uc601, \ud800"$(id)' }).answer()).toEqual(OK)
    expect(passwd().at(-1)![4]).toBe(`Kim \uae40\uc18c\uc601 ?"$(id),,,,${MARKER}`)
  })
})

describe('a later opening', () => {
  beforeEach(() => { open().answer(); forget() })

  it('changes nothing and restarts nothing', () => {
    const before = files()
    for (const start of [true, false]) expect(open({ start }).answer()).toEqual(OK)
    expect(files()).toEqual(before)
    expect(said().filter(c => /restart|useradd|gpasswd|set-|stop|daemon-reload|service$/.test(c) && !/--no-block start user@|is-enabled/.test(c))).toEqual([])
  })

  it.each([
    ['the password', () => settings({ Password: 'chosen-inside' })],
    ['the name', () => settings({ Username: 'mallory' })],
    ['all the settings', () => settings({ Status: 'disabled', 'TLS certificate': '', 'TLS key': '', Username: '(null)', Password: '(null)' })],
    ['the port', () => settings({ Port: '3390' })],
    ['the certificate, that an admin replaced', () => put(`${DIR}/rdp.crt`, 'another certificate')],
    ['the key, in its copy', () => { chmodSync(at(`${DIR}/user.key`), 0o600); put(`${DIR}/user.key`, 'x') }],
  ])('puts back %s, and restarts the server alone, once', (_what, change) => {
    const before = guest().set
    change()
    set({ serves: 'an old one' })
    expect(open().answer()).toEqual(OK)
    expect(said().filter(c => /restart|start proxcenter/.test(c) && c.startsWith('systemctl'))).toEqual(['systemctl --user restart gnome-remote-desktop-headless.service'])
    expect(guest()).toMatchObject({ serves: PASSWORD, set: before })
    for (const kind of ['crt', 'key']) expect(read(`${DIR}/user.${kind}`)).toBe(read(`${DIR}/rdp.${kind}`))
    forget()
    expect(open().answer()).toEqual(OK)
    expect(said().some(c => c.includes(' restart '))).toBe(false)
  })

  it('restarts the server after a run that was cut between the password and that restart', () => {
    settings({ Password: 'chosen-inside' })
    set({ serves: 'chosen-inside' })
    put('kill', 'is-enabled')
    // The parent of what a user runs is the script: runuser gives its place up here.
    expect(open().signal).toBe('SIGKILL')
    expect(guest()).toMatchObject({ serves: 'chosen-inside', set: { Password: PASSWORD } })
    expect(open().answer()).toEqual(OK)
    expect(guest().serves).toBe(PASSWORD)
  })

  it('says no more than a code when grdctl fails, or never asks for the password', () => {
    settings({ Password: 'chosen-inside' })
    set({ grdctl: 'refuses' })
    expect(open().answer()).toEqual({ ok: false, detail: 'credentials: exit 0x00000003' })
    set({ grdctl: null, hangs: 'set-credentials' })
    expect(open().answer()).toEqual({ ok: false, detail: 'credentials: TimeoutExpired 0x00000000' })
    set({ hangs: null, statusCode: 1 })
    expect(open()).toMatchObject({ stderr: '', stdout: '{"ok":false,"detail":"settings: exit 0x00000001"}\n' })
  })

  it.each(['status --show', 'set-credentials', 'is-enabled'])('reads no more than it needs of what the user can make say anything: %s', floods => {
    settings({ Password: 'chosen-inside' })
    set({ floods })
    expect(open().answer()).toEqual({ ok: false, detail: expect.stringMatching(/^(settings|credentials|service): too_long 0x00000001$/) })
  })

  it('has a command that does not end told apart from one that fails: it is asked again', () => {
    set({ hangs: 'enable-linger' })
    expect(open().answer()).toEqual({ ok: false, detail: 'user_manager: TimeoutExpired 0x00000000' })
    set({ hangs: null })
    expect(open().answer()).toEqual(OK)
  })

  it('replaces the copy of the key whatever its owner made of it, without reading it whole', () => {
    // The folder is root's: they can only change the file itself. The other two are there in case.
    const key = at(`${DIR}/user.key`)
    for (const make of [
      () => { chmodSync(key, 0o600); truncateSync(key, 2 ** 40) },
      () => { chmodSync(key, 0o600); writeFileSync(key, 'the kez') },
      () => { rmSync(key); expect(spawnSync('/usr/bin/mkfifo', [key]).status).toBe(0) },
      () => { rmSync(key); symlinkSync(at(`${DIR}/rdp.key`), key) },
      // Closed to themselves, GNOME could not read it at its next start. Root reads it all the same, a test does not: open to all, it says as much.
      () => chmodSync(key, 0),
      () => chmodSync(key, 0o444),
    ]) {
      make()
      forget()
      expect(open().answer()).toEqual(OK)
      expect(lstatSync(key)).toMatchObject({ mode: 0o100400, size: 'the key'.length })
      expect(read(`${DIR}/user.key`)).toBe('the key')
      expect(said().filter(c => c.includes(' restart '))).toHaveLength(1)
    }
    expect(read(`${DIR}/rdp.key`)).toBe('the key')
  })

  it('opens for a user whose home is a mount that root cannot look at', () => {
    const hidden = `import os; home, look = ${JSON.stringify(at('/home/alice'))}, os.lstat; os.lstat = lambda path, **how: look('/dev/null/x' if path == home else path, **how)`
    expect(open({}, undefined, hidden).answer()).toEqual(OK)
  })

  it.each([
    ['for good', { masked: true }], ['until the next start', { maskedUntilRestart: true }], ['both ways', { masked: true, maskedUntilRestart: true }],
  ])('unmasks the server that the user masked %s', (_how, masks) => {
    set({ ...masks, rdp: 'inactive' })
    expect(open().answer()).toEqual(OK)
    expect(guest()).toMatchObject({ listening: true })
    expect(guest().masked || guest().maskedUntilRestart).toBeFalsy()
  })

  it('starts the server again when it stays stopped under an open session', () => {
    set({ rdp: 'failed' })
    expect(open().answer()).toEqual(OK)
    expect(said()).toContain('systemctl --user restart gnome-remote-desktop-headless.service')
    expect(said()).not.toContain('systemctl start proxcenter-vdi-session.service')
  })

  it('takes the account out of the groups of administrators, and of no other', () => {
    put('/etc/group', `sudo:x:27:bob,alice\ndocker:x:998:alice\naudio:x:29:alice\nalice:x:${UID}:\n`)
    expect(open().answer()).toEqual(OK)
    expect(read('/etc/group')).toBe(`sudo:x:27:bob\ndocker:x:998:\naudio:x:29:alice\nalice:x:${UID}:\n`)
  })

  it('locks its password again, whatever was done to it', () => {
    open().answer()
    expect(said()).toContain('usermod -L -e  alice')
  })

  it('writes nothing in a home that already has its files, nor through a link', () => {
    const share = '/home/alice/.local/share'
    put(`${share}/keyrings/default`, 'login')
    rmSync(at(`${share}/gnome-shell`), { recursive: true })
    rmSync(at(`${share}/keyrings/Default.keyring`))
    symlinkSync(at('/etc/passwd'), at(`${share}/keyrings/Default.keyring`))
    const before = read('/etc/passwd')
    open().answer()
    expect(read(`${share}/keyrings/default`)).toBe('login')
    expect(read('/etc/passwd')).toBe(before)
    expect(read(`${share}/gnome-shell/lock-warning-shown`)).toBe('')
  })

  it('opens for a user whose home takes no more files', () => {
    rmSync(at('/home/alice/.config'), { recursive: true })
    chmodSync(at('/home/alice'), 0o500)
    expect(open().answer()).toEqual(OK)
    chmodSync(at('/home/alice'), 0o700)
  })

  it('knows its account by the marker, not by the names it is given', () => {
    expect(open({ names: ['a-martin'] }).answer()).toEqual(OK)
    expect(names()).toEqual(['root', 'backup', 'alice'])
  })
})

describe('an account that is gone, or not whole', () => {
  const remove = (home: boolean) => {
    put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\n')
    put('/etc/group', 'root:x:0:\n')
    if (home) rmSync(at('/home/alice'), { recursive: true })
  }
  beforeEach(() => { open().answer(); put('/home/alice/work', 'of alice'); forget() })

  it('is made again with its uid, and so with its home', () => {
    remove(false)
    expect(open().answer()).toEqual(OK)
    expect(said().find(c => c.startsWith('useradd'))).toContain(` -u ${UID} `)
    expect(read('/home/alice/work')).toBe('of alice')
  })

  it('is made again under its name when its home went with it', () => {
    remove(true)
    expect(open({ names: ['a-martin'] }).answer()).toEqual(OK)
    expect(said().find(c => c.startsWith('useradd'))).not.toContain(' -u ')
  })

  it('takes another name when its uid is somebody else\'s: they do not get that home, nor does it theirs', () => {
    remove(false)
    put('/etc/passwd', `root:x:0:0:root:/root:/bin/bash\nbob:x:${UID}:${UID}::/home/bob:/bin/bash\n`)
    expect(open().answer()).toEqual({ ...OK, name: 'alice-2' })
    expect(read(OVERRIDE)).toBe('[Service]\nUser=alice-2\n')
    // The session of the first one is closed before.
    expect(said().indexOf('systemctl --no-block stop proxcenter-vdi-session.service')).toBeLessThan(said().indexOf('systemctl daemon-reload'))
    expect(read(`${DIR}/user.key`)).toBe('the key')
  })

  it('is not an account of the same name with another uid', () => {
    remove(true)
    put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nalice:x:4242:4242:the other Alice:/home/alice:/bin/bash\n')
    expect(open().answer()).toEqual({ ...OK, name: 'alice-2' })
    expect(passwd().find(f => f[0] === 'alice')![2]).toBe('4242')
  })

  it('is not that of another desktop, of which this one is a copy', () => {
    expect(open({ marker: 'ProxCenter VDI d2' }).answer()).toEqual({ ...OK, name: 'alice-2' })
  })

  it('before its uid is written, is only known by the marker in its full name', () => {
    put(`${DIR}/account.json`, JSON.stringify({ marker: MARKER, name: 'alice' }))
    expect(open().answer()).toEqual(OK)
    put(`${DIR}/account.json`, JSON.stringify({ marker: MARKER, name: 'backup' }))
    put('/etc/passwd', 'backup:x:34:34:backup:/var/backups:/usr/sbin/nologin\n')
    rmSync(at('/home/alice'), { recursive: true })
    put('/etc/group', '')
    expect(open().answer()).toEqual(OK)
  })
})

describe('a first opening that is cut, then run again', () => {
  it.each([
    'useradd', 'id -nG', 'enable-linger', 'start user@', 'stop proxcenter', 'daemon-reload', 'status --show', 'set-tls-cert', 'set-tls-key',
    'set-credentials', 'disable-view-only', 'rdp enable', '--user enable', 'reset-failed', 'start proxcenter',
  ])('at %s, ends in the same state', where => {
    open().answer()
    const expected = files()
    for (const path of ['/etc/proxcenter-vdi/account.json', '/etc/proxcenter-vdi/session.env', '/etc/proxcenter-vdi/user.crt', '/etc/proxcenter-vdi/user.key', OVERRIDE]) rmSync(at(path))
    rmSync(at('/home/alice'), { recursive: true })
    rmSync(at('/run'), { recursive: true })
    put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nbackup:x:34:34:backup:/var/backups:/usr/sbin/nologin\n')
    put('/etc/group', 'root:x:0:\nbackup:x:34:\nsudo:x:27:\ndocker:x:998:\naudio:x:29:\n')
    put('guest.json', JSON.stringify({ unit: NEVER_RAN, rdp: 'inactive', manager: 'inactive', enabled: false, set: { ...guest().set, Status: 'disabled', 'TLS certificate': '', 'TLS key': '', 'View-only': 'yes', Username: '(null)', Password: '(null)' } }))
    put('kill', where)
    expect(open().signal).toBe('SIGKILL')
    expect(existsSync(at('kill'))).toBe(false)
    // A console that reconnects then: nobody signed out.
    expect(open({ start: false }).answer()).toEqual(OK)
    const { '/guest.json': now, ...rest } = files()
    const { '/guest.json': then, ...others } = expected
    expect(rest).toEqual(others)
    expect({ ...JSON.parse(now.slice(4)), unit: null }).toEqual({ ...JSON.parse(then.slice(4)), unit: null })
  })

  it('waits for no other: it says busy', () => {
    mkdirSync(at('/run/proxcenter-vdi'), { recursive: true })
    const held = open({}, ['/usr/bin/flock', at('/run/proxcenter-vdi/lock')])
    expect(held.answer()).toEqual({ ok: false, detail: 'lock: busy 0x00000001' })
    expect(calls()).toEqual([])
  })
})

describe('the user who signed out', () => {
  beforeEach(() => { open().answer(); forget() })
  const starts = () => said().filter(c => c === 'systemctl start proxcenter-vdi-session.service').length

  it('is not signed in again by a console that reconnects, and is when they ask', () => {
    set({ unit: SIGNED_OUT })
    for (let i = 0; i < 2; i++) expect(reconnect()).toEqual({ ...OK, signedOut: true })
    expect(starts()).toBe(0)
    expect(open().answer()).toEqual(OK)
    expect(starts()).toBe(1)
    expect(guest().listening).toBe(true)
    expect(reconnect()).toEqual(OK)
  })

  it('is seen while GNOME is still closing, whether its server has stopped or its unit is stopping', () => {
    set({ rdp: 'inactive', next: [OPEN, OPEN, { ...OPEN, ActiveState: 'deactivating' }, SIGNED_OUT] })
    expect(reconnect()).toEqual({ ...OK, signedOut: true })
    set({ unit: { ...OPEN, ActiveState: 'deactivating' }, next: [{ ActiveState: 'deactivating' }, SIGNED_OUT] })
    expect(reconnect()).toEqual({ ...OK, signedOut: true })
    expect(starts()).toBe(0)
  })

  it('is not one whose session failed, is starting again, or never ran since the computer started', () => {
    for (const unit of [FAILED, NEVER_RAN]) {
      set({ unit })
      expect(reconnect(), JSON.stringify(unit)).toEqual(OK)
    }
    expect(starts()).toBe(2)
    set({ unit: { ...OPEN, ActiveState: 'activating' }, next: [OPEN] })
    expect(reconnect()).toEqual(OK)
    expect(starts()).toBe(2)
  })

  it('is not one whose computer stops or restarts', () => {
    set({ unit: SIGNED_OUT, system: 'stopping' })
    for (const start of [true, false]) expect(open({ start }).answer()).toEqual({ ok: false, detail: 'wait: stopping 0x00000001' })
    expect(starts()).toBe(0)
  })

  it('stops the server of the session before when it still listens', () => {
    set({ unit: SIGNED_OUT, lingers: true })
    expect(open().answer()).toEqual(OK)
    const order = said()
    expect(order.indexOf('systemctl --user stop gnome-remote-desktop-headless.service')).toBeGreaterThan(-1)
    expect(order.indexOf('systemctl --user stop gnome-remote-desktop-headless.service')).toBeLessThan(order.indexOf('systemctl start proxcenter-vdi-session.service'))
  })

  it('says to ask again when nothing listens in time, or the session takes too long to close', () => {
    set({ deaf: true })
    expect(open().answer()).toEqual({ ok: false, detail: 'wait: listener 0x00000001' })
    set({ unit: { ...OPEN, ActiveState: 'deactivating' } })
    expect(open().answer()).toEqual({ ok: false, detail: 'wait: session 0x00000001' })
  })

  it('fails when the session does as soon as it is opened, or when another server has the port', () => {
    set({ unit: FAILED, starts: 'failed' })
    expect(open().answer()).toEqual({ ok: false, detail: 'session: failed 0x00000001' })
    set({ unit: OPEN, deaf: true, other: true })
    expect(open().answer()).toEqual({ ok: false, detail: 'listener: port_taken 0x00000001' })
  })
})

/** A connection: `to` is the number of the port here, `st` its state, `from` who made it. */
const connection = (to = '0D3D', st = '01', from = '0500A80A') => put('/proc/net/tcp', `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: E600A80A:${to} ${from}:D431 ${st} 00000000:00000000 00:00000000 00000000  ${UID}        0 7\n`)

describe('the number of a question', () => {
  it('is repeated by every answer, a failure included, and nothing is asked for one', () => {
    put('/proc/uptime', '350735.47 234388.90\n')
    expect(run(LINUX_SESSION_SCRIPT, { ask: 'q-1' }).answer()).toMatchObject({ ok: true, ask: 'q-1' })
    expect(run(LINUX_ACCOUNT_SCRIPT, { ask: 'q-2' }).answer()).toMatchObject({ ok: false, ask: 'q-2' })
    expect(run(LINUX_SESSION_SCRIPT).answer()).not.toHaveProperty('ask')
  })
})

describe('who is on the desktop', () => {
  const look = () => run(LINUX_SESSION_SCRIPT).answer()
  beforeEach(() => put('/proc/uptime', '350735.47 234388.90\n'))

  it.each([['never opened', NEVER_RAN, false], ['signed out', SIGNED_OUT, false], ['failed', FAILED, false], ['open, watched or not', OPEN, true], ['being closed', { ...OPEN, ActiveState: 'deactivating' }, true]])('of a session %s', (_what, unit, signedIn) => {
    set({ unit })
    const state = () => { const { 'guest.json': _g, '/guest.json': _h, ...all } = files(); return { all, unit: guest().unit } }
    const before = state()
    expect(look()).toEqual({ ok: true, signedIn, connected: false, upForMs: 350_735_470 })
    expect(state()).toEqual(before)
  })

  it('has it on screen while a connection to RDP stands, over IPv4 or IPv6', () => {
    set({ unit: OPEN })
    connection()
    expect(look()).toMatchObject({ connected: true })
    for (const [to, st] of [['0D3D', '06'], ['0D3D', '0A'], ['0016', '01']]) {
      connection(to, st)
      expect(look(), `${to} ${st}`).toMatchObject({ signedIn: true, connected: false })
    }
    // Nor one from the desktop itself, which its user can make.
    for (const from of ['0100007F', '0200007F', 'E600A80A']) {
      connection('0D3D', '01', from)
      expect(look(), from).toMatchObject({ connected: false })
    }
    set({ watched: true })
    expect(look()).toMatchObject({ connected: true })
  })
})

describe('the sign-out by the rules of the pool', () => {
  const signOut = () => run(LINUX_SIGN_OUT_CUT_SCRIPT).answer()
  beforeEach(() => { open().answer(); forget() })

  it('does what the logoff does', () => {
    expect(signOut()).toEqual({ ok: true, connected: false, closed: 1, programs: true })
    expect(guest().unit.ActiveState).toBe('inactive')
    expect(reconnect()).toEqual({ ...OK, signedOut: true })
  })

  it('does nothing while somebody has the session on screen', () => {
    connection()
    const before = files()
    expect(signOut()).toEqual({ ok: true, connected: true, closed: 0, programs: true })
    expect(guest().unit.ActiveState).toBe('active')
    expect(said()).toEqual([])
    expect(files()).toEqual(before)
  })
})

describe('the logoff', () => {
  beforeEach(() => { open().answer(); forget() })
  const LEFT = `systemctl --no-block try-restart user@${UID}.service`

  it('closes the session and what the user left running, and says that there was one', () => {
    expect(logoff()).toEqual({ ok: true, closed: 1, programs: true })
    expect(guest().unit.ActiveState).toBe('inactive')
    expect(said().at(-1)).toBe(LEFT)
    expect(logoff()).toEqual({ ok: true, closed: 0, programs: true })
    set({ unit: { ...OPEN, ActiveState: 'activating' } })
    expect(logoff()).toEqual({ ok: true, closed: 1, programs: true })
  })

  it('says that the session was closed even when what was left running could not be', () => {
    set({ breaks: 'try-restart' })
    expect(logoff()).toEqual({ ok: true, closed: 1, programs: false })
    expect(reconnect()).toEqual({ ...OK, signedOut: true })
  })

  it('counts as signed out, also when GNOME ended badly', () => {
    set({ stops: FAILED })
    expect(logoff()).toEqual({ ok: true, closed: 1, programs: true })
    for (let i = 0; i < 2; i++) expect(reconnect()).toEqual({ ...OK, signedOut: true })
    expect(open().answer()).toEqual(OK)
    // A failure after that is one again.
    set({ unit: FAILED })
    expect(reconnect()).toEqual(OK)
  })

  it('does not count once the computer has restarted', () => {
    logoff()
    rmSync(at('/run'), { recursive: true })
    set({ unit: NEVER_RAN, manager: 'inactive', rdp: 'inactive' })
    expect(reconnect()).toEqual(OK)
  })

  it('answers for a session that will not end, and for a desktop without an account', () => {
    set({ stops: { ActiveState: 'deactivating' } })
    expect(logoff()).toEqual({ ok: true, closed: 1, programs: true })
    expect(said().at(-1)).toBe(LEFT)
    rmSync(at(`${DIR}/account.json`))
    set({ unit: NEVER_RAN, stops: {} })
    forget()
    expect(logoff()).toEqual({ ok: true, closed: 0, programs: true })
    expect(said()).not.toContain(LEFT)
  })
})

it('no account of ours has the name of a group of administrators', () => {
  expect(LINUX_ADMIN_GROUPS).toEqual(expect.arrayContaining(['sudo', 'wheel', 'admin', 'adm', 'docker', 'lxd', 'libvirt']))
})
