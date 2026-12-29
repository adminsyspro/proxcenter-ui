/**
 * What a copy says of itself before a template is made of it: the script run for
 * real by python3 in a folder that stands for its root, as in
 * linuxScripts.test.ts, on a Debian 13 with GNOME that has all it needs.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { LINUX_IDENTITY_SCRIPT, LINUX_LOGOFF_SCRIPT, LINUX_SOURCE_SCRIPT, LINUX_STATE_SCRIPT, packed } from './linuxScripts'

const MAC = '52:54:00:12:34:56'
const NETPLAN = '/etc/netplan/01-netcfg.yaml'
const PROFILES = '/etc/NetworkManager/system-connections'
const PROFILE = `${PROFILES}/Wired connection 1.nmconnection`
const UNITS = '/etc/systemd/network'
const INTERFACES = '/etc/network/interfaces'
const LOOPBACK = 'source /etc/network/interfaces.d/*\n\nauto lo\niface lo inet loopback\n'

let root: string
const at = (path: string) => join(root, path)
function put(path: string, text: string | Buffer, mode = 0o644) {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), text, { mode })
}
const command = (name: string, says = '') => put(`/usr/bin/${name}`, `#!/bin/sh\necho "${says}"\n`, 0o755)

function ask(input: unknown = { cloudDrive: false }) {
  expect(LINUX_SOURCE_SCRIPT.match(/^ROOT = ''$/gm)).toHaveLength(1)
  const script = LINUX_SOURCE_SCRIPT.replace(/^ROOT = ''$/m, `ROOT = ${JSON.stringify(root)}`)
  const r = spawnSync('/usr/bin/python3', ['-I', '-c', script], { input: JSON.stringify(input), encoding: 'utf8', env: {} as NodeJS.ProcessEnv, timeout: 20_000 })
  expect(r.stderr).toBe('')
  expect(r.stdout).toMatch(/^[\x20-\x7e]+\n$/)
  return JSON.parse(r.stdout)
}
const refusal = (cloudDrive = false) => {
  const said = ask({ cloudDrive })
  expect(said.ok, JSON.stringify(said)).toBe(true)
  return said.refusal
}
/** The refusal of a guest that has this one file more, or instead. */
function having(path: string, text: string | Buffer, cloudDrive = false) {
  put(path, text)
  const said = refusal(cloudDrive)
  rmSync(at(path))
  return said
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pxc-source-'))
  put('/usr/lib/os-release', 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nNAME="Debian GNU/Linux"\nVERSION_ID="13"\nVERSION="13 (trixie)"\nID=debian\n')
  mkdirSync(at('/etc'))
  symlinkSync('../usr/lib/os-release', at('/etc/os-release'))
  put(INTERFACES, LOOPBACK)
  put('/usr/lib/systemd/user/gnome-remote-desktop-headless.service', '')
  for (const name of ['gnome-shell', 'gnome-session', 'dconf', 'openssl']) command(name)
  command('systemctl', 'running')
  command('grdctl', '  --headless   - Use headless credentials storage')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('a copy that can be made a template', () => {
  it('is a Debian 13 with GNOME', () => {
    expect(ask()).toEqual({ ok: true, state: 'running', refusal: null, missing: [] })
  })

  it('may have its network by DHCP in each format, as Debian and GNOME write it', () => {
    put(INTERFACES, `# The loopback network interface\n${LOOPBACK}\n# The primary network interface\nallow-hotplug ens18\niface ens18 inet dhcp\n# This is an autoconfigured IPv6 interface\niface ens18 inet6 auto\n`)
    put(PROFILE, '[connection]\nid=Wired connection 1\nuuid=2e4a35a1-7bd4-4f5c-9d4b-2f1f0b1f6d2a\ntype=ethernet\nautoconnect-priority=-999\ninterface-name=ens18\ntimestamp=1735480000\n\n[ethernet]\n\n[ipv4]\nmethod=auto\ndns=10.0.0.53;\nroute1=10.9.0.0/16,10.0.0.1\n\n[ipv6]\naddr-gen-mode=default\nmethod=auto\n\n[proxy]\n')
    put(`${PROFILES}/lo.nmconnection`, '[connection]\nid=lo\ntype=loopback\ninterface-name=lo\n\n[ipv4]\naddress1=127.0.0.1/8\nmethod=manual\n')
    put('/etc/NetworkManager/NetworkManager.conf', '[main]\nplugins=ifupdown,keyfile\n\n[ifupdown]\nmanaged=false\n')
    put('/usr/lib/NetworkManager/conf.d/no-mac-addr-change.conf', '[device-31-mac-addr-change]\nmatch-device=driver:rtl8723bs\nwifi.scan-rand-mac-address=no\n[connection]\nethernet.cloned-mac-address=stable\n')
    put(`${UNITS}/20-wired.network`, '[Match]\nName=en*\n\n[Network]\nDHCP=yes\n\n[Route]\nGateway=10.0.0.1\n\n[Neighbor]\nAddress=10.0.0.1\nMACAddress=52:54:00:00:00:01\n')
    put('/usr/lib/systemd/network/80-container-ve.network', '[Match]\nKind=veth\nName=ve-*\n[Network]\nAddress=0.0.0.0/28\nDHCPServer=yes\n')
    put('/usr/lib/systemd/network/99-default.link', '[Match]\nOriginalName=*\n[Link]\nNamePolicy=keep kernel database onboard slot path\nMACAddressPolicy=persistent\n')
    put(NETPLAN, 'network:\n  version: 2\n  ethernets:\n    ens18:\n      dhcp4: true\n')
    expect(refusal()).toBeNull()
  })

  it('may have a swap with a key that is made at each start', () => {
    put('/sys/block/dm-0/dm/uuid', 'CRYPT-PLAIN-swap0\n')
    put('/sys/block/dm-0/dm/name', 'swap0\n')
    expect(refusal()).toBe('build_disk_encrypted')
    put('/etc/crypttab', '# <target> <source> <key> <options>\nswap0 /dev/sda3 /dev/urandom plain,swap,cipher=aes-xts-plain64\n')
    expect(refusal()).toBeNull()
    put('/etc/crypttab', 'swap0 /dev/sda3 /root/key swap\n')
    expect(refusal()).toBe('build_disk_encrypted')
  })

  it('may have volumes that are not encrypted, and what tells of a domain without one', () => {
    put('/sys/block/dm-0/dm/uuid', 'LVM-abcdef\n')
    put('/etc/krb5.keytab', '')
    put('/etc/sssd/sssd.conf', '[sssd]\nservices = nss, pam\n# domains = corp.example\n;[domain/corp.example]\n')
    put('/etc/realmd.conf', '[active-directory]\ndefault-client = sssd\n[service]\nautomatic-install = no\n')
    put('/etc/samba/smb.conf', '[global]\n   workgroup = WORKGROUP\n#   security = ads\n   server role = standalone server\n   passwd chat = *Enter\\snew\\s*\\spassword:* %n\\n .\n[printers]\n   path = /var/tmp\n')
    // A desktop that was prepared, and that nobody has had.
    put('/etc/proxcenter-vdi/configured.json', '{}')
    expect(refusal()).toBeNull()
  })
})

describe('the system', () => {
  const release = (text: string | Buffer) => { rmSync(at('/etc/os-release'), { force: true }); put('/etc/os-release', text) }

  it.each([
    'ID=debian\nVERSION_ID=13\n', "ID='debian'\nVERSION_ID='13'", '# ID=ubuntu\nID="debian"\r\nVERSION_ID="13"\r\n', 'ID=ubuntu\nVERSION_ID="24.04"\nID=debian\nVERSION_ID="13"\n', 'ID=deb\\ian\nVERSION_ID=1"3"\n',
  ])('is read as a shell would: %j', text => {
    release(text)
    expect(refusal()).toBeNull()
  })

  it.each([
    'ID=debian\nVERSION_ID="12"\n', 'ID=debian\nVERSION_ID="13.1"\n', 'ID=debian\n', 'VERSION_ID="13"\n', 'ID=ubuntu\nID_LIKE=debian\nVERSION_ID="13"\n', 'ID="debian \nVERSION_ID="13"\n', 'ID="debian"x\nVERSION_ID="13"\n',
    'ID=Debian\nVERSION_ID="13"\n', '#ID=debian\nVERSION_ID="13"\n', 'MY_ID=debian\nVERSION_ID="13"\n', 'ID=debian mallory\nVERSION_ID="13"\n', '',
  ])('is refused when it is another, or not told: %j', text => {
    release(text)
    expect(refusal()).toBe('build_linux_unsupported')
  })

  it('is refused without os-release, or with one that is no text, no file, or has no end', () => {
    release(Buffer.from('ID=debian\nVERSION_ID="13"\nX=\xff\n', 'latin1'))
    expect(refusal()).toBe('build_linux_unsupported')
    for (const target of ['/dev/zero', '/dev/null', '/']) {
      rmSync(at('/etc/os-release'), { force: true })
      symlinkSync(target, at('/etc/os-release'))
      expect(refusal(), target).toBe('build_linux_unsupported')
    }
    rmSync(at('/etc/os-release'))
    expect(refusal()).toBeNull()
    rmSync(at('/usr/lib/os-release'))
    expect(refusal()).toBe('build_linux_unsupported')
  })
})

describe('a system without systemd', () => {
  const release = (text: string) => put('/usr/lib/os-release', text)

  it('is refused as another one, without waiting for it', () => {
    rmSync(at('/usr/bin/systemctl'))
    release('NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.1\n')
    expect(ask()).toEqual({ ok: true, state: 'offline', refusal: 'build_linux_unsupported', missing: [] })
  })

  it('is refused even when it is a Debian 13: GNOME has no session there', () => {
    command('systemctl', 'offline')
    expect(refusal()).toBe('build_linux_unsupported')
    rmSync(at('/usr/bin/systemctl'))
    expect(refusal()).toBe('build_linux_unsupported')
  })

  it('is told before what is missing is looked for', () => {
    release('ID=ubuntu\n')
    put('/usr/bin/grdctl', `#!/bin/sh\n: > '${root}/asked'\n`, 0o755)
    expect(ask()).toMatchObject({ refusal: 'build_linux_unsupported', missing: [] })
    expect(existsSync(at('asked'))).toBe(false)
  })
})

describe('the time and the memory it takes', () => {
  /** In milliseconds. python3 itself takes less than 200. */
  const took = (asked: () => unknown) => {
    const start = performance.now()
    asked()
    return performance.now() - start
  }

  it('do not grow with the folders that a pattern goes through', () => {
    mkdirSync(at('/etc/network/l'))
    for (let n = 0; n < 20; n++) symlinkSync('.', at(`/etc/network/l/${n}`))
    for (const pattern of ['/etc/network/l/*/*/*/*/*', 'l/*/*/*/*/nothing', 'l/[0-9]*/?/lan']) {
      put(INTERFACES, `source ${pattern}\n`)
      expect(took(() => expect(refusal(), pattern).toBe('build_fixed_network')), pattern).toBeLessThan(3000)
    }
  })

  it('are bounded by the number of files', () => {
    for (let n = 0; n < 501; n++) put(`/etc/network/many/${n}`, '')
    put(INTERFACES, 'source many/1*\n')
    expect(refusal()).toBeNull()
    put(INTERFACES, 'source many/*\n')
    expect(refusal()).toBe('build_fixed_network')
    put(INTERFACES, 'source many/1*\n'.repeat(8000))
    expect(took(() => expect(refusal()).toBe('build_fixed_network'))).toBeLessThan(3000)
  })

  it('do not grow with the lists of a netplan file', () => {
    const list = `a%: [\n${'x,\n'.repeat(1300)}]\n`
    const text = Array.from({ length: 24 }, (_, n) => list.replace('%', String(n))).join('')
    expect(text.length).toBeLessThan(1 << 17)
    expect(took(() => having(NETPLAN, text))).toBeLessThan(3000)
    expect(took(() => having(NETPLAN, `network:\n${'  a: [\n'.repeat(18_000)}`))).toBeLessThan(3000)
  })

  it('have an end, which the commands it starts are not given', () => {
    // Before ProxCenter stops waiting, 60 s after it asked.
    expect(LINUX_SOURCE_SCRIPT).toMatch(/^def body\(\):\n +signal\.signal\(signal\.SIGALRM,.*\n +signal\.alarm\(50\)\n/m)
    expect(LINUX_SOURCE_SCRIPT.indexOf('resource.setrlimit(resource.RLIMIT_AS')).toBeGreaterThan(LINUX_SOURCE_SCRIPT.indexOf("sh('grdctl'"))
    put('/usr/bin/grdctl', `#!/bin/sh\nulimit -v > '${root}/limit'\necho --headless\n`, 0o755)
    expect(refusal()).toBeNull()
    expect(readFileSync(at('limit'), 'utf8')).toBe('unlimited\n')
  })

  it('leave no file cut without saying so, whatever its letters are', () => {
    for (const line of ['# \u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\n', '#\r\n']) {
      const before = line.repeat(Math.ceil((1 << 17) / Buffer.byteLength(line)) + 1)
      expect(before.length).toBeLessThan(1 << 18)
      expect(having(NETPLAN, `${before}network: {ethernets: {a: {addresses: [10.0.0.5/24]}}}\n`)).toBe('build_fixed_network')
      expect(having(`${UNITS}/a.network`, before)).toBe('build_fixed_network')
    }
  })
})

describe('the refusals', () => {
  it('name each missing piece', () => {
    rmSync(at('/usr/bin/dconf'))
    command('grdctl', '  --system')
    expect(ask()).toMatchObject({ refusal: 'build_linux_incomplete', missing: ['gnome-remote-desktop', 'dconf'] })
  })

  it('are for a desktop that somebody has had, whatever its mark says', () => {
    expect(having('/etc/proxcenter-vdi/account.json', '')).toBe('build_used_desktop')
    symlinkSync('/nowhere', at('/etc/proxcenter-vdi/account.json'))
    expect(refusal()).toBe('build_used_desktop')
  })

  it.each([
    ['/etc/krb5.keytab', '\x05\x02x'],
    ['/etc/sssd/sssd.conf', '[sssd]\ndomains = corp.example\n'],
    ['/etc/sssd/sssd.conf', '[domain/corp.example]\n'],
    ['/etc/sssd/conf.d/10-corp.conf', '[Domain/corp.example]\nid_provider = ad\n'],
    ['/etc/realmd.conf', '[corp.example]\ncomputer-ou = OU=x\n'],
    ['/etc/samba/smb.conf', '[global]\n  Security = ADS\n'],
    ['/etc/samba/smb.conf', '[global]\n  security = \\\n  domain\n'],
    ['/etc/samba/smb.conf', '[global]\n  server role = member server\n'],
  ])('are for a member of a domain: %s %j', (path, text) => {
    expect(having(path, text)).toBe('build_domain_joined')
  })

  it.each(['CRYPT-LUKS2-0123-sda3_crypt\n', 'CRYPT-PLAIN-data', 'CRYPT-'])('are for an encrypted disk: %j', uuid => {
    put('/sys/block/dm-0/dm/uuid', 'LVM-abc\n')
    expect(having('/sys/block/dm-12/dm/uuid', uuid)).toBe('build_disk_encrypted')
  })

  it('are for a file that cannot be read', () => {
    for (const [path, code] of [['/sys/block/dm-0/dm/uuid', 'build_disk_encrypted'], ['/etc/sssd/sssd.conf', 'build_domain_joined'], [PROFILE, 'build_fixed_network'], [NETPLAN, 'build_fixed_network'], [INTERFACES, 'build_fixed_network']]) {
      put(path, '')
      expect(refusal(), path).toBeNull()
      chmodSync(at(path), 0)
      expect(refusal(), path).toBe(code)
      rmSync(at(path))
    }
  })

  it('come one at a time, always in the same order', () => {
    put(NETPLAN, `network: {ethernets: {a: {macaddress: "${MAC}"}}}`)
    const order = ['build_fixed_network']
    expect(refusal()).toBe(order[0])
    for (const [code, change] of [
      ['build_linux_incomplete', () => rmSync(at('/usr/bin/openssl'))],
      ['build_domain_joined', () => put('/etc/krb5.keytab', 'x')],
      ['build_used_desktop', () => put('/etc/proxcenter-vdi/account.json', '{}')],
      ['build_disk_encrypted', () => put('/sys/block/dm-0/dm/uuid', 'CRYPT-LUKS2-x')],
      ['build_linux_unsupported', () => put('/usr/lib/os-release', 'ID=ubuntu\n')],
    ] as const) {
      change()
      expect(refusal()).toBe(code)
    }
  })

  it('say nothing of what is in the files', () => {
    put(PROFILE, '[mallory\n')
    put('/etc/sssd/sssd.conf', '[domain/mallory]\n')
    expect(JSON.stringify(ask())).not.toContain('mallory')
  })

  it('need to be asked with whether there is a drive', () => {
    expect(ask({})).toEqual({ ok: false, detail: 'input: KeyError 0x00000000' })
  })
})

describe('a fixed network, in netplan', () => {
  const card = (text: string) => `network:\n  version: 2\n  ethernets:\n    ens18:\n${text.replace(/^(?=.)/gm, '      ')}\n`

  it.each([
    'addresses:\n  - 10.0.0.5/24', 'addresses:\n- 10.0.0.5/24', 'addresses: [10.0.0.5/24]', 'addresses: ["2001:db8::5/64"] # home', 'addresses: [ # home\n  10.0.0.5/24,\n  # and\n  10.0.0.6/24 ]', 'dhcp4: true\naddresses:\n  - 10.0.0.5/24:\n      label: "ens18:1"',
    `match:\n  macaddress: ${MAC}`, `match: {macaddress: '${MAC}'}\nset-name: lan`, `macaddress: ${MAC}`, `"macaddress": "${MAC}"`,
    `networkmanager:\n  passthrough:\n    ipv4.address1: 10.0.0.5/24`, `networkmanager: {passthrough: {"ethernet.mac-address": "${MAC}"}}`,
    'dhcp4: true\nipv6-address-token: "::5"', 'networkmanager: {passthrough: {ipv4.dhcp-client-id: "01:02:03"}}',
  ])('is refused: %j', text => {
    expect(having(NETPLAN, card(text))).toBe('build_fixed_network')
  })

  it('is refused for a bridge, in JSON, after the start of a document, in the folder of the packages, and as whole as it is indented', () => {
    for (const text of [
      'network:\n  bridges:\n    br0:\n      interfaces: [ens18]\n      addresses: [10.0.0.5/24]\n',
      '{"network": {"ethernets": {"ens18": {"addresses": ["10.0.0.5/24"]}}}}',
      '{"network":\n  {"ethernets":\n    {"ens18": {"addresses":\n["10.0.0.5/24"]}}}\n}\n',
      '# by hand\n---\nnetwork:\n    ethernets:\n        ens18:\n            addresses:\n                - 10.0.0.5/24\n',
    ]) expect(having(NETPLAN, text), text).toBe('build_fixed_network')
    expect(having('/usr/lib/netplan/00-site.yaml', card('addresses: [10.0.0.5/24]'))).toBe('build_fixed_network')
  })

  it.each([
    'dhcp4: true\ndhcp6: no\noptional: true', 'dhcp4: true\n# addresses: [10.0.0.5/24]\n#macaddress: x', 'dhcp4: true # addresses: [10.0.0.5/24]', 'dhcp4: true\naddresses: []', 'dhcp4: true\naddresses:', 'dhcp4: true\naddresses: ~',
    'dhcp4: true\nnameservers:\n  addresses:\n    - 10.0.0.53\n    - "2001:db8::53"\n  search: [corp.example]', 'dhcp4: true\nnameservers: {addresses: [10.0.0.53, 9.9.9.9], search: ["a # b"]}',
    'dhcp4: true\nroutes:\n  - to: 10.9.0.0/16\n    via: 10.0.0.1\n    metric: 5\n  -\n    to: default\n    via: 10.0.0.2\nrouting-policy: [{from: 10.0.0.0/8, table: 5}]',
    'match:\n  name: "en*"\ndhcp4: yes', `match: {name: 'en[ps]*', driver: "virtio_net"}\ndhcp4: yes`, 'match:\n  name: en[ps]*\ndhcp4: yes', "match:\n  name: it's # fine\ndhcp4: yes", 'dhcp4: yes\nmacaddress: random',
    'dhcp4: true\ndhcp-identifier: mac', 'dhcp4: true\nipv6-address-generation: stable-privacy', 'networkmanager: {passthrough: {ipv4.dhcp-client-id: duid}}',
    'dhcp4: true\nnameservers:\n  addresses: [ # two\n    10.0.0.53,\n    10.0.0.54 ] # both\noptional: true',
  ])('is not seen in what is none: %j', text => {
    expect(having(NETPLAN, card(text))).toBeNull()
  })

  it('is not seen in a file without cards, on loopback, nor in the controllers of Open vSwitch', () => {
    for (const text of ['', '# nothing\n', '---\n', 'network:\n', 'network:\n  version: 2\n  renderer: NetworkManager\n', 'network: {version: 2, ethernets: {}}', 'network:\n  ethernets:\n    lo:\n      addresses: [10.9.9.9/32]\n', 'network:\n  openvswitch:\n    controller:\n      addresses: ["tcp:127.0.0.1:6653"]\n']) {
      expect(having(NETPLAN, text), text).toBeNull()
    }
    // Neither what netplan does not read.
    expect(having('/etc/netplan/old.yaml.bak', card('addresses: [10.0.0.5/24]'))).toBeNull()
  })

  it.each([
    'dhcp4: &yes true\ndhcp6: *yes', 'dhcp4: !!bool true', 'dhcp4: |\n  true', 'dhcp4: true\ndhcp4: true', '<<: *x', '? dhcp4\n: true', 'dhcp4: "true', 'x: [a\n  b]', "x: [b,\n  'a\n  b']", 'x: [a,\n  b] c', 'x: {a:, b: c}', 'nameservers: {addresses: [10.0.0.53]', 'nameservers: [a, b}', 'dhcp4: true\n  dhcp6: true', '\tdhcp4: true', 'dhcp4', 'dhcp4: a: b', '%YAML 1.1', `x: ${'['.repeat(3000)}`,
  ])('is refused when the file is not understood: %j', text => {
    expect(having(NETPLAN, card(text))).toBe('build_fixed_network')
  })

  it('is refused when the file is too big, without reading it whole', () => {
    expect(having(NETPLAN, `# ${'x'.repeat(100)}\n`.repeat(5000))).toBe('build_fixed_network')
    expect(having(NETPLAN, `# ${'x'.repeat(5000)}\n`)).toBe('build_fixed_network')
    expect(having(NETPLAN, 'network:\n  ethernets:\n    a: [\n' + 'x,\n'.repeat(30_000))).toBe('build_fixed_network')
  })
})

describe('a fixed network, in NetworkManager', () => {
  const wired = (text: string) => `[connection]\nid=x\ntype=ethernet\n\n${text}\n`

  it.each([
    '[ipv4]\nmethod=manual\naddress1=10.0.0.5/24,10.0.0.1', '[ipv4]\nmethod = manual', '[ipv6]\nmethod=manual', '[ipv4]\nmethod=auto\naddress1=10.0.0.5/24', '[ipv4]\naddresses=10.0.0.5/24;', '[ipv6]\naddresses1=2001:db8::5/64',
    `[ethernet]\nmac-address=${MAC}`, `[802-3-ethernet]\nmac-address=82;84;0;18;52;86;`, `[ethernet]\ncloned-mac-address=${MAC}`, `[wifi]\nmac-address=${MAC}`, '[ipv4', '[ipv4]\ndhcp-client-id=desk-1', '[ipv4]\ndhcp-client-id=01:52:54:00:12:34:56', '[ipv6]\ndhcp-duid=00:04:aa:bb', '[ipv4]\ndhcp-iaid=7', '[ipv6]\ndhcp-iaid=00:00:00:07', '[ipv6]\ntoken=::5', `\ufeff[ethernet]\r\nmac-address=${MAC}\r\n`,
  ])('is refused: %j', text => {
    // NetworkManager reads a file of any name there.
    for (const path of [PROFILE, `${PROFILES}/office`, '/usr/lib/NetworkManager/system-connections/x.nmconnection']) expect(having(path, wired(text)), path).toBe('build_fixed_network')
  })

  it.each([
    '#[ipv4]\n#method=manual\n#address1=10.0.0.5/24', '[ethernet]\nmac-address=\ncloned-mac-address=stable\nmac-address-blacklist=\n[ipv4]\nmethod=auto', '[ethernet]\ncloned-mac-address=random\n[ipv4]\nmethod=disabled\n[ipv6]\nmethod=link-local',
    `[ethernet]\nmac-address-denylist=${MAC};`, '[ipv4]\nmethod=auto\naddress-data-of-somebody=1\nmay-fail=false', '[vpn]\naddress1=vpn.example\nmethod=manual',
    ...['mac', 'perm-mac', 'duid', 'ipv6-duid', 'stable', 'none', 'Stable', ''].map(id => `[ipv4]\ndhcp-client-id=${id}`),
    ...['lease', 'll', 'llt', 'stable-ll', 'stable-llt', 'stable-uuid'].map(id => `[ipv6]\ndhcp-duid=${id}`),
    ...['mac', 'perm-mac', 'ifname', 'stable'].map(id => `[ipv6]\ndhcp-iaid=${id}`),
    '[ipv6]\ntoken=', '[user]\ntoken=::5',
  ])('is not seen in what is none: %j', text => {
    expect(having(PROFILE, wired(text))).toBeNull()
  })

  it('is refused for a setting of all cards, or of one by its MAC address', () => {
    for (const text of [`[connection]\nethernet.cloned-mac-address=${MAC}\n`, `[device-x]\nmatch-device=mac:${MAC.toUpperCase()}\nmanaged=0\n`, `[keyfile]\nunmanaged-devices=interface-name:x;mac:${MAC}\n`, '[connection]\nipv4.dhcp-client-id=desk-1\n', '[connection-lan]\nipv6.dhcp-duid=00:04:aa:bb\n', '[keyfile]\npath=/srv/profiles\n']) {
      expect(having('/etc/NetworkManager/conf.d/10-x.conf', text), text).toBe('build_fixed_network')
    }
  })

  it('is not seen in the settings of all cards that differ in each clone', () => {
    expect(having('/etc/NetworkManager/conf.d/10-x.conf', '[main]\ndhcp=internal\n[connection]\nipv4.dhcp-client-id=mac\nipv6.dhcp-duid=stable-uuid\nipv6.dhcp-iaid=ifname\n[keyfile]\n#path=/srv\npath=\n')).toBeNull()
  })

  it('is not looked for in a certificate, a copy left by an editor, nor a profile taken away', () => {
    for (const name of ['corp.der', 'corp.pem', '.x.nmconnection', 'x.nmconnection~', '.x.swp']) expect(having(`${PROFILES}/${name}`, Buffer.from([0xff, 0xfe])), name).toBeNull()
    put('/usr/lib/NetworkManager/system-connections/x.nmconnection', '[ipv4]\nmethod=manual\n')
    expect(refusal()).toBe('build_fixed_network')
    mkdirSync(at(PROFILES), { recursive: true })
    symlinkSync('/dev/null', at(`${PROFILES}/x.nmconnection`))
    expect(refusal()).toBeNull()
  })
})

describe('a fixed network, in systemd-networkd', () => {
  it.each([
    ['a.network', '[Match]\nName=en*\n[Network]\nAddress=10.0.0.5/24\n'],
    ['a.network', '[Match]\nName=en*\n[Address]\nAddress = 2001:db8::5/64\n'],
    ['a.network', '[Network]\nAddress=\\\n# home\n10.0.0.5/24\n'],
    ['a.network', '[Network]\n# home \\\nAddress=10.0.0.5/24\n'],
    ['a.network', '[Match]\nName=lo ens18\n[Network]\nAddress=10.0.0.5/24\n'],
    ['a.network', `[Match]\nMACAddress=${MAC}\n[Network]\nDHCP=yes\n`],
    ['a.network', '[Match]\nPermanentMACAddress=5254.0012.3456\n[Network]\nDHCP=yes\n'],
    ['a.network', `[Match]\nName=en*\n[Link]\nMACAddress=${MAC}\n`],
    ['a.network.d/x.conf', '[Network]\nAddress=10.0.0.5/24\n'],
    ['a.link', `[Match]\nMACAddress=${MAC}\n[Link]\nName=lan0\n`],
    ['a.link', `[Match]\nPermanentMACAddress=${MAC}\n[Link]\nName=lan0\n`],
    ['a.link', `[Match]\nOriginalName=*\n[Link]\nMACAddress=${MAC}\n`],
    ['a.netdev', `[NetDev]\nName=br0\nKind=bridge\nMACAddress=${MAC}\n`],
    ['a.network', '[Network]\nIPv6Token=static:::5\n'],
    ['a.network', '[Network]\nIPv6Token=::5\n'],
    ['a.network', '[IPv6AcceptRA]\nToken=::1a:2b:3c:4d\n'],
    ['a.network', '[DHCPPrefixDelegation]\nToken=static:::5\n'],
    ['a.network', '[DHCPv4]\nDUIDType=vendor\nDUIDRawData=00:00:ab:11:f9:2a:c2:77\n'],
    ['a.network', '[DHCPv6]\nDUIDRawData=aa:bb\n'],
    ['../networkd.conf', '[DHCPv4]\nDUIDRawData=aa:bb\n'],
    ['../networkd.conf.d/x.conf', '[DHCPv6]\nDUIDRawData=aa:bb\n'],
  ])('is refused: %s %j', (name, text) => {
    expect(having(`${UNITS}/${name}`, text)).toBe('build_fixed_network')
  })

  it.each([
    ['a.network', '[Match]\nName=en*\n[Network]\nDHCP=yes\n#Address=10.0.0.5/24\n;Address=10.0.0.5/24\nDNS=10.0.0.53\nGateway=10.0.0.1\n'],
    ['a.network', '[Match]\nName=lo\n[Network]\nAddress=10.9.9.9/32\n'],
    ['a.network', '[Match]\nName=en*\n[Network]\nAddress=\nDHCP=yes\n'],
    ['a.network', `[Match]\nName=vb-*\n[Network]\nAddress=0.0.0.0/28\nAddress=::/64\n[DHCPServerStaticLease]\nMACAddress=${MAC}\nAddress=10.0.0.9\n`],
    ['a.netdev', '[NetDev]\nName=br0\nKind=bridge\nMACAddress=none\n'],
    ['a.network', '[Network]\nIPv6Token=eui64\nIPv6Token=prefixstable\n[IPv6AcceptRA]\nToken=prefixstable:2002:da8:1::\nToken=\n'],
    ['a.network', '[DHCPv4]\nClientIdentifier=mac\nDUIDType=link-layer\nDUIDRawData=\n[DHCPv6]\nDUIDType=uuid\n'],
    ['../networkd.conf', '[Network]\n#SpeedMeter=no\n[DHCPv4]\nDUIDType=vendor\n#DUIDRawData=aa:bb\n'],
    ['a.network.example', '[Network]\nAddress=10.0.0.5/24\n'],
  ])('is not seen in what is none: %s %j', (name, text) => {
    expect(having(`${UNITS}/${name}`, text)).toBeNull()
  })
})

describe('a fixed network, in ifupdown', () => {
  it.each([
    'iface ens18 inet static\n  address 10.0.0.5/24\n  gateway 10.0.0.1', 'iface ens18 inet6 static', 'iface ens18 inet \\\n  static', '# home \\\niface ens18 inet static', 'iface ens18 inet manual\n  address 10.0.0.5',
    `iface ens18 inet dhcp\n  hwaddress ether ${MAC}`, `iface ens18 inet dhcp\n  hwaddress ${MAC}`, `iface br0 inet dhcp\n  bridge_ports ens18\n  bridge_hw ${MAC}`, `auto /mac/${MAC}/\niface ens18 inet dhcp`,
    'iface ens18 inet manual\n  up ip addr add 10.0.0.5/24 dev ens18', 'iface ens18 inet manual\n  up ifconfig ens18 10.0.0.5 up', 'source $HOME/net',
    ...['ip a a', 'ip a add', 'ip ad ad', 'ip address add', '/sbin/ip -4 addr r', 'ip -f inet a rep', 'ip addr c', 'ip addr change', 'ip addr chg'].map(c => `iface ens18 inet manual\n  up ${c} 10.0.0.5/24 dev ens18`),
    'iface ens18 inet manual\n  up ifconfig ens18 add 2001:db8::5/64', 'iface ens18 inet dhcp\n  client desk-1', 'iface ens18 inet6 auto\n  up ip token set ::5 dev ens18',
  ])('is refused: %j', text => {
    expect(having('/etc/network/interfaces.d/lan', text)).toBe('build_fixed_network')
    put(INTERFACES, `${LOOPBACK}${text}\n`)
    expect(refusal()).toBe('build_fixed_network')
  })

  it.each([
    '#iface ens18 inet static\n#  address 10.0.0.5/24', 'auto ens18\niface ens18 inet dhcp\n  hostname static\n  dns-nameservers 10.0.0.53', 'iface lo inet static\n  address 10.9.9.9/32\nauto lo:1\niface lo:1 inet static\n  address 10.9.9.8/32',
    'iface ens18 inet dhcp\n  hwaddress ether random', 'iface br0 inet dhcp\n  bridge_ports ens18\n  up ip route add 10.9.0.0/16 via 10.0.0.1', 'iface ens18 inet dhcp\n  up ip -6 route add 2001:db8:1:2:3:4:5:6 dev ens18', 'source /etc/network/nowhere/*\nsource /etc/network/interfaces',
    ...['ip a', 'ip addr show dev', 'ip a s', 'ip a flush dev', 'ip addr del 10.0.0.5/24 dev', 'ip r a default dev', 'ip link add link x name y type vlan id 5 dev', 'ip -6 route add default dev'].map(c => `iface ens18 inet dhcp\n  up ${c} ens18`),
  ])('is not seen in what is none: %j', text => {
    expect(having('/etc/network/interfaces.d/lan', text)).toBeNull()
  })

  it('is refused after loopback, and in a file that another one names', () => {
    put(INTERFACES, 'iface lo inet loopback\niface ens18 inet dhcp\n  address 10.0.0.5\n')
    expect(refusal()).toBe('build_fixed_network')
    put('/etc/network/more/lan', 'iface ens18 inet static\n')
    for (const line of ['source /etc/network/more/*', 'source more/l?n', 'source-directory /etc/network/more', 'source-directory more']) {
      put(INTERFACES, `${LOOPBACK}${line}\n`)
      expect(refusal(), line).toBe('build_fixed_network')
    }
  })
})

describe('an identity written by hand for the clients of ifupdown', () => {
  it.each([
    'send dhcp-client-identifier "desk-1";', 'send dhcp-client-identifier 1:0:a0:24:ab:fb:9c;', 'interface "ens18" {\n  send\n    dhcp-client-identifier\n    "a#b";\n}', 'send dhcp-client-identifier = "desk-1";', 'send dhcp-client-identifier = concat("desk", "1");',
    'send dhcp-client-identifier = "hardware-desk";', 'send dhcp-client-identifier = concat("my hardware", "x");',
    'send dhcp6.client-id 00:04:aa:bb;', 'lease {\n  interface "ens18";\n  fixed-address 10.0.0.5;\n}', `interface "ens18" { hardware ethernet ${MAC}; }`, 'include "/etc/dhcp/mine";', 'send host-name "a # b"; send dhcp-client-identifier "x";',
  ])('is refused in dhclient.conf: %j', text => {
    expect(having('/etc/dhcp/dhclient.conf', `${text}\n`)).toBe('build_fixed_network')
  })

  it.each([
    // As Debian installs it.
    'option rfc3442-classless-static-routes code 121 = array of unsigned integer 8;\n\nsend host-name = gethostname();\nrequest subnet-mask, broadcast-address, time-offset, routers,\n\tdhcp6.name-servers, dhcp6.domain-search, dhcp6.fqdn, dhcp6.sntp-servers,\n\tnetbios-name-servers;\n\n#send dhcp-client-identifier 1:0:a0:24:ab:fb:9c;\n#send dhcp-lease-time 3600;\n#lease {\n#  fixed-address 192.5.5.213;\n#}\n',
    'send dhcp-client-identifier = hardware;', 'send dhcp-client-identifier = concat(00, hardware);', 'request dhcp-client-identifier, routers;\nalso request dhcp-client-identifier;', 'timeout 60; # send dhcp-client-identifier "x";',
  ])('is not seen in a dhclient.conf without one: %j', text => {
    expect(having('/etc/dhcp/dhclient.conf', text)).toBeNull()
  })

  it.each([
    'interface ens18\nstatic ip_address=10.0.0.5/24\nstatic routers=10.0.0.1', '  static ip6_address=fd51::5/64', 'static ip_address = 10.0.0.5/24', 'clientid desk-1', 'clientid 01:02:03', 'duid 00:04:aa:bb', 'inform 10.0.0.5/24', 'slaac token ::5', 'static \\\nip_address=10.0.0.5/24',
  ])('is refused in dhcpcd.conf: %j', text => {
    expect(having('/etc/dhcpcd.conf', `${text}\n`)).toBe('build_fixed_network')
  })

  it.each([
    // As Debian installs it, with what may be uncommented there.
    '# A sample configuration for dhcpcd.\n#hostname\nclientid\n# or\nduid\npersistent\nvendorclassid\noption domain_name_servers, domain_name, domain_search\noption classless_static_routes\noption interface_mtu\nrequire dhcp_server_identifier\nslaac private\n#interface eth0\n#static ip_address=192.168.0.10/24\n',
    'clientid ""', 'duid uuid', 'duid ll', 'duid lt', 'static ip_address=', 'static domain_name_servers=10.0.0.53', 'slaac hwaddr', 'inform',
  ])('is not seen in a dhcpcd.conf without one: %j', text => {
    expect(having('/etc/dhcpcd.conf', text)).toBeNull()
  })
})

describe('a drive for cloud-init', () => {
  const WRITTEN: [string, string][] = [
    ['/etc/netplan/50-cloud-init.yaml', `network:\n  version: 2\n  ethernets:\n    eth0:\n      match:\n        macaddress: "${MAC}"\n      addresses:\n      - "10.0.0.5/24"\n      set-name: "eth0"\n`],
    [`${PROFILES}/cloud-init-eth0.nmconnection`, `[ipv4]\nmethod=manual\naddress1=10.0.0.5/24\n[ethernet]\nmac-address=${MAC}\n`],
    [`${PROFILES}/cloud-init.nmconnection`, '[ipv4]\nmethod=manual\n'],
    [`${UNITS}/10-cloud-init-eth0.network`, `[Match]\nMACAddress=${MAC}\n[Network]\nAddress=10.0.0.5/24\n`],
    ['/etc/network/interfaces.d/50-cloud-init', 'auto eth0\niface eth0 inet static\n    address 10.0.0.5/24\n'],
  ]
  beforeEach(() => command('cloud-init'))

  it.each(WRITTEN)('makes nothing of what cloud-init wrote, and will write again: %s', (path, text) => {
    expect(having(path, text, true)).toBeNull()
    expect(having(path, text, false)).toBe('build_fixed_network')
  })

  it.each([
    '/etc/netplan/60-lan.yaml', '/etc/netplan/50-cloud-init-lan.yaml', '/usr/lib/netplan/50-cloud-init.yaml', `${PROFILES}/lan.nmconnection`, `${PROFILES}/my-cloud-init.nmconnection`, `${UNITS}/20-lan.network`, `${UNITS}/10-cloud-init-lan.link`, '/etc/network/interfaces.d/lan', INTERFACES,
  ])('still counts what the administrator wrote: %s', path => {
    const text = path.includes('netplan') ? WRITTEN[0][1] : path.includes('NetworkManager') ? WRITTEN[1][1] : path.includes('systemd') ? WRITTEN[3][1] : WRITTEN[4][1]
    expect(having(path, text, true)).toBe('build_fixed_network')
  })

  it.each([
    ['is turned off', () => put('/etc/cloud/cloud-init.disabled', '')],
    ['may not write the network', () => put('/etc/cloud/cloud.cfg.d/99-disable-network-config.cfg', 'network: {config: disabled}\n')],
    ['may not, in JSON', () => put('/etc/cloud/cloud.cfg.d/99-x.cfg', '{"network": {"config": "disabled"}}\n')],
    ['may not, in JSON, after something else', () => put('/etc/cloud/cloud.cfg.d/99-x.cfg', '# x\n{"users": [], "network": {"config": "disabled"}}\n')],
    ['may not, in brackets', () => put('/etc/cloud/cloud.cfg.d/99-x.cfg', "--- {users: [],\n 'network': {config: disabled}}\n")],
    ['may not, further from the margin', () => put('/etc/cloud/cloud.cfg.d/99-x.cfg', '\n# x\n  users: []\n  network: {config: disabled}\n')],
    ['has a network of its own', () => put('/etc/cloud/cloud.cfg', 'users: []\nnetwork:\n  version: 2\n')],
    ['is not there any more', () => rmSync(at('/usr/bin/cloud-init'))],
  ])('counts what cloud-init wrote when it %s', (_why, change) => {
    change()
    expect(having(...WRITTEN[0], true)).toBe('build_fixed_network')
  })

  it('is not taken away by the settings that come with cloud-init', () => {
    put('/etc/cloud/cloud.cfg', '# network: x\nsystem_info:\n  distro: debian\n  network:\n    renderers: [netplan, eni]\n')
    put('/etc/cloud/cloud.cfg.d/90_dpkg.cfg', '# to update this file, run dpkg-reconfigure cloud-init\ndatasource_list: [ NoCloud, ConfigDrive ]\n')
    put('/etc/cloud/cloud.cfg.d/99-proxcenter-vdi.cfg', 'preserve_hostname: true\n')
    put('/etc/cloud/cloud.cfg.d/empty.cfg', '# nothing\n')
    expect(having(...WRITTEN[0], true)).toBeNull()
  })
})

describe('its time limit', () => {
  it('ends the command it was waiting for too', () => {
    put('/usr/bin/grdctl', `#!/bin/sh\necho $$ > '${root}/pid'\nexec /usr/bin/sleep 300\n`, 0o755)
    const script = LINUX_SOURCE_SCRIPT.replace(/^ROOT = ''$/m, `ROOT = ${JSON.stringify(root)}`)
    const short = script.replace('signal.alarm(50)', 'signal.alarm(1)')
    expect(short).not.toBe(script)
    const r = spawnSync('/usr/bin/python3', ['-I', '-c', short], { input: '{"cloudDrive":false}', encoding: 'utf8', env: {} as NodeJS.ProcessEnv, timeout: 20_000 })
    const pid = Number(readFileSync(at('pid'), 'utf8'))
    expect(pid).toBeGreaterThan(1)
    const left = existsSync(`/proc/${pid}`)
    if (left) process.kill(pid, 'SIGKILL')
    expect(left).toBe(false)
    expect([r.status, r.stdout, r.stderr]).toEqual([1, '', ''])
  })
})

describe('a script made smaller', () => {
  it('is the same program', () => {
    const tree = (script: string) => {
      const r = spawnSync('/usr/bin/python3', ['-I', '-c', 'import ast, sys\nprint(ast.dump(ast.parse(sys.stdin.read())))'], { input: script, encoding: 'utf8' })
      expect(r.stderr).toBe('')
      return r.stdout
    }
    for (const script of [LINUX_STATE_SCRIPT, LINUX_IDENTITY_SCRIPT, LINUX_LOGOFF_SCRIPT]) {
      expect(packed(script).length).toBeLessThan(script.length)
      expect(tree(packed(script))).toBe(tree(script))
    }
    // Signs, quotes and words where a space may go, may not, or is of a text.
    const odd = String.raw`def f(a, *b, c = 'x , y = "z" ', **d):
    e = [n - 1 for n in (1, 2) if n not in {3} or not -n] if a else "it's : (a , b)"
    return r'\\' + ' = ' + c % (a, 'b' if e else "\" , '") if 'g' in d else lambda *h, i = 1: h [0] << 2 | ~ i ** 2
`
    expect(tree(packed(odd))).toBe(tree(odd))
  })

  it('is not made of a text of several lines, which it would change, nor of another indent than four spaces', () => {
    for (const odd of ["a = '''\n    # b\n'''\n", 'a = """b"""\n', "a = 'b \\\n    c'\n", 'if a:\n  b()\n', 'if a:\n\tb()\n']) expect(() => packed(odd), odd).toThrow('cannot be packed')
  })
})
