// Request and response schemas of the VM / container entries (and task status).
import { UPID, STRINGS, taskStarted, dataObject } from "./shared"

const HA_CAPTURE = {
  type: ["object", "null"],
  properties: {
    sid: { type: "string" },
    state: { type: "string" },
    group: { type: "string" },
    comment: { type: "string" },
    maxRestart: { type: "number" },
    maxRelocate: { type: "number" },
    failback: { type: "number" },
    autoRebalance: { type: "number" },
  },
}

const REPLICATION_CAPTURE = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      guest: { type: "integer" },
      target: { type: "string" },
      schedule: { type: "string" },
      rate: { type: "number" },
      comment: { type: "string" },
      disable: { type: "number" },
    },
  },
}

const PREREQ_CAPTURE = {
  type: "object",
  description: "Prerequisites removed from the source guest, as captured before removal.",
  properties: { ha: HA_CAPTURE, replication: REPLICATION_CAPTURE, snapshotsDeleted: STRINGS },
}

export const VM_REQUEST_SCHEMAS: Record<string, Record<string, unknown>> = {
  VmCreateRequest: {
    type: "object",
    description:
      "Proxmox create parameters (qm create for qemu, pct create for lxc), forwarded as JSON once the vDC rules have run. A vDC tenant gets its pool and CPU model applied when absent.",
    required: ["vmid"],
    properties: {
      vmid: { type: ["integer", "string"], description: "New guest id" },
      pool: { type: "string", description: "Resource pool; required for a caller scoped to several pools" },
      name: { type: "string" },
      cores: { type: ["integer", "string"] },
      sockets: { type: ["integer", "string"] },
      memory: { type: ["integer", "string"], description: "MiB" },
      cpu: { type: "string" },
      nameserver: { type: "string" },
    },
    additionalProperties: true,
  },
  VmConfigUpdateRequest: {
    type: "object",
    description:
      "Proxmox configuration keys to write. QEMU: name, description, tags, onboot, protection, startup, cores, sockets, cpu, vcpus, cpulimit, cpuunits, numa, memory, balloon, shares, boot, bootdisk, bios, machine, agent, scsihw, vga, ostype, hotplug, tablet, localtime, freeze, kvm, acpi, startdate, vmstatestorage, args, cloud-init keys, netN, scsiN/virtioN/ideN/sataN, unusedN, hostpciN, usbN, ipconfigN, efidiskN, tpmstateN, serialN, audioN, rng0. LXC: hostname, description, tags, onboot, protection, startup, cores, cpulimit, cpuunits, memory, swap, unprivileged, features, netN, unusedN. Other keys are dropped.",
    properties: {
      delete: { type: "string", description: "Comma-separated keys to remove" },
      revert: { type: "string", description: "Comma-separated pending changes to undo" },
      baseTags: { type: "string", description: "The tags the caller read before the change, sent with `tags`: only the tags added or removed between the two lists are applied to the current ones" },
      digest: { type: "string", description: "Config digest the change was prepared on; required to stay current when an optical drive changes" },
    },
    additionalProperties: true,
  },
  VmCloneRequest: {
    type: "object",
    description: "Other Proxmox clone parameters pass through.",
    required: ["newid"],
    properties: {
      newid: { type: ["integer", "string"], minimum: 100, description: "Id of the clone" },
      name: { type: "string" },
      description: { type: "string" },
      pool: { type: "string" },
      snapname: { type: "string" },
      storage: { type: "string" },
      format: { type: "string", enum: ["raw", "qcow2", "vmdk"] },
      full: { type: ["boolean", "number"] },
      target: { type: "string", description: "Target node" },
    },
    additionalProperties: true,
  },
  VmDiskResizeRequest: {
    type: "object",
    required: ["disk", "size"],
    properties: {
      disk: { type: "string", minLength: 1, description: "Disk key, e.g. scsi0" },
      size: { type: "string", minLength: 1, description: "New size or growth, e.g. +10G" },
    },
  },
  VmDiskMoveRequest: {
    type: "object",
    required: ["disk", "storage"],
    properties: {
      disk: { type: "string", minLength: 1, description: "Disk key, e.g. scsi0" },
      storage: { type: "string", minLength: 1, description: "Target storage" },
      deleteSource: { type: "boolean", default: true },
      format: { type: "string" },
    },
  },
  VmMigrateRequest: {
    type: "object",
    required: ["target"],
    properties: {
      target: { type: "string", minLength: 1, description: "Target node" },
      online: { type: "boolean", default: true },
      targetstorage: { type: "string" },
      withLocalDisks: { type: "boolean" },
    },
  },
  VmRemoteMigrateRequest: {
    type: "object",
    required: ["targetConnectionId", "targetNode", "targetStorage", "targetBridge"],
    properties: {
      targetConnectionId: { type: "string", description: "Target connection id; must be inside the token perimeter" },
      targetNode: { type: "string" },
      targetVmid: { type: ["integer", "string"], description: "Defaults to the source vmid" },
      targetStorage: { type: "string" },
      targetBridge: { type: "string" },
      online: { type: "boolean", default: true, description: "A VM moves live. A running container cannot: true stops it, copies it and starts it on the target (Proxmox restart mode), false makes Proxmox refuse a running container" },
      delete: { type: "boolean", default: false, description: "Delete the source once the migration succeeded; needs vm.delete on the guest (scope vms:delete), else 403. With SSH on the source connection, ProxCenter unlocks and purges it; without, the Proxmox task deletes it and ProxCenter then removes its pool entry, ACLs, firewall and backup job entries (backup jobs need Sys.Modify on / for the source token)" },
      bwlimit: { type: "number", description: "KiB/s" },
      restore: {
        type: "object",
        description: "Replay of the prerequisites cleared by remote-migrate/prepare once the VM landed (VMs only). Ignored when malformed.",
        required: ["capture"],
        properties: {
          capture: PREREQ_CAPTURE,
          restoreHa: { type: "boolean" },
          haState: { type: "string" },
          restoreReplication: { type: "boolean" },
          replicationTarget: { type: "string" },
          replicationSchedule: { type: "string" },
          replicationRate: { type: "number" },
          rollbackOnFailure: { type: "boolean", description: "Put the capture back on the source if the migration fails" },
        },
      },
    },
  },
  VmRemoteMigrateCheckRequest: {
    type: "object",
    required: ["targetConnectionId", "targetNode", "targetBridge"],
    properties: {
      targetConnectionId: { type: "string", description: "Target connection id; must be inside the token perimeter" },
      targetNode: { type: "string" },
      targetStorage: { type: "string", description: "Required unless `handover` is true" },
      targetBridge: { type: "string" },
      handover: { type: "boolean", default: false, description: "Preflight of the move without copy (remote-migrate/handover): no target storage, the VMID is kept" },
      targetVmid: { type: ["integer", "string"], description: "The VMID the guest will take on the target; defaults to the source vmid" },
      deleteSource: { type: "boolean", default: false, description: "The source will be deleted: without SSH on the source connection, warns (BACKUP_JOBS_NOT_CLEANED) when its token cannot edit backup jobs; when false, warns (SOURCE_STAYS_LOCKED) that the source stays locked; when true without vm.delete on the guest, fails (DELETE_NOT_ALLOWED)" },
    },
  },
  VmRemoteMigrateSharedStorageRequest: {
    type: "object",
    required: ["targetConnectionId", "targetNode"],
    properties: {
      targetConnectionId: { type: "string", description: "Target connection id; must be inside the token perimeter" },
      targetNode: { type: "string" },
    },
  },
  VmRemoteMigrateHandoverRequest: {
    type: "object",
    required: ["targetConnectionId", "targetNode", "targetBridge"],
    properties: {
      targetConnectionId: { type: "string", description: "Target connection id; must be inside the token perimeter" },
      targetNode: { type: "string" },
      targetBridge: { type: "string", description: "Every NIC of the guest lands on this bridge" },
      start: { type: "boolean", default: false, description: "Start the guest on the target once it is there" },
    },
  },
  VmRemoteMigratePrepareRequest: {
    type: "object",
    properties: {
      removeHa: { type: "boolean", default: false },
      removeReplication: { type: "boolean", default: false },
      removeSnapshots: { type: "array", items: { type: "string", minLength: 1 }, description: "Snapshot names; irreversible" },
      target: {
        type: "object",
        required: ["connectionId", "node"],
        description: "The migration target. When given, nothing is cleared (409 TARGET_TUNNEL_TOO_OLD) if the source runs Proxmox VE 9.3 and the target an older version, which Proxmox VE refuses.",
        properties: { connectionId: { type: "string" }, node: { type: "string" } },
      },
    },
  },
  VmNotesUpdateRequest: {
    type: "object",
    required: ["content"],
    properties: {
      content: {
        type: "string",
        description: "The public notes. An encrypted secure notes block already on the guest is kept; the whole description may not exceed the 8192 characters Proxmox allows",
      },
    },
  },
  VmSnapshotCreateRequest: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", pattern: "^[a-zA-Z0-9_-]+$" },
      description: { type: "string" },
      vmstate: { type: "boolean", description: "QEMU only: also save the RAM" },
    },
  },
  VmSnapshotUpdateRequest: {
    type: "object",
    properties: { description: { type: "string" } },
  },
}

