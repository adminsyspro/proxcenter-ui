// The Python ProxCenter runs in a Linux desktop through the QEMU guest agent,
// as root. Python 3 and its standard library only: the desktop has no internet.
//
// Every script is a constant. The agent writes the whole command line in the log
// of the guest: values reach a script as one JSON document on standard input,
// never in its text. A script prints one line of JSON in ASCII. It believes no
// environment, and finds commands in the folders of the system only.
//
// `ROOT` is empty. The tests run these scripts for real, with that line alone
// changed to a folder of their own.

/**
 * `step` is where the script is: a failure is told by it, a word and a code, never
 * by a message, which may have a value in it. `sh` runs a command by its name and
 * returns what it printed, `most` bytes of it, for 30 s: past that it ends the
 * command, with a TimeoutExpired. `write` leaves the old file or the whole new one.
 */
const PRELUDE = String.raw`import fcntl, json, os, re, select, shutil, signal, subprocess, sys, time
ROOT = ''
DIR = ROOT + '/etc/proxcenter-vdi'
MARK = DIR + '/configured.json'
UNIT = 'proxcenter-vdi-session.service'
ENV = {'PATH': ':'.join(ROOT + d for d in ('/usr/sbin', '/usr/bin', '/sbin', '/bin')), 'LC_ALL': 'C', 'HOME': '/root'}
os.umask(0o022)
step = 'start'

class Fail(Exception):
    def __init__(self, word, code=0):
        super().__init__('%s 0x%08x' % (word, code & 0xffffffff))

def at(name):
    global step
    step = name

# What comes from there until it is closed, in pieces.
def heard(fd, seconds, most):
    size, end = 0, time.monotonic() + seconds
    while select.select([fd], [], [], max(0, end - time.monotonic()))[0]:
        try:
            some = os.read(fd, 65536)
        except OSError:
            # A terminal that nobody has any more.
            return
        if not some:
            return
        size += len(some)
        if size > most:
            raise Fail('too_long', 1)
        yield some
    raise subprocess.TimeoutExpired('', seconds)

def finish(p):
    os.killpg(p.pid, signal.SIGKILL)
    p.wait()

def sh(*command, env=ENV, ok=(0,), most=1 << 20):
    p = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, start_new_session=True)
    try:
        said = b''.join(heard(p.stdout.fileno(), 30, most))
        code = p.wait(30)
    except BaseException:
        finish(p)
        raise
    finally:
        p.stdout.close()
    if ok is not None and code not in ok:
        raise Fail('exit', code)
    return said.decode('utf-8', 'replace').strip()

def read(path):
    try:
        with open(path, encoding='utf-8', errors='surrogateescape', newline='') as f:
            return f.read()
    except FileNotFoundError:
        return None

# Lines end where the system says, not at each character that Python takes for an end.
def lines(text):
    return text.removesuffix('\n').split('\n')

def remove(path):
    if os.path.lexists(path):
        os.unlink(path)

def write(path, text, mode=0o644, owner=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    draft = path + '.pxc'
    remove(draft)
    fd = os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with open(fd, 'w', encoding='utf-8', errors='surrogateescape', newline='') as f:
        f.write(text)
        f.flush()
        if owner:
            os.fchown(fd, owner.pw_uid, owner.pw_gid)
        os.fchmod(fd, mode)
        os.fsync(fd)
    os.replace(draft, path)

# One script at a time, for as long as the caller keeps what this returns.
def lock():
    at('lock')
    os.makedirs(ROOT + '/run/proxcenter-vdi', mode=0o700, exist_ok=True)
    held = open(ROOT + '/run/proxcenter-vdi/lock', 'w')
    try:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise Fail('busy', 1)
    return held

def boot_id():
    return read(ROOT + '/proc/sys/kernel/random/boot_id').strip()

# The start in which the desktop was configured, and its name then.
def configured():
    try:
        mark = json.loads(read(MARK) or 'null')
    except ValueError:
        mark = None
    return mark if isinstance(mark, dict) else {}

def main(body):
    try:
        out = dict(body() or {}, ok=True)
    except Fail as e:
        out = {'ok': False, 'detail': '%s: %s' % (step, e)}
    except Exception as e:
        out = {'ok': False, 'detail': '%s: %s 0x%08x' % (step, type(e).__name__, (getattr(e, 'errno', None) or 0) & 0xffffffff)}
    print(json.dumps(out, separators=(',', ':')), flush=True)
`

