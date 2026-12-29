// What makes a Linux copy ready to be a template: takes out of it what its
// clones must not share, and proves it. Same rules as linuxScripts.ts, whose
// first lines these scripts have too.
//
// The cleaning stops the sessions and the network, and outlives the answer of
// the agent: it runs in a unit of its own, which a restart of the computer
// forgets. So nothing that was sealed before a restart is taken for sealed.
import { CLOUD_NETWORK, command, packed, shortScript } from "./linuxScripts"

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
  // The copies of passwd and shadow have the passwords from before the last change. Older releases of Debian kept some in /var/backups.
  user_secrets: ["/etc/passwd-", "/etc/shadow-", "/etc/group-", "/etc/gshadow-", "/var/backups/*shadow*", "/var/backups/*passwd*.bak*", "/var/mail/*"],
  cloud_state: ["/var/lib/cloud/*"],
  leases: ["/var/lib/NetworkManager/*.lease*", "/var/lib/dhcp/*.lease*", "/var/lib/dhcpcd/*.lease*", "/var/lib/systemd/network/*", "/etc/udev/rules.d/70-persistent-net.rules"],
  // What NetworkManager and dhcpcd make their identity on the network from.
  network_key: ["/var/lib/NetworkManager/secret_key", "/var/lib/dhcpcd/duid", "/var/lib/dhcpcd/secret"],
  ssh_keys: ["/etc/ssh/ssh_host_*"],
  credential_secret: ["/var/lib/systemd/credential.secret"],
  random_seed: ["/var/lib/systemd/random-seed", "/efi/loader/random-seed", "/boot/loader/random-seed", "/boot/efi/loader/random-seed"],
  // The folders of the journal are named after the old machine id. /tmp and /var/tmp only when they are on the disk.
  journal: ["/var/log/journal/*", "/var/crash/*", "/var/lib/systemd/coredump/*", "/tmp/*", "/var/tmp/*", "/var/lib/wtmpdb/wtmp.db", "/var/lib/lastlog/lastlog2.db"],
}

/**
 * Every word for what is left. The two identities are not erased but written,
 * and `processes` are those of the users, which could write in their home again:
 * `left` looks at these three by itself.
 */
export const LINUX_SEAL_WORDS = [...Object.keys(PLACES), "processes", "dbus_id", "machine_id"]

/** In the home of an account. Of GnuPG, the private keys alone; the rest of a home is the administrator's to choose. The bin is last: it may be large. */
const HOME_SECRETS = [
  ".ssh", ".netrc", ".git-credentials", ".config/git/credentials", ".config/gh", ".aws", ".kube", ".docker/config.json",
  ".gnupg/private-keys-v1.d", ".gnupg/openpgp-revocs.d", ".gnupg/secring.gpg",
  ".local/share/keyrings", ".local/share/gnome-remote-desktop",
  // Of bash, zsh, python, node, psql, mysql, mariadb, sqlite.
  ".*_history", ".histfile", ".local/share/fish/fish_history", ".lesshst", ".local/state/lesshst",
  ".local/share/recently-used.xbel", ".local/share/Trash",
]

/** Folders of the system that accounts have as home without living there, and those that no clone has. */
const NOT_HOMES = ["/", "/bin", "/sbin", "/usr", "/usr/bin", "/usr/sbin", "/usr/games", "/etc", "/var", "/var/lib", "/home"]
const NOT_CLONED = ["/dev", "/proc", "/run", "/sys", "/tmp"]

/** Of the disks of this computer. Any other may be a folder that others use, at this moment: a share of the host, a server. */
const FILE_SYSTEMS = ["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs"]

/** Erased, but no proof against a seal: a shutdown that was asked for writes its own hour there, and nothing else. */
const WRITTEN_BY_SHUTDOWN = ["/var/log/wtmp", "/var/log/boot.log", "/var/lib/wtmpdb/wtmp.db"]

/**
 * What writes again what is erased, or works for a user. Stopped, never
 * disabled: the clones start with them. Not in the list, on purpose: the agent,
 * D-Bus and logind, which the shutdown needs.
 *
 * A name without a suffix is that of a service.
 */
