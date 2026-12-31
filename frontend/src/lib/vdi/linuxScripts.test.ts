/**
 * The scripts of a Linux desktop, run for real by python3 in a folder that
 * stands for its root. The commands of the system are fakes in that folder,
 * where the script looks for them too: each writes itself down, and can be told
 * to kill the script that called it. openssl is the real one.
 */
import { execFile, spawnSync } from 'node:child_process'
import { createHash, X509Certificate, createPrivateKey } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as scripts from './linuxScripts'

const { CONFIGURE_LINUX_SCRIPT, LINUX_IDENTITY_SCRIPT, LINUX_STATE_SCRIPT } = scripts

// The preparation ends with a sync, which waits for all that this machine has to write.
vi.setConfig({ testTimeout: 60_000 })

const BOOT = '11111111-1111-4111-8111-111111111111'
const NEXT_BOOT = '22222222-2222-4222-8222-222222222222'
const TEMPLATE_ID = 'f'.repeat(32)
const DIR = '/etc/proxcenter-vdi'
const UNIT = '/etc/systemd/system/proxcenter-vdi-session.service'
const DCONF = '/etc/dconf/db/proxcenter-vdi.d'

let root: string
const at = (path: string) => join(root, path)
const read = (path: string) => readFileSync(at(path), 'utf8')
function put(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), text, { mode })
}
/** A command of the guest. `kill-NAME` makes it kill its caller once, after its work. */
const command = (name: string, work = ':', folder = '/usr/bin') => put(`${folder}/${name}`, `#!/bin/sh
echo "${name} $*" >> '${root}/calls'
${work}
if [ -e '${root}/kill-${name}' ]; then /bin/rm '${root}/kill-${name}'; kill -9 $PPID; fi
`, 0o755)
const calls = () => (existsSync(at('calls')) ? read('calls').trim().split('\n') : [])
const boot = (id: string) => put('/proc/sys/kernel/random/boot_id', `${id}\n`)

/** The shipped script, but for the one line that says where its root is. */
function inRoot(script: string) {
  expect(script.match(/^ROOT = ''$/gm)).toHaveLength(1)
  return script.replace(/^ROOT = ''$/m, `ROOT = ${JSON.stringify(root)}`)
}
function python(script: string, input?: object, prefix: string[] = []) {
  const [program, ...args] = [...prefix, '/usr/bin/python3', '-I', '-c', inRoot(script)]
  // The agent may have no PATH at all.
  const r = spawnSync(program, args, { input: input ? JSON.stringify(input) : '', encoding: 'utf8', env: {} as NodeJS.ProcessEnv })
  return { ...r, answer: () => {
    expect(r.stderr).toBe('')
    expect(r.stdout).toMatch(/^[\x20-\x7e]+\n$/)
    return JSON.parse(r.stdout)
  } }
}
const configure = (computerName: unknown = 'vdi-1') => python(CONFIGURE_LINUX_SCRIPT, { computerName })
const identity = () => python(LINUX_IDENTITY_SCRIPT).answer()

/** Every file of the guest but those of the test itself, with its content and rights. */
function files(folder = ''): Record<string, string> {
  const all: Record<string, string> = {}
  for (const name of readdirSync(at(folder || '/')).sort()) {
    const path = `${folder}/${name}`
    if (['/calls', '/usr', '/proc'].includes(path)) continue
    const s = lstatSync(at(path))
    if (s.isDirectory()) Object.assign(all, files(path))
    else all[path] = s.isSymbolicLink() ? `-> ${readlinkSync(at(path))}` : `${(s.mode & 0o777).toString(8)} ${readFileSync(at(path), 'utf8')}`
  }
  return all
}
/** What is new in each run that does everything again. */
const OWN = ['/etc/machine-id', `${DIR}/rdp.key`, `${DIR}/rdp.crt`, `${DIR}/configured.json`, '/etc/ssh/ssh_host_ed25519_key', '/etc/ssh/ssh_host_ed25519_key.pub']
const shared = () => Object.fromEntries(Object.entries(files()).filter(([path]) => !OWN.includes(path)))