export const VM_RESPONSE_SCHEMAS: Record<string, Record<string, unknown>> = {
  TaskStartedResponse: taskStarted({}),
  VmCreateResponse: taskStarted({ message: { type: "string" }, allocatedIps: STRINGS }),
  VmPowerResponse: taskStarted({ node: { type: "string" }, connId: { type: "string" }, message: { type: "string" } }),
  VmTaskMessageResponse: taskStarted({ message: { type: "string" } }),
  VmSuccessTaskResponse: taskStarted({ success: { type: "boolean" }, message: { type: "string" } }),
  VmDeleteResponse: taskStarted({
    success: { type: "boolean" },
    message: { type: "string" },
    warning: { type: "string", description: "Present when the IPAM addresses could not be released" },
    keptVolumes: {
      type: "array",
      items: { type: "string" },
      description: "Present when destroy-unreferenced-disks was asked but not passed to Proxmox, because another managed cluster has a guest with the same VMID: the unreferenced volumes of this VMID left on a shared storage. Empty when the shared storages could not be checked, and for a vDC tenant.",
    },
  }),
  VmRemoteMigrateResponse: taskStarted({
    success: { type: "boolean" },
    message: { type: "string" },
    details: {
      type: "object",
      properties: {
        sourceCluster: { type: "string" },
        targetCluster: { type: "string" },
        targetNode: { type: "string" },
        targetStorage: { type: "string" },
        targetBridge: { type: "string" },
        online: { type: "boolean" },
        deleteSource: { type: "boolean" },
        deletedBy: { type: ["string", "null"], enum: ["ssh", "task", null], description: "Who deletes the source: ProxCenter over SSH, or the Proxmox migration task (no SSH on the source connection)" },
      },
    },
  }),
  VmConfigUpdateResponse: {
    type: "object",
    description:
      "200 once Proxmox applied the change. 202 with `pending: true` when its task outlived the request: follow `upid` on `node` with GET /api/v1/tasks/{connectionId}/{node}/{upid}.",
    properties: {
      data: { type: ["string", "null"], description: "Proxmox task UPID, null when Proxmox ran no task" },
      success: { type: "boolean" },
      pending: { type: "boolean" },
      upid: { type: "string" },
      node: { type: "string" },
      tags: { type: "array", items: { type: "string" }, description: "The tags sent to Proxmox, when the request had `baseTags`; Proxmox lowercases them unless the datacenter is case-sensitive" },
    },
  },
  VmConfigResponse: {
    type: "object",
    properties: {
      data: {
        type: "object",
        description: "Effective Proxmox configuration keys",
        properties: { pending: { type: "object", description: "Changes waiting for a reboot", additionalProperties: true } },
        additionalProperties: true,
      },
      movedTo: { type: ["string", "null"], description: "Current node when the guest left the URL node" },
      provisioning: {
        type: "object",
        description: "Present while a clone still sets up its IPAM addresses, storage QoS or HA after its task ended (running): wait for it to disappear before changing the config. `failed` is final: one of those steps failed, `failures` says which; the clone exists but needs attention.",
        properties: { state: { type: "string", enum: ["running", "failed"] }, failures: STRINGS },
      },
    },
  },
  VmStatusResponse: {
    type: "object",
    properties: {
      data: {
        type: "object",
        properties: {
          status: { type: "string", description: "running, stopped, paused... (unknown when Proxmox gave none)" },
          name: { type: "string" },
          uptime: { type: "integer", description: "Seconds" },
          cpu: { type: "number" },
          mem: { type: "integer" },
          maxmem: { type: "integer" },
          disk: { type: "integer" },
          maxdisk: { type: "integer" },
        },
      },
      movedTo: { type: ["string", "null"], description: "Current node when the guest left the URL node" },
    },
  },
  VmNextIdResponse: {
    type: "object",
    properties: {
      data: { type: "integer", description: "The VMID picked, or the one checked" },
      available: { type: "boolean" },
      error: { type: "string", description: "Why a checked VMID is not available" },
    },
  },
  VmLockStateResponse: dataObject({ locked: { type: "boolean" }, lockType: { type: ["string", "null"] } }),
  VmUnlockResponse: {
    type: "object",
    properties: {
      data: {
        type: "object",
        properties: {
          unlocked: { type: "boolean" },
          reason: { type: "string", enum: ["not_locked"] },
          previousLock: { type: "string" },
          method: { type: "string", enum: ["ssh"] },
          output: { type: "string" },
        },
      },
      message: { type: "string" },
    },
  },
  VmRemoteMigrateCheckResponse: {
    type: "object",
    properties: {
      valid: { type: "boolean" },
      issues: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["error", "warning"] },
            code: { type: "string" },
            message: { type: "string" },
            details: { type: "string" },
            context: { type: "object", additionalProperties: { type: ["string", "number"] } },
            remediation: { type: "object", description: "Present when remote-migrate/prepare can clear this blocker" },
            siteRecovery: { type: "object" },
          },
        },
      },
      summary: { type: "object", properties: { errors: { type: "integer" }, warnings: { type: "integer" } } },
    },
  },
  VmRemoteMigrateSharedStorageResponse: {
    type: "object",
    properties: {
      eligible: { type: "boolean", description: "The move without copy can run now" },
      relevant: { type: "boolean", description: "The guest sits on a storage another cluster could reach" },
      reasons: { type: "array", items: { type: "string", enum: ["SSH_SOURCE", "SSH_TARGET", "NOT_PORTABLE", "STORAGE_NOT_SHARED"] } },
      storages: {
        type: "array",
        items: {
          type: "object",
          properties: {
            storage: { type: "string" },
            ok: { type: "boolean" },
            target: { type: "string", description: "The target storage that holds the same volumes" },
            reason: { type: "string", enum: ["local-type", "no-candidate", "probe-failed", "not-visible", "volumes-missing"] },
            detail: { type: "string" },
            missing: { type: "array", items: { type: "string" } },
          },
        },
      },
      blockers: { type: "array", items: { type: "string" }, description: "Configuration keys that bind the guest to its node" },
      isos: { type: "array", items: { type: "string" }, description: "CD-ROM images the move ejects" },
    },
  },
  VmRemoteMigrateHandoverResponse: {
    type: "object",
    properties: {
      success: { type: "boolean" },
      data: { type: ["string", "null"], description: "UPID of the start task on the target cluster, null when the guest stays stopped" },
      task: { type: "object", properties: { connectionId: { type: "string" }, node: { type: "string" } }, description: "Where to follow `data`" },
      handover: {
        type: "object",
        properties: {
          storages: { type: "object", additionalProperties: { type: "string" }, description: "Source storage to target storage" },
          detachedIsos: { type: "array", items: { type: "string" } },
          firewall: { type: "boolean" },
          archive: { type: "string", description: "Prefix of the source files archived on the source node (.conf, .fw)" },
          sourcePool: { type: "string" },
          startError: { type: "string" },
        },
      },
    },
  },
  VmMigratePrerequisitesResponse: {
    type: "object",
    properties: {
      ha: HA_CAPTURE,
      replication: REPLICATION_CAPTURE,
      snapshots: STRINGS,
      siteRecoveryJobs: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            otherVmids: { type: "array", items: { type: "integer" } },
            byTag: { type: "boolean" },
          },
        },
      },
    },
  },
  VmRemoteMigratePrepareResponse: {
    type: "object",
    properties: {
      success: { type: "boolean" },
      capture: PREREQ_CAPTURE,
      cleared: {
        type: "object",
        properties: { ha: { type: "boolean" }, replicationJobs: STRINGS, snapshots: STRINGS },
      },
      pending: { type: "object", properties: { replicationJobs: STRINGS } },
      warnings: STRINGS,
    },
  },
  VmNotesResponse: dataObject({
    content: { type: "string", description: "The public notes. An encrypted secure notes block (#1596) is never part of it" },
    hasSecret: { type: "boolean", description: "The description also carries an encrypted secure notes block" },
    secret: { type: ["string", "null"], description: "Always null for an API token: secure notes are read in a browser session with the tenant passphrase" },
    secureAllowed: { type: "boolean", description: "Always false for an API token" },
  }),
  VmNotesUpdateResponse: dataObject({ success: { type: "boolean" }, content: { type: "string" } }),
  VmSnapshotsResponse: dataObject({
    snapshots: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          snaptime: { type: "integer", description: "Epoch seconds" },
          vmstate: { type: ["boolean", "integer"] },
          parent: { type: ["string", "null"] },
        },
      },
    },
    count: { type: "integer" },
  }),
  VmSnapshotTaskResponse: dataObject({
    success: { type: "boolean" },
    upid: { ...UPID, description: "Proxmox task UPID; follow it with GET /api/v1/tasks/{connectionId}/{node}/{upid}" },
    message: { type: "string" },
  }),
  VmSnapshotUpdateResponse: dataObject({ success: { type: "boolean" }, message: { type: "string" } }),
  VmTasksResponse: dataObject({
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          upid: { type: "string" },
          type: { type: "string" },
          status: { type: "string", enum: ["running", "success", "warning", "error"] },
          statusText: { type: ["string", "null"] },
          starttime: { type: "integer" },
          endtime: { type: ["integer", "null"] },
          duration: { type: ["integer", "null"] },
          durationFormatted: { type: ["string", "null"] },
          user: { type: "string" },
          node: { type: "string" },
        },
      },
    },
    count: { type: "integer" },
  }),
  TaskStatusResponse: {
    type: "object",
    properties: {
      upid: { type: "string" },
      node: { type: "string" },
      type: { type: ["string", "null"] },
      id: { type: ["string", "null"], description: "Task object id, the vmid for guest tasks" },
      user: { type: ["string", "null"] },
      status: { type: "string", description: "`running` or `stopped`" },
      exitstatus: { type: ["string", "null"], description: "`OK` on success, `WARNINGS: n` on a success with warnings" },
      failureReason: { type: ["string", "null"] },
      warning: { type: ["string", "null"], description: "What Proxmox warned about, when the task succeeded with warnings" },
      starttime: { type: ["integer", "null"] },
      endtime: { type: ["integer", "null"] },
      duration: { type: "string" },
      durationSec: { type: "integer" },
      progress: { type: "number" },
      message: { type: "string" },
      speed: { type: "string" },
      eta: { type: "string" },
      totalLogLines: { type: "integer" },
      logs: {
        type: "array",
        items: { type: "object", properties: { n: { type: "integer" }, t: { type: "string" } } },
      },
    },
  },
}
