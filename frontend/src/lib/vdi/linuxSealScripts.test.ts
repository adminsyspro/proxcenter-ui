/**
 * The cleaning of a Linux copy, run for real by python3 in a folder that stands
 * for its root: see linuxScripts.test.ts. Nothing here may ever run against
 * this machine, which it would clean: `inRoot` and `runUnit` refuse a script
 * whose root is not that folder, no command is found outside of it, and `GUARD`
 * ends whatever would change a file elsewhere.
 *
 * systemd is a fake: `systemd-run` writes down what it is asked, and `runUnit`
 * runs it, then says of the unit what systemd would.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CONFIGURE_LINUX_SCRIPT } from './linuxScripts'
import * as scripts from './linuxSealScripts'

const { LINUX_SEAL_STATE_SCRIPT, LINUX_SEAL_WORDS, START_LINUX_SEAL_SCRIPT } = scripts

// The cleaning ends with a sync, which waits for all that this machine has to write.
vi.setConfig({ testTimeout: 60_000 })

const BOOT = '11111111-1111-4111-8111-111111111111'
const OLD_ID = 'f'.repeat(32)
const UNIT = 'proxcenter-vdi-seal.service'
const RUN = '/run/proxcenter-vdi'
const NEVER_RAN = 'LoadState=not-found\nActiveState=inactive\nSubState=dead\nResult=success\n'
const RUNNING = 'ActiveState=active\nSubState=running\nResult=success\n'
const ENDED = 'ActiveState=active\nSubState=exited\nResult=success\n'
const failedBy = (result: string) => `ActiveState=failed\nSubState=failed\nResult=${result}\n`

let root: string
const at = (path: string) => join(root, path)
const read = (path: string) => readFileSync(at(path), 'utf8')
const there = (path: string) => lstatSync(at(path), { throwIfNoEntry: false }) !== undefined
function put(path: string, text = 'of the source', mode = 0o644) {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), text, { mode })
}
function link(path: string, target: string) {
  mkdirSync(dirname(at(path)), { recursive: true })
  symlinkSync(target, at(path))
}
const command = (name: string, work = ':') => put(`/usr/bin/${name}`, `#!/bin/sh\necho "${name} $*" >> '${root}/calls'\n${work}\n`, 0o755)
const calls = () => (existsSync(at('calls')) ? read('calls').trim().split('\n') : [])
const unit = (state: string) => put('unit', state)

/** Ends a script of these tests at once, before it changes anything outside of its root, wherever its folder descriptor leads. */
const GUARD = String.raw`def guard(event, args):
    changed = {'os.remove': [(0, 1)], 'os.rmdir': [(0, 1)], 'os.mkdir': [(0, 2)], 'os.symlink': [(1, 2)], 'os.rename': [(0, 2), (1, 3)], 'os.truncate': [(0, None)], 'shutil.rmtree': [(0, 1)]}.get(event, [])
    if event == 'open' and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC) and args[0] != '/dev/null' and not isinstance(args[0], int):
        changed = [(0, None)]
    for path, folder in changed:
        fd = args[folder] if folder is not None else None
        base = os.readlink('/proc/self/fd/%d' % fd) if fd not in (None, -1) else '/'
        if not os.path.join(base, args[path]).startswith(ROOT + '/'):
            os.write(2, b'outside of the root')
            os._exit(99)
    if event == 'subprocess.Popen' and not args[3]['PATH'].startswith(ROOT + '/usr/sbin:'):
        os._exit(98)
sys.addaudithook(guard)`

/** The shipped script, but for the one line that says where its root is. */
function inRoot(script: string) {
  expect(root.startsWith(join(tmpdir(), 'pxc-seal-'))).toBe(true)
  expect(script.match(/^ROOT = ''$/gm)).toHaveLength(1)
  const text = script.replace(/^ROOT = ''$/m, `ROOT = ${JSON.stringify(root)}\n${GUARD}`)
  expect(text).toContain(`\nROOT = "${root}"\n`)
  expect(text).not.toMatch(/^ROOT = ''$/m)
  return text
}
function python(args: string[], input?: object) {
  // Neither PATH nor home: whatever a script took from there would be of this machine.
  const r = spawnSync('/usr/bin/python3', ['-I', ...args], { input: input ? JSON.stringify(input) : '', encoding: 'utf8', env: {} as NodeJS.ProcessEnv })
  return { ...r, answer: () => {
    expect(r.stderr).toBe('')
    expect(r.stdout).toMatch(/^[\x20-\x7e]+\n$/)
    return JSON.parse(r.stdout)
  } }
}
const start = (cloudDrive: unknown = false) => python(['-c', inRoot(START_LINUX_SEAL_SCRIPT)], { cloudDrive }).answer()
const state = () => python(['-c', inRoot(LINUX_SEAL_STATE_SCRIPT)]).answer()