const BUSY_UNITS = [
  "*.timer", "cron", "anacron", "atd",
  "apt-daily*.service", "unattended-upgrades", "packagekit",
  "*getty@*.service", "ssh*.socket", "ssh*.service",
  "display-manager", "proxcenter-vdi-session", "gnome-remote-desktop",
  // What starts a container again: docker.service has its socket, the containers of podman are units of their own.
  "docker.s*", "containerd", "podman*", "libpod*",
  "cups*", "exim4", "postfix*.service",
  "syslog.socket", "rsyslog", "auditd",
  "NetworkManager", "systemd-networkd*", "networking", "ifup@*.service", "dhcpcd*.service",
]

/** Names without a space, as Python has them in the fewest letters. */
const list = (names: string[]) => `'${names.join(" ")}'.split()`

/**
 * What the cleaning and the look share. `found` gives what is there of one word:
 * a name, and the open folder it is in when that folder is in a home.
 *
 * Every place is asked which file system it is on, by the table of mounts, before
 * anything in it is touched: `on_disk` refuses what is not in `FILE_SYSTEMS`, and
 * a server that does not answer is never waited for. /tmp and /var/tmp may be in
 * memory, and are then left alone. Not the logs, nor any other place: old ones may
 * be on the disk below, and some tools write the memory back there at the shutdown,
 * after the last look. That table also tells what is mounted within what is erased,
 * which would go with it. How a mount is made from a part of a file system says
 * nothing: so are the subvolumes of btrfs.
 *
 * A user makes what they want of their home: root goes into it one folder at a
 * time, by `reach`, which never follows a link, and erases from the folder it
 * holds open. What a link leads to cannot be erased, nor proven to be: it is
 * refused. One to /dev/null is how people keep no history. On the way to the home
 * of a system account, the links are those of the system.
 *
 * `workers` are the processes of the accounts whose home is cleaned, wherever
 * they run: a job of cron outlives it, and a service may run as anybody.
 *
 * `progress` is what systemd says of the unit, and of this start of the
 * computer alone: `inactive`, that it knows of none. Only a unit that we made,
 * with its answer, has ended.
 */
