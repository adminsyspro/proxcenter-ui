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
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CONFIGURE_LINUX_SCRIPT, LINUX_SOURCE_SCRIPT } from './linuxScripts'
import * as scripts from './linuxSealScripts'

const { LINUX_SEAL_STATE_SCRIPT, LINUX_SEAL_WORDS, START_LINUX_SEAL_SCRIPT } = scripts

// The cleaning ends with a sync, which waits for all that this machine has to write.
vi.setConfig({ testTimeout: 60_000 })

const BOOT = '11111111-1111-4111-8111-111111111111'
const OLD_ID = 'f'.repeat(32)
const UNIT = 'proxcenter-vdi-seal.service'
const RUN = '/run/proxcenter-vdi'
const NEVER_RAN = 'LoadState=not-found\nTransient=no\nActiveState=inactive\nSubState=dead\nResult=success\n'
const RUNNING = 'Transient=yes\nActiveState=active\nSubState=running\nResult=success\n'
const ENDED = 'Transient=yes\nActiveState=active\nSubState=exited\nResult=success\n'
const failedBy = (result: string) => `Transient=yes\nActiveState=failed\nSubState=failed\nResult=${result}\n`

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

/**
 * Ends a script of these tests at once, before it changes anything outside of
 * its root, wherever a link or a folder descriptor leads, and before it kills a
 * process that is not in the list of that root. An `open` is only told by its
 * path: `os.open` is made to say its folder too.
 */
const GUARD = String.raw`def inside(path, fd=-1, follow=False):
    if isinstance(path, int):
        path = '/proc/self/fd/%d' % path
        follow = True
    path = os.path.join('/' if fd in (None, -1) else os.readlink('/proc/self/fd/%d' % fd), os.fsdecode(path))
    where = os.path.realpath(path) if follow else os.path.join(os.path.realpath(os.path.dirname(path)), os.path.basename(path))
    if not where.startswith(ROOT + '/'):
        os.write(2, b'outside of the root')
        os._exit(99)
WRITES = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC
os_open = os.open
def guarded_open(path, flags, mode=0o777, *, dir_fd=None):
    global told
    if flags & WRITES and dir_fd is not None:
        inside(path, dir_fd, not flags & os.O_NOFOLLOW)
        told = path
    return os_open(path, flags, mode, dir_fd=dir_fd)
os.open, told = guarded_open, None
def guard(event, a):
    global told
    if event in ('os.remove', 'os.rmdir', 'shutil.rmtree'):
        inside(a[0], a[1])
    elif event == 'os.mkdir':
        inside(a[0], a[2])
    elif event == 'os.symlink':
        inside(a[1], a[2])
    elif event in ('os.rename', 'os.link'):
        inside(a[0], a[2]), inside(a[1], a[3])
    elif event in ('os.chmod', 'os.chown'):
        inside(a[0], a[-1], True)
    elif event == 'os.truncate':
        inside(a[0], -1, True)
    elif event == 'open' and a[2] & WRITES and a[0] != '/dev/null' and not isinstance(a[0], int):
        if a[0] is not told:
            inside(a[0], -1, not a[2] & os.O_NOFOLLOW)
        told = None
    elif event == 'os.kill' and not (a[0] > 1 and os.path.islink(ROOT + '/proc/%d' % a[0])):
        os._exit(97)
    elif event == 'subprocess.Popen' and not a[3]['PATH'].startswith(ROOT + '/usr/sbin:'):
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
/** Waits for a second where the script as shipped waits for minutes. */
function impatient(text: string) {
  const changed = text.replace('FOR_PACKAGES,FOR_UNITS,FOR_WORKERS=240,180,60', 'FOR_PACKAGES,FOR_UNITS,FOR_WORKERS=1,1,1')
  expect(changed).not.toBe(text)
  return changed
}
/** The whole cleaning; how it ended. */
function seal(cloudDrive = false, change?: (text: string) => string) {
  expect(start(cloudDrive)).toEqual({ ok: true })
  const r = runUnit(change)
  return { status: r.status, ...r.answer() }
}
const SEALED = { ok: true, state: 'sealed', left: [], detail: '', unlinked: false }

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

const HOMES = ['/root', '/home/alice', '/var/lib/gnome-remote-desktop', '/var/lib/service', '/home/bob']
const HOME_SECRETS = [
  '.ssh/id_ed25519', '.ssh/authorized_keys', '.bash_history', '.zsh_history', '.histfile', '.python_history',
  '.local/share/keyrings/login.keyring', '.local/share/gnome-remote-desktop/credentials.ini', '.local/share/Trash/files/old.txt', '.local/share/recently-used.xbel',
  '.netrc', '.git-credentials', '.config/git/credentials', '.config/gh/hosts.yml', '.aws/credentials', '.kube/config', '.docker/config.json',
  '.gnupg/private-keys-v1.d/a.key', '.gnupg/openpgp-revocs.d/a.rev', '.gnupg/secring.gpg',
  '.psql_history', '.mysql_history', '.mariadb_history', '.sqlite_history', '.node_repl_history', '.lesshst', '.local/state/lesshst', '.local/share/fish/fish_history',
]
/** What must go, by the word that names it. */
const SECRETS: Record<string, string[]> = {
  rdp_keys: ['/etc/proxcenter-vdi/rdp.key', '/etc/proxcenter-vdi/rdp.crt', '/etc/proxcenter-vdi/configured.json'],
  user_secrets: [...HOMES.flatMap(h => HOME_SECRETS.map(s => `${h}/${s}`)), '/etc/passwd-', '/etc/shadow-', '/etc/group-', '/etc/gshadow-', '/var/mail/alice',
    '/var/backups/shadow.bak', '/var/backups/gshadow.bak', '/var/backups/passwd.bak', '/var/backups/shadow.bak.1.gz', '/var/backups/gshadow.1.xz', '/var/backups/passwd.bak.gz'],
  cloud_state: ['/var/lib/cloud/instances/i-1/user-data.txt', '/var/lib/cloud/data/instance-id'],
  leases: ['/var/lib/NetworkManager/internal-1-ens18.lease', '/var/lib/dhcp/dhclient.ens18.leases', '/var/lib/dhcpcd/ens18.lease', '/var/lib/dhcpcd/ens18.lease6', '/var/lib/systemd/network/dhcp-server-lease/ens18', '/etc/udev/rules.d/70-persistent-net.rules'],
  network_key: ['/var/lib/NetworkManager/secret_key', '/var/lib/dhcpcd/duid', '/var/lib/dhcpcd/secret'],
  ssh_keys: ['/etc/ssh/ssh_host_ed25519_key', '/etc/ssh/ssh_host_ed25519_key.pub', '/etc/ssh/ssh_host_rsa_key'],
  credential_secret: ['/var/lib/systemd/credential.secret'],
  random_seed: ['/var/lib/systemd/random-seed', '/boot/efi/loader/random-seed', '/boot/loader/random-seed', '/efi/loader/random-seed'],
  journal: [`/var/log/journal/${OLD_ID}/system.journal`, '/var/log/syslog.1', '/var/log/apt/history.log.2.gz', '/var/log/messages-20261201', '/var/crash/x.crash', '/var/lib/systemd/coredump/core.x', '/var/tmp/of-alice', '/var/tmp/.hidden', '/var/lib/wtmpdb/wtmp.db', '/var/lib/lastlog/lastlog2.db'],
}
/** Emptied where they are, with their owner and rights. */
const LOGS = ['/var/log/syslog', '/var/log/wtmp', '/var/log/lastlog', '/var/log/apt/history.log', '/var/log/installer/questions.dat', '/var/log/cloud-init-output.log']
/** What must stay, as it is. */
const KEPT = [
  '/etc/NetworkManager/system-connections/office.nmconnection', '/etc/systemd/network/10-lan.network', '/etc/network/interfaces', '/var/lib/NetworkManager/NetworkManager.state',
  '/home/alice/Documents/letter.odt', '/home/alice/.bashrc', '/home/alice/.config/dconf/user', '/home/alice/.gnupg/pubring.kbx', '/home/alice/.docker/daemon.json', '/home/bob/of-no-account', '/var/backups/dpkg.status.0', '/var/backups/apt.extended_states.1.gz',
  '/etc/cron.d/backup', '/var/spool/cron/crontabs/alice', '/etc/ssh/sshd_config', '/etc/hosts.bak', '/var/lib/cloud/seed/nocloud/user-data',
  '/var/lib/service/data', '/usr/sbin/.netrc', '/tmp/of-this-start', '/etc/shadow', '/etc/hostname', `/var/tmp/systemd-private-${BOOT.replaceAll('-', '')}-logind-x/tmp/f`,
]

/** A copy of a used Debian with GNOME, and all that a clone must not have. */
function copy() {
  put('/proc/sys/kernel/random/boot_id', `${BOOT}\n`)
  put('/proc/self/mountinfo', '24 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n25 24 0:5 / /dev rw - devtmpfs udev rw\n26 24 8:15 / /boot/efi rw - vfat /dev/sda15 rw\n27 24 0:30 / /tmp rw - tmpfs tmpfs rw\n28 24 0:31 / /proc rw - proc proc rw\n29 24 0:32 / /run rw - tmpfs tmpfs rw\n')
  put('/etc/passwd', [
    'root:x:0:0:root:/root:/bin/bash', 'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin', 'service:x:998:998::/var/lib/service:/bin/sh', 'avahi:x:104:104::/run/avahi-daemon:/usr/sbin/nologin', 'rtkit:x:105:105::/proc:/usr/sbin/nologin', 'pulse:x:106:106::/var/run/pulse:/usr/sbin/nologin',
    'gnome-remote-desktop:x:996:996::/var/lib/gnome-remote-desktop:/usr/sbin/nologin', 'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
    'alice:x:1000:1000:Alice,,,:/home/alice:/bin/bash', 'gone:x:1001:1001::/home/gone:/bin/bash', 'none:x:1002:1002::/dev/null:/bin/false', 'top:x:1003:1003::/:/bin/false', '',
  ].join('\n'))
  put('/dev/null', '')
  put('/etc/machine-id', `${OLD_ID}\n`, 0o444)
  put('/var/lib/dbus/machine-id', `${OLD_ID}\n`)
  put('/etc/cloud/cloud.cfg')
  mkdirSync(at('/var/log/gdm3'), { recursive: true })
  link('/var/run', '../run')
  put('/run/pulse/x')
  link('/var/log/README', '../../usr/share/doc/systemd/README.logs')
  for (const path of [...Object.values(SECRETS).flat(), ...KEPT]) put(path)
  for (const path of LOGS) put(path, 'of the source', 0o640)
  command('systemctl', `case "$*" in
  *is-enabled*) ;;
  show*${UNIT}*) /bin/cat '${root}/unit';;
  show*) echo inactive; n=$(/bin/cat '${root}/busy' 2>/dev/null || echo 0); [ "$n" = 0 ] || { echo active; echo $((n - 1)) > '${root}/busy'; };;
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
    expect(script.length).toBeLessThan(16_500)
  })

  it('are two, each the last argument of its command', () => {
    expect(all).toHaveLength(2)
    for (const [name, script] of all) expect((scripts as any)[name.replace(/SCRIPT$/, 'COMMAND')]).toEqual(['/usr/bin/python3', '-I', '-c', script])
  })

  it('disable nothing, and make no first start', () => {
    expect(START_LINUX_SEAL_SCRIPT).not.toMatch(/isolate|'disable'|'mask'(?!,'--runtime')|--machine-id/)
  })
})