/** What `systemd-run` was last asked, as systemd would do it. `change` is for a script that is to be killed. */
function runUnit(change = (text: string) => text) {
  const asked = read('systemd-run-args').trim().split('\n')
  const [program, isolated, file, ...rest] = asked.slice(asked.indexOf('--') + 1)
  expect([program, isolated, file]).toEqual(['/usr/bin/python3', '-I', at(`${RUN}/seal.py`)])
  expect(rest).toHaveLength(1)
  expect(read(`${RUN}/seal.py`)).toBe(inRoot(START_LINUX_SEAL_SCRIPT))
  writeFileSync(at(`${RUN}/seal.py`), change(read(`${RUN}/seal.py`)))
  unit(RUNNING)
  const r = python([file, ...rest])
  expect(r.stderr).toBe('')
  put(`${RUN}/seal.json`, r.stdout)
  unit(r.signal ? failedBy('signal') : r.status ? failedBy('exit-code') : ENDED)
  return r
}
/** The whole cleaning; how it ended. */
function seal(cloudDrive = false) {
  expect(start(cloudDrive)).toEqual({ ok: true })
  const r = runUnit()
  return { status: r.status, ...r.answer() }
}
const SEALED = { ok: true, state: 'sealed', left: [], detail: '' }

/** Every file, link and empty folder but those of the test itself. */
function files(folder = ''): Record<string, string> {
  const all: Record<string, string> = {}
  for (const name of readdirSync(at(folder || '/')).sort()) {
    const path = `${folder}/${name}`
    if (['/calls', '/unit', '/busy', '/systemd-run-args', '/usr', '/proc', '/run'].includes(path)) continue
    const s = lstatSync(at(path))
    if (s.isDirectory()) Object.assign(all, readdirSync(at(path)).length ? files(path) : { [path]: 'folder' })
    else all[path] = s.isSymbolicLink() ? `-> ${readlinkSync(at(path))}` : `${(s.mode & 0o777).toString(8)} ${readFileSync(at(path), 'utf8')}`
  }
  return all
}

