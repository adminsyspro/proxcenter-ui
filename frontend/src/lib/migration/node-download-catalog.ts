/**
 * Every file a migration preparation downloads onto a Proxmox node (ui#1486),
 * as the migration dialog lists them for a node without direct Internet
 * access: where to fetch each one, its pinned SHA-256, where to copy it.
 */
import { MINGW_SRVANY_RPM, type NodeDownload, VIRTIO_WIN_ISO } from "./node-downloads"
import { NTFS_COMPRESSION_PLUGIN_SOURCE } from "./ntfs-compression-plugin"
import { VIRT_V2V_BACKPORT_DEB } from "./virt-v2v-backport"
import { OPENVDDK_KIT, OPENVDDK_KIT_URL } from "./warm/vddk-library"

/** What "Prepare this node" (warm migration) downloads, besides apt. */
export const WARM_NODE_DOWNLOADS: readonly NodeDownload[] = [
  { file: OPENVDDK_KIT.file, url: OPENVDDK_KIT_URL, sha256: OPENVDDK_KIT.sha256, dest: "/root/" },
]

/** What installing the conversion tools (cold migration) downloads, besides apt. */
export const COLD_NODE_DOWNLOADS: readonly NodeDownload[] = [
  MINGW_SRVANY_RPM,
  NTFS_COMPRESSION_PLUGIN_SOURCE,
  VIRT_V2V_BACKPORT_DEB,
  VIRTIO_WIN_ISO,
]