describe('the tests', () => {
  it.each([
    "os.symlink('/etc', ROOT + '/out'); os.unlink(ROOT + '/out/pxc-x')", "os.symlink('/etc/pxc-x', ROOT + '/out'); open(ROOT + '/out', 'w')",
    "os.symlink('/etc', ROOT + '/out'); shutil.rmtree(ROOT + '/out/pxc-x')", "os.open('pxc-x', os.O_WRONLY, dir_fd=os.open('/etc', os.O_RDONLY))",
    "os.chmod('/etc/pxc-x', 0o600)", "os.symlink('/etc/pxc-x', ROOT + '/out'); os.chown(ROOT + '/out', 0, 0)", "os.link('/etc/pxc-x', ROOT + '/x')", "os.truncate('/etc/pxc-x', 0)",
    "os.unlink('/etc/x')", "os.unlink('x', dir_fd=os.open('/etc', os.O_RDONLY))", "open('/tmp/pxc-x', 'w')", "shutil.rmtree('/nowhere')", "os.replace(ROOT + '/calls', '/tmp/pxc-x')"])('cannot change this machine: %s', work => {
    put('calls', '')
    const r = python(['-c', `${inRoot(START_LINUX_SEAL_SCRIPT).replace(/main\(body\)\n$/, '')}\n${work}\nprint('went on')`])
    expect([r.status, r.stdout, r.stderr]).toEqual([99, '', 'outside of the root'])
  })

  it('cannot kill what is not of the copy', () => {
    const r = python(['-c', `${inRoot(START_LINUX_SEAL_SCRIPT).replace(/main\(body\)\n$/, '')}\nos.kill(${process.pid}, 0)`])
    expect(r.status).toBe(97)
  })
})

