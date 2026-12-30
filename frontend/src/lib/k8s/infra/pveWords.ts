// The Proxmox identifiers ProxCenter writes into the commands it shows an
// administrator (pveum, pvesm) and into Proxmox API paths. Those commands are
// pasted as root on a Proxmox node, and several of their words come from
// outside: a PersistentVolume's volumeHandle is cluster data, a pasted token
// id is user input. A word that is not one of these never reaches a command.

/** A Proxmox user: name@realm. */
export const PVE_USER = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/
/** An API token id: name@realm!token. */
export const PVE_TOKEN_ID = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z0-9_-]+$/
/** A storage id. */
export const PVE_STORAGE = /^[A-Za-z][A-Za-z0-9._-]{0,99}$/
/** A node name (a host name label). */
export const PVE_NODE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
/** A volume name inside a storage (vm-9999-pvc-...). */
export const PVE_VOLUME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** A CSI volume whose node, storage and volume are all Proxmox identifiers. */
export const isPveVolume = (v: { zone: string; storage: string; volume: string }): boolean =>
  PVE_NODE.test(v.zone) && PVE_STORAGE.test(v.storage) && PVE_VOLUME.test(v.volume)

/** An identity whose user, token and targets can be written into a pveum command. */
export const isPveIdentity = (id: { pveUser: string; tokenId: string; storages: string[]; vmids: number[] }): boolean =>
  PVE_USER.test(id.pveUser) && PVE_TOKEN_ID.test(id.tokenId) && id.tokenId.startsWith(`${id.pveUser}!`)
  && id.storages.every(s => PVE_STORAGE.test(s)) && id.vmids.every(v => Number.isInteger(v) && v > 0)

/**
 * A volume the CSI driver made: it names every one of its disks
 * vm-9999-<pv name>, the PersistentVolume being pvc-<uuid>.
 */
const DRIVER_VOLUME = /^vm-9999-pvc-[A-Za-z0-9-]{1,64}$/
export const isDriverVolume = (v: { volume: string }): boolean => DRIVER_VOLUME.test(v.volume)