export const script = (body: string) => `${PRELUDE}\n${body}\nmain(body)\n`

/**
 * grdctl alone does not say that GNOME's RDP server can serve a session without a
 * screen: its help does, and the service that does it.
 */
export const LINUX_STATE_SCRIPT = script(String.raw`def body():
    at('system')
    state = sh('systemctl', 'is-system-running', ok=None)
    release = read(ROOT + '/etc/os-release') or read(ROOT + '/usr/lib/os-release') or ''
    name = re.search(r'^PRETTY_NAME=(.*)$', release, re.M)
    system = ''.join(c for c in name.group(1) if c.isprintable()).strip(' \'"') if name else ''
    at('pieces')
    there = lambda path: os.path.exists(ROOT + path)
    pieces = {
        'gnome-shell': there('/usr/bin/gnome-shell'),
        'gnome-session': there('/usr/bin/gnome-session'),
        'gnome-remote-desktop': there('/usr/bin/grdctl') and there('/usr/lib/systemd/user/gnome-remote-desktop-headless.service') and '--headless' in sh('grdctl', '--help', ok=None),
        'openssl': there('/usr/bin/openssl'),
        'dconf': there('/usr/bin/dconf'),
    }
    return {'state': state, 'system': system[:120] or 'Linux', 'missing': [p for p in pieces if not pieces[p]]}
`)

/**
 * The session of the desktop's user, open from the start of the computer and
 * shared by GNOME's own RDP server. It waits for session.env, written with the
 * account of that user, whose name then replaces the one here.
 *
 * A user who signs out from inside leaves their sound server running, without the
 * output it had: the next session would have no sound. It is started again before
 * GNOME, on a system that has one. If it hangs, the desktop opens without it.
 */
const SESSION_UNIT = `[Unit]
Description=ProxCenter VDI desktop session
After=systemd-user-sessions.service network.target dbus.service
ConditionPathExists=/etc/proxcenter-vdi/session.env

[Service]
User=proxcenter-vdi-nobody
PAMName=login
WorkingDirectory=~
Environment=XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_DESKTOP=gnome XDG_SESSION_CLASS=user
EnvironmentFile=-/etc/default/locale
EnvironmentFile=-/etc/locale.conf
ExecStartPre=-/usr/bin/timeout 10 /usr/bin/systemctl --user try-restart pipewire-pulse.service
ExecStart=/usr/bin/gnome-session --session=gnome
Restart=on-failure
StandardInput=null
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
`

/** Its user does not know their password, and has no screen to wake: a session that locks, or a computer that sleeps, is lost to them. */
const SETTINGS = `[org/gnome/desktop/lockdown]
disable-lock-screen=true
disable-user-switching=true

[org/gnome/desktop/screensaver]
lock-enabled=false

[org/gnome/desktop/session]
idle-delay=uint32 0

[org/gnome/settings-daemon/plugins/power]
sleep-inactive-ac-type='nothing'

[org/gnome/desktop/remote-desktop/rdp]
negotiate-port=false

[org/gnome/shell]
welcome-dialog-last-shown-version='999'
`

const LOCKED_SETTINGS = `/org/gnome/desktop/lockdown/disable-lock-screen
/org/gnome/desktop/screensaver/lock-enabled
/org/gnome/settings-daemon/plugins/power/sleep-inactive-ac-type
`

/** Goes on from the last section of `SETTINGS`. Ubuntu's dock is the same extension, with the same settings. */
const DOCK_SETTINGS = `enabled-extensions=['%s']

[org/gnome/shell/extensions/dash-to-dock]
dock-fixed=true
dock-position='BOTTOM'
extend-height=true
dash-max-icon-size=32
show-apps-at-top=true
disable-overview-on-startup=true
show-trash=false
show-mounts=false
`