const HOMES = ['/root', '/home/alice', '/var/lib/gnome-remote-desktop']
const HOME_SECRETS = [
  '.ssh/id_ed25519', '.ssh/authorized_keys', '.bash_history', '.zsh_history', '.histfile', '.python_history',
  '.local/share/keyrings/login.keyring', '.local/share/gnome-remote-desktop/credentials.ini', '.local/share/Trash/files/old.txt', '.local/share/recently-used.xbel',
  '.netrc', '.git-credentials', '.config/git/credentials', '.config/gh/hosts.yml', '.aws/credentials', '.kube/config', '.docker/config.json',
  '.gnupg/private-keys-v1.d/a.key', '.gnupg/openpgp-revocs.d/a.rev', '.gnupg/secring.gpg',
]
/** What must go, by the word that names it. */
const SECRETS: Record<string, string[]> = {
  rdp_keys: ['/etc/proxcenter-vdi/rdp.key', '/etc/proxcenter-vdi/rdp.crt', '/etc/proxcenter-vdi/configured.json'],
  user_secrets: [...HOMES.flatMap(h => HOME_SECRETS.map(s => `${h}/${s}`)), '/etc/passwd-', '/etc/shadow-', '/etc/group-', '/etc/gshadow-', '/var/mail/alice'],
  cloud_state: ['/var/lib/cloud/instances/i-1/user-data.txt', '/var/lib/cloud/data/instance-id'],
  leases: ['/var/lib/NetworkManager/internal-1-ens18.lease', '/var/lib/dhcp/dhclient.ens18.leases', '/var/lib/dhclient/dhclient.leases', '/var/lib/dhcpcd/ens18.lease', '/var/lib/dhcpcd/ens18.lease6', '/var/lib/systemd/network/dhcp-server-lease/ens18', '/etc/udev/rules.d/70-persistent-net.rules'],
  network_key: ['/var/lib/NetworkManager/secret_key', '/var/lib/dhcpcd/duid', '/var/lib/dhcpcd/secret'],
  ssh_keys: ['/etc/ssh/ssh_host_ed25519_key', '/etc/ssh/ssh_host_ed25519_key.pub', '/etc/ssh/ssh_host_rsa_key'],
  credential_secret: ['/var/lib/systemd/credential.secret'],
  random_seed: ['/var/lib/systemd/random-seed', '/boot/efi/loader/random-seed', '/boot/loader/random-seed', '/efi/loader/random-seed'],
  journal: [`/var/log/journal/${OLD_ID}/system.journal`, '/var/log/syslog', '/var/log/wtmp', '/var/log/apt/history.log', '/var/log/installer/questions.dat', '/var/crash/x.crash', '/var/lib/systemd/coredump/core.x', '/var/tmp/of-alice', '/var/tmp/.hidden', '/var/lib/wtmpdb/wtmp.db', '/var/lib/lastlog/lastlog2.db'],
}
/** What must stay, as it is. */
const KEPT = [
  '/etc/NetworkManager/system-connections/office.nmconnection', '/etc/systemd/network/10-lan.network', '/etc/network/interfaces', '/var/lib/NetworkManager/NetworkManager.state',
  '/home/alice/Documents/letter.odt', '/home/alice/.bashrc', '/home/alice/.config/dconf/user', '/home/alice/.gnupg/pubring.kbx', '/home/alice/.docker/daemon.json', '/home/bob/of-no-account',
  '/etc/cron.d/backup', '/var/spool/cron/crontabs/alice', '/etc/ssh/sshd_config', '/etc/hosts.bak', '/var/lib/cloud/seed/nocloud/user-data',
  '/var/lib/service/.ssh/id_rsa', '/etc/shadow', '/etc/hostname', `/var/tmp/systemd-private-${BOOT.replaceAll('-', '')}-logind-x/tmp/f`,
]

