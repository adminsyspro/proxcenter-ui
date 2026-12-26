// src/lib/vdc/guestParams.ts
// The Proxmox options a vDC tenant may set on a guest. A creation forwards its
// body, so its keys are held to a list: an option Proxmox adds later is not
// the tenant's until it is listed here. Storages, networks, quota and GPUs
// have their own guards.

const COMMON = [
  'vmid', 'node', 'pool', 'description', 'tags', 'onboot', 'protection', 'startup', 'start', 'template',
  'cores', 'cpulimit', 'cpuunits', 'memory', 'nameserver', 'searchdomain', 'storage', 'ostype',
]

const CREATE_KEYS = {
  qemu: new Set([
    ...COMMON, 'name', 'sockets', 'cpu', 'vcpus', 'numa', 'balloon', 'shares', 'boot', 'bootdisk', 'bios', 'machine', 'agent',
    'scsihw', 'vga', 'hotplug', 'tablet', 'localtime', 'startdate', 'freeze', 'kvm', 'acpi', 'autostart', 'reboot', 'keyboard',
    'smbios1', 'vmgenid', 'watchdog', 'vmstatestorage', 'rng0',
    'ciuser', 'cipassword', 'sshkeys', 'citype', 'ciupgrade', 'cicustom',
  ]),
  lxc: new Set([
    ...COMMON, 'hostname', 'swap', 'unprivileged', 'features', 'ostemplate', 'rootfs', 'password', 'ssh-public-keys', 'arch',
    'cmode', 'console', 'tty', 'timezone', 'entrypoint', 'env', 'restore',
  ]),
}

const CREATE_KEY_RE = {
  qemu: /^(?:net|ipconfig|scsi|virtio|ide|sata|efidisk|tpmstate|unused|hostpci|usb|serial|audio)\d+$/,
  lxc: /^(?:net|mp|unused)\d+$/,
}

/**
 * Options naming a device of the host, with the form that names none. A
 * resource mapping is a device of the host too, open to the whole cluster and
 * granted to no vDC: the provider attaches it.
 */
export const DEVICE_KEYS: Array<[RegExp, RegExp]> = [
  [/^serial\d+$/, /^socket$/],
  [/^usb\d+$/, /^spice(?:,usb3=\w+)?$/],
  [/^hostpci\d+$/, /^$/],
]

/**
 * The refusal of a body a vDC tenant writes to a guest, null when every option
 * is its own to set. On an update the caller has already dropped the keys it
 * does not forward, and a line the guest carries is left as it is.
 */
export function tenantGuestParamError(
  type: 'qemu' | 'lxc',
  body: Record<string, unknown>,
  { create = false, currentConfig }: { create?: boolean; currentConfig?: Record<string, unknown> | null } = {},
): { error: string; status: 400 | 403 } | null {
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'object') return { error: `${key}: expected a single value.`, status: 400 }
    if (create && !CREATE_KEYS[type].has(key) && !CREATE_KEY_RE[type].test(key)) return { error: `${key}: this option is not available in a vDC.`, status: 403 }
    if (type !== 'qemu' || String(value) === '' || (currentConfig && currentConfig[key] === value)) continue
    if (key === 'args') return { error: `${key}: this option is not available in a vDC.`, status: 403 }
    const device = DEVICE_KEYS.find(([keyRe]) => keyRe.test(key))
    if (device && !device[1].test(String(value).trim())) return { error: `${key}: a device of the host is attached by your provider.`, status: 403 }
  }

  return null
}