/** A guest cloned from a template, with GNOME and all it needs. */
function clone() {
  boot(BOOT)
  put('/etc/os-release', 'ID=debian\nPRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n')
  put('/etc/hostname', 'template\n')
  put('/etc/hosts', '# h\u00f4tes\n127.0.0.1\tlocalhost\n127.0.1.1\ttemplate.corp template\n127.0.1.10 other\n::1 localhost\n')
  put('/etc/machine-id', `${TEMPLATE_ID}\n`, 0o444)
  put('/var/lib/dbus/machine-id', `${TEMPLATE_ID}\n`)
  put('/etc/ssh/ssh_host_ed25519_key', 'key of the template', 0o600)
  put('/etc/ssh/ssh_host_rsa_key', 'key of the template', 0o600)
  put('/usr/sbin/sshd', '')
  put('/usr/lib/systemd/user/gnome-remote-desktop-headless.service', '')
  for (const name of ['gnome-shell', 'gnome-session', 'dconf', 'systemd-run']) command(name)
  command('systemctl', 'if [ "$1" = is-system-running ]; then echo "$(/bin/cat ' + `'${root}/state'` + ')"; exit 1; fi')
  put('state', 'degraded')
  command('grdctl', 'echo "  --headless   - Use headless credentials storage"')
  command('ssh-keygen', `echo "new key $$" > '${root}/etc/ssh/ssh_host_ed25519_key'; echo pub > '${root}/etc/ssh/ssh_host_ed25519_key.pub'`)
  command('openssl', '/usr/bin/openssl "$@"; code=$?; [ $code = 0 ] || exit $code')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pxc-linux-'))
  clone()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('the scripts as shipped', () => {
  const all = Object.entries(scripts).filter(([name]) => name.endsWith('_SCRIPT')) as [string, string][]

  it.each(all)('%s is plain ASCII, reads no environment, and is small', (_name, script) => {
    expect(script).toMatch(/^[\x0a\x20-\x7e]+$/)
    expect(script).not.toMatch(/environ|getenv|PXC_ROOT/)
    // One argument of a Linux command holds 128 KiB; the agent and Proxmox already carry 30 KB for Windows.
    expect(script.length).toBeLessThan(16_000)
  })

  it('are the ones that desktops already run, to the last character', () => {
    // A change here is a change for desktops in use: to be made on purpose.
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
    expect(Object.fromEntries(all.filter(([name]) => name !== 'LINUX_SOURCE_SCRIPT').map(([name, script]) => [name, sha256(script)]))).toEqual({
      LINUX_STATE_SCRIPT: 'e2e324ce12dc5301aa37355ced08d27ab77b4658ba992417e1bede622510b387',
      CONFIGURE_LINUX_SCRIPT: '6f6a30212fab8ba1f9d00be72c4505a1b48e9d7a56a34677776d3d60758b45b5',
      LINUX_SOURCES_SCRIPT: '3587236753958c12cd04bc6585166126c8e84550ae938861ddbad26ca2d065cb',
      LINUX_IDENTITY_SCRIPT: '913b251c446836704bfaeb8161aea7186a2a92cd847ef0255120ba72c56feaa7',
      LINUX_ACCOUNT_SCRIPT: '1f7b53508f5c63cd5be2d58ee21d24ebadc0c1170f9deb88daab5045b6fcd190',
      LINUX_SIGN_OUT_CUT_SCRIPT: '67a0537e847888e67a3030cf3ea4817f85a57cb770a6075d6342906875ea35c5',
      LINUX_SESSION_SCRIPT: '9f882feea4417735e94b7276afb504579467226db7513165046b62eab2f381d5',
      LINUX_LOGOFF_SCRIPT: 'a4efc21049f3319e8e2b5e520565969fd637e88e555c31a73b82091c9c27585c',
    })
  })

  it('are nine, each the last argument of its command', () => {
    expect(all).toHaveLength(9)
    for (const [name, script] of all) expect((scripts as any)[name.replace(/SCRIPT$/, 'COMMAND')]).toEqual(['/usr/bin/python3', '-I', '-c', script])
  })
})

describe('the state', () => {
  const state = () => python(LINUX_STATE_SCRIPT).answer()

  it('is what systemd says, with the name of the system', () => {
    expect(state()).toEqual({ ok: true, state: 'degraded', system: 'Debian GNU/Linux 13 (trixie)', missing: [] })
    put('state', 'starting')
    expect(state().state).toBe('starting')
  })

  it('names each missing piece', () => {
    for (const [path, name] of [
      ['/usr/bin/gnome-shell', 'gnome-shell'], ['/usr/bin/gnome-session', 'gnome-session'], ['/usr/bin/grdctl', 'gnome-remote-desktop'],
      ['/usr/lib/systemd/user/gnome-remote-desktop-headless.service', 'gnome-remote-desktop'], ['/usr/bin/openssl', 'openssl'], ['/usr/bin/dconf', 'dconf'],
    ]) {
      cpSync(at(path), at('aside'))
      rmSync(at(path))
      expect(state().missing, path).toEqual([name])
      cpSync(at('aside'), at(path))
    }
  })

  it('does not take a grdctl that cannot serve a session without a screen', () => {
    command('grdctl', 'echo "  --system   - Configure system daemon"')
    expect(state().missing).toEqual(['gnome-remote-desktop'])
  })

  it('has a name for a system that gives none', () => {
    rmSync(at('/etc/os-release'))
    expect(state().system).toBe('Linux')
  })

  it('keeps what can be shown of the name', () => {
    for (const [name, kept] of [['"D\0eb\x1b[31mian\r 13 \u00e9\x85"', 'Deb[31mian 13 \u00e9'], ['"\x07 \x1b"', 'Linux'], ['""', 'Linux']]) {
      put('/etc/os-release', `ID=x\nPRETTY_NAME=${name}\n`)
      expect(state().system).toBe(kept)
    }
    // Bytes that are no UTF-8.
    writeFileSync(at('/etc/os-release'), Buffer.from('PRETTY_NAME="D\xffebian"\n', 'latin1'))
    expect(state().system).toBe('Debian')
  })

  it('fails by its step without systemd', () => {
    rmSync(at('/usr/bin/systemctl'))
    expect(state()).toEqual({ ok: false, detail: 'system: FileNotFoundError 0x00000002' })
  })
})

describe('the preparation', () => {
  it('names the computer, everywhere', () => {
    mkdirSync(at('/etc/cloud'))
    expect(configure().answer()).toEqual({ ok: true })
    expect(read('/etc/hostname')).toBe('vdi-1\n')
    expect(read('/etc/hosts')).toBe('# h\u00f4tes\n127.0.0.1\tlocalhost\n127.0.1.10 other\n::1 localhost\n127.0.1.1 vdi-1\n')
    expect(read('/etc/cloud/cloud.cfg.d/99-proxcenter-vdi.cfg')).toBe('preserve_hostname: true\n')
  })

  it('leaves the other lines of the hosts as they are, whatever is in them', () => {
    const others = '127.0.0.1 localhost # a\x0cb\x0bc\u0085d\u2028e\r\n\n10.0.0.1 x\n\n'
    put('/etc/hosts', `${others}127.0.1.1 template\n`)
    configure().answer()
    expect(read('/etc/hosts')).toBe(`${others}127.0.1.1 vdi-1\n`)
  })

  it('makes nothing for a cloud-init or an SSH server that is not there', () => {
    rmSync(at('/usr/sbin/sshd'))
    configure().answer()
    expect(existsSync(at('/etc/cloud'))).toBe(false)
    expect(calls().some(c => c.startsWith('ssh-keygen'))).toBe(false)
  })

  it('gives the clone an identity of its own', () => {
    configure().answer()
    expect(read('/etc/machine-id')).toMatch(/^(?!f{32})[0-9a-f]{32}\n$/)
    expect(statSync(at('/etc/machine-id')).mode & 0o777).toBe(0o444)
    expect(readlinkSync(at('/var/lib/dbus/machine-id'))).toBe('/etc/machine-id')
    expect(read('/etc/ssh/ssh_host_ed25519_key')).toMatch(/^new key/)
    expect(existsSync(at('/etc/ssh/ssh_host_rsa_key'))).toBe(false)
  })

  it('makes a certificate and its key, which only root reads', () => {
    configure().answer()
    const cert = new X509Certificate(read(`${DIR}/rdp.crt`))
    expect(cert.subject).toBe('CN=vdi-1')
    expect(cert.checkPrivateKey(createPrivateKey(read(`${DIR}/rdp.key`)))).toBe(true)
    expect(statSync(at(`${DIR}/rdp.key`)).mode & 0o777).toBe(0o600)
    expect(readdirSync(at(DIR)).sort()).toEqual(['configured.json', 'rdp.crt', 'rdp.key'])
  })

  it('leaves a session that waits for its user, without a display manager', () => {
    configure().answer()
    const unit = read(UNIT)
    for (const line of ['ConditionPathExists=/etc/proxcenter-vdi/session.env', 'StandardInput=null', 'Restart=on-failure', 'ExecStart=/usr/bin/gnome-session --session=gnome', 'WantedBy=multi-user.target']) expect(unit.split('\n')).toContain(line)
    // The sound server that outlived the session before has lost its output. A system without it, or where it hangs, must open all the same.
    expect(unit).toContain('\nExecStartPre=-/usr/bin/timeout 10 /usr/bin/systemctl --user try-restart pipewire-pulse.service\nExecStart=')
    expect(read('/etc/systemd/user/org.gnome.Shell@wayland.service.d/proxcenter-vdi.conf')).toBe('[Service]\nExecStart=\nExecStart=/usr/bin/gnome-shell --headless\n')
    expect(calls()).toEqual(expect.arrayContaining(['systemctl set-default multi-user.target', 'systemctl daemon-reload', 'systemctl enable proxcenter-vdi-session.service']))
  })

  it('locks the settings of screen lock and sleep, and no other', () => {
    configure().answer()
    expect(read(`${DCONF}/locks/00-proxcenter-vdi`).trim().split('\n')).toEqual([
      '/org/gnome/desktop/lockdown/disable-lock-screen', '/org/gnome/desktop/screensaver/lock-enabled', '/org/gnome/settings-daemon/plugins/power/sleep-inactive-ac-type',
    ])
    const settings = read(`${DCONF}/00-proxcenter-vdi`)
    for (const line of ['disable-lock-screen=true', 'lock-enabled=false', "sleep-inactive-ac-type='nothing'", "welcome-dialog-last-shown-version='999'"]) expect(settings.split('\n')).toContain(line)
    expect(settings).not.toMatch(/enabled-extensions|dash-to/)
    expect(read('/etc/dconf/profile/user')).toBe('user-db:user\nsystem-db:proxcenter-vdi\n')
    expect(calls()).toContain('dconf update')
  })

  it('puts its settings before those of the distribution', () => {
    put('/etc/dconf/profile/user', 'user-db:user\nsystem-db:local\nsystem-db:distro\n')
    configure().answer()
    expect(read('/etc/dconf/profile/user')).toBe('user-db:user\nsystem-db:proxcenter-vdi\nsystem-db:local\nsystem-db:distro\n')
  })

  it.each(['dash-to-dock@micxgx.gmail.com', 'ubuntu-dock@ubuntu.com'])('makes a bar of %s when it is there', extension => {
    mkdirSync(at(`/usr/share/gnome-shell/extensions/${extension}`), { recursive: true })
    configure().answer()
    const lines = read(`${DCONF}/00-proxcenter-vdi`).split('\n')
    for (const line of [`enabled-extensions=['${extension}']`, '[org/gnome/shell/extensions/dash-to-dock]', "dock-position='BOTTOM'", 'dock-fixed=true', 'extend-height=true', 'disable-overview-on-startup=true']) expect(lines).toContain(line)
  })

  it('leaves dash-to-panel alone, which fails without a screen', () => {
    mkdirSync(at('/usr/share/gnome-shell/extensions/dash-to-panel@jderose9.github.com'), { recursive: true })
    configure().answer()
    expect(read(`${DCONF}/00-proxcenter-vdi`)).not.toContain('enabled-extensions')
  })

  it('asks for the restart last, 5 s after', () => {
    configure().answer()
    expect(calls().at(-1)).toBe('systemd-run --on-active=5 --timer-property=AccuracySec=100ms systemctl reboot')
  })

  it('takes away what a desktop that became the template had of its user', () => {
    put(`${DIR}/session.env`, 'USER_NAME=alice\n')
    put(`${DIR}/account.json`, '{}')
    put(`${UNIT}.d/user.conf`, '[Service]\nUser=alice\n')
    configure().answer()
    expect(readdirSync(at(DIR)).sort()).toEqual(['configured.json', 'rdp.crt', 'rdp.key'])
    expect(existsSync(at(`${UNIT}.d`))).toBe(false)
  })

  it('refuses what is no host name, and does nothing', () => {
    const before = files()
    for (const name of ['', '-vdi', 'vdi-', 'vdi_1', 'vdi.corp', 'vdi-1\n', 'a'.repeat(64), 'h\u00f4te', '\u0661']) {
      const { ok, detail } = configure(name).answer()
      expect({ ok, detail }, name).toEqual({ ok: false, detail: 'name: invalid 0x00000000' })
    }
    expect(configure(7).answer()).toEqual({ ok: false, detail: 'name: TypeError 0x00000000' })
    rmSync(at('/run'), { recursive: true })
    expect(files()).toEqual(before)
  })

  it('says its step and the code when a command fails', () => {
    command('dconf', 'exit 3')
    expect(configure().answer()).toEqual({ ok: false, detail: 'settings: exit 0x00000003' })
    expect(calls().some(c => c.startsWith('systemd-run'))).toBe(false)
  })

  it('fails when its first request to restart does', () => {
    command('systemd-run', 'exit 1')
    expect(configure().answer()).toEqual({ ok: false, detail: 'restart: exit 0x00000001' })
  })
})

describe('a second preparation', () => {
  it('changes no file before the restart, and asks for it again', () => {
    configure().answer()
    const before = files()
    expect(configure().answer()).toEqual({ ok: true })
    expect(files()).toEqual(before)
    expect(calls().filter(c => c.startsWith('systemd-run'))).toHaveLength(2)
    expect(calls().filter(c => c.startsWith('openssl'))).toHaveLength(1)
  })

  it('says to ask again when the restart, already on its way, takes no other', () => {
    configure().answer()
    const before = files()
    command('systemd-run', 'exit 1')
    expect(configure().answer()).toEqual({ ok: false, detail: 'restart: restart_pending 0x00000001' })
    rmSync(at('/usr/bin/systemd-run'))
    expect(configure().answer()).toEqual({ ok: false, detail: 'restart: restart_pending 0x00000001' })
    expect(files()).toEqual(before)
  })

  it('makes a new identity and the same rest in another start: a clone of a prepared desktop', () => {
    configure().answer()
    const [before, rest] = [files(), shared()]
    boot(NEXT_BOOT)
    expect(configure().answer()).toEqual({ ok: true })
    expect(shared()).toEqual(rest)
    for (const path of ['/etc/machine-id', `${DIR}/rdp.key`, `${DIR}/rdp.crt`, '/etc/ssh/ssh_host_ed25519_key']) expect(files()[path], path).not.toBe(before[path])
  })

  it.each(['openssl', 'ssh-keygen', 'dconf', 'systemctl', 'systemd-run'])('ends in the same state after one killed at %s', name => {
    configure().answer()
    const expected = shared()
    rmSync(root, { recursive: true })
    clone()
    put(`kill-${name}`, '')
    expect(configure().signal).toBe('SIGKILL')
    if (name !== 'systemd-run') expect(existsSync(at(`${DIR}/configured.json`))).toBe(false)
    expect(configure().answer()).toEqual({ ok: true })
    expect(shared()).toEqual(expected)
    boot(NEXT_BOOT)
    expect(identity()).toMatchObject({ ok: true, restarted: true })
    expect(new X509Certificate(read(`${DIR}/rdp.crt`)).checkPrivateKey(createPrivateKey(read(`${DIR}/rdp.key`)))).toBe(true)
  })

  it('is not taken for configured when it is killed after an earlier one ended', () => {
    configure().answer()
    boot(NEXT_BOOT)
    put('kill-openssl', '')
    expect(configure().signal).toBe('SIGKILL')
    boot('33333333-3333-4333-8333-333333333333')
    expect(identity()).toMatchObject({ ok: true, restarted: false })
  })

  it('waits for no other: it says busy', () => {
    mkdirSync(at('/run/proxcenter-vdi'), { recursive: true })
    const before = files()
    const held = python(CONFIGURE_LINUX_SCRIPT, { computerName: 'vdi-1' }, ['/usr/bin/flock', at('/run/proxcenter-vdi/lock')])
    expect(held.answer()).toEqual({ ok: false, detail: 'lock: busy 0x00000001' })
    rmSync(at('/run/proxcenter-vdi/lock'))
    expect(files()).toEqual(before)
  })
})

describe('the identity', () => {
  it('is complete, and restarted only in another start than the one it was configured in', async () => {
    configure().answer()
    const { stdout } = await promisify(execFile)('/usr/bin/openssl', ['x509', '-in', at(`${DIR}/rdp.crt`), '-noout', '-fingerprint', '-sha256'])
    const expected = { ok: true, computerName: expect.any(String), machineId: read('/etc/machine-id').trim(), certFingerprint: `sha256:${stdout.split('=')[1].trim().toLowerCase()}` }
    expect(identity()).toEqual({ ...expected, restarted: false })
    boot(NEXT_BOOT)
    expect(identity()).toEqual({ ...expected, restarted: true })
  })

  it('is refused before any preparation, and not believed without its mark', () => {
    expect(identity()).toEqual({ ok: false, detail: 'certificate: not_there 0x00000000' })
    configure().answer()
    boot(NEXT_BOOT)
    for (const mark of ['', '[]', '{}']) {
      put(`${DIR}/configured.json`, mark)
      expect(identity().restarted, mark).toBe(false)
    }
    rmSync(at(`${DIR}/configured.json`))
    expect(identity().restarted).toBe(false)
  })
})

describe('who may reach the remote desktop', () => {
  const SOURCES_UNIT = '/etc/systemd/system/proxcenter-vdi-sources.service'
  let sessions = 0
  const limit = (...sources: string[]) => python(scripts.LINUX_SOURCES_SCRIPT, { sources, sessions })
  const connectedFrom = (...peers: string[]) => command('ss', peers.map(p => `echo "0 0 [::ffff:10.42.0.9]:3389 ${p}"`).join('\n') || ':')
  /** What systemd runs at each start, one command a line. */
  const kept = () => read(SOURCES_UNIT).split('\n').filter(l => l.startsWith('ExecStart=')).map(l => l.slice('ExecStart='.length))
  const withNft = () => command('nft', ':', '/usr/sbin')
  const withTables = () => { for (const t of ['iptables', 'ip6tables']) { command(t, ':', '/usr/sbin'); command(`${t}-restore`, ':', '/usr/sbin') } }
  beforeEach(() => { sessions = 0; connectedFrom() })

  it('is written for nftables, kept across restarts, and says it once more without a second table', () => {
    withNft()
    expect(limit('10.77.0.1/32', 'fd00::5/128').answer()).toEqual({ ok: true, elsewhere: null })
    const rules = read(`${DIR}/rdp-sources.nft`)
    expect(rules.split('\n').slice(0, 2)).toEqual(['table inet proxcenter_vdi', 'delete table inet proxcenter_vdi'])
    expect(rules).toContain('    iifname "lo" accept\n    ip saddr { 10.77.0.1/32 } accept\n    ip6 saddr { fd00::5/128 } accept\n    drop\n')
    expect(rules).toContain('tcp dport 3389 jump rdp\n    udp dport 3389 jump rdp')
    expect(kept()).toEqual([`/usr/sbin/nft -f ${DIR}/rdp-sources.nft`])
    expect(calls().slice(-3)).toEqual(['systemctl daemon-reload', 'systemctl enable proxcenter-vdi-sources.service', 'systemctl restart proxcenter-vdi-sources.service'])
    limit('10.77.0.1/32', 'fd00::5/128').answer()
    expect(read(`${DIR}/rdp-sources.nft`)).toBe(rules)
  })

  it('is written for iptables where there is nothing else, both families even for one', () => {
    withTables()
    expect(limit('10.77.0.0/24').answer()).toEqual({ ok: true, elsewhere: null })
    expect(read(`${DIR}/rdp-sources.v4`)).toBe('*filter\n:PXC-VDI-RDP - [0:0]\n-A PXC-VDI-RDP -i lo -j RETURN\n-A PXC-VDI-RDP -s 10.77.0.0/24 -j RETURN\n-A PXC-VDI-RDP -j DROP\nCOMMIT\n')
    expect(read(`${DIR}/rdp-sources.v6`)).toBe('*filter\n:PXC-VDI-RDP - [0:0]\n-A PXC-VDI-RDP -i lo -j RETURN\n-A PXC-VDI-RDP -j DROP\nCOMMIT\n')
    expect(kept().slice(0, 3)).toEqual([
      `/usr/sbin/iptables-restore -w --noflush ${DIR}/rdp-sources.v4`,
      '-/usr/sbin/iptables -w -D INPUT -p tcp --dport 3389 -j PXC-VDI-RDP',
      '/usr/sbin/iptables -w -I INPUT -p tcp --dport 3389 -j PXC-VDI-RDP',
    ])
    expect(kept()).toHaveLength(10)
  })

  it.each([['[::ffff:10.0.0.7]:50123', '10.0.0.7'], ['10.0.0.7:50123', '10.0.0.7'], ['[fe80::1%eth0]:50123', 'fe80::1']])('writes nothing while a session comes from elsewhere: %s', (peer, from) => {
    sessions = 2; withNft(); connectedFrom('[::ffff:10.77.0.1]:50001', '127.0.0.1:50002', peer)
    const before = files()
    expect(limit('10.77.0.1/32').answer()).toEqual({ ok: true, elsewhere: from })
    expect(files()).toEqual({ ...before, '/run/proxcenter-vdi/lock': expect.anything() })
    expect(calls().some(c => c.startsWith('systemctl'))).toBe(false)
  })

  it('is not held back by who has no session, connected beside those who have one', () => {
    withNft(); connectedFrom('10.0.0.7:50123')
    expect(limit('10.77.0.1/32').answer()).toEqual({ ok: true, elsewhere: null })
    sessions = 1; connectedFrom('10.0.0.7:50123', '10.77.0.1:50001', '10.0.0.8:50124')
    expect(limit('10.77.0.1/32').answer()).toEqual({ ok: true, elsewhere: null })
    expect(read(SOURCES_UNIT)).toMatch(/\nPartOf=nftables\.service .*\nBefore=proxcenter-vdi-session\.service\n/)
  })

  it('lets anybody in again, whoever is connected, and leaves nothing behind', () => {
    withNft()
    const before = Object.keys(files())
    limit('10.77.0.1/32').answer()
    connectedFrom('10.0.0.7:50123')
    expect(limit().answer()).toEqual({ ok: true, elsewhere: null })
    expect(calls()).toContain('nft delete table inet proxcenter_vdi')
    expect(Object.keys(files()).filter(f => !before.includes(f) && !/lock/.test(f))).toEqual([])
    const again = calls().length
    expect(limit().answer()).toEqual({ ok: true, elsewhere: null })
    expect(calls().slice(again).some(c => c.startsWith('systemctl'))).toBe(false)
  })

  it('says that there is no firewall, and that it could not be set', () => {
    expect(limit('10.77.0.1/32').answer()).toMatchObject({ ok: false, detail: expect.stringContaining('no_firewall') })
    expect(existsSync(at(SOURCES_UNIT))).toBe(false)
    withNft(); command('systemctl', 'if [ "$1" = restart ]; then exit 1; fi')
    expect(limit('10.77.0.1/32').answer()).toMatchObject({ ok: false, detail: expect.stringContaining('in_force') })
  })
})