/** A copy of a used Debian with GNOME, and all that a clone must not have. */
function copy() {
  put('/proc/sys/kernel/random/boot_id', `${BOOT}\n`)
  put('/proc/self/mountinfo', '24 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n25 24 0:5 / /dev rw - devtmpfs udev rw\n26 24 8:15 / /boot/efi rw - vfat /dev/sda15 rw\n')
  put('/etc/passwd', [
    'root:x:0:0:root:/root:/bin/bash', 'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin', 'service:x:998:998::/var/lib/service:/bin/sh',
    'gnome-remote-desktop:x:996:996::/var/lib/gnome-remote-desktop:/usr/sbin/nologin', 'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
    'alice:x:1000:1000:Alice,,,:/home/alice:/bin/bash', 'gone:x:1001:1001::/home/gone:/bin/bash', 'none:x:1002:1002::/dev/null:/bin/false', 'top:x:1003:1003::/:/bin/false', '',
  ].join('\n'))
  put('/dev/null', '')
  put('/etc/machine-id', `${OLD_ID}\n`, 0o444)
  put('/var/lib/dbus/machine-id', `${OLD_ID}\n`)
  put('/etc/cloud/cloud.cfg')
  mkdirSync(at('/var/log/gdm3'), { recursive: true })
  link('/var/log/README', '../../usr/share/doc/systemd/README.logs')
  for (const path of [...Object.values(SECRETS).flat(), ...KEPT]) put(path)
  command('systemctl', `case "$*" in
  *is-enabled*) ;;
  show*${UNIT}*) /bin/cat '${root}/unit';;
  show*) [ ! -e '${root}/busy' ] || /bin/cat '${root}/busy';;
  *stop*systemd-random-seed*) /bin/mkdir -p '${root}/var/lib/systemd'; echo new > '${root}/var/lib/systemd/random-seed';;
esac`)
  command('systemd-run', `printf '%s\\n' "$@" > '${root}/systemd-run-args'`)
  command('journalctl')
  command('cloud-init', `/bin/rm -rf '${root}/var/lib/cloud/instances' '${root}/var/lib/cloud/data'`)
  command('fstrim', 'exit 1')
  unit(NEVER_RAN)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pxc-seal-'))
  copy()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('the scripts as shipped', () => {
  const all = Object.entries(scripts).filter(([name]) => name.endsWith('_SCRIPT')) as [string, string][]

  it.each(all)('%s is plain ASCII, reads no environment, and is small', (_name, script) => {
    expect(script).toMatch(/^[\x0a\x20-\x7e]+$/)
    expect(script).not.toMatch(/environ\b|getenv|PXC_ROOT/)
    expect(script.length).toBeLessThan(16_000)
  })

  it('are two, each the last argument of its command', () => {
    expect(all).toHaveLength(2)
    for (const [name, script] of all) expect((scripts as any)[name.replace(/SCRIPT$/, 'COMMAND')]).toEqual(['/usr/bin/python3', '-I', '-c', script])
  })

  it('stop neither the agent nor what a shutdown needs, and disable nothing', () => {
    expect(START_LINUX_SEAL_SCRIPT).not.toMatch(/qemu|logind|dbus\.service|dbus\.socket|isolate|'disable'|'mask'|--machine-id/)
  })
})

describe('the tests', () => {
  it.each(["os.unlink('/etc/x')", "os.unlink('x', dir_fd=os.open('/etc', os.O_RDONLY))", "open('/tmp/pxc-x', 'w')", "shutil.rmtree('/nowhere')", "os.replace(ROOT + '/calls', '/tmp/pxc-x')"])('cannot change this machine: %s', work => {
    put('calls', '')
    const r = python(['-c', `${inRoot(START_LINUX_SEAL_SCRIPT).replace(/main\(body\)\n$/, '')}\n${work}\nprint('went on')`])
    expect([r.status, r.stdout, r.stderr]).toEqual([99, '', 'outside of the root'])
  })
})

describe('the start', () => {
  it('has systemd run this very text, on its own, for a limited time and once', () => {
    expect(start()).toEqual({ ok: true })
    expect(read('systemd-run-args').trim().split('\n')).toEqual([
      '--quiet', `--unit=${UNIT}`, '--slice=system.slice', '--service-type=exec', '--property=RemainAfterExit=yes', '--property=Restart=no', '--property=RuntimeMaxSec=1200',
      '--property=StandardInput=null', `--property=StandardOutput=truncate:${at(`${RUN}/seal.json`)}`, '--property=StandardError=null',
      '--', '/usr/bin/python3', '-I', at(`${RUN}/seal.py`), 'no-cloud-drive',
    ])
    expect(read(`${RUN}/seal.py`)).toBe(inRoot(START_LINUX_SEAL_SCRIPT))
    expect(statSync(at(RUN)).mode & 0o777).toBe(0o700)
    expect(statSync(at(`${RUN}/seal.py`)).mode & 0o777).toBe(0o600)
  })

  it('erases nothing by itself', () => {
    const before = files()
    start()
    expect(files()).toEqual(before)
  })

  it('says by one word whether the clones have a cloud-init drive', () => {
    start(true)
    expect(read('systemd-run-args').trim().split('\n').at(-1)).toBe('cloud-drive')
  })

  it.each([RUNNING, ENDED, 'ActiveState=activating\nSubState=start\nResult=success\n'])('answers yes to a second request, and starts nothing: %j', now => {
    unit(now)
    expect(start()).toEqual({ ok: true })
    expect(calls().some(c => c.startsWith('systemd-run'))).toBe(false)
  })

  it.each(['yes', 1, null])('takes nothing but yes or no: %j', given => {
    expect(start(given)).toEqual({ ok: false, detail: 'input: invalid 0x00000000' })
    expect(calls()).toEqual([])
  })

  it('waits for no other: it says busy', () => {
    mkdirSync(at(RUN), { recursive: true })
    const r = spawnSync('/usr/bin/flock', [at(`${RUN}/lock`), '/usr/bin/python3', '-I', '-c', inRoot(START_LINUX_SEAL_SCRIPT)], { input: '{"cloudDrive":false}', encoding: 'utf8', env: {} as NodeJS.ProcessEnv })
    expect(JSON.parse(r.stdout)).toEqual({ ok: false, detail: 'lock: busy 0x00000001' })
  })

  it('says so when systemd refuses', () => {
    command('systemd-run', 'exit 1')
    expect(start()).toEqual({ ok: false, detail: 'launch: exit 0x00000001' })
  })
})

describe('the cleaning', () => {
  it('erases all that a clone must not have, and nothing else', () => {
    const before = files()
    expect(seal()).toEqual({ status: 0, ok: true })
    const after = files()
    for (const [word, paths] of Object.entries(SECRETS)) for (const path of paths) expect(there(path), `${word} ${path}`).toBe(false)
    for (const path of KEPT) expect(after[path], path).toBe(before[path])
    expect(there('/var/log/gdm3')).toBe(true)
    expect(there('/var/log/README')).toBe(true)
    expect(state()).toEqual(SEALED)
    // Whatever went is in the lists above: a path that is not there would be a surprise.
    const listed = new Set([...Object.values(SECRETS).flat(), '/etc/machine-id', '/var/lib/dbus/machine-id'])
    expect(Object.keys(before).filter(path => after[path] !== before[path] && !listed.has(path))).toEqual([])
  })

  it('has a word for each', () => {
    expect([...LINUX_SEAL_WORDS].sort()).toEqual([...Object.keys(SECRETS), 'dbus_id', 'machine_id'].sort())
  })

  it('leaves a machine id that is there, and empty', () => {
    seal()
    expect(statSync(at('/etc/machine-id')).isFile()).toBe(true)
    expect(read('/etc/machine-id')).toBe('')
    expect(statSync(at('/etc/machine-id')).mode & 0o777).toBe(0o444)
    expect(readlinkSync(at('/var/lib/dbus/machine-id'))).toBe('/etc/machine-id')
    expect(calls().join('\n')).not.toMatch(/--machine-id/)
  })

  it('uncovers a machine id that systemd could not write yet', () => {
    put('/proc/self/mountinfo', `${read('/proc/self/mountinfo')}30 24 0:20 /machine-id /etc/machine-id ro - tmpfs tmpfs rw\n`)
    command('umount', `/bin/sed -i '/ .etc.machine-id /d' '${root}/proc/self/mountinfo'`)
    expect(seal()).toMatchObject({ ok: true })
    expect(calls()).toContain(`umount ${at('/etc/machine-id')}`)
    expect(state()).toEqual(SEALED)
    put('/proc/self/mountinfo', '30 24 0:20 /machine-id /etc/machine-id ro - tmpfs tmpfs rw\n')
    expect(state()).toMatchObject({ state: 'failed', left: ['machine_id'] })
  })

  it('calms the system first, stops the seed before it goes, and writes the machine id last', () => {
    // Each command notes what is still there.
    const seen = (name: string, work = '') => command(name, `for f in etc/proxcenter-vdi home/alice/.ssh var/lib/systemd/random-seed var/log/syslog; do [ ! -e "${root}/$f" ] || echo "$f"; done | /usr/bin/tr '\\n' ' ' >> '${root}/seen'; echo "| machine-id $(/usr/bin/wc -c < '${root}/etc/machine-id') | ${name} $*" >> '${root}/seen'\n${work}`)
    seen('systemctl', `case "$*" in show*${UNIT}*) /bin/cat '${root}/unit';; esac`)
    for (const name of ['journalctl', 'cloud-init', 'fstrim']) seen(name)
    seal()
    const all = read('seen').trim().split('\n')
    const when = (what: string) => {
      const n = all.findIndex(l => l.includes(what))
      expect(n, what).toBeGreaterThanOrEqual(0)
      return n
    }
    const order = ['stop *.timer apt-daily.service unattended-upgrades.service', 'display-manager.service', 'stop user.slice', 'cloud-init clean', 'stop systemd-random-seed.service', 'journalctl --relinquish-var', 'fstrim -a'].map(when)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(all[when('stop user.slice')]).toContain('etc/proxcenter-vdi home/alice/.ssh')
    expect(all[when('stop systemd-random-seed.service')]).toMatch(/^var\/lib\/systemd\/random-seed var\/log\/syslog \| machine-id 33 /)
    expect(all[when('journalctl')]).toMatch(/^var\/log\/syslog \| machine-id 33 /)
    expect(all[when('fstrim')]).toMatch(/^\| machine-id 0 /)
  })

  it('gives cloud-init its network back with a drive, and turns it off without one', () => {
    seal(true)
    expect(calls()).toContain('cloud-init clean --logs --configs network')
    expect(there('/etc/cloud/cloud-init.disabled')).toBe(false)
    unit(NEVER_RAN)
    seal(false)
    expect(calls()).toContain('cloud-init clean --logs')
    expect(read('/etc/cloud/cloud-init.disabled')).toBe('')
  })

  it.each([
    ['/etc/cloud/cloud-init.disabled', ''],
    ['/etc/cloud/cloud.cfg.d/99-disable-network-config.cfg', 'network: {config: disabled}\n'],
    ['/etc/cloud/cloud.cfg', 'users:\n  - default\nnetwork:\n  version: 2\n'],
  ])('leaves the network of cloud-init when it would not write it again: %s', (path, text) => {
    put(path, text)
    expect(seal(true)).toMatchObject({ ok: true })
    expect(calls()).toContain('cloud-init clean --logs')
    expect(read(path)).toBe(text)
  })

  it('needs no SSH server, NetworkManager, cloud-init, D-Bus, dhclient, journal or disk to trim', () => {
    for (const path of ['/etc/ssh', '/etc/NetworkManager', '/var/lib/NetworkManager', '/etc/cloud', '/var/lib/cloud', '/var/lib/dbus', '/var/lib/dhcp', '/var/lib/dhclient', '/var/lib/dhcpcd', '/etc/network', '/etc/udev', '/var/log', '/var/tmp', '/boot', '/efi', '/usr/bin/cloud-init', '/usr/bin/journalctl', '/usr/bin/fstrim']) rmSync(at(path), { recursive: true })
    expect(seal()).toEqual({ status: 0, ok: true })
    expect(there('/etc/cloud')).toBe(false)
    expect(there('/var/lib/dbus')).toBe(false)
    expect(state()).toEqual(SEALED)
  })

  it('gives up when something will not stop, or a command fails', () => {
    command('journalctl', 'exit 3')
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'journal: exit 0x00000003' })
    expect(read('/etc/machine-id')).toBe(`${OLD_ID}\n`)
    expect(state()).toEqual({ ok: true, state: 'failed', left: [], detail: 'journal: exit 0x00000003' })
  })

  it.each(['dpkg/lock-frontend', 'dpkg/lock', 'apt/lists/lock'])('touches nothing while packages are being installed: %s', async name => {
    put(`/var/lib/${name}`, '')
    const holder = spawn('/usr/bin/python3', ['-I', '-c', 'import fcntl, sys\nf = open(sys.argv[1], "r+")\nfcntl.lockf(f, fcntl.LOCK_EX)\nprint("held", flush=True)\nsys.stdin.read()', at(`/var/lib/${name}`)])
    try {
      await new Promise(held => holder.stdout.once('data', held))
      const before = files()
      expect(seal()).toEqual({ status: 1, ok: false, detail: 'packages: packages_busy 0x00000001' })
      expect(files()).toEqual(before)
      expect(calls().some(c => c.includes('user.slice'))).toBe(false)
      expect(state()).toMatchObject({ state: 'failed', left: [], detail: 'packages: packages_busy 0x00000001' })
    } finally {
      holder.kill()
    }
  })
})

