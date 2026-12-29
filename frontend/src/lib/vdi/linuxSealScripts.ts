// What makes a Linux copy ready to be a template: takes out of it what its
// clones must not share, and proves it. Same rules as linuxScripts.ts, whose
// first lines these scripts have too.
//
// The cleaning stops the sessions and the network, and outlives the answer of
// the agent: it runs in a unit of its own, which a restart of the computer
// forgets. So nothing that was sealed before a restart is taken for sealed.
import { command, script } from "./linuxScripts"

/**
 * What must not be left, by the word that names it, in the order it is erased:
 * the cleaning erases what this finds, and the proof is that it finds nothing
 * more. A star stands for any name, hidden ones too. `user_secrets` also has
 * `HOME_SECRETS`, and `journal` every file under /var/log.
 *
 * The profiles of connections, the seed that an administrator left for
 * cloud-init and the scheduled tasks are settings: they stay.
 */
const PLACES = {
  // The key of the RDP server is there, and the account of a desktop.
  rdp_keys: ["/etc/proxcenter-vdi"],
  // The copies of passwd and shadow have the passwords from before the last change.
  user_secrets: ["/etc/passwd-", "/etc/shadow-", "/etc/group-", "/etc/gshadow-", "/var/mail/*", "/var/spool/mail/*"],
  cloud_state: ["/var/lib/cloud/*"],
  leases: ["/var/lib/NetworkManager/*.lease*", "/var/lib/dhcp/*.lease*", "/var/lib/dhclient/*.lease*", "/var/lib/dhcpcd/*.lease*", "/var/lib/systemd/network/*", "/etc/udev/rules.d/70-persistent-net.rules"],
  // What NetworkManager and dhcpcd, which Debian 13 has for ifupdown, make their identity on the network from.
  network_key: ["/var/lib/NetworkManager/secret_key", "/var/lib/dhcpcd/duid", "/var/lib/dhcpcd/secret"],
  ssh_keys: ["/etc/ssh/ssh_host_*"],
  credential_secret: ["/var/lib/systemd/credential.secret"],
  random_seed: ["/var/lib/systemd/random-seed", "/efi/loader/random-seed", "/boot/loader/random-seed", "/boot/efi/loader/random-seed"],
  // The folders of the journal are named after the old machine id.
  journal: ["/var/log/journal/*", "/var/crash/*", "/var/lib/systemd/coredump/*", "/var/tmp/*", "/var/lib/wtmpdb/wtmp.db", "/var/lib/lastlog/lastlog2.db"],
}

/** Every word for what is left. The two identities are not erased but written: `left` looks at them by itself. */
export const LINUX_SEAL_WORDS = [...Object.keys(PLACES), "dbus_id", "machine_id"]

/** In the home of an account. Of GnuPG, the private keys alone; the rest of a home is the administrator's to choose. */
const HOME_SECRETS = [
  ".ssh", ".bash_history", ".zsh_history", ".histfile", ".python_history",
  ".local/share/keyrings", ".local/share/gnome-remote-desktop", ".local/share/Trash", ".local/share/recently-used.xbel",
  ".netrc", ".git-credentials", ".config/git/credentials", ".config/gh", ".aws", ".kube", ".docker/config.json",
  ".gnupg/private-keys-v1.d", ".gnupg/openpgp-revocs.d", ".gnupg/secring.gpg",
]

/** Erased, but no proof against a seal: a shutdown that was asked for writes its own hour there, and nothing else. */
const WRITTEN_BY_SHUTDOWN = ["/var/log/wtmp", "/var/log/boot.log", "/var/lib/wtmpdb/wtmp.db"]

/**
 * What writes again what is erased, or works for a user. Stopped, never
 * disabled: the clones start with them. Not in the list, on purpose: the agent,
 * D-Bus and logind, which the shutdown needs.
 */
const BUSY_UNITS = [
  "*.timer", "cron.service", "anacron.service", "atd.service",
  "apt-daily.service", "apt-daily-upgrade.service", "unattended-upgrades.service", "packagekit.service",
  "display-manager.service", "proxcenter-vdi-session.service", "gnome-remote-desktop.service",
  "cups.path", "cups.socket", "cups.service", "cups-browsed.service", "exim4.service", "postfix*.service",
  "syslog.socket", "rsyslog.service", "auditd.service",
  "NetworkManager.service", "systemd-networkd*.socket", "systemd-networkd.service", "networking.service", "ifup@*.service", "dhcpcd*.service",
]