const LEFT = String.raw`import errno, glob, itertools, stat
from fnmatch import fnmatchcase as fits
SEAL = 'proxcenter-vdi-seal.service'
RESULT = ROOT + '/run/proxcenter-vdi/seal.json'
ID = '/etc/machine-id'
MACHINE_ID = ROOT + ID
DBUS_ID = ROOT + '/var/lib/dbus/machine-id'
PLACES = ${JSON.stringify(PLACES)}
HOME_SECRETS = ${list(HOME_SECRETS)}
NOT_HOMES = ${list(NOT_HOMES)}
NOT_CLONED = ${list(NOT_CLONED)}
FILE_SYSTEMS = ${list(FILE_SYSTEMS)}
WRITTEN_BY_SHUTDOWN = [ROOT + p for p in ${list(WRITTEN_BY_SHUTDOWN)}]

def answer():
    try:
        return json.loads(read(RESULT) or '{}')
    except ValueError:
        return {}

def ctl(*words, **how):
    return sh('systemctl', *words, **how)

# (state, why it failed)
def progress():
    unit = dict(l.split('=', 1) for l in lines(ctl('show', SEAL, '-p', 'ActiveState,SubState,Result,Transient')))
    state, why = unit['ActiveState'], unit['Result']
    if state in ('inactive', 'failed'):
        return state, why
    if (state, unit['SubState']) != ('active', 'exited'):
        return 'running', why
    return 'ended' if (why, unit['Transient'], answer().get('ok')) == ('success', 'yes', True) else 'failed', 'no_answer'

# (where, file system), the last one told of a place being the one believed. Only a space ends a field.
def mounts():
    table = {}
    for l in lines(read(ROOT + '/proc/self/mountinfo')):
        f = l.split(' ')
        table[re.sub(r'\\(\d{3})', lambda m: chr(int(m.group(1), 8)), f[4])] = f[f.index('-', 6) + 1]
    return table

def within(path, top):
    return path == top or path.startswith(top.rstrip('/') + '/')

def under(top):
    return [p for p in mounts() if within(p, top)]

def refuse(when, word='other_file_system'):
    if when:
        raise Fail(word)

# Its file system. All those above are asked too: one that was moved keeps its rank in the table, which
# then does not tell which of them covers the others.
def on_disk(path, *also):
    above = {p: kind for p, kind in mounts().items() if within(path, p)}
    refuse(set(above.values()) - {*FILE_SYSTEMS, *also})
    return above[max(above, key=len)]

# The same place without a link on the way, which the system may have.
def real(path, *also):
    on_disk(path, *also)
    path = os.path.realpath(ROOT + path)[len(ROOT):]
    on_disk(path, *also)
    return path

# Where it leads. None in memory, which only the caller can allow, nor when it is no folder.
def disk(path, *also):
    path = real(path, *also)
    return [path] if on_disk(path, *also) != 'tmpfs' and os.path.isdir(ROOT + path) else []

def kind_of(name, folder=None):
    return os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode

# The folder, open, or None when it is not there.
def reach(path):
    fd = os.open(ROOT + '/', os.O_RDONLY | os.O_DIRECTORY)
    for name in filter(None, path.split('/')):
        inner = None
        try:
            kind = kind_of(name, fd)
            refuse(stat.S_ISLNK(kind), 'link')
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

# (home, uid) of every account, and (home, 0) of the folders whose account may be deleted.
def homes():
    known = set()
    for line in lines(read(ROOT + '/etc/passwd')):
        f = line.split(':')
        if len(f) == 7 and f[2].isdecimal():
            known.add((os.path.normpath('/' + f[5].lstrip('/')), int(f[2])))
    top = ROOT + real('/home')
    if os.path.isdir(top):
        known |= {('/home/' + n, 0) for n in os.listdir(top) if stat.S_ISDIR(kind_of(top + '/' + n))}
    lives = lambda home: home not in NOT_HOMES and not any(within(home, t) for t in NOT_CLONED)
    for home, uid in known:
        if lives(home):
            on_disk(home)
            if 0 < uid < 1000:
                home = os.path.realpath(ROOT + home)[len(ROOT):]
        if lives(home):
            on_disk(home)
            fd = reach(home)
            if fd is not None:
                os.close(fd)
                # What is mounted in the home of a service may be its data. All that is in the home of a person is theirs.
                refuse((uid > 999 or within(home, '/home')) and under(home + '/'))
                yield home, uid

def home_secrets():
    for secret, home in itertools.product(HOME_SECRETS, dict(homes())):
        folder, name = os.path.split(home + '/' + secret)
        refuse(any(within(folder, p) for p in under(home + '/')))
        fd = reach(folder)
        if fd is None:
            continue
        try:
            for e in list(os.scandir(fd)):
                if fits(e.name, name):
                    refuse(under(folder + '/' + e.name))
                    if e.is_symlink():
                        refuse(os.readlink(e.name, dir_fd=fd) != '/dev/null', 'link')
                    else:
                        yield e.name, fd
        finally:
            os.close(fd)

# (pid, unit). Never those of root, among which are the agent and this script.
def workers():
    uids = {uid for _, uid in homes()} - {0}
    for pid in filter(str.isdecimal, os.listdir(ROOT + '/proc')):
        try:
            status, group = (read(ROOT + '/proc/' + pid + kind) or '' for kind in ('/status', '/cgroup'))
        except OSError:
            # It has just ended.
            continue
        ids = re.search(r'^State:\s*[^ZX\s](?:.*\n)*?Uid:(.*)', status, re.M)
        unit = (re.findall(r'/([^/\n]+\.service)\b', group) or [''])[0]
        if ids and uids & set(map(int, ids[1].split())) and not re.match('dbus|qemu-|systemd-|proxcenter-vdi-seal', unit):
            yield int(pid), unit

ROTATED = re.compile(r'\.\d+$|\.(gz|xz|bz2|zst|lz4|old)$|-\d{8}$')

# A link is never followed: where it leads out of the logs, they would be left without a word.
def logs():
    def below(folder):
        for e in list(os.scandir(ROOT + folder)):
            if e.is_symlink():
                to = os.path.normpath(os.path.join(folder, os.readlink(e.path)))
                refuse(to != '/dev/null' and not any(within(to, t) for t in (top, '/var/log', '/usr')), 'link')
            elif e.is_dir():
                yield from below(folder + '/' + e.name)
            elif e.is_file() and e.stat().st_size:
                yield e.path, None, not ROTATED.search(e.name)
    for top in disk('/var/log'):
        for p in under(top):
            on_disk(p)
        yield from below(top)

def found(word):
    # Of the services that run now: systemd takes them away when they stop.
    private = 'systemd-private-' + boot_id().replace('-', '')
    for pattern in PLACES[word]:
        folder, name = os.path.split(pattern)
        # A computer starts from FAT.
        for folder in disk(folder, 'vfat' if name == 'random-seed' else 'tmpfs' if folder in ('/tmp', '/var/tmp') else ''):
            for n in os.listdir(ROOT + folder):
                path = folder + '/' + n
                if fits(n, name) and not n.startswith(private) and path != '/var/lib/cloud/seed':
                    refuse(under(path))
                    yield ROOT + path, None
    if word == 'user_secrets':
        yield from home_secrets()
    if word == 'journal':
        yield from logs()

# The words of what the clones would share.
def left():
    words = [w for w in PLACES if any(path not in WRITTEN_BY_SHUTDOWN for path, *_ in found(w))]
    if any(workers()):
        words.append('processes')
    if os.path.lexists(DBUS_ID) and not (os.path.islink(DBUS_ID) and os.readlink(DBUS_ID) == ID):
        words.append('dbus_id')
    # Without the file, the next start would be the first one of a new system.
    if read(MACHINE_ID) != '' or os.path.islink(MACHINE_ID) or ID in mounts():
        words.append('machine_id')
    return words
`