describe('a home', () => {
  /** Somebody else's files, which root alone could erase: the target of the links. */
  function outside() {
    for (const path of ['/outside/id_ed25519', '/outside/share/keyrings/login.keyring', '/outside/.ssh/id_ed25519', '/outside/.bash_history']) put(path)
    return Object.keys(files()).filter(p => p.startsWith('/outside'))
  }

  it.each(['.ssh', '.local', '.local/share', '.config', '.bash_history', ''])('with a link in place of %j has nothing erased beyond it, and is refused', path => {
    const theirs = outside()
    rmSync(at(`/home/alice/${path}`), { recursive: true })
    link(`/home/alice/${path}`.replace(/\/$/, ''), at('/outside'))
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'user_secrets: link 0x00000000' })
    for (const file of theirs) expect(there(file), file).toBe(true)
    expect(state()).toMatchObject({ state: 'failed', detail: 'user_secrets: link 0x00000000' })
  })

  it('with links inside what goes loses the links alone', () => {
    const theirs = outside()
    link('/home/alice/.ssh/more', at('/outside'))
    link('/home/alice/.ssh/id_rsa', at('/outside/id_ed25519'))
    link('/home/alice/.local/share/Trash/files/dir', at('/outside'))
    expect(seal()).toMatchObject({ ok: true })
    expect(there('/home/alice/.ssh')).toBe(false)
    for (const file of theirs) expect(there(file), file).toBe(true)
  })

  it('may send its history nowhere', () => {
    rmSync(at('/home/alice/.bash_history'))
    link('/home/alice/.bash_history', '/dev/null')
    expect(seal()).toMatchObject({ ok: true })
    expect(state()).toEqual(SEALED)
  })

  it.each(['/home', '/home/alice', '/home/alice/.ssh/far\\040away'])('on another file system is refused: %s', point => {
    put('/proc/self/mountinfo', `${read('/proc/self/mountinfo')}40 24 0:44 / ${point} rw - nfs4 server:/home rw\n`)
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'user_secrets: other_file_system 0x00000000' })
    expect(there('/home/alice/.ssh/id_ed25519')).toBe(true)
  })
})

