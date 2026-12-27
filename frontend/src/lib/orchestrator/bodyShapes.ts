// src/lib/orchestrator/bodyShapes.ts
// The fields the orchestrator reads in the bodies the routes forward (its Go
// request structs), for knownFields (./requestBody). A field the server sets
// itself (the scope of a report, SSH credentials) is left out on purpose, so
// that the caller's value never travels.

import type { BodyShape } from './requestBody'

const SCHEDULE_SPEC: BodyShape = {
  mode: true, everyMinutes: true, everyHours: true, windowStart: true, windowEnd: true, times: true, weekdays: true, time: true, dayOfMonth: true,
}

const BANDWIDTH_WINDOW: BodyShape = { days: true, start_hour: true, end_hour: true, rate_limit_mbps: true }

const PLAN_VM: BodyShape = { replication_job_id: true, vm_id: true, tier: true, boot_order: true }

// ---- Reports. node_filter, vmid_filter and storage_filter come from the tenant's scope only. ----

export const REPORT_GENERATE: BodyShape = {
  type: true, name: true, date_from: true, date_to: true, connection_ids: true, sections: true, language: true, framework_id: true,
}

export const REPORT_SCHEDULE: BodyShape = {
  name: true, enabled: true, type: true, frequency: true, day_of_week: true, day_of_month: true, time_of_day: true,
  connection_ids: true, sections: true, recipients: true, language: true,
}

// ---- Site Recovery ----

export const REPLICATION_JOB_CREATE: BodyShape = {
  storage_engine: true, target_node: true, name: true, vm_ids: true, tags: true, source_cluster: true, target_cluster: true, target_pool: true,
  rpo_target: true, schedule_spec: SCHEDULE_SPEC, timezone: true, rate_limit_mbps: true, bandwidth_windows: [BANDWIDTH_WINDOW],
  vmid_prefix: true, vm_name_prefix: true, vm_name_suffix: true, network_mapping: true, snapshot_keep_source: true, snapshot_keep_target: true,
}

export const REPLICATION_JOB_UPDATE: BodyShape = {
  name: true, schedule_spec: SCHEDULE_SPEC, clear_schedule_spec: true, timezone: true, rpo_target: true, rate_limit_mbps: true,
  bandwidth_windows: [BANDWIDTH_WINDOW], network_mapping: true, snapshot_keep_source: true, snapshot_keep_target: true,
  vm_name_prefix: true, vm_name_suffix: true, vm_ids: true, tags: true,
}

export const REPLICATION_CHECK: BodyShape = {
  storage_engine: true, target_node: true, vm_ids: true, tags: true, source_cluster: true, target_cluster: true, target_pool: true,
  estimated_size_bytes: true, vmid_prefix: true, rpo_target: true, schedule_spec: SCHEDULE_SPEC, timezone: true,
}

export const RECOVERY_PLAN_CREATE: BodyShape = { name: true, description: true, source_cluster: true, target_cluster: true, vms: [PLAN_VM] }

export const RECOVERY_PLAN_UPDATE: BodyShape = { name: true, description: true, vms: [PLAN_VM] }

export const PLAN_FAILOVER: BodyShape = { restore_points: true }

export const PLAN_TEST_FAILOVER: BodyShape = { network_isolated: true, restore_points: true, screenshot_delay_seconds: true }

export const SNAPSHOT_DELETE: BodyShape = {
  items: [{ storage_engine: true, node: true, cluster_id: true, pool: true, image: true, snapshot: true }],
}

export const DR_VM_START: BodyShape = { vm_id: true, target_cluster: true, replication_job_id: true, restore_point: true }

export const DR_VM_STOP: BodyShape = { vm_id: true, target_cluster: true, replication_job_id: true, resume_replication: true }

// ---- Rolling updates. ssh_credentials, ssh_overrides and pbs are the server's. ----

export const ROLLING_UPDATE: BodyShape = {
  connection_id: true,
  config: {
    node_order: true, exclude_nodes: true, migrate_non_ha_vms: true, shutdown_local_vms: true, preferred_targets: true,
    max_concurrent_migrations: true, migration_timeout: true, auto_reboot: true, reboot_timeout: true, require_manual_approval: true,
    min_healthy_nodes: true, abort_on_failure: true, set_ceph_noout: true, wait_ceph_healthy: true, restore_vm_placement: true,
    wait_for_ha_rebalance: true, notify_on_start: true, notify_on_node_complete: true, notify_on_complete: true, notify_on_error: true,
    notification_targets: true,
  },
}

// ---- Alert and DRS rules ----

export const ALERT_RULE: BodyShape = {
  name: true, description: true, enabled: true, category: true, level: true, task_types: true, pattern: true, exclude_pattern: true,
  connection_id: true, node_pattern: true, severity: true, notify_email: true,
}

/** The camelCase names are the ones the interface sends; the route renames them. */
export const DRS_RULE_UPDATE: BodyShape = {
  name: true, type: true, enabled: true, required: true, vmids: true, nodes: true,
  connectionId: true, connection_id: true, fromTag: true, from_tag: true, fromPool: true, from_pool: true,
}

// ---- Kubernetes provisioning. bricks stays in ProxCenter; disableServiceLB and disableLocalStorage can also come from it. ----

const PROVISION_NODE: BodyShape = { name: true, ip: true, vmid: true, cores: true, memory: true, disk: true, pveNode: true }

export const K8S_PROVISION: BodyShape = {
  distro: true, clusterName: true, connectionId: true, pveNode: true, imageDatastore: true, imageDatastoreShared: true, vmDatastore: true,
  bridge: true, vlan: true, subnetPrefix: true, gateway: true, dns: true,
  talosVersion: true, kubernetesVersion: true, schematicId: true, k3sVersion: true, osImageUrl: true, osImageChecksum: true,
  snippetDatastore: true, rke2Version: true, kubeadmVersion: true, cni: true, controlPlaneVip: true,
  disableServiceLB: true, disableLocalStorage: true, podCIDR: true, serviceCIDR: true,
  controlPlane: [PROVISION_NODE], workers: [PROVISION_NODE],
  cpCores: true, cpMemory: true, cpDisk: true, workerCores: true, workerMemory: true, workerDisk: true,
  bricks: { csi: { storages: true, defaultStorage: true }, metallb: { range: true } },
}
