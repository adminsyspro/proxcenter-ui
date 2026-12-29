/**
 * What of a VM reaches its host beside its own disks (roadmap#285). A clone
 * copies the disks, and keeps every other line of the config as it is: a folder,
 * a disk file or a device of the host would be the very same one for the copy,
 * which would start on it, and be cleaned there, while the source still has it.
 *
 * Only the config is read: no call is made here. In `args`, what is not known is refused.
 */
import type { VmConfig } from "./templateBuildCopy"

const plain = (value: string) => !/[/{]/.test(value)

/** The others open a file, or name something that another option opened: `memory-backend`, `pflash0`, `firmware`, `dumpdtb`... */
const MACHINE_KEYS = new Set([
  "type", "accel", "acpi", "graphics", "hpet", "i8042", "kernel-irqchip", "kernel_irqchip", "max-ram-below-4g", "mem-merge", "pic", "pit", "sata", "smbus", "smm", "usb", "vmport",
])
/** The type may come first, without its key. */
const machine = (value: string) =>
  value.split(",").every((item, i) => /^[\w.+-]+(=[\w.+:-]+)?$/.test(item) && ((i === 0 && !item.includes("=")) || MACHINE_KEYS.has(item.split("=")[0])))

/**
 * The options of QEMU that open nothing of the host, with what their value may
 * be; null for one that takes none. It has too many ways to open a file, by a
 * word, a device or JSON, to list those.
 */
const HARMLESS = new Map<string, ((value: string) => boolean) | null>([
  ["accel", plain],
  ["cpu", plain],
  ["enable-kvm", null],
  // A default of a device, `driver.property=value`; not of one that passes something of the host through.
  ["global", v => /^[\w-]+(\.[\w-]+)+=[\w.:+-]*$/.test(v) && !/^(vfio|vhost|usb-host)/i.test(v)],
  ["m", plain],
  ["M", machine],
  ["machine", machine],
  ["no-acpi", null],
  ["no-fd-bootchk", null],
  ["no-hpet", null],
  ["no-reboot", null],
  ["overcommit", plain],
  ["rtc", plain],
  // A date has slashes.
  ["smbios", v => /^type=\d+(,|$)/.test(v) && !/(^|,)\s*(file|path)\b/i.test(v)],
  ["smp", plain],
  ["uuid", plain],
  ["vga", plain],
])

/** The words of `args`, as Proxmox cuts them; null when they may be cut otherwise: a backslash, a quote without its end, a character that is not plain ASCII. */
function wordsOf(line: string): string[] | null {
  if (/[^\t\x20-\x7e]|\\/.test(line) || !/^(?:[^"']|"[^"]*"|'[^']*')*$/.test(line)) return null
  const words = line.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []
  return words.map(w => w.replace(/"([^"]*)"|'([^']*)'/g, (_m, double, single) => double ?? single))
}

function argsReachHost(line: string): boolean {
  const words = wordsOf(line)
  if (!words) return true
  for (let i = 0; i < words.length; i++) {
    // Anything but an option is the file of a disk.
    const name = /^--?([A-Za-z][\w-]*)$/.exec(words[i])?.[1]
    const accepts = name === undefined ? undefined : HARMLESS.get(name)
    if (accepts === undefined) return true
    if (accepts === null) continue
    const value = words[++i]
    if (!value || value.startsWith("-") || !accepts(value)) return true
  }
  return false
}

/** A port of the SPICE client, or an empty one: not a device nor a mapping of the host. */
const usbReachesHost = (value: string) => !value.split(",").every(o => o === "" || /^(host=)?spice$/i.test(o) || /^usb3=/.test(o))

/** Each kind of line that may name something of the host. */
const LINES: Array<[key: RegExp, reaches: (value: string) => boolean]> = [
  [/^args$/, argsReachHost],
  [/^virtiofs\d+$/, () => true],
  // A virtual GPU is made for each VM; a whole card may be the controller of a disk.
  [/^hostpci\d+$/, v => !/(^|,)mdev=[^,]/.test(v)],
  [/^usb\d+$/, usbReachesHost],
  [/^(serial|parallel)\d+$/, v => v !== "socket"],
  // A disk by its path, not by its storage. A CD drive only reads.
  [/^(scsi|virtio|ide|sata|efidisk|tpmstate)\d+$/, v => /(^|,)(file=)?\//.test(v) && !/(^|,)media=cdrom/.test(v)],
]

/** Would a copy of this VM share something of the host with it? */
export const reachesHost = (config: VmConfig): boolean =>
  Object.entries(config).some(([key, value]) => LINES.some(([line, reaches]) => line.test(key) && reaches(String(value ?? ""))))