describe('the state', () => {
  it('is never sealed without a cleaning, however clean the computer is', () => {
    expect(state()).toEqual({ ok: true, state: 'not_started', left: [], detail: '' })
    seal()
    expect(state()).toEqual(SEALED)
    // systemd has forgotten the unit, and /run is empty.
    rmSync(at('/run'), { recursive: true })
    unit(NEVER_RAN)
    expect(state()).toEqual({ ok: true, state: 'not_started', left: [], detail: '' })
  })

  it('is running until the unit has ended', () => {
    seal()
    for (const now of [RUNNING, 'ActiveState=activating\nSubState=start\nResult=success\n', 'ActiveState=deactivating\nSubState=stop-sigterm\nResult=timeout\n']) {
      unit(now)
      expect(state(), now).toEqual({ ok: true, state: 'running', left: [], detail: '' })
    }
  })

  it('names what is there again, one by one', () => {
    seal()
    for (const [word, paths] of Object.entries(SECRETS)) {
      for (const path of paths.filter(p => !['/var/log/wtmp', '/var/lib/wtmpdb/wtmp.db'].includes(p))) {
        put(path)
        expect(state(), path).toEqual({ ok: true, state: 'failed', left: [word], detail: '' })
        // The folder that was not there before goes with it.
        let top = path
        while (dirname(top) !== '/' && !['/etc', '/etc/ssh', '/var/lib', '/var/log', '/var/tmp', '/var/mail', '/var/crash', '/root', '/home/alice', '/var/lib/gnome-remote-desktop', '/var/lib/cloud'].includes(dirname(top))) top = dirname(top)
        rmSync(at(top), { recursive: true })
        expect(state(), path).toEqual(SEALED)
      }
    }
  })

  it.each([`${OLD_ID}\n`, 'uninitialized\n', null])('names a machine id that is not empty, or not there: %j', id => {
    seal()
    rmSync(at('/etc/machine-id'))
    if (id !== null) put('/etc/machine-id', id)
    expect(state()).toMatchObject({ state: 'failed', left: ['machine_id'] })
  })

  it('names the identity of D-Bus', () => {
    seal()
    rmSync(at('/var/lib/dbus/machine-id'))
    expect(state()).toEqual(SEALED)
    put('/var/lib/dbus/machine-id', `${OLD_ID}\n`)
    expect(state()).toMatchObject({ state: 'failed', left: ['dbus_id'] })
  })

  it('bears what a shutdown writes, and empty logs', () => {
    seal()
    for (const path of ['/var/log/wtmp', '/var/log/boot.log', '/var/lib/wtmpdb/wtmp.db']) put(path)
    put('/var/log/cups/access_log', '')
    expect(state()).toEqual(SEALED)
  })

  it('writes nothing', () => {
    seal()
    const all = () => [files(), readdirSync(at(RUN)), read(`${RUN}/seal.json`)]
    const before = all()
    expect(state()).toEqual(SEALED)
    expect(all()).toEqual(before)
    const asked = calls().length
    state()
    expect(calls().slice(asked)).toEqual([`systemctl show ${UNIT} -p ActiveState,SubState,Result`])
  })

  it.each([['timeout', 'seal: timeout 0x00000001'], ['oom-kill', 'seal: oom_kill 0x00000001'], ['exit-code', 'seal: exit_code 0x00000001']])('says how a unit without an answer ended: %s', (result, detail) => {
    unit(failedBy(result))
    expect(state()).toEqual({ ok: true, state: 'failed', left: [], detail })
  })

  it('names what the last look of the cleaning still found', () => {
    // Written again behind it, as by a service nobody knows.
    command('fstrim', `echo again > '${root}/var/log/daemon.log'`)
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'verify: left 0x00000001' })
    expect(state()).toEqual({ ok: true, state: 'failed', left: ['journal'], detail: 'verify: left 0x00000001' })
  })
})