/**
 * What was in a file can still be read on the disk once it is unlinked, and is
 * in every clone: a disk gives its freed blocks back by large pieces only, if at
 * all. So a file is written over first, where it has something: not in the holes
 * of a sparse one, which would fill the disk. One with another name is not: that
 * may be a document.
 *
 * The bound is `MOST_SECONDS` for each word of `PLACES`, whatever the size of the
 * files: beyond, they are only unlinked. This does not cover blocks that were
 * freed before, as by a journal that was rotated or an editor that replaced a
 * file; nor file systems that write elsewhere what is written over: btrfs, and
 * the shared blocks of xfs. As trimming, it lessens what is left on the disk. It
 * proves nothing, and `left` does not speak of it: `unlinked`, in the answer,
 * says that the bound or an error of the disk left some of it as it was.
 *
 * A log is emptied in place: a service that is not root may have been given it,
 * and could not make another in the clones.
 */
const ERASE = String.raw`MOST_SECONDS = 120
unlinked = False

def unreadable(e):
    raise e

# True when the file is still there, and empty.
def overwrite(name, folder, keep=False):
    global unlinked
    try:
        fd = os.open(name, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except OSError:
        # Gone, a link, or a program that runs.
        return False
    with open(fd, 'wb', 0) as f:
        s = os.fstat(fd)
        if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1:
            return False
        done = 0
        try:
            while done < s.st_size:
                refuse(time.monotonic() >= over_at, 'late')
                start = f.seek(done, os.SEEK_DATA)
                end = min(f.seek(start, os.SEEK_HOLE), s.st_size, start + len(ZEROS))
                done = start + os.pwrite(fd, ZEROS[:end - start], start)
                os.fdatasync(fd)
        except Exception as e:
            # ENXIO: nothing but a hole up to its end.
            unlinked |= getattr(e, 'errno', 0) != errno.ENXIO
        if keep:
            f.truncate(0)
        return keep

def clean(word):
    global over_at
    at(word)
    over_at = time.monotonic() + MOST_SECONDS
    for name, folder, *keep in found(word):
        try:
            if stat.S_ISDIR(kind_of(name, folder)):
                for _, _, names, fd in os.fwalk(name, onerror=unreadable, dir_fd=folder):
                    for n in names:
                        overwrite(n, fd)
                shutil.rmtree(name, dir_fd=folder)
            elif not overwrite(name, folder, *keep):
                os.unlink(name, dir_fd=folder)
        except FileNotFoundError:
            pass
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
 * The packages are locked before anything else is stopped, and stay so: an
 * installation that is cut would leave a broken system in every clone. What the
 * timers of apt had to do at the start of the copy is waited for.
 *
 * Nothing is erased before every place was looked at once: a mount that is
 * refused, or a link, ends the cleaning before it begins.
 *
 * The machine id goes last, since much of what runs asks for it, and the one of
 * D-Bus before it: systemd takes that one when its own is empty. Empty, and
 * never `uninitialized`, or systemd would give every service the setting it
 * came with, those that the administrator disabled too.
 */
export const START_LINUX_SEAL_SCRIPT = packed(shortScript(String.raw`${LEFT}
${CLOUD_NETWORK}
${ERASE}
BUSY = ${list(BUSY_UNITS)}
SEAL_FILE = ROOT + '/run/proxcenter-vdi/seal.py'
ZEROS = bytes(8 << 20)
# Seconds.
FOR_PACKAGES, FOR_UNITS, FOR_WORKERS = 240, 180, 60

