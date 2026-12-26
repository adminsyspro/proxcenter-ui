/**
 * VMDK descriptors read from a mounted ESXi datastore. A descriptor names the
 * files that hold the disk, and QEMU opens whatever it names. So QEMU is never
 * given the datastore's own: it gets one written here, from the fields below,
 * whose every file is in the folder of the VM.
 */

/**
 * Extents ESXi writes that QEMU reads as plain disk data. VMFSSPARSE is not
 * one: QEMU looks at the content of the file, and may take it for a descriptor
 * that names files of its own. The host serving the file can change it at any
 * time, so looking at it first proves nothing.
 */
const EXTENT_TYPES = new Set(["VMFS", "FLAT", "SESPARSE"])
const CREATE_TYPES = new Set(["vmfs", "vmfsSparse", "seSparse", "monolithicFlat"])
const NO_PARENT = "ffffffff"

/** Longest chain of snapshots read (ESXi allows 32). */
export const MAX_DESCRIPTOR_CHAIN = 64
/** ESXi descriptors are about 1 KB. */
export const MAX_DESCRIPTOR_BYTES = 65536

/** Whether a datastore name of the inventory is one folder of /vmfs/volumes: the source host writes it. */
export function isDatastoreName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\u0000-\u001f\u007f]/.test(name)
}

/** Whether a disk path of the inventory stays under its datastore and names a VMDK. */
export function isDatastoreDiskPath(path: string): boolean {
  return path.endsWith(".vmdk") && path.split("/").every(s => s !== "" && s !== "." && s !== "..") && !/[\u0000-\u001f\u007f]/.test(path)
}

/** A file of the same folder: a name, not a path. */
function sameFolderName(name: string): string {
  if (!name || name === "." || name === ".." || /[/\\"\u0000-\u001f\u007f]/.test(name)) {
    throw new Error(`The VMDK descriptor names a file outside the folder of the VM: ${JSON.stringify(name.slice(0, 200))}`)
  }

  return name
}

export interface ParsedDescriptor {
  createType: string
  cid: string
  parentCid: string
  /** The descriptor this snapshot is based on, in the same folder; null for a base disk. */
  parent: string | null
  extents: { sectors: string; type: string; file: string; offset?: string }[]
}

/** Read a descriptor, refusing anything a VM disk of an ESXi datastore does not hold. */
export function parseVmdkDescriptor(text: string): ParsedDescriptor {
  const lines = text.split(/\r?\n/).map(l => l.trim())
  if (!/^# *disk descriptorfile$/i.test(lines.find(Boolean) ?? "")) throw new Error("The VMDK file is not a text descriptor")

  const field = (name: string) => {
    const line = lines.find(l => l.toLowerCase().startsWith(`${name.toLowerCase()}=`))

    return line?.slice(name.length + 1).replace(/^"(.*)"$/, "$1")
  }
  const createType = field("createType") ?? ""
  if (!CREATE_TYPES.has(createType)) throw new Error(`Unsupported VMDK type: ${JSON.stringify(createType.slice(0, 60))}`)
  const cid = field("CID") ?? ""
  const parentCid = (field("parentCID") ?? NO_PARENT).toLowerCase()
  if (!/^[0-9a-f]{1,8}$/i.test(cid) || !/^[0-9a-f]{1,8}$/.test(parentCid)) throw new Error("The VMDK descriptor has no valid content id")

  const extents = lines.filter(l => /^(RW|RDONLY|NOACCESS)\s/i.test(l)).map(line => {
    const m = /^RW\s+([1-9]\d{0,15})\s+([A-Z]+)\s+"([^"]*)"(?:\s+(\d{1,15}))?$/.exec(line)
    if (m?.[2] === "VMFSSPARSE") throw new Error("This disk has a snapshot in the VMFSSPARSE format, which cannot be migrated over SSHFS. Consolidate the snapshots of the VM on the ESXi host, then start the migration again")
    if (!m || !EXTENT_TYPES.has(m[2])) throw new Error(`Unsupported VMDK extent: ${JSON.stringify(line.slice(0, 200))}`)

    return { sectors: m[1], type: m[2], file: sameFolderName(m[3]), ...(m[2] === "FLAT" ? { offset: m[4] ?? "0" } : {}) }
  })
  if (extents.length === 0) throw new Error("The VMDK descriptor names no disk data")

  return { createType, cid, parentCid, parent: parentCid === NO_PARENT ? null : sameFolderName(field("parentFileNameHint") ?? ""), extents }
}

/** The descriptor QEMU is given: data files in `folder`, the parent at `parentPath`. */
export function buildVmdkDescriptor(d: ParsedDescriptor, folder: string, parentPath: string | null): string {
  if (/["\u0000-\u001f\u007f]/.test(folder + (parentPath ?? ""))) throw new Error("A VMDK descriptor cannot name this folder")

  return [
    "# Disk DescriptorFile",
    "version=1",
    `CID=${d.cid}`,
    `parentCID=${d.parentCid}`,
    `createType="${d.createType}"`,
    ...(parentPath ? [`parentFileNameHint="${parentPath}"`] : []),
    "",
    "# Extent description",
    ...d.extents.map(e => `RW ${e.sectors} ${e.type} "${folder}/${e.file}"${e.offset === undefined ? "" : ` ${e.offset}`}`),
    "",
  ].join("\n")
}

/**
 * Copy the descriptor at `folder`/`name`, and the ones it is based on, to
 * `${localPrefix}-<n>.vmdk`. Each is read once and only its rewritten copy is
 * used after that. Returns the path to give QEMU.
 */
export async function stageVmdkDescriptors(a: {
  folder: string; name: string; localPrefix: string
  read: (path: string) => Promise<string>
  write: (path: string, content: string) => Promise<void>
}): Promise<string> {
  const chain: ParsedDescriptor[] = []
  const seen = new Set<string>()
  for (let name: string | null = a.name; name; name = chain[chain.length - 1].parent) {
    if (seen.has(name) || chain.length >= MAX_DESCRIPTOR_CHAIN) throw new Error("The VMDK descriptors do not form a chain of snapshots")
    seen.add(name)
    chain.push(parseVmdkDescriptor(await a.read(`${a.folder}/${name}`)))
  }
  const local = (n: number) => `${a.localPrefix}-${n}.vmdk`
  for (const [n, d] of chain.entries()) await a.write(local(n), buildVmdkDescriptor(d, a.folder, d.parent ? local(n + 1) : null))

  return local(0)
}
