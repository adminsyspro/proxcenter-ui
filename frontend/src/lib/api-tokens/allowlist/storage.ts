// PURE data modules: imported by BOTH the proxy (D7) and
// principal.ts (D8). NO DB access, ever.
import { CONN, type AllowlistEntry } from "./types"

// ── Storage domain (spec 5) ──────────────────────────────────────────────────
const NODE_STORAGE = `${CONN}/nodes/{node}/storage/{storage}`
const NODE_STORAGE_FILE = "connections/[id]/nodes/[node]/storage/[storage]"
/** GET neighbours of the storage write routes: the read scope or the write scope. */
const STORAGE_READ_SCOPES = ["storage:read", "storage:write"]
// These two need connection.manage, which storage:config alone among the parts of storage:write carries (issue #1637).
const STORAGE_CONFIG_READ_SCOPES = [...STORAGE_READ_SCOPES, "storage:config"]

type StorageEntry = Omit<AllowlistEntry, "tag" | "routeFile" | "connectionSegment"> & { file: string }

/** A storage route of a connection; `file` is its directory under src/app/api/v1. */
function storageEntry({ file, ...entry }: StorageEntry): AllowlistEntry {
  return { ...entry, connectionSegment: "id", tag: "Storage", routeFile: `src/app/api/v1/${file}/route.ts` }
}