def ended(units, seconds):
    ctl('--no-block', 'stop', *units, ok=None)
    end = time.monotonic() + seconds
    while set(ctl('show', '-p', 'ActiveState', '--value', *units).split()) - {'inactive', 'failed'}:
        if time.monotonic() > end:
            return False
        time.sleep(.3)
    return True

def halt(*units):
    refuse(not ended(units, FOR_UNITS), 'still_running')

# A service starts again what is killed: it is stopped first.
def halt_workers():
    end = time.monotonic() + FOR_WORKERS
    while seen := list(workers()):
        refuse(time.monotonic() > end, 'still_running')
        units = {unit for _, unit in seen} - {''}
        if units:
            ended(units, 20)
        for pid, _ in workers():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(.3)

# Held for as long as the caller keeps what this returns.
def packages():
    at('packages')
    ctl('--no-block', 'stop', '*.timer', 'apt-daily', 'unattended-upgrades', ok=None)
    held, end = [], time.monotonic() + FOR_PACKAGES
    for name in 'lib/dpkg/lock-frontend lib/dpkg/lock lib/apt/lists/lock cache/apt/archives/lock'.split():
        path = ROOT + '/var/' + name
        while os.path.exists(path):
            f = open(path, 'r+')
            try:
                fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                held.append(f)
                break
            except (BlockingIOError, PermissionError):
                refuse(time.monotonic() > end, 'packages_busy')
                time.sleep(.3)
    return held

def if_there(name, *words):
    if shutil.which(name, path=ENV['PATH']):
        sh(name, *words)

