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
 * returns what it printed. `write` leaves the old file or the whole new one.
 */
const PRELUDE = String.raw`import fcntl, json, os, re, shutil, subprocess, sys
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

def sh(*command, input=None, env=ENV, ok=(0,)):
    given = {'stdin': subprocess.DEVNULL} if input is None else {'input': input}
    r = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding='utf-8', errors='replace', env=env, timeout=30, **given)
    if ok is not None and r.returncode not in ok:
        raise Fail('exit', r.returncode)
    return r.stdout.strip()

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

const script = (body: string) => `${PRELUDE}\n${body}\nmain(body)\n`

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

/** Isolated from the environment, the current folder and what users install. */
const command = (text: string) => ['/usr/bin/python3', '-I', '-c', text]

export const LINUX_STATE_COMMAND = command(LINUX_STATE_SCRIPT)
export const CONFIGURE_LINUX_COMMAND = command(CONFIGURE_LINUX_SCRIPT)
export const LINUX_IDENTITY_COMMAND = command(LINUX_IDENTITY_SCRIPT)
