// PURE data modules: imported by BOTH the proxy (D7) and
// principal.ts (D8). NO DB access, ever.
import { WRITE_SCOPE_IDS } from "../scopes"
import { CONN, type AllowlistEntry, type BodyOrQueryField, type GuestScopeSpec } from "./types"

// ── VM / container domain (spec 5) ──────────────────────────────────────────
const GUEST = `${CONN}/guests/{type}/{node}/{vmid}`
const GUEST_FILE = "src/app/api/v1/connections/[id]/guests/[type]/[node]/[vmid]"
const GUEST_SCOPE: GuestScopeSpec = { connection: "id", node: "node", type: "type", vmid: "vmid" }
const VM_KEY = "/api/v1/guests/{vmid}"
const VM_KEY_FILE = "src/app/api/v1/guests/[vmid]"
/** GET neighbours of the VM write routes: the read scope or any VM write scope. */
export const VM_READ_SCOPES = ["vms:read", "vms:power", "vms:write", "vms:snapshot", "vms:migrate", "vms:delete"]
const NIC_IDENTITY_PERMISSIONS = ["vm.config.nic.mac", "vm.config.nic.vlan"]
const VM_POWER_ACTIONS = ["start", "stop", "shutdown", "reboot", "reset", "suspend", "resume"] as const
const TARGET_CONNECTION = [{ source: "body", field: "targetConnectionId" }] satisfies BodyOrQueryField[]

type GuestEntry = Omit<AllowlistEntry, "connectionSegment" | "guestScope" | "tag" | "routeFile"> & { file: string }

/** A route under /connections/{id}/guests/{type}/{node}/{vmid}, confined to the vDC guests. */
function guestEntry({ file, ...entry }: GuestEntry, guestScope: GuestScopeSpec = GUEST_SCOPE): AllowlistEntry {
  return { ...entry, tag: "VMs", connectionSegment: "id", guestScope, routeFile: `${GUEST_FILE}${file}/route.ts` }
}

type VmKeyEntry = Omit<AllowlistEntry, "vmKeySegment" | "guestScope" | "routeFile"> & { file: string }

/** A route under /guests/{vmid}, where {vmid} is the composite key connId:type:node:vmid. */
function vmKeyEntry({ file, ...entry }: VmKeyEntry): AllowlistEntry {
  return { ...entry, vmKeySegment: "vmid", guestScope: { vmKey: "vmid" }, routeFile: `${VM_KEY_FILE}${file}/route.ts` }
}