def seal(cloud_drive):
    at('python')
    refuse(not shutil.rmtree.avoids_symlink_attacks, 'unsafe')
    held = packages()
    at('calm')
    # Its unit refuses to be stopped, not to be told to end.
    ctl('kill', 'auditd', ok=None)
    halt(*BUSY)
    # Once nothing opens a session any more. A shell writes its history when it ends.
    halt('user.slice')
    for word in PLACES:
        at(word)
        list(found(word))
    at('settings')
    # Written and not erased: it must reach the disk.
    for folder in ('/etc', '/etc/cloud', '/var/lib/dbus'):
        real(folder)
    for p in under('/etc'):
        on_disk(p, 'tmpfs')
    at('processes')
    halt_workers()
    clean('rdp_keys')
    clean('user_secrets')
    # Before cloud-init does, which only unlinks: what it was told has passwords. So have its logs, which are erased with the others.
    clean('cloud_state')
    if_there('cloud-init', 'clean', *(['--configs', 'network'] if network_again(cloud_drive) else []))
    clean('cloud_state')
    if not cloud_drive and os.path.isdir(ROOT + '/etc/cloud'):
        # Without its drive, it would make an account and a network of its own in every clone.
        write(ROOT + '/etc/cloud/cloud-init.disabled', '')
    for word in ('leases', 'network_key', 'ssh_keys', 'credential_secret'):
        clean(word)
    at('random_seed')
    # It writes a new one when it stops. Masked until the next start: any other unit may ask for it again.
    # So are the keys of the console that restart the computer: nobody would see it, once it is sealed.
    halt('systemd-random-seed.service')
    ctl('mask', '--runtime', 'systemd-random-seed.service', 'ctrl-alt-del.target')
    clean('random_seed')
    at('journal')
    # From here on, in memory only.
    if_there('journalctl', '--relinquish-var')
    clean('journal')
    at('dbus_id')
    if os.path.isdir(os.path.dirname(DBUS_ID)):
        draft = DBUS_ID + '.pxc'
        remove(draft)
        os.symlink(ID, draft)
        os.replace(draft, DBUS_ID)
    at('machine_id')
    if ID in mounts():
        # Of a system that could not write its own yet: the file on the disk is under it.
        sh('umount', MACHINE_ID)
    write(MACHINE_ID, '', 0o444)
    at('disk')
    os.sync()
    try:
        sh('fstrim', '-a')
    except Exception:
        # Not every disk can be trimmed, nor in the time of a command.
        pass
    at('verify')
    refuse(left(), 'left')

def start():
    held = lock()
    at('input')
    cloud_drive = json.load(sys.stdin)['cloudDrive']
    refuse(not isinstance(cloud_drive, bool), 'invalid')
    at('unit')
    if progress()[0] in ('running', 'ended'):
        return
    for forget in ('stop', 'reset-failed'):
        ctl(forget, SEAL, ok=None)
    write(SEAL_FILE, sys.orig_argv[-1], 0o600)
    at('launch')
    settings = ('RemainAfterExit=yes Restart=no RuntimeMaxSec=1500 StandardInput=null StandardError=null StandardOutput=truncate:' + RESULT).split()
    case = 'cloud-drive' if cloud_drive else 'no-cloud-drive'
    sh('systemd-run', '--quiet', '--unit=' + SEAL, '--slice=system.slice', '--service-type=exec', *('--property=' + s for s in settings), '--', '/usr/bin/python3', '-I', SEAL_FILE, case)

def body():
    if len(sys.argv) == 1:
        return start()
    done = []
    main(lambda: done.append(seal(sys.argv[1] == 'cloud-drive')) or {'unlinked': unlinked})
    sys.exit(not done)
`))

/**
 * How the cleaning stands. `sealed`: it ended well since the computer started,
 * and a look at this very moment finds nothing left. `failed` has the step that
 * failed, or the words of what is left. It writes nothing, and takes no lock,
 * which is a file.
 */
export const LINUX_SEAL_STATE_SCRIPT = packed(shortScript(String.raw`${LEFT}
def body():
    at('unit')
    state, result = progress()
    words, detail = [], ''
    if state == 'failed':
        detail = 'seal: %s 0x00000001' % result.replace('-', '_')
        if result == 'exit-code':
            detail = str(answer().get('detail', detail))
    if state == 'ended' or detail.startswith('verify: '):
        at('look')
        words = left()
        state = 'failed' if words or detail else 'sealed'
    return {'state': state, 'left': words, 'detail': detail, 'unlinked': answer().get('unlinked') is True}
`))

export const START_LINUX_SEAL_COMMAND = command(START_LINUX_SEAL_SCRIPT)
export const LINUX_SEAL_STATE_COMMAND = command(LINUX_SEAL_STATE_SCRIPT)