/**
 * Everything is made again, the identity too: a template made from a prepared
 * desktop would otherwise give its own to every clone. The mark goes first and
 * comes back last, so that a run that was cut is never taken for a whole one.
 * With the mark of this very start, all is done and the restart is on its way:
 * it is only asked for again, since a new identity could be cut by it halfway.
 *
 * The machine id is written, not removed for systemd to make: without one, the
 * next start would be the first one of a new system.
 */
export const CONFIGURE_LINUX_SCRIPT = script(String.raw`import uuid
SESSION_UNIT = '''${SESSION_UNIT}'''
SETTINGS = '''${SETTINGS}'''
LOCKED_SETTINGS = '''${LOCKED_SETTINGS}'''
DOCK_SETTINGS = '''${DOCK_SETTINGS}'''

def configure(name):
    etc = ROOT + '/etc'
    at('old_state')
    remove(MARK)
    for folder in (DIR, etc + '/systemd/system/' + UNIT + '.d'):
        if os.path.isdir(folder):
            shutil.rmtree(folder)
    os.makedirs(DIR)
    at('name')
    write(etc + '/hostname', name + '\n')
    hosts = lines(read(etc + '/hosts') or '127.0.0.1 localhost\n')
    write(etc + '/hosts', '\n'.join([l for l in hosts if l.split()[:1] != ['127.0.1.1']] + ['127.0.1.1 ' + name]) + '\n')
    if os.path.isdir(etc + '/cloud'):
        write(etc + '/cloud/cloud.cfg.d/99-proxcenter-vdi.cfg', 'preserve_hostname: true\n')
    at('machine_id')
    write(etc + '/machine-id', uuid.uuid4().hex + '\n', 0o444)
    dbus = ROOT + '/var/lib/dbus/machine-id'
    if os.path.isdir(os.path.dirname(dbus)):
        remove(dbus + '.pxc')
        os.symlink('/etc/machine-id', dbus + '.pxc')
        os.replace(dbus + '.pxc', dbus)
    at('ssh_keys')
    if os.path.exists(ROOT + '/usr/sbin/sshd'):
        for key in os.listdir(etc + '/ssh'):
            if key.startswith('ssh_host_'):
                os.unlink(etc + '/ssh/' + key)
        sh('ssh-keygen', '-A')
    at('certificate')
    write(DIR + '/rdp.key', '', 0o600)
    sh('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '3650', '-subj', '/CN=' + name, '-keyout', DIR + '/rdp.key', '-out', DIR + '/rdp.crt')
    at('session')
    write(etc + '/systemd/system/' + UNIT, SESSION_UNIT)
    write(etc + '/systemd/user/org.gnome.Shell@wayland.service.d/proxcenter-vdi.conf', '[Service]\nExecStart=\nExecStart=/usr/bin/gnome-shell --headless\n')
    sh('systemctl', 'set-default', 'multi-user.target')
    sh('systemctl', 'daemon-reload')
    sh('systemctl', 'enable', UNIT)
    at('settings')
    profile = lines(read(etc + '/dconf/profile/user') or read(ROOT + '/usr/share/dconf/profile/user') or 'user-db:user\n')
    ours = 'system-db:proxcenter-vdi'
    if ours not in profile:
        # The first system database that has a value gives it.
        first = next((n for n, l in enumerate(profile) if l.startswith('system-db:')), len(profile))
        write(etc + '/dconf/profile/user', '\n'.join(profile[:first] + [ours] + profile[first:]) + '\n')
    docks = [d for d in ('dash-to-dock@micxgx.gmail.com', 'ubuntu-dock@ubuntu.com') if os.path.isdir(ROOT + '/usr/share/gnome-shell/extensions/' + d)]
    db = etc + '/dconf/db/proxcenter-vdi.d'
    write(db + '/00-proxcenter-vdi', SETTINGS + (DOCK_SETTINGS % docks[0] if docks else ''))
    write(db + '/locks/00-proxcenter-vdi', LOCKED_SETTINGS)
    sh('dconf', 'update')

def body():
    held = lock()
    at('input')
    name = json.load(sys.stdin)['computerName']
    at('name')
    if not re.fullmatch('[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?', name):
        raise Fail('invalid')
    at('start_id')
    mark = {'boot': boot_id(), 'name': name}
    again = configured() == mark
    if not again:
        configure(name)
        at('mark')
        os.sync()
        write(MARK, json.dumps(mark))
    at('restart')
    try:
        sh('systemd-run', '--on-active=5', '--timer-property=AccuracySec=100ms', 'systemctl', 'reboot')
    except Exception:
        # A system that is going down takes no new timer.
        if again:
            raise Fail('restart_pending', 1)
        raise
`)