export const VM_ENTRIES: AllowlistEntry[] = [
  {
    id: "vm-create",
    method: "POST",
    tag: "VMs",
    pattern: `${CONN}/guests/{type}/{node}`,
    requiredScopes: ["vms:write"],
    connectionSegment: "id",
    secondaryPermissions: NIC_IDENTITY_PERMISSIONS,
    routeFile: "src/app/api/v1/connections/[id]/guests/[type]/[node]/route.ts",
    summary: "Create a VM or a container",
    description:
      "Creates a QEMU VM ({type} = qemu) or an LXC container ({type} = lxc) on {node}. The body is the Proxmox create parameter set, forwarded once the vDC rules have run: a vDC tenant gets its pool, CPU policy, storage, network and quota enforced, and an IPAM address injected on managed bridges. Setting a NIC MAC or VLAN as a vDC tenant also needs vm.config.nic.mac / vm.config.nic.vlan, which no scope grants.",
    requestSchemaRef: "VmCreateRequest",
    responseSchemaRef: "VmCreateResponse",
  },
  guestEntry({
    id: "vm-config-get",
    method: "GET",
    file: "/config",
    pattern: `${GUEST}/config`,
    requiredScopes: VM_READ_SCOPES,
    summary: "Guest configuration",
    description:
      "The effective Proxmox configuration of the guest, with `pending` listing the changes that wait for a reboot. When the guest has moved to another node of the cluster since the URL was built, the configuration is read from its current node and `movedTo` names it. The `description` comes without the encrypted secure notes block if the guest carries one.",
    responseSchemaRef: "VmConfigResponse",
  }, { ...GUEST_SCOPE, allowMovedNode: true }),
  guestEntry({
    id: "vm-status",
    method: "GET",
    file: "/status",
    pattern: `${GUEST}/status`,
    requiredScopes: VM_READ_SCOPES,
    summary: "Guest power status",
    description:
      "The live status of the guest (`running`, `stopped`, `paused`...) read from Proxmox, with its uptime and usage. Unlike GET /api/v1/vms, it reflects a power change at once. When the guest has moved to another node of the cluster, it is read there and `movedTo` names it; a guest in no node of the cluster is 404.",
    responseSchemaRef: "VmStatusResponse",
  }, { ...GUEST_SCOPE, allowMovedNode: true }),
  guestEntry({
    id: "vm-config-update",
    method: "PUT",
    file: "/config",
    pattern: `${GUEST}/config`,
    requiredScopes: ["vms:write"],
    secondaryPermissions: NIC_IDENTITY_PERMISSIONS,
    summary: "Update the guest configuration",
    description:
      "Writes the given Proxmox configuration keys (CPU, memory, disks, NICs, options, cloud-init, `delete`, `revert`). Keys the route does not forward for this guest type are dropped. Answers 202 with `pending: true` when the Proxmox task outlives the request; follow its UPID. Changing a NIC MAC or VLAN as a vDC tenant also needs vm.config.nic.mac / vm.config.nic.vlan, which no scope grants.",
    requestSchemaRef: "VmConfigUpdateRequest",
    responseSchemaRef: "VmConfigUpdateResponse",
  }),
  guestEntry({
    id: "vm-power",
    method: "POST",
    file: "/[action]",
    pattern: `${GUEST}/{action}`,
    requiredScopes: ["vms:power"],
    segmentEnum: { action: VM_POWER_ACTIONS },
    summary: "Power action on a guest",
    description: "Starts, stops (hard), shuts down (ACPI), reboots, resets, suspends or resumes the guest. No body.",
    responseSchemaRef: "VmPowerResponse",
  }),
  {
    id: "vm-nextid",
    method: "GET",
    tag: "VMs",
    pattern: `${CONN}/cluster/nextid`,
    requiredScopes: VM_READ_SCOPES,
    connectionSegment: "id",
    routeFile: "src/app/api/v1/connections/[id]/cluster/nextid/route.ts",
    summary: "Next free VMID",
    description:
      "The next free VMID for a create or a clone. A tenant with a VMID range gets one inside its range, unique across all its clusters (503 when one of them cannot be reached, so a duplicate cannot hide). With `vmid`, tells whether that VMID is free without reserving it.",
    queryParams: [
      { name: "vmid", description: "Check this VMID instead of picking one" },
      { name: "targetVdcId", description: "Provider only: pick inside the VMID range of this vDC's tenant" },
    ],
    responseSchemaRef: "VmNextIdResponse",
  },
  guestEntry({
    id: "vm-clone",
    method: "POST",
    file: "/clone",
    pattern: `${GUEST}/clone`,
    requiredScopes: ["vms:write"],
    summary: "Clone a guest",
    description:
      "Clones the guest (or a template) to `newid`. Other Proxmox clone parameters pass through. A vDC tenant clone stays in its pool, storages and quota. Once the task ends, read the clone config: `provisioning` tells when the clone still sets up its IPAM addresses, storage QoS or HA.",
    requestSchemaRef: "VmCloneRequest",
    responseSchemaRef: "VmTaskMessageResponse",
  }),
  guestEntry({
    id: "vm-template",
    method: "POST",
    file: "/template",
    pattern: `${GUEST}/template`,
    requiredScopes: ["vms:write"],
    summary: "Convert a guest to a template",
    description: "Irreversible. The guest must be stopped. No body.",
    responseSchemaRef: "VmTaskMessageResponse",
  }),
  guestEntry({
    id: "vm-disk-resize",
    method: "POST",
    file: "/disk/resize",
    pattern: `${GUEST}/disk/resize`,
    requiredScopes: ["vms:write"],
    summary: "Resize a guest disk",
    description: "Grows a disk (e.g. size `+10G`). A vDC tenant growth counts against its storage quota.",
    requestSchemaRef: "VmDiskResizeRequest",
    responseSchemaRef: "VmSuccessTaskResponse",
  }),
  guestEntry({
    id: "vm-disk-move",
    method: "POST",
    file: "/disk/move",
    pattern: `${GUEST}/disk/move`,
    requiredScopes: ["vms:write"],
    summary: "Move a guest disk to another storage",
    description: "Moves a disk to `storage`. A vDC tenant may only target its own writable storages, within quota.",
    requestSchemaRef: "VmDiskMoveRequest",
    responseSchemaRef: "VmSuccessTaskResponse",
  }),
  guestEntry({
    id: "vm-unlock-get",
    method: "GET",
    file: "/unlock",
    pattern: `${GUEST}/unlock`,
    requiredScopes: VM_READ_SCOPES,
    summary: "Guest lock state",
    description: "Whether the guest carries a Proxmox lock (backup, migrate, snapshot, ...) and which one.",
    responseSchemaRef: "VmLockStateResponse",
  }),
  guestEntry({
    id: "vm-unlock",
    method: "POST",
    file: "/unlock",
    pattern: `${GUEST}/unlock`,
    requiredScopes: ["vms:write"],
    summary: "Remove the lock of a guest",
    description: "Runs `qm unlock` / `pct unlock` on the node over SSH. A guest that is not locked answers `unlocked: false`. No body.",
    responseSchemaRef: "VmUnlockResponse",
  }),
  guestEntry({
    id: "vm-migrate",
    method: "POST",
    file: "/migrate",
    pattern: `${GUEST}/migrate`,
    requiredScopes: ["vms:migrate"],
    summary: "Migrate a guest to another node of its cluster",
    description: "Intra-cluster migration to `target`. Refused while snapshots block the migration, and with a `targetstorage` that Proxmox VE would silently drop: an HA-managed guest (409 `TARGET_STORAGE_NEEDS_DISK_MOVE` names the disks to move first with the disk move endpoint) or volumes held by a replication job (409 `TARGET_STORAGE_NOT_APPLICABLE`).",
    requestSchemaRef: "VmMigrateRequest",
    responseSchemaRef: "VmSuccessTaskResponse",
  }),
  guestEntry({
    id: "vm-remote-migrate",
    method: "POST",
    file: "/remote-migrate",
    pattern: `${GUEST}/remote-migrate`,
    requiredScopes: ["vms:migrate"],
    secondaryPermissions: ["vm.delete", "node.manage"],
    secondaryConnections: TARGET_CONNECTION,
    summary: "Migrate a guest to another cluster",
    description:
      "Cross-cluster migration (Proxmox remote_migrate) of a QEMU VM ({type} = qemu) or an LXC container ({type} = lxc). A container never moves live: a running one is stopped, copied, then started on the target. `targetConnectionId` must also be inside the token perimeter. Refused with 409 `TARGET_TUNNEL_TOO_OLD` when the source runs Proxmox VE 9.3 and the target node an older version, and with 409 `CONTAINER_IN_VDC` for a container of a vDC. `delete: true` also needs vm.delete on the guest (scope `vms:delete`), else 403. `restore` that puts back an HA resource or a replication job needs node.manage on the source connection, and on the target one when it recreates them there; what goes back on the source always concerns the migrated guest. Reserved to the provider and to the MSP tenant that owns both connections.",
    requestSchemaRef: "VmRemoteMigrateRequest",
    responseSchemaRef: "VmRemoteMigrateResponse",
  }),
  guestEntry({
    id: "vm-remote-migrate-check",
    method: "POST",
    file: "/remote-migrate/check",
    pattern: `${GUEST}/remote-migrate/check`,
    requiredScopes: ["vms:migrate"],
    secondaryPermissions: ["vm.delete"],
    secondaryConnections: TARGET_CONNECTION,
    summary: "Preflight a cross-cluster migration",
    description:
      "Validates a cross-cluster migration before launching it: blocking errors and warnings (HA, replication, snapshots, CPU, storage, bridge, VMID collision, a Proxmox VE 9.3 source with an older target; for a container, mount points bound to the node, storage copy format, vDC membership and the restart it goes through). Changes nothing. `targetConnectionId` must also be inside the token perimeter.",
    requestSchemaRef: "VmRemoteMigrateCheckRequest",
    responseSchemaRef: "VmRemoteMigrateCheckResponse",
  }),
  guestEntry({
    id: "vm-remote-migrate-prepare-get",
    method: "GET",
    file: "/remote-migrate/prepare",
    pattern: `${GUEST}/remote-migrate/prepare`,
    requiredScopes: VM_READ_SCOPES,
    summary: "Cross-cluster migration prerequisites of a VM (empty for a container)",
    description: "The HA resource, replication jobs, snapshots and Site Recovery jobs that stand in the way of a cross-cluster migration.",
    responseSchemaRef: "VmMigratePrerequisitesResponse",
  }),
  guestEntry({
    id: "vm-remote-migrate-prepare",
    method: "POST",
    file: "/remote-migrate/prepare",
    pattern: `${GUEST}/remote-migrate/prepare`,
    requiredScopes: ["vms:migrate"],
    secondaryPermissions: ["vm.snapshot", "node.manage"],
    summary: "Clear cross-cluster migration prerequisites",
    description:
      "Captures, then removes, the requested blockers of a VM: HA resource and replication jobs (also need node.manage on the connection) and the named snapshots (also need vm.snapshot, irreversible). The capture is returned so the migration can restore it. Answers 400 for a container: its prerequisites are removed from the container itself.",
    requestSchemaRef: "VmRemoteMigratePrepareRequest",
    responseSchemaRef: "VmRemoteMigratePrepareResponse",
  }),
  guestEntry({
    id: "vm-remote-migrate-shared-storage",
    method: "POST",
    file: "/remote-migrate/shared-storage",
    pattern: `${GUEST}/remote-migrate/shared-storage`,
    requiredScopes: ["vms:migrate"],
    secondaryConnections: TARGET_CONNECTION,
    summary: "Prove a storage shared with another cluster",
    description:
      "Tells whether a guest can move to another cluster without copying its disks: for each storage of the guest, a 4 MiB probe volume is allocated on the source, looked for on the target storages of the same type, then removed. A storage name proves nothing. `targetConnectionId` must also be inside the token perimeter.",
    requestSchemaRef: "VmRemoteMigrateSharedStorageRequest",
    responseSchemaRef: "VmRemoteMigrateSharedStorageResponse",
  }),
  guestEntry({
    id: "vm-remote-migrate-handover",
    method: "POST",
    file: "/remote-migrate/handover",
    pattern: `${GUEST}/remote-migrate/handover`,
    requiredScopes: ["vms:migrate"],
    secondaryConnections: TARGET_CONNECTION,
    summary: "Move a stopped guest to another cluster without copying its disks",
    description:
      "For a stopped QEMU VM or container whose every disk sits on a storage the target cluster is proven to reach: the configuration file and firewall rules move over SSH (enabled on both connections), the source file is archived on its node before the target one is written, and the guest keeps its VMID. Refused with 409 before anything changes (GUEST_RUNNING, VMID_TAKEN, STORAGE_NOT_SHARED, SSH_REQUIRED...); a failure after the detach puts the source back. Reserved to the provider and to the MSP tenant that owns both connections.",
    requestSchemaRef: "VmRemoteMigrateHandoverRequest",
    responseSchemaRef: "VmRemoteMigrateHandoverResponse",
  }),
  guestEntry({
    id: "vm-delete",
    method: "DELETE",
    file: "",
    pattern: GUEST,
    requiredScopes: ["vms:delete"],
    summary: "Delete a guest",
    description: "Destroys the guest. It must be stopped and unlocked. Its IPAM addresses are released.",
    queryParams: [
      { name: "purge", description: "Set to '1' to also remove the guest from backup jobs, replication and HA" },
      { name: "destroy-unreferenced-disks", description: "Set to '1' to also destroy disks not referenced in the config. Not applied when a shared storage holds such a volume and another managed cluster has a guest with this VMID: the response lists those volumes in keptVolumes" },
    ],
    responseSchemaRef: "VmDeleteResponse",
  }),
  vmKeyEntry({
    id: "vm-notes-get",
    method: "GET",
    tag: "VMs",
    file: "/notes",
    pattern: `${VM_KEY}/notes`,
    requiredScopes: VM_READ_SCOPES,
    summary: "Guest notes",
    description: "The guest description (notes), without the encrypted secure notes block if it carries one. {vmid} is the composite key connId:type:node:vmid.",
    responseSchemaRef: "VmNotesResponse",
  }),
  vmKeyEntry({
    id: "vm-notes-update",
    method: "PUT",
    tag: "VMs",
    file: "/notes",
    pattern: `${VM_KEY}/notes`,
    requiredScopes: ["vms:write"],
    summary: "Update the guest notes",
    description: "Replaces the public notes of the guest; an encrypted secure notes block already there is kept. A write made on a config that changed meanwhile answers 409. {vmid} is the composite key connId:type:node:vmid.",
    requestSchemaRef: "VmNotesUpdateRequest",
    responseSchemaRef: "VmNotesUpdateResponse",
  }),
  vmKeyEntry({
    id: "vm-snapshots-list",
    method: "GET",
    tag: "Snapshots",
    file: "/snapshots",
    pattern: `${VM_KEY}/snapshots`,
    requiredScopes: VM_READ_SCOPES,
    summary: "Guest snapshots",
    description: "Snapshots of the guest, newest first. {vmid} is the composite key connId:type:node:vmid.",
    responseSchemaRef: "VmSnapshotsResponse",
  }),
  vmKeyEntry({
    id: "vm-snapshot-create",
    method: "POST",
    tag: "Snapshots",
    file: "/snapshots",
    pattern: `${VM_KEY}/snapshots`,
    requiredScopes: ["vms:snapshot"],
    summary: "Take a snapshot",
    description: "Takes a snapshot of the guest. `vmstate` (QEMU only) also saves the RAM. {vmid} is the composite key connId:type:node:vmid.",
    requestSchemaRef: "VmSnapshotCreateRequest",
    responseSchemaRef: "VmSnapshotTaskResponse",
  }),
  vmKeyEntry({
    id: "vm-snapshot-delete",
    method: "DELETE",
    tag: "Snapshots",
    file: "/snapshots",
    pattern: `${VM_KEY}/snapshots`,
    requiredScopes: ["vms:snapshot"],
    summary: "Delete a snapshot",
    description: "Deletes the snapshot named by `name`. {vmid} is the composite key connId:type:node:vmid.",
    queryParams: [
      { name: "name", description: "Snapshot name", required: true },
      { name: "wait", description: "Set to '1' to answer once the Proxmox task has finished" },
    ],
    responseSchemaRef: "VmSnapshotTaskResponse",
  }),
  vmKeyEntry({
    id: "vm-snapshot-rollback",
    method: "POST",
    tag: "Snapshots",
    file: "/snapshots/[snapname]",
    pattern: `${VM_KEY}/snapshots/{snapname}`,
    requiredScopes: ["vms:snapshot"],
    summary: "Roll a guest back to a snapshot",
    description: "Rolls the guest back to {snapname}. No body. {vmid} is the composite key connId:type:node:vmid.",
    responseSchemaRef: "VmSnapshotTaskResponse",
  }),
  vmKeyEntry({
    id: "vm-snapshot-update",
    method: "PUT",
    tag: "Snapshots",
    file: "/snapshots/[snapname]",
    pattern: `${VM_KEY}/snapshots/{snapname}`,
    requiredScopes: ["vms:snapshot"],
    summary: "Update a snapshot description",
    description: "Replaces the description of {snapname}. {vmid} is the composite key connId:type:node:vmid.",
    requestSchemaRef: "VmSnapshotUpdateRequest",
    responseSchemaRef: "VmSnapshotUpdateResponse",
  }),
  vmKeyEntry({
    id: "vm-tasks-list",
    method: "GET",
    tag: "Tasks",
    file: "/tasks",
    pattern: `${VM_KEY}/tasks`,
    requiredScopes: VM_READ_SCOPES,
    summary: "Recent tasks of a guest",
    description: "The last 50 Proxmox tasks of the guest on its node, newest first. {vmid} is the composite key connId:type:node:vmid.",
    responseSchemaRef: "VmTasksResponse",
  }),
  {
    id: "task-status",
    method: "GET",
    tag: "Tasks",
    pattern: "/api/v1/tasks/{connectionId}/{node}/{upid}",
    requiredScopes: WRITE_SCOPE_IDS,
    connectionSegment: "connectionId",
    routeFile: "src/app/api/v1/tasks/[connectionId]/[node]/[upid]/route.ts",
    summary: "Status of a Proxmox task",
    description:
      "Status, progress and log of the task {upid} started on {node}, as returned by every write that answers with a UPID. Poll it until `status` is `stopped`, then read `exitstatus` (`OK` on success) and `failureReason`. Any write scope opens it. A vDC tenant token only reads the tasks of its own guests.",
    queryParams: [
      { name: "summary", description: "Set to '1' to skip the log lines (the progress is still parsed from the log)" },
      { name: "log", description: "Set to '0' when only the outcome matters: no log lines, no progress, and the Proxmox log is read only for a failed task (its failureReason)" },
    ],
    responseSchemaRef: "TaskStatusResponse",
  },
]