describe('the start', () => {
  it('has systemd run this very text, on its own, for a limited time and once', () => {
    expect(start()).toEqual({ ok: true })
    expect(read('systemd-run-args').trim().split('\n')).toEqual([
      '--quiet', `--unit=${UNIT}`, '--slice=system.slice', '--service-type=exec', '--property=RemainAfterExit=yes', '--property=Restart=no', '--property=RuntimeMaxSec=1500',
      '--property=StandardInput=null', '--property=StandardError=null', `--property=StandardOutput=truncate:${at(`${RUN}/seal.json`)}`,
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

  it.each([RUNNING, 'Transient=yes\nActiveState=activating\nSubState=start\nResult=success\n'])('answers yes to a second request, and starts nothing: %j', now => {
    unit(now)
    expect(start()).toEqual({ ok: true })
    expect(calls().some(c => c.startsWith('systemd-run'))).toBe(false)
  })

  it('answers yes when it has ended well, and only then', () => {
    unit(ENDED)
    put(`${RUN}/seal.json`, '{"ok":true}\n')
    expect(start()).toEqual({ ok: true })
    expect(calls().some(c => c.startsWith('systemd-run'))).toBe(false)
    for (const [now, said] of [[ENDED, ''], [ENDED, '{"ok":false}'], [ENDED, '{'], [ENDED.replace('=yes', '=no'), '{"ok":true}']]) {
      rmSync(at('calls'))
      unit(now)
      put(`${RUN}/seal.json`, said)
      expect(start()).toEqual({ ok: true })
      expect(calls().some(c => c.startsWith('systemd-run')), said).toBe(true)
    }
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
    expect(seal()).toEqual({ status: 0, ok: true, unlinked: false })
    const after = files()
    for (const [word, paths] of Object.entries(SECRETS)) for (const path of paths) expect(there(path), `${word} ${path}`).toBe(false)
    for (const path of KEPT) expect(after[path], path).toBe(before[path])
    for (const path of LOGS) expect(after[path], path).toBe('640 ')
    expect(there('/var/log/gdm3')).toBe(true)
    expect(there('/var/log/README')).toBe(true)
    expect(state()).toEqual(SEALED)
    // Whatever went is in the lists above: a path that is not there would be a surprise.
    const listed = new Set([...Object.values(SECRETS).flat(), ...LOGS, '/etc/machine-id', '/var/lib/dbus/machine-id', '/etc/cloud/cloud-init.disabled'])
    expect(Object.keys(before).filter(path => after[path] !== before[path] && !listed.has(path))).toEqual([])
  })

  it('has a word for each', () => {
    expect([...LINUX_SEAL_WORDS].sort()).toEqual([...Object.keys(SECRETS), 'dbus_id', 'machine_id', 'processes'].sort())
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
    put('/proc/self/mountinfo', `${read('/proc/self/mountinfo')}30 24 0:20 /machine-id /etc/machine-id ro - tmpfs tmpfs rw\n`)
    expect(state()).toMatchObject({ state: 'failed', left: ['machine_id'] })
  })

  it('calms the system first, stops the seed before it goes, and writes the machine id last', () => {
    // Each command notes what is still there.
    const seen = (name: string, work = '') => command(name, `for f in etc/proxcenter-vdi home/alice/.ssh var/lib/systemd/random-seed var/log/syslog.1; do [ ! -e "${root}/$f" ] || echo "$f"; done | /usr/bin/tr '\\n' ' ' >> '${root}/seen'; echo "| machine-id $(/usr/bin/wc -c < '${root}/etc/machine-id') | ${name} $*" >> '${root}/seen'\n${work}`)
    seen('systemctl', `case "$*" in show*${UNIT}*) /bin/cat '${root}/unit';; show*) echo inactive;; esac`)
    for (const name of ['journalctl', 'cloud-init', 'fstrim']) seen(name)
    seal()
    const all = read('seen').trim().split('\n')
    const when = (what: string) => {
      const n = all.findIndex(l => l.includes(what))
      expect(n, what).toBeGreaterThanOrEqual(0)
      return n
    }
    const order = ['stop *.timer apt-daily unattended-upgrades', 'display-manager', 'stop user.slice', 'cloud-init clean', 'stop systemd-random-seed.service', 'mask --runtime systemd-random-seed.service ctrl-alt-del.target', 'journalctl --relinquish-var', 'fstrim -a'].map(when)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(all[when('stop user.slice')]).toContain('etc/proxcenter-vdi home/alice/.ssh')
    expect(all[when('stop systemd-random-seed.service')]).toMatch(/^var\/lib\/systemd\/random-seed var\/log\/syslog.1 \| machine-id 33 /)
    expect(all[when('journalctl')]).toMatch(/^var\/log\/syslog.1 \| machine-id 33 /)
    expect(all[when('fstrim')]).toMatch(/^\| machine-id 0 /)
  })

  it('gives cloud-init its network back with a drive, and turns it off without one', () => {
    seal(true)
    expect(calls()).toContain('cloud-init clean --configs network')
    expect(there('/etc/cloud/cloud-init.disabled')).toBe(false)
    unit(NEVER_RAN)
    seal(false)
    expect(calls()).toContain('cloud-init clean')
    expect(read('/etc/cloud/cloud-init.disabled')).toBe('')
  })

  it('needs no SSH server, NetworkManager, cloud-init, D-Bus, dhclient, journal or disk to trim', () => {
    for (const path of ['/etc/ssh', '/etc/NetworkManager', '/var/lib/NetworkManager', '/etc/cloud', '/var/lib/cloud', '/var/lib/dbus', '/var/lib/dhcp', '/var/lib/dhcpcd', '/etc/network', '/etc/udev', '/var/log', '/var/tmp', '/boot', '/efi', '/usr/bin/cloud-init', '/usr/bin/journalctl', '/usr/bin/fstrim']) rmSync(at(path), { recursive: true })
    expect(seal()).toEqual({ status: 0, ok: true, unlinked: false })
    expect(there('/etc/cloud')).toBe(false)
    expect(there('/var/lib/dbus')).toBe(false)
    expect(state()).toEqual(SEALED)
  })

  it('gives up when a command fails', () => {
    command('journalctl', 'exit 3')
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'journal: exit 0x00000003' })
    expect(read('/etc/machine-id')).toBe(`${OLD_ID}\n`)
    expect(state()).toEqual({ ok: true, state: 'failed', left: [], detail: 'journal: exit 0x00000003', unlinked: false })
  })

  it.each(['lib/dpkg/lock-frontend', 'lib/dpkg/lock', 'lib/apt/lists/lock', 'cache/apt/archives/lock'])('touches nothing while packages are being installed: %s', async name => {
    put(`/var/${name}`, '')
    const holder = spawn('/usr/bin/python3', ['-I', '-c', 'import fcntl, sys\nf = open(sys.argv[1], "r+")\nfcntl.lockf(f, fcntl.LOCK_EX)\nprint("held", flush=True)\nsys.stdin.read()', at(`/var/${name}`)])
    try {
      await new Promise(held => holder.stdout.once('data', held))
      const before = files()
      expect(seal(false, impatient)).toEqual({ status: 1, ok: false, detail: 'packages: packages_busy 0x00000000' })
      expect(files()).toEqual(before)
      expect(calls().some(c => c.includes('user.slice'))).toBe(false)
      expect(state()).toMatchObject({ state: 'failed', left: [], detail: 'packages: packages_busy 0x00000000' })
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
    const before = files()
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'user_secrets: link 0x00000000' })
    expect(files()).toEqual(before)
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

  it('of a system account may be behind a link of the system, and is cleaned there', () => {
    rmSync(at('/var/lib/service'), { recursive: true })
    put('/srv/service/.ssh/id_rsa')
    link('/var/lib/service', '../../srv/service')
    expect(seal()).toMatchObject({ ok: true })
    expect(there('/srv/service/.ssh')).toBe(false)
    expect(there('/srv/service')).toBe(true)
  })

  it('of the system itself is none, whoever has it', () => {
    put('/etc/passwd', `${read('/etc/passwd')}${['/', '/bin', '/usr', '/var', '/etc', '/home', '/run/x', '/proc', '/tmp', '/usr/../usr/sbin/'].map((h, n) => `u${n}:x:${n % 2 ? 100 + n : 1100 + n}:100::${h}:/bin/sh\n`).join('')}`)
    const odd = ['/.netrc', '/usr/.netrc', '/usr/bin/.netrc', '/var/.netrc', '/etc/.netrc', '/home/.netrc', '/tmp/.netrc']
    link('/bin', 'usr/bin')
    for (const path of odd) put(path)
    expect(seal()).toMatchObject({ ok: true })
    for (const path of odd) expect(there(path), path).toBe(true)
    expect(state()).toEqual(SEALED)
  })
})

describe('the mounts', () => {
  /** Mounts on what is seen as `/`, or on the mount `parent`, and gives the number of the new one. */
  function mount(point: string, kind: string, from = '/', parent = 24) {
    const all = read('/proc/self/mountinfo')
    const id = point === '/' ? 24 : 40 + all.split('\n').length
    const line = `${id} ${point === '/' ? 1 : parent} 0:44 ${from} ${point} rw,relatime shared:9 master:2 - ${kind} something rw\n`
    put('/proc/self/mountinfo', point === '/' ? all.replace(/^24 .*\n/m, line) : all + line)
    return id
  }
  const REFUSED = 'other_file_system 0x00000000'

  it.each([['/home', 'xfs'], ['/home/alice', 'ext4'], ['/var', 'btrfs', '/@var'], ['/var/log', 'f2fs'], ['/var/log/audit', 'ext3'], ['/', 'btrfs', '/@rootfs'], ['/var/tmp', 'ext4'], ['/mnt/nas', 'nfs4'], ['/run/user/1000/doc', 'fuse.portal'], ['/etc/resolv.conf', 'ext4'], ['/boot', 'vfat'], ['/home', 'ext4', '/a\u00a0b']])('of a disk of the copy are cleaned like the rest, and others are not looked at: %s, %s', (point, kind, from?: string) => {
    mount(point, kind, from)
    expect(seal()).toEqual({ status: 0, ok: true, unlinked: false })
    expect(there('/home/alice/.ssh')).toBe(false)
    expect(state()).toEqual(SEALED)
  })

  it.each([
    ['/', 'overlay', 'rdp_keys'], ['/home', 'nfs4', 'user_secrets'], ['/home/alice', 'fuse.sshfs', 'user_secrets'], ['/home/alice', 'tmpfs', 'user_secrets'], ['/home/alice/Documents', 'ext4', 'user_secrets'], ['/home/alice/.ssh/far\\040away', 'cifs', 'user_secrets'],
    ['/var', 'virtiofs', 'user_secrets'], ['/var/log', '9p', 'journal'], ['/var/log/app', 'virtiofs', 'journal'], ['/var/log/journal', 'nfs', 'journal'], ['/var/tmp', 'virtiofs', 'journal'], ['/var/tmp/share', 'ext4', 'journal'], ['/tmp', '9p', 'journal'], ['/var/crash', 'nfs', 'journal'],
    ['/var/mail', 'nfs', 'user_secrets'], ['/var/lib/cloud', 'virtiofs', 'cloud_state'], ['/var/lib/cloud/data', 'ext4', 'cloud_state'], ['/etc/proxcenter-vdi', 'virtiofs', 'rdp_keys'], ['/etc/ssh', 'virtiofs', 'ssh_keys'], ['/etc/netplan', 'virtiofs', 'settings'], ['/etc/cloud', 'tmpfs', 'settings'], ['/etc', 'tmpfs', 'rdp_keys'], ['/var/lib/dbus', 'tmpfs', 'settings'],
  ])('of anything else end the cleaning before it erases: %s, %s', (point, kind, word) => {
    if (point === '/var/tmp/share') mkdirSync(at(point))
    mount(point, kind)
    const before = files()
    expect(seal()).toEqual({ status: 1, ok: false, detail: `${word}: ${REFUSED}` })
    expect(files()).toEqual(before)
  })

  it('are asked before a home is opened: one that does not answer would never let go', () => {
    mount('/home', 'nfs4')
    rmSync(at('/home'), { recursive: true })
    expect(seal()).toEqual({ status: 1, ok: false, detail: `user_secrets: ${REFUSED}` })
  })

  it('are asked again where a link of the system leads', () => {
    rmSync(at('/var/mail'), { recursive: true })
    put('/mnt/nas/mail/bob')
    link('/var/mail', '../mnt/nas/mail')
    mount('/mnt/nas', 'nfs4')
    expect(seal()).toEqual({ status: 1, ok: false, detail: `user_secrets: ${REFUSED}` })
    expect(there('/mnt/nas/mail/bob')).toBe(true)
  })

  it('count by the last one at a place', () => {
    mount('/home', 'ext4', '/', mount('/home', 'nfs4'))
    expect(seal()).toMatchObject({ ok: true })
  })

  it.each(['/srv', '/srv/alice'])('are not believed once another one covers them, over %s', top => {
    put('/etc/passwd', read('/etc/passwd').replace('/home/alice', '/srv/alice'))
    const under = mount('/srv/alice', 'ext4')
    mount(top, 'nfs4', '/', top === '/srv' ? 24 : under)
    expect(seal()).toMatchObject({ ok: false, detail: `user_secrets: ${REFUSED}` })
  })

  it('that another one covers are refused all the same: the table does not tell for sure which covers which', () => {
    mount('/home/alice/Documents', 'nfs4')
    mount('/home', 'ext4')
    expect(seal()).toMatchObject({ ok: false, detail: `user_secrets: ${REFUSED}` })
  })

  // `mount --move` leaves a mount at its rank in the table.
  it.each([['/var/log/shared', 'virtiofs', '/var', 'journal'], ['/home', 'nfs4', '/home/alice', 'user_secrets'], ['/srv', 'nfs4', '/srv/alice', 'user_secrets'], ['/var', 'virtiofs', '/var/log', 'user_secrets']])('are refused whatever their rank in the table: %s, %s, with a disk on %s', (point, kind, disk, word) => {
    if (point === '/srv') put('/etc/passwd', read('/etc/passwd').replace('/home/alice', '/srv/alice'))
    const table = read('/proc/self/mountinfo')
    for (const order of [[[point, kind], [disk, 'ext4']], [[disk, 'ext4'], [point, kind]]]) {
      put('/proc/self/mountinfo', table)
      unit(NEVER_RAN)
      for (const [where, what] of order) mount(where, what)
      const before = files()
      expect(seal()).toEqual({ status: 1, ok: false, detail: `${word}: ${REFUSED}` })
      expect(files()).toEqual(before)
    }
    put('/proc/self/mountinfo', table)
    expect(seal()).toMatchObject({ ok: true })
    mount(point, kind)
    mount(disk, 'ext4')
    expect(state()).toEqual({ ok: false, detail: `look: ${REFUSED}` })
  })

  it('may have the disk of the system last, over the one it started from', () => {
    put('/proc/self/mountinfo', `1 1 0:2 / / rw - rootfs rootfs rw\n${read('/proc/self/mountinfo').replace(/^(24 .*\n)([^]*)$/, '$2$1')}`)
    expect(seal()).toMatchObject({ ok: true })
    expect(there('/tmp/of-this-start')).toBe(true)
    expect(state()).toEqual(SEALED)
  })

  it('of an ordinary Debian 13 are all fine', () => {
    put('/proc/self/mountinfo', `22 29 0:21 / /sys rw,nosuid,nodev,noexec,relatime shared:7 - sysfs sysfs rw
23 29 0:22 / /proc rw,nosuid,nodev,noexec,relatime shared:12 - proc proc rw
24 29 0:6 / /dev rw,nosuid,relatime shared:2 - devtmpfs udev rw,size=1981024k,nr_inodes=495256,mode=755,inode64
25 24 0:23 / /dev/pts rw,nosuid,noexec,relatime shared:3 - devpts devpts rw,gid=5,mode=600,ptmxmode=000
26 29 0:24 / /run rw,nosuid,nodev,noexec,relatime shared:5 - tmpfs tmpfs rw,size=401412k,mode=755,inode64
29 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw,errors=remount-ro
27 22 0:7 / /sys/kernel/security rw,nosuid,nodev,noexec,relatime shared:8 - securityfs securityfs rw
28 24 0:25 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,inode64
30 22 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime shared:9 - cgroup2 cgroup2 rw,nsdelegate,memory_recursiveprot
31 23 0:30 / /proc/sys/fs/binfmt_misc rw,relatime shared:13 - autofs systemd-1 rw,fd=39,pgrp=1,timeout=0,minproto=5,maxproto=5,direct,pipe_ino=4263
32 24 0:31 / /dev/hugepages rw,nosuid,nodev,relatime shared:14 - hugetlbfs hugetlbfs rw,pagesize=2M
33 26 0:32 / /run/lock rw,nosuid,nodev,noexec,relatime shared:15 - tmpfs tmpfs rw,size=5120k,inode64
34 29 0:33 / /tmp rw,nosuid,nodev shared:16 - tmpfs tmpfs rw,nr_inodes=1048576,inode64
35 26 0:34 / /run/credentials/systemd-journald.service ro,nosuid,nodev,noexec,relatime,nosymfollow shared:17 - tmpfs tmpfs rw,size=1024k,nr_inodes=1024,mode=700,inode64,noswap
60 29 8:1 / /boot/efi rw,relatime shared:31 - vfat /dev/sda1 rw,fmask=0077,dmask=0077,codepage=437
61 26 0:44 / /run/user/1000 rw,nosuid,nodev,relatime shared:320 - tmpfs tmpfs rw,size=401408k,mode=700,uid=1000,gid=1000,inode64
62 61 0:45 / /run/user/1000/doc rw,nosuid,nodev,relatime shared:330 - fuse.portal portal rw,user_id=1000,group_id=1000
`)
    expect(seal()).toEqual({ status: 0, ok: true, unlinked: false })
    expect(there('/boot/efi/loader/random-seed')).toBe(false)
    expect(state()).toEqual(SEALED)
  })

  it('in memory are left alone where files are only passing', () => {
    mount('/var/tmp', 'tmpfs')
    expect(seal()).toMatchObject({ ok: true })
    for (const path of ['/tmp/of-this-start', '/var/tmp/of-alice']) expect(there(path), path).toBe(true)
    expect(state()).toEqual(SEALED)
  })

  it.each([
    ['/var/log', 'journal'], ['/var/log/journal', 'journal'], ['/var/log/app', 'journal'], ['/var/crash', 'journal'], ['/var/tmp/of-alice.d', 'journal'], ['/var/lib/cloud', 'cloud_state'],
    ['/var/lib/dhcp', 'leases'], ['/etc/proxcenter-vdi', 'rdp_keys'], ['/var/mail', 'user_secrets'], ['/var/lib/systemd', 'leases'], ['/var', 'user_secrets'],
  ])('in memory are refused anywhere else, for what they hide on the disk and what may be written back there: %s', (point, word) => {
    mkdirSync(at(point), { recursive: true })
    const table = read('/proc/self/mountinfo')
    mount(point, 'tmpfs')
    const before = files()
    expect(seal()).toEqual({ status: 1, ok: false, detail: `${word}: ${REFUSED}` })
    expect(files()).toEqual(before)
    // Mounted once it is sealed, it is refused by the look too.
    put('/proc/self/mountinfo', table)
    if (point === '/var/tmp/of-alice.d') rmSync(at(point), { recursive: true })
    expect(seal()).toMatchObject({ ok: true })
    mkdirSync(at(point), { recursive: true })
    mount(point, 'tmpfs')
    expect(state()).toEqual({ ok: false, detail: `look: ${REFUSED}` })
  })

  describe('below the home of an account of the system', () => {
    beforeEach(() => put('/etc/passwd', `${read('/etc/passwd')}www-data:x:33:33::/var/www:/usr/sbin/nologin\ndeploy:x:997:997::/home/deploy:/bin/sh\n`))

    it.each(['/var/www/html', '/var/www/.sshd', '/var/www/.config/other', '/root/data', '/var/lib/service/files'])('are its data, and stay: %s', point => {
      put('/var/www/.ssh/id_rsa')
      put(`${point}/.ssh/id_rsa`, 'theirs')
      mount(point, 'nfs4')
      expect(seal()).toMatchObject({ ok: true })
      expect(there('/var/www/.ssh')).toBe(false)
      expect(read(`${point}/.ssh/id_rsa`)).toBe('theirs')
      expect(state()).toEqual(SEALED)
    })

    it.each(['/var/www/.ssh', '/var/www/.config', '/var/www/.config/gh', '/var/www/.ssh/keys', '/root/.local/share/Trash/files/x', '/var/www/.bash_history', '/home/deploy/data', '/home/bob/data', '/home/alice/data'])('are refused where something is erased, and in the home of a person: %s', point => {
      put('/var/www/.ssh/id_rsa')
      put('/home/deploy/.bashrc')
      if (point === '/var/www/.config/gh') mkdirSync(at(point), { recursive: true })
      if (point.endsWith('_history')) put(point)
      mount(point, 'ext4')
      const before = files()
      expect(seal()).toEqual({ status: 1, ok: false, detail: `user_secrets: ${REFUSED}` })
      expect(files()).toEqual(before)
    })
  })

  it('say whether /tmp is on the disk: it is then cleaned too', () => {
    put('/proc/self/mountinfo', read('/proc/self/mountinfo').replace(/^27 .*\n/m, ''))
    expect(seal()).toMatchObject({ ok: true })
    expect(there('/tmp/of-this-start')).toBe(false)
    expect(state()).toEqual(SEALED)
    put('/tmp/x')
    expect(state()).toMatchObject({ state: 'failed', left: ['journal'] })
  })

  it('are not trusted by the state either', () => {
    seal()
    mount('/home', 'nfs4')
    expect(state()).toEqual({ ok: false, detail: `look: ${REFUSED}` })
  })
})

describe('a link among the logs', () => {
  it.each([['/var/log/app', '../../srv/logs'], ['/var/log/app', '/srv/logs'], ['/var/log/app/app.log', '../../../srv/logs/app.log'], ['/var/log/gone', '../../srv/nowhere'], ['/var/log/near', '../log2/app.log'], ['/var/log/journal', '../../srv/journal'], ['/var/log/zero', '/dev/zero']])('that leads elsewhere is refused before anything is erased, and by the look: %s to %s', (path, to) => {
    put('/srv/logs/app.log', 'password')
    put('/srv/journal/x', 'password')
    put('/var/log2/app.log', 'password')
    if (path === '/var/log/journal') rmSync(at(path), { recursive: true })
    mkdirSync(at(dirname(path)), { recursive: true })
    link(path, to)
    const before = files()
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'journal: link 0x00000000' })
    expect(files()).toEqual(before)
    rmSync(at(path))
    expect(seal()).toMatchObject({ ok: true })
    link(path, to)
    // The journal is looked for behind a link too, and found.
    expect(state()).toMatchObject(path === '/var/log/journal' ? { state: 'failed', left: ['journal'] } : { ok: false, detail: 'look: link 0x00000000' })
  })

  it('stays when it leads to another log, to the documents of the system, or nowhere', () => {
    const links = [['/var/log/current', 'app/app.log'], ['/var/log/app/up', '../syslog'], ['/var/log/whole', '/var/log/app'], ['/var/log/doc', '/usr/share/doc'], ['/var/log/null', '/dev/null']]
    put('/var/log/app/app.log', 'password')
    for (const [path, to] of links) link(path, to)
    expect(seal()).toMatchObject({ ok: true })
    for (const [path, to] of links) expect(readlinkSync(at(path))).toBe(to)
    expect(read('/var/log/app/app.log')).toBe('')
    expect(state()).toEqual(SEALED)
  })
})

describe('what still runs', () => {
  const children: ReturnType<typeof spawn>[] = []
  afterEach(() => { for (const c of children.splice(0)) c.kill('SIGKILL') })
  /** A process of this machine, that the copy sees too, and which is of alice: she has the uid of whoever runs the tests. */
  function hers() {
    put('/etc/passwd', read('/etc/passwd').replace('alice:x:1000:', `alice:x:${process.getuid!()}:`))
    const child = spawn('/usr/bin/sleep', ['300'], { stdio: 'ignore' })
    children.push(child)
    link(`/proc/${child.pid}`, `/proc/${child.pid}`)
    return child.pid!
  }
  /** A process that is only told of. */
  function told(uids: string, group: string, status = 'S (sleeping)') {
    put('/proc/4242/status', `Name:\tapp\nUmask:\t0022\nState:\t${status}\nPid:\t4242\nUid:\t${uids.split(' ').join('\t')}\nGid:\t0\t0\t0\t0\n`)
    put('/proc/4242/cgroup', `0::${group}\n`)
  }

  it('waits for a unit that takes its time, and erases nothing before it has ended', () => {
    put('busy', '3')
    command('cloud-init', `[ -e '${root}/home/alice/.ssh' ] || echo erased >> '${root}/calls'; /bin/cat '${root}/busy' >> '${root}/calls'`)
    expect(seal()).toMatchObject({ ok: true })
    expect(calls()).toEqual(expect.arrayContaining(['erased', '0']))
    expect(calls().filter(c => c.startsWith('systemctl show -p ActiveState --value *.timer'))).toHaveLength(4)
  })

  it('gives up on a unit that never ends, with nothing erased', () => {
    put('busy', '1000')
    const before = files()
    expect(seal(false, impatient)).toEqual({ status: 1, ok: false, detail: 'calm: still_running 0x00000000' })
    expect(files()).toEqual(before)
    expect(calls().some(c => c.includes('user.slice'))).toBe(false)
  })

  it('stops neither the agent nor what a shutdown needs', () => {
    seal()
    const stops = calls().filter(c => /^systemctl .*\b(stop|kill|mask)\b/.test(c))
    expect(stops.length).toBeGreaterThan(4)
    for (const c of stops) expect(c.replace(' ctrl-alt-del.target', '')).not.toMatch(/qemu|logind|dbus|\.target/)
    // Only until the next start.
    expect(stops.filter(c => c.includes('.target'))).toEqual(['systemctl mask --runtime systemd-random-seed.service ctrl-alt-del.target'])
  })

  it('stops what lets somebody in', () => {
    seal()
    const stop = calls().find(c => c.startsWith('systemctl --no-block stop *.timer cron '))!
    for (const name of ['*getty@*.service', 'ssh*.socket', 'ssh*.service', 'cron', 'display-manager', 'docker.s*', 'containerd', 'podman*', 'libpod*']) expect(stop.split(' ')).toContain(name)
  })

  it('ends a process of an account, wherever it runs, before its home is cleaned', () => {
    const pid = hers()
    expect(seal()).toMatchObject({ ok: true })
    // Dead, and waited for by nobody yet: vitest is busy with the script.
    expect(readFileSync(`/proc/${pid}/status`, 'utf8')).toMatch(/^State:\tZ/m)
    expect(state()).toEqual(SEALED)
  })

  it('is named by the state when it came after', () => {
    seal()
    const pid = hers()
    expect(state()).toEqual({ ok: true, state: 'failed', left: ['processes'], detail: '', unlinked: false })
    // It only looks.
    expect(readFileSync(`/proc/${pid}/status`, 'utf8')).toMatch(/^State:\tS/m)
  })

  it('stops the service of an account, which would start it again', () => {
    told('1000 1000 1000 1000', '/system.slice/system-app.slice/app@1.service/sub')
    command('systemctl', `case "$*" in *stop*app@1.service*) /bin/rm -r '${root}/proc/4242';; show*${UNIT}*) /bin/cat '${root}/unit';; show*) echo inactive;; esac`)
    expect(seal()).toMatchObject({ ok: true })
    expect(calls()).toContain('systemctl --no-block stop app@1.service')
  })

  it.each([['1000 1000 1000 1000'], ['0 1000 0 0'], ['0 0 1000 0'], ['998 998 998 998']])('is of an account by any of its uids: %s', uids => {
    seal()
    told(uids, '/system.slice/cron.service')
    expect(state()).toMatchObject({ state: 'failed', left: ['processes'] })
  })

  it.each([
    ['root', '0 0 0 0', '/system.slice/x.service'], ['a service that systemd gave a uid', '61500 61500 61500 61500', '/system.slice/x.service'], ['nobody', '65534 65534 65534 65534', '/x.service'],
    ['one whose home is no home', '104 104 104 104', '/system.slice/avahi-daemon.service'], ['the agent', '1000 1000 1000 1000', '/system.slice/qemu-guest-agent.service'], ['D-Bus', '1000 1000 1000 1000', '/system.slice/dbus.service'], ['ours', '1000 1000 1000 1000', `/system.slice/${UNIT}`],
  ])('is left alone when it is of %s', (_who, uids, group) => {
    told(uids, group)
    expect(seal()).toMatchObject({ ok: true })
    expect(state()).toEqual(SEALED)
  })

  it('is not one that is dead already', () => {
    seal()
    told('1000 1000 1000 1000', '/x.service', 'Z (zombie)')
    expect(state()).toEqual(SEALED)
  })

  it('is a failure when it always comes back', () => {
    told('1000 1000 1000 1000', '/system.slice/cron.service')
    // Not killed for real: its number is of no link.
    const before = files()
    expect(seal(false, text => impatient(text).replace('os.kill(pid,signal.SIGKILL)', 'None'))).toEqual({ status: 1, ok: false, detail: 'processes: still_running 0x00000000' })
    expect(files()).toEqual(before)
  })
})

describe('the bytes of what is erased', () => {
  const SECRET = 'hunter2 '.repeat(2000)
  /** What a file has, through a descriptor from before it was unlinked. */
  const bytes = (fd: number) => {
    const all = Buffer.alloc(fstatSync(fd).size)
    readSync(fd, all, 0, all.length, 0)
    return all
  }

  it.each(['/home/alice/.ssh/id_ed25519', '/home/alice/.bash_history', '/home/alice/.local/share/Trash/files/a/b/c', '/etc/shadow-', '/etc/proxcenter-vdi/rdp.key', '/var/log/syslog.1', `/var/log/journal/${OLD_ID}/system.journal`, '/var/lib/cloud/instances/i-1/user-data.txt', '/etc/ssh/ssh_host_rsa_key'])('are written over before it is unlinked: %s', path => {
    put(path, SECRET)
    const fd = openSync(at(path), 'r')
    try {
      expect(seal()).toMatchObject({ ok: true })
      expect(there(path)).toBe(false)
      expect(bytes(fd).equals(Buffer.alloc(SECRET.length))).toBe(true)
    } finally {
      closeSync(fd)
    }
  })

  it('are written over in a log too, before it is emptied where it is', () => {
    put('/var/log/app/app.log', SECRET, 0o640)
    const inode = statSync(at('/var/log/app/app.log')).ino
    expect(seal(false, text => {
      const changed = text.replace('f.truncate(0)', 'None')
      expect(changed).not.toBe(text)
      return changed
    }).detail).toBe('verify: left 0x00000000')
    expect(readFileSync(at('/var/log/app/app.log')).equals(Buffer.alloc(SECRET.length))).toBe(true)
    expect(seal()).toMatchObject({ ok: true })
    const s = statSync(at('/var/log/app/app.log'))
    expect([s.ino, s.size, s.mode & 0o777]).toEqual([inode, 0, 0o640])
  })

  it('stay in a file with another name, which may be a document', () => {
    put('/home/alice/Documents/keys', SECRET)
    linkSync(at('/home/alice/Documents/keys'), at('/home/alice/.ssh/other'))
    linkSync(at('/home/alice/Documents/keys'), at('/var/log/other.log'))
    expect(seal()).toMatchObject({ ok: true })
    expect(read('/home/alice/Documents/keys')).toBe(SECRET)
    expect(there('/home/alice/.ssh')).toBe(false)
    expect(there('/var/log/other.log')).toBe(false)
  })

  it('do not fill the holes of a sparse file', () => {
    put('/var/log/lastlog.1', '')
    const fd = openSync(at('/var/log/lastlog.1'), 'r+')
    try {
      writeSync(fd, SECRET, 0)
      writeSync(fd, SECRET, 1 << 30)
      ftruncateSync(fd, 2 ** 31)
      fsyncSync(fd)
      const { blocks } = fstatSync(fd)
      expect(blocks).toBeLessThan(1000)
      expect(seal()).toMatchObject({ ok: true })
      expect(there('/var/log/lastlog.1')).toBe(false)
      expect(fstatSync(fd).blocks).toBeLessThanOrEqual(blocks)
      for (const from of [0, 1 << 30]) {
        const part = Buffer.alloc(SECRET.length)
        readSync(fd, part, 0, part.length, from)
        expect(part.equals(Buffer.alloc(SECRET.length)), String(from)).toBe(true)
      }
    } finally {
      closeSync(fd)
    }
  })

  it('are only written over for so long, and all is erased just the same', () => {
    put('/var/log/huge.1', SECRET)
    const fd = openSync(at('/var/log/huge.1'), 'r')
    try {
      expect(seal(false, text => {
        const changed = text.replace('MOST_SECONDS=120', 'MOST_SECONDS=0')
        expect(changed).not.toBe(text)
        return changed
      })).toEqual({ status: 0, ok: true, unlinked: true })
      expect(there('/var/log/huge.1')).toBe(false)
      expect(bytes(fd).toString()).toBe(SECRET)
      expect(state()).toEqual({ ...SEALED, unlinked: true })
    } finally {
      closeSync(fd)
    }
  })

  it('are told of when they could not be written over, and no name of a file is', () => {
    expect(seal(false, text => {
      const changed = text.replace('os.pwrite(fd,', '(_ for _ in ()).throw(OSError(errno.EIO, "x")) if "syslog.1" in str(name) else os.pwrite(fd,')
      expect(changed).not.toBe(text)
      return changed
    })).toEqual({ status: 0, ok: true, unlinked: true })
    expect(there('/var/log/syslog.1')).toBe(false)
    expect(state()).toEqual({ ...SEALED, unlinked: true })
  })

  it('are no matter for a pipe or a socket, which nobody waits for', () => {
    for (const path of ['/home/alice/.ssh/pipe', '/var/tmp/pipe']) expect(spawnSync('/usr/bin/mkfifo', [at(path)]).status).toBe(0)
    expect(spawnSync('/usr/bin/python3', ['-I', '-c', 'import os, socket, sys\nos.chdir(sys.argv[1])\nsocket.socket(socket.AF_UNIX).bind("s")', at('/home/alice/.ssh')]).status).toBe(0)
    expect(seal()).toEqual({ status: 0, ok: true, unlinked: false })
  })
})

describe('the state', () => {
  it('is never sealed without a cleaning, however clean the computer is', () => {
    expect(state()).toEqual({ ok: true, state: 'inactive', left: [], detail: '', unlinked: false })
    seal()
    expect(state()).toEqual(SEALED)
    // systemd has forgotten the unit, and /run is empty.
    rmSync(at('/run'), { recursive: true })
    unit(NEVER_RAN)
    expect(state()).toEqual({ ok: true, state: 'inactive', left: [], detail: '', unlinked: false })
  })

  it('is running until the unit has ended', () => {
    seal()
    for (const now of [RUNNING, 'Transient=yes\nActiveState=activating\nSubState=start\nResult=success\n', 'Transient=yes\nActiveState=deactivating\nSubState=stop-sigterm\nResult=timeout\n']) {
      unit(now)
      expect(state(), now).toEqual({ ok: true, state: 'running', left: [], detail: '', unlinked: false })
    }
  })

  it.each([[ENDED, ''], [ENDED, '{"ok":false}'], [ENDED, '{'], [ENDED.replace('=yes', '=no'), '{"ok":true}']])('is no seal without the answer of our own unit: %j, %j', (now, said) => {
    seal()
    unit(now)
    put(`${RUN}/seal.json`, said)
    expect(state()).toEqual({ ok: true, state: 'failed', left: [], detail: 'seal: no_answer 0x00000001', unlinked: false })
  })

  it('names what is there again, one by one', () => {
    seal()
    for (const [word, paths] of Object.entries(SECRETS)) {
      for (const path of [...paths, ...(word === 'journal' ? LOGS : [])].filter(p => !['/var/log/wtmp', '/var/lib/wtmpdb/wtmp.db'].includes(p))) {
        put(path)
        expect(state(), path).toEqual({ ok: true, state: 'failed', left: [word], detail: '', unlinked: false })
        if (LOGS.includes(path)) {
          put(path, '')
          continue
        }
        // The folder that was not there before goes with it.
        let top = path
        while (dirname(top) !== '/' && !['/etc', '/etc/ssh', '/var/lib', '/var/log', '/var/tmp', '/var/mail', '/var/backups', '/var/crash', '/root', '/home/alice', '/var/lib/gnome-remote-desktop', '/var/lib/cloud', '/var/lib/service', '/home/bob'].includes(dirname(top))) top = dirname(top)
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
    expect(calls().slice(asked)).toEqual([`systemctl show ${UNIT} -p ActiveState,SubState,Result,Transient`])
  })

  it.each([['timeout', 'seal: timeout 0x00000001'], ['oom-kill', 'seal: oom_kill 0x00000001'], ['exit-code', 'seal: exit_code 0x00000001']])('says how a unit without an answer ended: %s', (result, detail) => {
    unit(failedBy(result))
    expect(state()).toEqual({ ok: true, state: 'failed', left: [], detail, unlinked: false })
  })

  it('names what the last look of the cleaning still found', () => {
    // Written again behind it, as by a service nobody knows.
    command('fstrim', `echo again > '${root}/var/log/daemon.log'`)
    expect(seal()).toEqual({ status: 1, ok: false, detail: 'verify: left 0x00000000' })
    expect(state()).toEqual({ ok: true, state: 'failed', left: ['journal'], detail: 'verify: left 0x00000000', unlinked: false })
  })
})

describe('a cleaning that was killed', () => {
  const STEPS = ['python', 'packages', 'calm', 'rdp_keys', 'user_secrets', 'cloud_state', 'leases', 'network_key', 'ssh_keys', 'credential_secret', 'random_seed', 'journal', 'settings', 'processes', 'dbus_id', 'machine_id', 'disk', 'verify']
  /** Killed as it comes to this step, or comes back to it: each place is looked at once before the first is cleaned. */
  const killedAt = (step: string) => (text: string) => {
    const changed = text.replace(' step=name\n', ` step=name\n if name == '${step}':\n  global times\n  times += 1\n  if times == ${step in SECRETS ? 2 : 1}:\n   signal.raise_signal(signal.SIGKILL)\ntimes = 0\n`)
    expect(changed).not.toBe(text)
    return changed
  }

  it('knows every step', () => {
    start()
    const noted = runUnit(text => text.replace(' step=name\n', ` step=name\n with open(ROOT + '/steps', 'a') as f: f.write(name + '\\n')\n`))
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
    expect(state()).toEqual({ ok: true, state: 'failed', left: [], detail: 'seal: signal 0x00000001', unlinked: false })
    expect(seal()).toEqual({ status: 0, ok: true, unlinked: false })
    expect(calls()).toContain(`systemctl reset-failed ${UNIT}`)
    expect(files()).toEqual(expected)
    expect(state()).toEqual(SEALED)
  })

  it('in the middle of a folder is no trouble either', () => {
    start()
    runUnit(text => {
      const changed = text.replace('shutil.rmtree(name,dir_fd=folder)', '(os.unlink(name + "/id_ed25519", dir_fd=folder), signal.raise_signal(signal.SIGKILL)) if name == ".ssh" else shutil.rmtree(name, dir_fd=folder)')
      expect(changed).not.toBe(text)
      return changed
    })
    expect(state().state).toBe('failed')
    expect(seal()).toEqual({ status: 0, ok: true, unlinked: false })
    expect(state()).toEqual(SEALED)
  })
})

describe('whether cloud-init will write the network again', () => {
  const [CFG, MORE] = ['/etc/cloud/cloud.cfg', '/etc/cloud/cloud.cfg.d/99-x.cfg']
  /** `again`: what both scripts must find. */
  const CASES: { why: string; again: boolean; drive?: boolean; text?: Record<string, string>; without?: string }[] = [
    { why: 'with a drive', again: true },
    { why: 'without a drive', again: false, drive: false },
    { why: 'without cloud-init', again: false, without: '/usr/bin/cloud-init' },
    { why: 'turned off', again: false, text: { '/etc/cloud/cloud-init.disabled': '' } },
    { why: 'told not to', again: false, text: { [MORE]: 'network: {config: disabled}\n' } },
    { why: 'told not to, in JSON', again: false, text: { [MORE]: '# x\n{"users": [], "network": {"config": "disabled"}}\n' } },
    { why: 'told not to, further from the margin', again: false, text: { [MORE]: '\n# x\n  users: []\n  network: {config: disabled}\n' } },
    { why: 'with a network of its own', again: false, text: { [CFG]: 'users: []\nnetwork:\n  version: 2\n' } },
    { why: 'with a network quoted', again: false, text: { [CFG]: "'network':\n  version: 2\n" } },
    { why: 'with the settings it comes with', again: true, text: { [CFG]: '# network: x\nsystem_info:\n  distro: debian\n  network:\n    renderers: [netplan, eni]\n', [MORE]: '# nothing\n' } },
    { why: 'told not to in a file that is not read', again: true, text: { '/etc/cloud/cloud.cfg.d/99-x.cfg.old': 'network: {config: disabled}\n' } },
  ]

  it.each(CASES)('is the same for the look at the source and for the cleaning: $why', ({ again, drive = true, text = {}, without }) => {
    put('/etc/cloud/cloud.cfg', 'users: []\n')
    for (const [path, said] of Object.entries(text)) put(path, said)
    if (without) rmSync(at(without))
    // A network that is only right for this computer, but when it is written again.
    put('/etc/netplan/50-cloud-init.yaml', 'network:\n  version: 2\n  ethernets:\n    eth0:\n      addresses: [10.0.0.5/24]\n')
    for (const path of ['/etc/NetworkManager/system-connections/office.nmconnection', '/etc/systemd/network/10-lan.network', '/etc/network/interfaces']) put(path, '')
    put('/etc/os-release', 'ID=debian\nVERSION_ID="13"\n')
    put('/usr/lib/systemd/user/gnome-remote-desktop-headless.service')
    for (const name of ['gnome-shell', 'gnome-session', 'dconf', 'openssl']) command(name)
    command('grdctl', 'echo "  --headless"')
    const look = python(['-c', inRoot(LINUX_SOURCE_SCRIPT)], { cloudDrive: drive }).answer()
    expect(look.missing).toEqual([])
    expect(look.refusal).toBe(again ? null : 'build_fixed_network')
    expect(seal(drive)).toMatchObject({ ok: true })
    const clean = calls().find(c => c.startsWith('cloud-init'))
    expect(clean?.trim()).toBe(without ? undefined : again ? 'cloud-init clean --configs network' : 'cloud-init clean')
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