/** `restarted`: since it was configured. Without the mark, it was not, or not to the end. */
export const LINUX_IDENTITY_SCRIPT = script(String.raw`import hashlib, ssl
def body():
    at('certificate')
    pem = read(DIR + '/rdp.crt')
    if pem is None:
        raise Fail('not_there')
    fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).digest().hex(':')
    at('machine_id')
    machine = read(ROOT + '/etc/machine-id').strip()
    at('start_id')
    boot = configured().get('boot')
    return {'computerName': os.uname().nodename, 'machineId': machine, 'certFingerprint': 'sha256:' + fingerprint, 'restarted': bool(boot) and boot != boot_id()}
`)

/** Groups that give the administration of the system, or what amounts to it. A user's own group has their name: no account of ours takes one of these. */
export const LINUX_ADMIN_GROUPS = ['root', 'sudo', 'wheel', 'admin', 'adm', 'disk', 'shadow', 'kmem', 'docker', 'lxd', 'incus', 'incus-admin', 'libvirt', 'libvirtd', 'systemd-journal']

/**
 * What the two scripts of the session share. `unit` is what systemd says of the
 * session, which has ended in the states `ENDED`. `NOTE` is lost with a restart
 * of the computer: `closed`, ProxCenter closed the session, however that ended;
 * `open`, it was about to open it. `later` waits a little, until `END`: the step
 * `wait` is not a failure, the same script is worth running again.
 */
const SESSION = String.raw`ACCOUNT = DIR + '/account.json'
NOTE = ROOT + '/run/proxcenter-vdi/session'
ENDED = ('inactive', 'failed')

def unit():
    return dict(l.split('=', 1) for l in lines(sh('systemctl', 'show', UNIT, '-p', 'ActiveState,Result,InactiveExitTimestampMonotonic')))

def recorded():
    try:
        mark = json.loads(read(ACCOUNT) or 'null')
    except ValueError:
        mark = None
    return mark if isinstance(mark, dict) else {}

def wait(what):
    at('wait')
    raise Fail(what, 1)

def later(what):
    if time.monotonic() > END:
        wait(what)
    time.sleep(.3)
`

/**
 * Run as the user, before their first session: root touches nothing in a home,
 * where any path may lead elsewhere. Only what is absent is made. A keyring
 * without a password, since nobody could type it; GNOME's notes that it has told
 * of the screen lock, and that its first run is done.
 */
const HOME_FILES = String.raw`import os, sys
os.umask(0o077)
def make(path, text):
    path = sys.argv[1] + '/' + path
    if os.path.lexists(path):
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + '.pxc', 'w') as f:
        f.write(text)
    os.rename(path + '.pxc', path)
make('.local/share/keyrings/Default.keyring', '[keyring]\ndisplay-name=Default\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n')
make('.local/share/keyrings/default', 'Default')
make('.local/share/gnome-shell/lock-warning-shown', '')
make('.config/gnome-initial-setup-done', 'yes')
`

/**
 * The account is known by account.json: `uid` is written once it is made. Before
 * that, a run that was cut left its marker in the last field of the full name,
 * which only root changes. An account of another uid is somebody else's.
 *
 * One deleted from inside is made again. When its home is still there, with the
 * uid free, it gets that uid back, and with it all its files, without root
 * walking through them. Else another name is taken: a home that is there and is
 * not given back is nobody's to have.
 *
 * GNOME's RDP server reads its password and its certificate when it starts:
 * `CHANGED` is there from before one of them changes until it has restarted.
 * Its settings are only written when they differ, by grdctl, which takes a
 * password from a terminal, or from its command line, where all could read it.
 *
 * The user has signed out when the session ended well, in this start of the
 * computer. One that never ran, or failed, is opened whatever `start` says.
 */