/**
 * What the cleaning and the look share. `found` gives what is there of one word:
 * a name, and the open folder it is in when that folder is in a home.
 *
 * A user makes what they want of their home: root goes into it one folder at a
 * time, by `reach`, which never follows a link, and erases from the folder it
 * holds open. What a link leads to cannot be erased, nor proven to be: it is
 * refused. One to /dev/null is how people keep no history. Refused too, a home
 * on another file system than the system: it may be a server that others use.
 *
 * `progress` is what systemd says of the unit, and of this start of the
 * computer alone.
 */
const LEFT = String.raw`import fnmatch, stat
SEAL = 'proxcenter-vdi-seal.service'
RESULT = ROOT + '/run/proxcenter-vdi/seal.json'
MACHINE_ID = ROOT + '/etc/machine-id'
DBUS_ID = ROOT + '/var/lib/dbus/machine-id'
PLACES = ${JSON.stringify(PLACES)}
HOME_SECRETS = ${JSON.stringify(HOME_SECRETS)}
WRITTEN_BY_SHUTDOWN = [ROOT + p for p in ${JSON.stringify(WRITTEN_BY_SHUTDOWN)}]

def progress():
    unit = dict(l.split('=', 1) for l in lines(sh('systemctl', 'show', SEAL, '-p', 'ActiveState,SubState,Result')))
    state, result = unit['ActiveState'], unit['Result']
    if state in ('inactive', 'failed'):
        return {'inactive': 'not_started'}.get(state, state), result
    ended = (state, unit['SubState'], result) == ('active', 'exited', 'success')
    return 'ended' if ended else 'running', result

def mounts():
    points = [l.split()[4] for l in lines(read(ROOT + '/proc/self/mountinfo'))]
    return [re.sub(r'\\(\d{3})', lambda m: chr(int(m.group(1), 8)), p) for p in points]

# The folder, open, or None when it is not there.
def reach(path):
    fd = os.open(ROOT + '/', os.O_RDONLY | os.O_DIRECTORY)
    for name in path.split('/'):
        if not name:
            continue
        inner = None
        try:
            kind = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode
            if stat.S_ISLNK(kind):
                raise Fail('link')
            if stat.S_ISDIR(kind):
                inner = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        except FileNotFoundError:
            pass
        finally:
            os.close(fd)
        if inner is None:
            return None
        fd = inner
    return fd

def homes():
    known = set()
    for line in lines(read(ROOT + '/etc/passwd')):
        f = line.split(':')
        if len(f) == 7 and f[2].isdigit() and (int(f[2]) == 0 or 1000 <= int(f[2]) < 65534 or f[0] == 'gnome-remote-desktop'):
            known.add(os.path.normpath('/' + f[5].lstrip('/')))
    # That of an account without a home.
    known.discard('/')
    points = [m for m in mounts() if m != '/']
    for home in sorted(known):
        fd = reach(home)
        if fd is None:
            continue
        os.close(fd)
        if any((home + '/').startswith(m + '/') or m.startswith(home + '/') for m in points):
            raise Fail('other_file_system')
        yield home

def home_secrets():
    for home in homes():
        for secret in HOME_SECRETS:
            folder, name = os.path.split(home + '/' + secret)
            fd = reach(folder)
            if fd is None:
                continue
            try:
                if stat.S_ISLNK(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                    if os.readlink(name, dir_fd=fd) == '/dev/null':
                        continue
                    raise Fail('link')
                yield name, fd
            except FileNotFoundError:
                pass
            finally:
                os.close(fd)

def unreadable(e):
    raise e

def logs():
    top = ROOT + '/var/log'
    for folder, _, names in os.walk(top, onerror=unreadable) if os.path.isdir(top) else ():
        for name in names:
            path = folder + '/' + name
            found = os.lstat(path)
            if stat.S_ISREG(found.st_mode) and found.st_size:
                yield path, None

def found(word):
    # Of the services that run now: systemd takes them away when they stop.
    private = 'systemd-private-' + boot_id().replace('-', '')
    for pattern in PLACES[word]:
        folder, name = os.path.split(ROOT + pattern)
        try:
            names = os.listdir(folder)
        except (FileNotFoundError, NotADirectoryError):
            continue
        for n in sorted(names):
            path = folder + '/' + n
            if fnmatch.fnmatchcase(n, name) and not n.startswith(private) and path != ROOT + '/var/lib/cloud/seed':
                yield path, None
    if word == 'user_secrets':
        yield from home_secrets()
    if word == 'journal':
        yield from logs()

# The words of what the clones would share.
def left():
    words = [w for w in PLACES if any(path not in WRITTEN_BY_SHUTDOWN for path, _ in found(w))]
    if os.path.lexists(DBUS_ID) and not (os.path.islink(DBUS_ID) and os.readlink(DBUS_ID) == '/etc/machine-id'):
        words.append('dbus_id')
    try:
        s = os.lstat(MACHINE_ID)
        empty = stat.S_ISREG(s.st_mode) and s.st_size == 0 and '/etc/machine-id' not in mounts()
    except FileNotFoundError:
        # Without the file, the next start would be the first one of a new system.
        empty = False
    return words if empty else words + ['machine_id']
`

