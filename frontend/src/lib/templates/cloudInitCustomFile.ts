/**
 * Custom cloud-init file of a blueprint or a deployment (roadmap#289).
 *
 * The file is a snippet the administrator placed on a storage with the
 * `snippets` content type: ProxCenter never writes it (the Proxmox upload API
 * refuses snippets, and writing over SSH would put a root write on the
 * hypervisor). It only points the guest at it with `cicustom`:
 *
 * - `vendor` (default): Proxmox still generates the user-data (user, SSH keys,
 *   password, package upgrade) and hands the file over as vendor-data;
 * - `user`: the file replaces the generated user-data entirely.
 *
 * Checked on Proxmox VE 9.2: a `cicustom` naming a missing file is accepted by
 * the config API but breaks the cloud-init drive, so the guest cannot start.
 * A deployment checks the file is on the target node before creating anything.
 */

export const CUSTOM_FILE_SLOTS = ['vendor', 'user'] as const
export type CustomFileSlot = (typeof CUSTOM_FILE_SLOTS)[number]

/**
 * `<storage>:snippets/<file>`: a Proxmox storage id, then a plain file name.
 * No sub-folder, no `..`, and none of the characters that would let the value
 * smuggle another key into `cicustom` (`,` `=`) or break the form body.
 */
export const CUSTOM_FILE_PATTERN = /^[A-Za-z][A-Za-z0-9._-]*:snippets\/[A-Za-z0-9_][A-Za-z0-9._-]*$/

export const CUSTOM_FILE_MAX_LENGTH = 255

export function isValidCustomFile(value: string): boolean {
  return value.length <= CUSTOM_FILE_MAX_LENGTH && CUSTOM_FILE_PATTERN.test(value) && !value.includes('..')
}

/** The storage a valid custom file lives on. */
export function customFileStorage(value: string): string {
  return value.slice(0, value.indexOf(':'))
}

/** The `cicustom` value Proxmox expects, e.g. `vendor=local:snippets/base.yaml`. */
export function cicustomValue(file: string, slot: CustomFileSlot | undefined): string {
  return `${slot ?? 'vendor'}=${file}`
}

/**
 * Whether the snippet is on the node: one storage content read, made once per
 * deployment. A per-node storage (`local`) holds a different file set on each
 * node, so the check is always made on the node the guest is created on.
 */
export async function customFileOnNode(
  read: (path: string) => Promise<Array<{ volid?: unknown }> | null | undefined>,
  node: string,
  file: string,
): Promise<boolean> {
  const storage = customFileStorage(file)
  const items = await read(`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content?content=snippets`)
  return (items ?? []).some(item => item?.volid === file)
}