export const LINUX_ACCOUNT_SCRIPT = script(String.raw`import stat
from types import SimpleNamespace
${SESSION}
END = time.monotonic() + 12
CHANGED = ROOT + '/run/proxcenter-vdi/rdp-changed'
RDP = 'gnome-remote-desktop-headless.service'
# Of what a command run as the user says: they may have made it say anything.
MOST = 65536
ADMINS = ${JSON.stringify(LINUX_ADMIN_GROUPS)}
HOME_FILES = r'''${HOME_FILES}'''

def entry(kind, key):
    said = sh('getent', kind, str(key), ok=(0, 2))
    return lines(said)[0].split(':') if said else None

def passwd(key):
    e = entry('passwd', key)
    return e and SimpleNamespace(pw_name=e[0], pw_uid=int(e[2]), pw_gid=int(e[3]), pw_gecos=e[4], pw_dir=ROOT + e[5])

def account(marker, names, full_name):
    at('find')
    mark = recorded()
    if mark.get('marker') != marker:
        mark = {}
    name, uid = mark.get('name'), mark.get('uid')
    user = passwd(name) if name else None
    if user and (user.pw_uid == uid if uid else user.pw_gecos.endswith(',' + marker)):
        at('unlock')
        sh('usermod', '-L', '-e', '', name)
    else:
        at('create')
        taken = lambda n: entry('passwd', n) or entry('group', n)
        home = ROOT + '/home/%s'
        back = bool(uid) and not taken(name) and not passwd(uid) and os.path.isdir(home % name) and os.lstat(home % name).st_uid == uid
        if not back:
            name = next((n for n in ([name] if name else []) + names if not taken(n) and not os.path.lexists(home % n)), None)
            if not name:
                raise Fail('no_free_name')
            write(ACCOUNT, json.dumps({'marker': marker, 'name': name}), 0o600)
        gecos = ' '.join(re.sub('[\x00-\x1f\x7f:,]', ' ', full_name).split()) + ',,,,' + marker
        sh('useradd', '-m', '-d', '/home/' + name, '-s', '/bin/bash', '-U', *(['-u', str(uid)] if back else []), '-c', gecos.encode('utf-8', 'replace'), name)
        user = passwd(name)
        if not user:
            raise Fail('not_there')
    at('home')
    try:
        os.mkdir(user.pw_dir, 0o700)
    except FileExistsError:
        pass
    try:
        found = os.lstat(user.pw_dir)
    except OSError:
        # A file system that the user mounted there: closed to root, or dead, and theirs.
        found = None
    if found and stat.S_ISDIR(found.st_mode) and found.st_uid == 0 != user.pw_uid:
        os.chown(user.pw_dir, user.pw_uid, user.pw_gid, follow_symlinks=False)
    at('mark')
    mark = {'marker': marker, 'name': name, 'uid': user.pw_uid}
    if recorded() != mark:
        write(ACCOUNT, json.dumps(mark), 0o600)
    at('groups')
    for group in sorted(set(sh('id', '-nG', name).split()) & set(ADMINS)):
        sh('gpasswd', '-d', name, group)
    return user

def credentials(user, password, env):
    ours, theirs = os.openpty()
    p = subprocess.Popen(['runuser', '-u', user.pw_name, '--', 'grdctl', '--headless', 'rdp', 'set-credentials'], stdin=theirs, stdout=theirs, stderr=subprocess.DEVNULL, env=env, start_new_session=True)
    os.close(theirs)
    answers = [(b'Username: ', user.pw_name), (b'Password: ', password)]
    said = b''
    try:
        for some in heard(ours, 8, MOST):
            said += some
            if answers and said.endswith(answers[0][0]):
                os.write(ours, (answers.pop(0)[1] + '\n').encode())
                said = b''
        code = p.wait(2)
    except BaseException:
        finish(p)
        raise
    finally:
        os.close(ours)
    if code or answers:
        raise Fail('exit', code)

# The user owns the copy of the key, not its folder: they can make it any size, or close it to themselves, and nothing else than a file.
def is_copy(path, text, mode, owner):
    want = text.encode('utf-8', 'surrogateescape')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return False
    with open(fd, 'rb') as f:
        found = os.fstat(fd)
        return stat.S_ISREG(found.st_mode) and stat.S_IMODE(found.st_mode) == mode and (not owner or found.st_uid == owner.pw_uid) and f.read(len(want) + 1) == want

def share(user, password, env, as_user):
    changed = lambda: write(CHANGED, '')
    at('certificate')
    for kind, mode, owner in (('crt', 0o644, None), ('key', 0o400, user)):
        ours, theirs = read(DIR + '/rdp.' + kind), DIR + '/user.' + kind
        if not is_copy(theirs, ours, mode, owner):
            changed()
            write(theirs, ours, mode, owner)
    at('settings')
    said = as_user('grdctl', '--headless', 'status', '--show-credentials').partition('RDP:')[2].partition('\nVNC:')[0]
    now = dict(l.lstrip().split(': ', 1) for l in said.split('\n') if ': ' in l)
    for line, want, setting in (('TLS certificate', DIR + '/user.crt', 'set-tls-cert'), ('TLS key', DIR + '/user.key', 'set-tls-key'), ('Port', '3389', 'set-port')):
        if now.get(line) != want:
            changed()
            as_user('grdctl', '--headless', 'rdp', setting, want)
    at('credentials')
    if (now.get('Username'), now.get('Password')) != (user.pw_name, password):
        changed()
        credentials(user, password, env)
    at('settings')
    # Its later versions have no such setting without a screen.
    if now.get('View-only') == 'yes':
        as_user('grdctl', '--headless', 'rdp', 'disable-view-only')
    if now.get('Status') != 'enabled':
        as_user('grdctl', '--headless', 'rdp', 'enable')
    at('service')
    state = as_user('systemctl', '--user', 'is-enabled', RDP, ok=None)
    if state.startswith('masked'):
        # Each takes away one mask only: for good, and until the next start.
        as_user('systemctl', '--user', 'unmask', RDP)
        as_user('systemctl', '--user', 'unmask', '--runtime', RDP)
    if state != 'enabled':
        as_user('systemctl', '--user', 'enable', RDP)
    if os.path.exists(CHANGED):
        if serving(as_user):
            as_user('systemctl', '--user', 'restart', RDP)
        remove(CHANGED)

def serving(as_user):
    return as_user('systemctl', '--user', 'show', RDP, '-p', 'ActiveState', '--value') not in ENDED

# Who listens on the port of RDP.
def listeners():
    uids = set()
    for table in ('tcp', 'tcp6'):
        for l in lines(read(ROOT + '/proc/net/' + table) or '')[1:]:
            f = l.split()
            if len(f) > 7 and f[1].endswith(':0D3D') and f[3] == '0A':
                uids.add(int(f[7]))
    return uids

# Neither opening nor closing: GNOME may take a while to close, and a computer that stops closes it too.
def settled():
    while True:
        now = unit()
        if now['ActiveState'] == 'active':
            return now
        if now['ActiveState'] in ENDED:
            if sh('systemctl', 'is-system-running', ok=None) == 'stopping':
                wait('stopping')
            return now
        later('session')

def signed_out(now):
    note = read(NOTE)
    return note == 'closed' or (note != 'open' and now['ActiveState'] == 'inactive' and now['Result'] == 'success' and now['InactiveExitTimestampMonotonic'] != '0')

# False: the user has signed out, and is not to be signed in again.
def opened(user, as_user, start):
    started, silent = False, None
    while True:
        at('session')
        now = settled()
        if now['ActiveState'] == 'active':
            remove(NOTE)
            uids = listeners()
            if user.pw_uid in uids:
                return True
            if uids and time.monotonic() > END:
                at('listener')
                raise Fail('port_taken', 1)
            # GNOME starts it some time after the session: not at the first look.
            if serving(as_user):
                silent = None
            elif silent is None:
                silent = time.monotonic()
            elif time.monotonic() - silent > 5:
                as_user('systemctl', '--user', 'reset-failed', RDP, ok=None)
                as_user('systemctl', '--user', 'restart', RDP)
                silent = None
        elif started and now['ActiveState'] == 'failed':
            raise Fail('failed', 1)
        elif not started:
            if not start and signed_out(now):
                return False
            write(NOTE, 'open')
            # Of the session before, on its way out.
            if user.pw_uid in listeners():
                as_user('systemctl', '--user', 'stop', RDP)
            sh('systemctl', 'reset-failed', UNIT, ok=None)
            sh('systemctl', 'start', UNIT)
            started = True
        later('listener')

def body():
    held = lock()
    at('input')
    given = json.load(sys.stdin)
    at('certificate')
    if not (os.path.exists(DIR + '/rdp.crt') and os.path.exists(DIR + '/rdp.key')):
        raise Fail('not_there')
    user = account(given['marker'], given['names'], given['fullName'])
    name, uid = user.pw_name, user.pw_uid
    at('session')
    who, unit_user = 'USER_NAME=%s\nUSER_ID=%d\n' % (name, uid), '[Service]\nUser=%s\n' % name
    override = ROOT + '/etc/systemd/system/' + UNIT + '.d/user.conf'
    theirs = read(DIR + '/session.env') == who and read(override) == unit_user
    now = settled()
    if theirs and not given['start'] and now['ActiveState'] in ENDED and signed_out(now):
        return {'name': name, 'signedOut': True}
    run = ROOT + '/run/user/%d' % uid
    env = {'PATH': ENV['PATH'], 'LC_ALL': 'C', 'HOME': user.pw_dir, 'USER': name, 'LOGNAME': name, 'XDG_RUNTIME_DIR': run, 'DBUS_SESSION_BUS_ADDRESS': 'unix:path=%s/bus' % run}
    as_user = lambda *command, **how: sh('runuser', '-u', name, '--', *command, env=env, most=MOST, **how)
    at('home_files')
    # Later, a home that is full must not keep its user out: they come to make room.
    as_user('/usr/bin/python3', '-I', '-c', HOME_FILES, user.pw_dir, ok=None if theirs else (0,))
    at('user_manager')
    sh('loginctl', 'enable-linger', name)
    manager = 'user@%d.service' % uid
    sh('systemctl', '--no-block', 'start', manager)
    while sh('systemctl', 'show', manager, '-p', 'ActiveState', '--value') != 'active' or not os.path.exists(run + '/bus'):
        later('user_manager')
    if not theirs:
        at('unit')
        write(NOTE, 'open')
        sh('systemctl', '--no-block', 'stop', UNIT)
        while unit()['ActiveState'] not in ENDED:
            later('session')
        at('unit')
        write(override, unit_user)
        sh('systemctl', 'daemon-reload')
        write(DIR + '/session.env', who)
    share(user, given['password'], env, as_user)
    return {'name': name, 'signedOut': not opened(user, as_user, given['start'])}
`)