/**
 * One text for two runs. The agent runs `start`, which writes this very text
 * down and has systemd run it as the unit, with a word that says which of the
 * two cases it is: `seal`.
 *
 * The unit stays once it has ended well, for `progress` to say so: a second
 * request then has nothing to do. One that failed, or was killed, is run again
 * from the beginning, which finds less to erase. Its answer is in `RESULT`, and
 * its code is not 0 when it failed.
 *
 * The packages are locked before anything is stopped, and stay so: an
 * installation that is cut would leave a broken system in every clone.
 *
 * The machine id goes last, since much of what runs asks for it, and the one of
 * D-Bus before it: systemd takes that one when its own is empty. Empty, and
 * never `uninitialized`, or systemd would give every service the setting it
 * came with, those that the administrator disabled too.
 */
export const START_LINUX_SEAL_SCRIPT = script(String.raw`${LEFT}
BUSY = ${JSON.stringify(BUSY_UNITS)}
SEAL_FILE = ROOT + '/run/proxcenter-vdi/seal.py'
CASES = {'cloud-drive': True, 'no-cloud-drive': False}

def halt(*units):
    sh('systemctl', '--no-block', 'stop', *units, ok=None)
    end = time.monotonic() + 180
    while set(sh('systemctl', 'show', '-p', 'ActiveState', '--value', *units).split()) - {'inactive', 'failed'}:
        if time.monotonic() > end:
            raise Fail('still_running', 1)
        time.sleep(.3)

# Held for as long as the caller keeps what this returns.
def packages():
    at('packages')
    sh('systemctl', '--no-block', 'stop', '*.timer', 'apt-daily.service', 'unattended-upgrades.service', ok=None)
    held, end = [], time.monotonic() + 10
    for name in ('dpkg/lock-frontend', 'dpkg/lock', 'apt/lists/lock', '../cache/apt/archives/lock'):
        path = ROOT + '/var/lib/' + name
        if not os.path.exists(path):
            continue
        held.append(open(path, 'r+'))
        while True:
            try:
                fcntl.lockf(held[-1], fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except (BlockingIOError, PermissionError):
                if time.monotonic() > end:
                    raise Fail('packages_busy', 1)
                time.sleep(.3)
    return held

def clean(word):
    at(word)
    for name, folder in found(word):
        try:
            if stat.S_ISDIR(os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode):
                shutil.rmtree(name, dir_fd=folder)
            else:
                os.unlink(name, dir_fd=folder)
        except FileNotFoundError:
            pass

def installed(name):
    return shutil.which(name, path=ENV['PATH'])

# Whether cloud-init will write the network again: LINUX_SOURCE_SCRIPT asks the same before it leaves those files out.
def network_again():
    if os.path.lexists(ROOT + '/etc/cloud/cloud-init.disabled'):
        return False
    folder = ROOT + '/etc/cloud/cloud.cfg.d'
    parts = sorted(os.listdir(folder)) if os.path.isdir(folder) else []
    given = [read(p) or '' for p in [ROOT + '/etc/cloud/cloud.cfg'] + [folder + '/' + n for n in parts if n.endswith('.cfg')]]
    return not any(re.search(r'''^(\{\s*)?["']?network["']?\s*:''', g, re.M) for g in given)

def seal(cloud_drive):
    at('python')
    if not shutil.rmtree.avoids_symlink_attacks:
        raise Fail('unsafe')
    held = packages()
    at('calm')
    # Its unit refuses to be stopped, not to be told to end.
    sh('systemctl', 'kill', 'auditd.service', ok=None)
    halt(*BUSY)
    # Once nothing opens a session any more. A shell writes its history when it ends.
    halt('user.slice')
    clean('rdp_keys')
    clean('user_secrets')
    at('cloud_state')
    if installed('cloud-init'):
        sh('cloud-init', 'clean', '--logs', *(['--configs', 'network'] if cloud_drive and network_again() else []))
    clean('cloud_state')
    if not cloud_drive and os.path.isdir(ROOT + '/etc/cloud'):
        # Without its drive, it would make an account and a network of its own in every clone.
        write(ROOT + '/etc/cloud/cloud-init.disabled', '')
    for word in ('leases', 'network_key', 'ssh_keys', 'credential_secret'):
        clean(word)
    at('random_seed')
    # It writes a new one when it stops.
    halt('systemd-random-seed.service')
    clean('random_seed')
    at('journal')
    if installed('journalctl'):
        # From here on, in memory only.
        sh('journalctl', '--relinquish-var')
    clean('journal')
    at('dbus_id')
    if os.path.isdir(os.path.dirname(DBUS_ID)):
        remove(DBUS_ID + '.pxc')
        os.symlink('/etc/machine-id', DBUS_ID + '.pxc')
        os.replace(DBUS_ID + '.pxc', DBUS_ID)
    at('machine_id')
    if '/etc/machine-id' in mounts():
        # Of a system that could not write its own yet: the file on the disk is under it.
        sh('umount', MACHINE_ID)
    write(MACHINE_ID, '', 0o444)
    at('disk')
    os.sync()
    try:
        # What was erased can still be read on a disk that is not trimmed. Not every disk can be.
        subprocess.run(['fstrim', '-a'], env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=300)
    except (OSError, subprocess.TimeoutExpired):
        pass
    at('verify')
    words = left()
    if words:
        raise Fail('left', len(words))

def start():
    held = lock()
    at('input')
    cloud_drive = json.load(sys.stdin)['cloudDrive']
    if not isinstance(cloud_drive, bool):
        raise Fail('invalid')
    at('unit')
    if progress()[0] in ('running', 'ended'):
        return
    sh('systemctl', 'reset-failed', SEAL, ok=None)
    write(SEAL_FILE, sys.orig_argv[-1], 0o600)
    at('launch')
    settings = ['RemainAfterExit=yes', 'Restart=no', 'RuntimeMaxSec=1200', 'StandardInput=null', 'StandardOutput=truncate:' + RESULT, 'StandardError=null']
    case = next(c for c in CASES if CASES[c] == cloud_drive)
    sh('systemd-run', '--quiet', '--unit=' + SEAL, '--slice=system.slice', '--service-type=exec', *('--property=' + s for s in settings), '--', '/usr/bin/python3', '-I', SEAL_FILE, case)

def body():
    if len(sys.argv) == 1:
        return start()
    done = []
    main(lambda: done.append(seal(CASES[sys.argv[1]])))
    sys.exit(0 if done else 1)
`)

/**
 * How the cleaning stands. `sealed`: it ended well since the computer started,
 * and a look at this very moment finds nothing left. `failed` has the step that
 * failed, or the words of what is left. It writes nothing, and takes no lock,
 * which is a file.
 */
export const LINUX_SEAL_STATE_SCRIPT = script(String.raw`${LEFT}
def body():
    at('unit')
    state, result = progress()
    words, detail = [], ''
    if state == 'failed':
        detail = 'seal: %s 0x00000001' % result.replace('-', '_')
        if result == 'exit-code':
            try:
                detail = str(json.loads(read(RESULT))['detail'])
            except (KeyError, TypeError, ValueError):
                pass
    if state == 'ended' or detail.startswith('verify: '):
        at('look')
        words = left()
        state = 'failed' if words or detail else 'sealed'
    return {'state': state, 'left': words, 'detail': detail}
`)

export const START_LINUX_SEAL_COMMAND = command(START_LINUX_SEAL_SCRIPT)
export const LINUX_SEAL_STATE_COMMAND = command(LINUX_SEAL_STATE_SCRIPT)