describe('a cleaning that was killed', () => {
  const STEPS = ['python', 'packages', 'calm', 'rdp_keys', 'user_secrets', 'cloud_state', 'leases', 'network_key', 'ssh_keys', 'credential_secret', 'random_seed', 'journal', 'dbus_id', 'machine_id', 'disk', 'verify']
  /** Killed as it comes to this step. */
  const killedAt = (step: string) => (text: string) => {
    const changed = text.replace('    step = name\n', `    step = name\n    if name == '${step}':\n        os.kill(os.getpid(), signal.SIGKILL)\n`)
    expect(changed).not.toBe(text)
    return changed
  }

  it('knows every step', () => {
    start()
    const noted = runUnit(text => text.replace('    step = name\n', `    step = name\n    with open(ROOT + '/steps', 'a') as f: f.write(name + '\\n')\n`))
    expect(noted.status).toBe(0)
    expect([...new Set(read('steps').trim().split('\n'))]).toEqual(STEPS)
  })

  it.each(STEPS)('at %s is not sealed, and ends in the same state when it is run again', step => {
    seal()
    const expected = files()
    rmSync(root, { recursive: true })
    mkdirSync(root)
    copy()
    start()
    expect(runUnit(killedAt(step)).signal).toBe('SIGKILL')
    expect(state()).toEqual({ ok: true, state: 'failed', left: [], detail: 'seal: signal 0x00000001' })
    expect(seal()).toEqual({ status: 0, ok: true })
    expect(calls()).toContain(`systemctl reset-failed ${UNIT}`)
    expect(files()).toEqual(expected)
    expect(state()).toEqual(SEALED)
  })

  it('in the middle of a folder is no trouble either', () => {
    start()
    runUnit(text => text.replace('shutil.rmtree(name, dir_fd=folder)', 'os.unlink(name + "/id_ed25519", dir_fd=folder) if name == ".ssh" else None; os.kill(os.getpid(), signal.SIGKILL) if name == ".ssh" else shutil.rmtree(name, dir_fd=folder)'))
    expect(state().state).toBe('failed')
    expect(seal()).toEqual({ status: 0, ok: true })
    expect(state()).toEqual(SEALED)
  })
})

describe('a clone of what was cleaned', () => {
  it('is prepared like any other, with an identity of its own', () => {
    seal()
    put('/etc/hosts', '127.0.0.1 localhost\n')
    put('/usr/sbin/sshd', '')
    command('dconf')
    command('ssh-keygen', `echo "new key $$" > '${root}/etc/ssh/ssh_host_ed25519_key'`)
    command('openssl', '/usr/bin/openssl "$@"')
    rmSync(at('/run'), { recursive: true })
    put('/proc/sys/kernel/random/boot_id', '22222222-2222-4222-8222-222222222222\n')
    expect(python(['-c', inRoot(CONFIGURE_LINUX_SCRIPT)], { computerName: 'vdi-1' }).answer()).toEqual({ ok: true })
    expect(read('/etc/machine-id')).toMatch(/^(?!f{32})[0-9a-f]{32}\n$/)
    expect(readlinkSync(at('/var/lib/dbus/machine-id'))).toBe('/etc/machine-id')
    expect(read('/etc/ssh/ssh_host_ed25519_key')).toMatch(/^new key/)
    expect(readdirSync(at('/etc/proxcenter-vdi')).sort()).toEqual(['configured.json', 'rdp.crt', 'rdp.key'])
  })
})