/**
 * Closes the session, and all that its user left running: the manager of their
 * programs stays without a session, and is made to begin again. `closed`: 1 when
 * there was a session to close. `programs`: false when that manager would not,
 * which does not change that the session is closed.
 */
export const LINUX_LOGOFF_SCRIPT = script(String.raw`${SESSION}
END = time.monotonic() + 15

def body():
    held = lock()
    at('session')
    was_open = unit()['ActiveState'] in ('active', 'activating', 'reloading')
    write(NOTE, 'closed')
    sh('systemctl', '--no-block', 'stop', UNIT)
    while unit()['ActiveState'] not in ENDED and time.monotonic() < END:
        time.sleep(.3)
    try:
        uid = recorded().get('uid')
        if uid:
            sh('systemctl', '--no-block', 'try-restart', 'user@%d.service' % uid)
        programs = True
    except Exception:
        programs = False
    return {'closed': int(was_open), 'programs': programs}
`)

/** Isolated from the environment, the current folder and what users install. */
export const command = (text: string) => ['/usr/bin/python3', '-I', '-c', text]

export const LINUX_STATE_COMMAND = command(LINUX_STATE_SCRIPT)
export const CONFIGURE_LINUX_COMMAND = command(CONFIGURE_LINUX_SCRIPT)
export const LINUX_IDENTITY_COMMAND = command(LINUX_IDENTITY_SCRIPT)
export const LINUX_ACCOUNT_COMMAND = command(LINUX_ACCOUNT_SCRIPT)
export const LINUX_LOGOFF_COMMAND = command(LINUX_LOGOFF_SCRIPT)