export const STORAGE_ENTRIES: AllowlistEntry[] = [
  storageEntry({
    id: "storage-connection-list",
    method: "GET",
    file: "connections/[id]/storage",
    pattern: `${CONN}/storage`,
    requiredScopes: STORAGE_READ_SCOPES,
    summary: "Storages of a cluster",
    description:
      "The storages of the cluster with their capacity and configuration; a shared storage is one row listing every node that mounts it. Needs connection.view on the cluster (a storage write scope or nodes:read). A vDC tenant only sees the storages of its vDC.",
    responseSchemaRef: "ConnectionStoragesResponse",
  }),
  storageEntry({
    id: "storage-attach-pbs",
    method: "POST",
    file: "connections/[id]/storage",
    pattern: `${CONN}/storage`,
    requiredScopes: ["storage:write", "storage:config"],
    clusterObject: true,
    secondaryConnections: [{ source: "body", field: "pbsConnectionId" }],
    summary: "Add a storage to a cluster",
    description:
      "With `type: pbs` (the default), adds a `pbs:` storage pointing at a datastore of the PBS connection `pbsConnectionId`, which must also be inside the token perimeter; ProxCenter mints a PBS token scoped to that datastore for the cluster. With nfs, cifs, iscsi, lvm, rbd (external Ceph), cephfs, zfs (ZFS over iSCSI) or dir, adds that storage with its fields, contents, nodes and bandwidth limits; secrets are never returned. Answers 201. Not available to a vDC tenant token.",
    requestSchemaRef: "StorageCreateRequest",
    responseSchemaRef: "StorageCreateResponse",
  }),
  storageEntry({
    id: "storage-detach",
    method: "DELETE",
    file: "connections/[id]/storage/[storage]",
    pattern: `${CONN}/storage/{storage}`,
    requiredScopes: ["storage:write", "storage:config"],
    clusterObject: true,
    summary: "Remove a storage from a cluster",
    description:
      "A `pbs:` storage is detached and the PBS token ProxCenter minted for it revoked, unless another cluster still uses that token (`data.token` says which); the backups stay on the PBS. Any other storage is removed from storage.cfg, its data left in place: refused with 409 `STORAGE_IN_USE` while a guest volume sits on it, a backup job writes to it or another storage is built on it, and with 409 `STORAGE_USAGE_UNVERIFIED` when a node could not be read, unless `force=1`. Not available to a vDC tenant token.",
    queryParams: [{ name: "force", description: "1 removes it although a node could not be read", required: false }],
    responseSchemaRef: "StorageDetachResponse",
  }),
  storageEntry({
    id: "storage-config-read",
    method: "GET",
    file: "connections/[id]/storage/[storage]",
    pattern: `${CONN}/storage/{storage}`,
    requiredScopes: STORAGE_CONFIG_READ_SCOPES,
    clusterObject: true,
    summary: "Configuration of a cluster storage",
    description: "The storage.cfg entry of {storage}, without its secrets (password, keyring). Needs connection.manage. Not available to a vDC tenant token.",
    responseSchemaRef: "StorageConfigResponse",
  }),
  storageEntry({
    id: "storage-update",
    method: "PUT",
    file: "connections/[id]/storage/[storage]",
    pattern: `${CONN}/storage/{storage}`,
    requiredScopes: ["storage:write", "storage:config"],
    clusterObject: true,
    summary: "Edit a cluster storage",
    description:
      "Changes the contents, nodes, enabled flag, bandwidth limits and the editable fields of an nfs, cifs, iscsi, lvm, rbd, cephfs, zfs or dir storage; the fields Proxmox fixes at creation are ignored and a blank secret keeps the stored one. Not available to a vDC tenant token.",
    requestSchemaRef: "StorageUpdateRequest",
    responseSchemaRef: "StorageUpdateResponse",
  }),
  storageEntry({
    id: "storage-scan",
    method: "POST",
    file: "connections/[id]/nodes/[node]/storage-scan",
    pattern: `${CONN}/nodes/{node}/storage-scan`,
    requiredScopes: ["storage:write", "storage:config"],
    clusterObject: true,
    summary: "Test a storage target from a node",
    description:
      "Runs one Proxmox scan from {node}: NFS exports, CIFS shares (wrong credentials are reported), iSCSI targets, or the node's LVM volume groups. One scan at a time per node: 409 `SCAN_BUSY` while one runs, 504 `SCAN_TIMEOUT` after 20 s (the node may still be working on it). Not available to a vDC tenant token.",
    requestSchemaRef: "StorageScanRequest",
    responseSchemaRef: "StorageScanResponse",
  }),
  storageEntry({
    id: "storage-san-luns",
    method: "GET",
    file: "connections/[id]/nodes/[node]/san-luns",
    pattern: `${CONN}/nodes/{node}/san-luns`,
    requiredScopes: STORAGE_CONFIG_READ_SCOPES,
    clusterObject: true,
    summary: "SAN LUNs of an iSCSI storage seen from a node",
    description:
      "The LUNs {node} reaches through the target of the iSCSI storage `?storage=`, with their WWID, path health (`state`, `pathsActive`, `pathsTotal`) and what they already hold (`usage`: unused, lvm, partitions, other). Read from the SAN view of Proxmox VE 9.3; `data` is null on an older release. Needs connection.manage. Not available to a vDC tenant token.",
    responseSchemaRef: "StorageSanLunsResponse",
  }),
  storageEntry({
    id: "storage-content-delete",
    method: "DELETE",
    file: `${NODE_STORAGE_FILE}/content/[volid]`,
    pattern: `${NODE_STORAGE}/content/{volid}`,
    requiredScopes: ["storage:write", "storage:delete"],
    encodedSlashSegment: "volid",
    summary: "Delete a storage volume",
    description:
      "Deletes the volume {volid} (e.g. `local:iso/debian.iso`) from {storage} on {node}, URL-encoded as a single segment (`/` as %2F). On its writable storages, a vDC tenant token only deletes the files of its own tenant and the disks and backups of its own guests. Waits up to 20 s for the Proxmox deletion task: a failed task is returned as an error; a task still running then answers `pending: true` with its `upid`. Irreversible.",
    responseSchemaRef: "SuccessResponse",
  }),
  storageEntry({
    id: "storage-download-url",
    method: "POST",
    file: `${NODE_STORAGE_FILE}/download-url`,
    pattern: `${NODE_STORAGE}/download-url`,
    requiredScopes: ["storage:write", "storage:upload"],
    summary: "Download a file from a URL to a storage",
    description:
      "Has {node} fetch `url` into {storage} as `filename` (an ISO, a container template, an import image). The Proxmox token of the connection needs Datastore.AllocateTemplate on the storage and Sys.AccessNetwork on the node. A token may only name an http or https URL (else 403). Not available to a vDC tenant token: the node would fetch the URL from the provider network.",
    requestSchemaRef: "StorageDownloadUrlRequest",
    responseSchemaRef: "StorageTaskResponse",
  }),
  storageEntry({
    id: "storage-oci-tags",
    method: "GET",
    file: `${NODE_STORAGE_FILE}/oci-tags`,
    pattern: `${NODE_STORAGE}/oci-tags`,
    requiredScopes: ["storage:write", "storage:upload"],
    queryParams: [{ name: "reference", description: "OCI repository without a tag, e.g. nginx or registry.example.com:5000/team/app", required: true }],
    summary: "Tags of an OCI repository",
    description:
      "The tags of the OCI repository `reference`, read by {node} from the registry, to choose the image to pull into {storage}. Needs storage.upload on the storage, Proxmox VE 9.1 or later on the node (else 501) and Sys.AccessNetwork on the node for the Proxmox token of the connection. Not available to a vDC tenant token: the node would reach the registry from the provider network.",
    responseSchemaRef: "OciTagsResponse",
  }),
  storageEntry({
    id: "storage-oci-pull",
    method: "POST",
    file: `${NODE_STORAGE_FILE}/oci-pull`,
    pattern: `${NODE_STORAGE}/oci-pull`,
    requiredScopes: ["storage:write", "storage:upload"],
    summary: "Pull an OCI image into a storage",
    description:
      "Has {node} pull the OCI image `reference` (`repository:tag`) into {storage} as a container template, from which a container is then created. Needs storage.upload on the storage and Proxmox VE 9.1 or later on the node (else 501). The Proxmox token of the connection needs Datastore.AllocateTemplate on the storage and Sys.AccessNetwork on the node. Not available to a vDC tenant token: the node would reach the registry from the provider network.",
    requestSchemaRef: "OciPullRequest",
    responseSchemaRef: "StorageTaskResponse",
  }),
  storageEntry({
    id: "aplinfo-list",
    method: "GET",
    file: "connections/[id]/nodes/[node]/aplinfo",
    pattern: `${CONN}/nodes/{node}/aplinfo`,
    requiredScopes: STORAGE_READ_SCOPES,
    secondaryPermissions: ["vm.view"],
    summary: "Container templates available for download",
    description: "The container templates of the Proxmox online repository, as seen by {node}. Needs vm.view on the cluster (scope vms:read).",
    responseSchemaRef: "AplinfoResponse",
  }),
  storageEntry({
    id: "aplinfo-download",
    method: "POST",
    file: "connections/[id]/nodes/[node]/aplinfo",
    pattern: `${CONN}/nodes/{node}/aplinfo`,
    requiredScopes: ["storage:write", "storage:upload"],
    clusterObject: true,
    summary: "Download a container template",
    description: "Has {node} download the repository template `template` into `storage`. Not available to a vDC tenant token.",
    requestSchemaRef: "AplinfoDownloadRequest",
    responseSchemaRef: "StorageTaskResponse",
  }),
]
