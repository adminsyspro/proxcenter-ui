import { describe, expect, it } from 'vitest'

import {
  PUBLIC_API_ALLOWLIST,
  getAllowlistEntryById,
  _matchAgainst,
  allowHeaderForPath,
  allowedMethodsForPath,
  isRejectedPath,
  isWriteEntry,
  type AllowlistEntry,
  matchPublicApiPath,
  matchesEntry,
  matchEntryParams,
} from './allowlist'

describe('PUBLIC_API_ALLOWLIST data', () => {
  it('keeps exactly the 7 phase-1 Monitoring entries with the spec scopes', () => {
    const byId = Object.fromEntries(PUBLIC_API_ALLOWLIST.map(e => [e.id, e]))
    expect(PUBLIC_API_ALLOWLIST.filter(e => e.tag === 'Monitoring').map(e => e.id).sort()).toEqual([
      'inventory-tree', 'pbs-backups', 'public-backups', 'public-health',
      'public-metrics', 'storage-list', 'vms-list',
    ])
    expect(new Set(PUBLIC_API_ALLOWLIST.map(e => e.id)).size).toBe(PUBLIC_API_ALLOWLIST.length)
    expect(byId['vms-list'].pattern).toBe('/api/v1/vms')
    expect(byId['vms-list'].requiredScopes).toEqual(['vms:read'])
    expect(byId['inventory-tree'].requiredScopes).toEqual(['nodes:read'])
    expect(byId['storage-list'].requiredScopes).toEqual(['storage:read'])
    expect(byId['pbs-backups'].pattern).toBe('/api/v1/pbs/{id}/backups')
    expect(byId['pbs-backups'].requiredScopes).toEqual(['backups:read'])
    expect(byId['pbs-backups'].connectionSegment).toBe('id')
    expect(byId['public-backups'].requiredScopes).toEqual(['backups:read'])
    expect(byId['public-metrics'].requiredScopes).toEqual(['nodes:read', 'vms:read', 'backups:read'])
    expect(byId['public-health'].requiredScopes).toEqual([])
    for (const entry of PUBLIC_API_ALLOWLIST) {
      expect(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).toContain(entry.method)
      expect([
        'Monitoring', 'VMs', 'Snapshots', 'Backups', 'Storage', 'HA', 'Pools', 'Network', 'Firewall', 'Tasks',
        'Tenants', 'vDCs', 'RBAC', 'Users', 'Identity', 'Templates', 'Kubernetes', 'MCP',
      ]).toContain(entry.tag)
      expect(entry.routeFile).toMatch(/^src\/app\/api\/v1\/.+\/route\.ts$/)
      expect(entry.summary.length).toBeGreaterThan(0)
      expect(entry.responseSchemaRef.length).toBeGreaterThan(0)
    }
  })
})

describe('shared canonical matcher', () => {
  it('matches literal patterns segment per segment, case sensitive', () => {
    expect(matchPublicApiPath('/api/v1/vms', 'GET')).toEqual({ ok: true, entryId: 'vms-list', params: {} })
    expect(matchPublicApiPath('/api/v1/VMS', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/vms/extra', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1', 'GET').ok).toBe(false)
  })

  it('binds a named dynamic segment', () => {
    const m = matchPublicApiPath('/api/v1/pbs/conn-42/backups', 'GET')
    expect(m.ok).toBe(true)
    expect(m.entryId).toBe('pbs-backups')
    expect(m.params).toEqual({ id: 'conn-42' })
  })

  it('leaves the static EVPN siblings Next serves before /evpn-zones/{id} unmatched (issue #1360)', () => {
    expect(matchPublicApiPath('/api/v1/admin/evpn-zones/z1', 'GET').entryId).toBe('evpn-zone-get')
    expect(matchPublicApiPath('/api/v1/admin/evpn-zones/collisions', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/admin/evpn-zones/discover', 'GET').ok).toBe(false)
  })

  it('never matches by prefix', () => {
    expect(matchPublicApiPath('/api/v1/vms-list', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/pbs/conn-42/backups/tail', 'GET').ok).toBe(false)
  })

  it('rejects dangerous paths BEFORE any matching', () => {
    expect(isRejectedPath('/api/v1/pbs/a%2Fb/backups')).toBe(true)
    expect(isRejectedPath('/api/v1/pbs/a%2fb/backups')).toBe(true)
    expect(isRejectedPath('/api/v1/pbs/a%5Cb/backups')).toBe(true)
    expect(isRejectedPath('/api//v1/vms')).toBe(true)
    expect(isRejectedPath('/api/v1/./vms')).toBe(true)
    expect(isRejectedPath('/api/v1/../vms')).toBe(true)
    expect(isRejectedPath('/api/v1/vms/')).toBe(true)
    expect(isRejectedPath('/api/v1/vms')).toBe(false)
    expect(matchPublicApiPath('/api/v1/vms/', 'GET').ok).toBe(false)
  })

  it('matchesEntry re-verifies against ONE designated entry only', () => {
    const vms = getAllowlistEntryById('vms-list')!
    expect(matchesEntry(vms, '/api/v1/vms', 'GET')).toBe(true)
    expect(matchesEntry(vms, '/api/v1/storage', 'GET')).toBe(false)
    const pbs = getAllowlistEntryById('pbs-backups')!
    expect(matchEntryParams(pbs, '/api/v1/pbs/conn-7/backups')).toEqual({ id: 'conn-7' })
    expect(matchEntryParams(pbs, '/api/v1/pbs/conn-7/backups/')).toBeNull()
  })

  it('getAllowlistEntryById returns null on unknown ids', () => {
    expect(getAllowlistEntryById('nope')).toBeNull()
  })

  it('the edge match and the server-side re-check against the resolved entry never disagree, and no path matches two entries', () => {
    const guest = '/api/v1/connections/c1/guests/qemu/pve1/100'
    const vmKey = '/api/v1/guests/c1:qemu:pve1:100'
    const samplePathById: Record<string, string> = {
      'vms-list': '/api/v1/vms',
      'inventory-tree': '/api/v1/inventory',
      'storage-list': '/api/v1/storage',
      'pbs-backups': '/api/v1/pbs/conn-1/backups',
      'public-backups': '/api/v1/public/backups',
      'public-metrics': '/api/v1/public/metrics',
      'public-health': '/api/v1/public/health',
      'vm-create': '/api/v1/connections/c1/guests/qemu/pve1',
      'vm-config-get': `${guest}/config`,
      'vm-status': `${guest}/status`,
      'vm-config-update': `${guest}/config`,
      'vm-power': `${guest}/shutdown`,
      'vm-clone': `${guest}/clone`,
      'vm-nextid': '/api/v1/connections/c1/cluster/nextid',
      'templates-catalog': '/api/v1/templates/catalog',
      'templates-blueprints': '/api/v1/templates/blueprints',
      'templates-blueprint-get': '/api/v1/templates/blueprints/bp1',
      'template-deploy': '/api/v1/templates/deploy',
      'template-deployment-get': '/api/v1/templates/deployments/dep1',
      'k8s-clusters-list': '/api/v1/k8s/clusters',
      'k8s-cluster-get': '/api/v1/k8s/clusters/c1',
      'k8s-cluster-delete': '/api/v1/k8s/clusters/c1',
      'k8s-cluster-resources': '/api/v1/k8s/clusters/c1/resources',
      'k8s-cluster-events': '/api/v1/k8s/clusters/c1/events',
      'k8s-cluster-workers-get': '/api/v1/k8s/clusters/c1/workers',
      'k8s-cluster-workers': '/api/v1/k8s/clusters/c1/workers',
      'k8s-cluster-upgrade-get': '/api/v1/k8s/clusters/c1/upgrade',
      'k8s-cluster-upgrade': '/api/v1/k8s/clusters/c1/upgrade',
      'k8s-cluster-action': '/api/v1/k8s/clusters/c1/actions',
      'k8s-node-cordon': '/api/v1/k8s/clusters/c1/nodes/n1/cordon',
      'k8s-node-drain': '/api/v1/k8s/clusters/c1/nodes/n1/drain',
      'k8s-provision-create': '/api/v1/k8s/clusters/provision',
      'k8s-provision-get': '/api/v1/k8s/clusters/provision/r1',
      'k8s-provision-logs': '/api/v1/k8s/clusters/provision/r1/logs',
      'k8s-provision-register': '/api/v1/k8s/clusters/provision/r1/register',
      'k8s-cluster-custom-resources': '/api/v1/k8s/clusters/c1/custom-resources',
      'k8s-cluster-manifest-apply': '/api/v1/k8s/clusters/c1/manifest',
      'k8s-cluster-namespace-create': '/api/v1/k8s/clusters/c1/namespaces',
      'k8s-cluster-namespace-get': '/api/v1/k8s/clusters/c1/namespaces/shop',
      'k8s-cluster-namespace-update': '/api/v1/k8s/clusters/c1/namespaces/shop',
      'k8s-cluster-namespace-delete': '/api/v1/k8s/clusters/c1/namespaces/shop',
      'k8s-cluster-pull-secret': '/api/v1/k8s/clusters/c1/pull-secrets',
      'k8s-cluster-pull-secret-delete': '/api/v1/k8s/clusters/c1/pull-secrets',
      'k8s-helm-releases': '/api/v1/k8s/clusters/c1/helm/releases',
      'k8s-helm-release-history': '/api/v1/k8s/clusters/c1/helm/releases/web/shop',
      'k8s-helm-release-revision': '/api/v1/k8s/clusters/c1/helm/releases/web/shop/revisions/3',
      'k8s-helm-rollback': '/api/v1/k8s/clusters/c1/helm/releases/web/shop/rollback',
      'k8s-helm-uninstall': '/api/v1/k8s/clusters/c1/helm/releases/web/shop/uninstall',
      'k8s-helm-operation': '/api/v1/k8s/clusters/c1/helm/operations/op1',
      'k8s-helm-release-install': '/api/v1/k8s/clusters/c1/helm/releases',
      'k8s-helm-release-upgrade': '/api/v1/k8s/clusters/c1/helm/releases/web/shop/upgrade',
      'k8s-helm-release-source': '/api/v1/k8s/clusters/c1/helm/releases/web/shop/source',
      'k8s-helm-release-proxmox': '/api/v1/k8s/clusters/c1/helm/releases/web/shop/proxmox',
      'k8s-helm-release-progress': '/api/v1/k8s/clusters/c1/helm/releases/web/shop/progress',
      'k8s-helm-catalog-search': '/api/v1/k8s/clusters/c1/helm/catalog/search',
      'k8s-helm-catalog-package': '/api/v1/k8s/clusters/c1/helm/catalog/package',
      'k8s-helm-chart-inspect': '/api/v1/k8s/clusters/c1/helm/chart/inspect',
      'k8s-gitops': '/api/v1/k8s/clusters/c1/gitops',
      'k8s-gitops-object': '/api/v1/k8s/clusters/c1/gitops/Application/argocd/guestbook',
      'k8s-gitops-action': '/api/v1/k8s/clusters/c1/gitops/Kustomization/flux-system/podinfo',
      'k8s-integrations': '/api/v1/k8s/clusters/c1/integrations',
      'k8s-node-vms': '/api/v1/k8s/clusters/c1/node-vms',
      'k8s-certificates': '/api/v1/k8s/clusters/c1/certificates',
      'k8s-applications': '/api/v1/k8s/clusters/c1/applications',
      'k8s-costs': '/api/v1/k8s/clusters/c1/costs',
      'k8s-traffic': '/api/v1/k8s/clusters/c1/traffic',
      'k8s-traffic-policy': '/api/v1/k8s/clusters/c1/traffic/policy',
      'k8s-traffic-policy-apply': '/api/v1/k8s/clusters/c1/traffic/policy',
      'k8s-traffic-policy-remove': '/api/v1/k8s/clusters/c1/traffic/policy',
      'k8s-cost-rates': '/api/v1/k8s/clusters/c1/costs/rates',
      'k8s-cost-rates-save': '/api/v1/k8s/clusters/c1/costs/rates',
      'k8s-cost-rates-reset': '/api/v1/k8s/clusters/c1/costs/rates',
      'k8s-vulnerabilities': '/api/v1/k8s/clusters/c1/vulnerabilities',
      'k8s-vulnerability-report': '/api/v1/k8s/clusters/c1/vulnerabilities/web/replicaset-shop-7d9-nginx',
      'k8s-registries-list': '/api/v1/k8s/registries',
      'k8s-registry-create': '/api/v1/k8s/registries',
      'k8s-registry-update': '/api/v1/k8s/registries/g1',
      'k8s-registry-delete': '/api/v1/k8s/registries/g1',
      'k8s-registry-check': '/api/v1/k8s/registries/g1/check',
      'k8s-registry-repositories': '/api/v1/k8s/registries/g1/repositories',
      'k8s-registry-tags': '/api/v1/k8s/registries/g1/tags',
      'k8s-registry-usage': '/api/v1/k8s/registries/g1/usage',
      'k8s-registry-pull-secrets': '/api/v1/k8s/registries/g1/pull-secrets',
      'vm-template': `${guest}/template`,
      'vm-disk-resize': `${guest}/disk/resize`,
      'vm-disk-move': `${guest}/disk/move`,
      'vm-unlock-get': `${guest}/unlock`,
      'vm-unlock': `${guest}/unlock`,
      'vm-migrate': `${guest}/migrate`,
      'vm-remote-migrate': `${guest}/remote-migrate`,
      'vm-remote-migrate-check': `${guest}/remote-migrate/check`,
      'vm-remote-migrate-prepare-get': `${guest}/remote-migrate/prepare`,
      'vm-remote-migrate-prepare': `${guest}/remote-migrate/prepare`,
      'vm-remote-migrate-shared-storage': `${guest}/remote-migrate/shared-storage`,
      'vm-remote-migrate-handover': `${guest}/remote-migrate/handover`,
      'vm-delete': guest,
      'vm-notes-get': `${vmKey}/notes`,
      'vm-notes-update': `${vmKey}/notes`,
      'vm-snapshots-list': `${vmKey}/snapshots`,
      'vm-snapshot-create': `${vmKey}/snapshots`,
      'vm-snapshot-delete': `${vmKey}/snapshots`,
      'vm-snapshot-rollback': `${vmKey}/snapshots/before-upgrade`,
      'vm-snapshot-update': `${vmKey}/snapshots/before-upgrade`,
      'vm-tasks-list': `${vmKey}/tasks`,
      'task-status': '/api/v1/tasks/c1/pve1/UPID:pve1:0000ABCD:00001234:6A000000:qmstart:100:root@pam:',
      'backup-jobs-list': '/api/v1/connections/c1/backup-jobs',
      'backup-job-create': '/api/v1/connections/c1/backup-jobs',
      'backup-job-get': '/api/v1/connections/c1/backup-jobs/backup-1a2b',
      'backup-job-update': '/api/v1/connections/c1/backup-jobs/backup-1a2b',
      'backup-job-delete': '/api/v1/connections/c1/backup-jobs/backup-1a2b',
      'backup-job-run': '/api/v1/connections/c1/backup-jobs/backup-1a2b',
      'backup-job-guests': '/api/v1/connections/c1/backup-jobs/backup-1a2b/guests',
      'vm-backup-now': '/api/v1/connections/c1/nodes/pve1/vzdump',
      'vm-restore': '/api/v1/connections/c1/nodes/pve1/restore',
      'pbs-backup-delete': '/api/v1/pbs/p1/backups/ds1%2Fvm%2F100%2F1760000000',
      'pbs-backup-verify': '/api/v1/pbs/p1/backups/ds1%2Fns1%2Fvm%2F100%2F1760000000/verify',
      ...Object.fromEntries(['prune', 'sync', 'verify', 'tape'].flatMap(kind => [
        [`pbs-job-${kind}-create`, `/api/v1/pbs/p1/jobs/${kind}`],
        [`pbs-job-${kind}-update`, `/api/v1/pbs/p1/jobs/${kind}/job-1`],
        [`pbs-job-${kind}-delete`, `/api/v1/pbs/p1/jobs/${kind}/job-1`],
      ])),
      ...Object.fromEntries(['sync', 'verify', 'tape', 'gc'].map(kind => [`pbs-job-${kind}-run`, `/api/v1/pbs/p1/jobs/${kind}/job-1/run`])),
      'gfr-probe': '/api/v1/guest-file-restore/probe',
      'gfr-jobs-list': '/api/v1/guest-file-restore/jobs',
      'gfr-job-create': '/api/v1/guest-file-restore/jobs',
      'gfr-job-cancel': '/api/v1/guest-file-restore/jobs/j1/cancel',
      'storage-connection-list': '/api/v1/connections/c1/storage',
      'storage-attach-pbs': '/api/v1/connections/c1/storage',
      'storage-detach': '/api/v1/connections/c1/storage/pbs-main',
      'storage-config-read': '/api/v1/connections/c1/storage/nfs-main',
      'storage-update': '/api/v1/connections/c1/storage/nfs-main',
      'storage-scan': '/api/v1/connections/c1/nodes/pve1/storage-scan',
      'storage-san-luns': '/api/v1/connections/c1/nodes/pve1/san-luns',
      'storage-content-delete': '/api/v1/connections/c1/nodes/pve1/storage/local/content/local%3Aiso%2Fdebian.iso',
      'storage-download-url': '/api/v1/connections/c1/nodes/pve1/storage/local/download-url',
      'storage-oci-tags': '/api/v1/connections/c1/nodes/pve1/storage/local/oci-tags',
      'storage-oci-pull': '/api/v1/connections/c1/nodes/pve1/storage/local/oci-pull',
      'aplinfo-list': '/api/v1/connections/c1/nodes/pve1/aplinfo',
      'aplinfo-download': '/api/v1/connections/c1/nodes/pve1/aplinfo',
      'ha-resource-get': '/api/v1/connections/c1/ha/vm:100',
      'ha-resource-upsert': '/api/v1/connections/c1/ha/vm:100',
      'ha-resource-delete': '/api/v1/connections/c1/ha/ct:101',
      'ha-groups-list': '/api/v1/connections/c1/ha/groups',
      'ha-group-create': '/api/v1/connections/c1/ha/groups',
      'ha-group-get': '/api/v1/connections/c1/ha/groups/g1',
      'ha-group-update': '/api/v1/connections/c1/ha/groups/g1',
      'ha-group-delete': '/api/v1/connections/c1/ha/groups/g1',
      'ha-affinity-list': '/api/v1/connections/c1/ha/affinity-rules',
      'ha-affinity-create': '/api/v1/connections/c1/ha/affinity-rules',
      'ha-affinity-get': '/api/v1/connections/c1/ha/affinity-rules/keep-apart',
      'ha-affinity-update': '/api/v1/connections/c1/ha/affinity-rules/keep-apart',
      'ha-affinity-delete': '/api/v1/connections/c1/ha/affinity-rules/keep-apart',
      'ha-auto-get': '/api/v1/connections/c1/ha/auto-ha',
      'ha-auto-update': '/api/v1/connections/c1/ha/auto-ha',
      'ha-auto-sync': '/api/v1/connections/c1/ha/auto-ha/sync',
      'pools-list': '/api/v1/connections/c1/pools',
      'pool-create': '/api/v1/connections/c1/pools',
      'pool-update': '/api/v1/connections/c1/pools',
      'pool-delete': '/api/v1/connections/c1/pools',
      'node-network-list': '/api/v1/connections/c1/nodes/pve1/network',
      'node-network-create': '/api/v1/connections/c1/nodes/pve1/network',
      'node-network-apply': '/api/v1/connections/c1/nodes/pve1/network',
      'node-network-revert': '/api/v1/connections/c1/nodes/pve1/network',
      'node-iface-get': '/api/v1/connections/c1/nodes/pve1/network/vmbr0',
      'node-iface-update': '/api/v1/connections/c1/nodes/pve1/network/bond0.100',
      'node-iface-delete': '/api/v1/connections/c1/nodes/pve1/network/vmbr1',
      'sdn-apply': '/api/v1/connections/c1/sdn/apply',
      'vdc-vnets-list': '/api/v1/vdcs/vdc1/vnets',
      'vdc-vnet-create': '/api/v1/vdcs/vdc1/vnets',
      'vdc-vnet-get': '/api/v1/vdcs/vdc1/vnets/lan',
      'vdc-vnet-update': '/api/v1/vdcs/vdc1/vnets/lan',
      'vdc-vnet-delete': '/api/v1/vdcs/vdc1/vnets/dmz',
      'fw-aliases-list': '/api/v1/firewall/aliases/c1',
      'fw-alias-create': '/api/v1/firewall/aliases/c1',
      'fw-alias-update': '/api/v1/firewall/aliases/c1/gw-lan',
      'fw-alias-delete': '/api/v1/firewall/aliases/c1/gw-lan',
      'fw-cluster-get': '/api/v1/firewall/cluster/c1',
      'fw-cluster-options-update': '/api/v1/firewall/cluster/c1',
      'fw-cluster-rule-add': '/api/v1/firewall/cluster/c1',
      'fw-cluster-rule-create': '/api/v1/firewall/cluster/c1/rules',
      'fw-cluster-rule-update': '/api/v1/firewall/cluster/c1/rules/0',
      'fw-cluster-rule-delete': '/api/v1/firewall/cluster/c1/rules/3',
      'fw-groups-list': '/api/v1/firewall/groups/c1',
      'fw-group-create': '/api/v1/firewall/groups/c1',
      'fw-group-delete': '/api/v1/firewall/groups/c1/web',
      'fw-group-rule-create': '/api/v1/firewall/groups/c1/web/rules',
      'fw-group-rule-update': '/api/v1/firewall/groups/c1/web/rules/1',
      'fw-group-rule-delete': '/api/v1/firewall/groups/c1/web/rules/1',
      'fw-ipsets-list': '/api/v1/firewall/ipsets/c1',
      'fw-ipset-create': '/api/v1/firewall/ipsets/c1',
      'fw-ipset-delete': '/api/v1/firewall/ipsets/c1/blocklist',
      'fw-ipset-entry-create': '/api/v1/firewall/ipsets/c1/blocklist/entries',
      'fw-ipset-entry-delete': '/api/v1/firewall/ipsets/c1/blocklist/entries/10.0.0.0%2F24',
      'fw-node-get': '/api/v1/firewall/nodes/c1/pve1',
      'fw-node-options-update': '/api/v1/firewall/nodes/c1/pve1',
      'fw-node-rule-add': '/api/v1/firewall/nodes/c1/pve1',
      'fw-node-rule-create': '/api/v1/firewall/nodes/c1/pve1/rules',
      'fw-node-rule-update': '/api/v1/firewall/nodes/c1/pve1/rules/2',
      'fw-node-rule-delete': '/api/v1/firewall/nodes/c1/pve1/rules/2',
      'fw-vm-get': '/api/v1/firewall/vms/c1/pve1/qemu/100',
      'fw-vm-rule-create': '/api/v1/firewall/vms/c1/pve1/qemu/100',
      'fw-vm-options-update': '/api/v1/firewall/vms/c1/pve1/qemu/100',
      'fw-vm-rule-update': '/api/v1/firewall/vms/c1/pve1/qemu/100/rules/0',
      'fw-vm-rule-delete': '/api/v1/firewall/vms/c1/pve1/qemu/100/rules/0',
      'fw-vm-nic-firewall-update': '/api/v1/firewall/vms/c1/pve1/qemu/100/nic-firewall',
      'vdc-vnet-ipam': '/api/v1/vdcs/vdc-1/vnets/web/ipam',
      'vdc-vnet-ipam-next-free': '/api/v1/vdcs/vdc-1/vnets/web/ipam/next-free',
      'tenants-list': '/api/v1/tenants',
      'tenant-get': '/api/v1/tenants/t1',
      'tenant-users-list': '/api/v1/tenants/t1/users',
      'vdcs-list': '/api/v1/vdcs',
      'admin-vdcs-list': '/api/v1/admin/vdcs',
      'admin-showback-report': '/api/v1/admin/showback',
      'admin-showback-export': '/api/v1/admin/showback/export',
      'admin-vdc-get': '/api/v1/admin/vdcs/vdc-1',
      'vdc-evpn-networks': '/api/v1/vdcs/vdc-1/evpn-networks',
      'evpn-zones-list': '/api/v1/admin/evpn-zones',
      'evpn-zone-get': '/api/v1/admin/evpn-zones/z1',
      'storage-policies-list': '/api/v1/admin/connections/c1/storage-policies',
      'vdc-moves-list': '/api/v1/vdc/moves',
      'vdc-move-get': '/api/v1/vdc/moves/m1',
      'rbac-roles-list': '/api/v1/rbac/roles',
      'rbac-role-get': '/api/v1/rbac/roles/role_operator',
      'rbac-permissions-list': '/api/v1/rbac/permissions',
      'rbac-assignments-list': '/api/v1/rbac/assignments',
      'rbac-assignment-get': '/api/v1/rbac/assignments/a1',
      'users-list': '/api/v1/users',
      'user-get': '/api/v1/users/u1',
      'tenant-create': '/api/v1/tenants',
      'tenant-update': '/api/v1/tenants/t1',
      'tenant-delete': '/api/v1/tenants/t1',
      'tenant-user-add': '/api/v1/tenants/t1/users',
      'tenant-user-remove': '/api/v1/tenants/t1/users',
      'user-create': '/api/v1/users',
      'user-update': '/api/v1/users/u1',
      'user-delete': '/api/v1/users/u1',
      'rbac-assignment-create': '/api/v1/rbac/assignments',
      'rbac-assignment-update': '/api/v1/rbac/assignments/a1',
      'rbac-assignment-delete': '/api/v1/rbac/assignments/a1',
      'service-accounts-list': '/api/v1/service-accounts',
      'service-account-get': '/api/v1/service-accounts/sa1',
      'service-account-tokens-list': '/api/v1/service-accounts/sa1/tokens',
      'service-account-create': '/api/v1/service-accounts',
      'service-account-update': '/api/v1/service-accounts/sa1',
      'service-account-delete': '/api/v1/service-accounts/sa1',
      'service-account-token-create': '/api/v1/service-accounts/sa1/tokens',
      'service-account-token-delete': '/api/v1/service-accounts/sa1/tokens/t1',
      'service-account-token-rotate': '/api/v1/service-accounts/sa1/tokens/t1/rotate',
      'tenant-oidc-connection-get': '/api/v1/auth/oidc/connections/t1',
      'tenant-oidc-connection-update': '/api/v1/auth/oidc/connections/t1',
      'tenant-oidc-connection-delete': '/api/v1/auth/oidc/connections/t1',
      'admin-vdc-create': '/api/v1/admin/vdcs',
      'admin-vdc-update': '/api/v1/admin/vdcs/vdc-1',
      'admin-vdc-delete': '/api/v1/admin/vdcs/vdc-1',
      'vdc-gpu-quota-get': '/api/v1/vdcs/vdc-1/gpu/quota',
      'vdc-gpu-quota-update': '/api/v1/vdcs/vdc-1/gpu/quota',
      'storage-policy-create': '/api/v1/admin/connections/c1/storage-policies',
      'storage-policy-update': '/api/v1/admin/connections/c1/storage-policies/p1',
      'storage-policy-delete': '/api/v1/admin/connections/c1/storage-policies/p1',
      'evpn-zone-create': '/api/v1/admin/evpn-zones',
      'evpn-zone-update': '/api/v1/admin/evpn-zones/z1',
      'evpn-zone-delete': '/api/v1/admin/evpn-zones/z1',
      'evpn-zone-member-add': '/api/v1/admin/evpn-zones/z1/members',
      'evpn-zone-member-remove': '/api/v1/admin/evpn-zones/z1/members',
      'vdc-evpn-network-update': '/api/v1/vdcs/vdc-1/evpn-networks/n1',
      'mcp': '/api/v1/mcp',
    }
    for (const entry of PUBLIC_API_ALLOWLIST) {
      const path = samplePathById[entry.id]
      expect(path, `sample path for ${entry.id}`).toBeDefined()
      const edgeMatch = matchPublicApiPath(path, entry.method)
      expect(edgeMatch.ok).toBe(true)
      expect(edgeMatch.entryId).toBe(entry.id)

      const resolvedEntry = getAllowlistEntryById(edgeMatch.entryId!)!
      expect(matchesEntry(resolvedEntry, path, entry.method)).toBe(true)
      expect(matchEntryParams(resolvedEntry, path)).toEqual(edgeMatch.params)

      for (const other of PUBLIC_API_ALLOWLIST) {
        if (other.id === entry.id) continue
        expect(matchesEntry(other, path, entry.method)).toBe(false)
      }
    }
  })
})

describe('method-aware matching', () => {
  it('matches on (method, pattern) and serves HEAD from GET', () => {
    expect(matchPublicApiPath('/api/v1/vms', 'GET').entryId).toBe('vms-list')
    expect(matchPublicApiPath('/api/v1/vms', 'HEAD').ok).toBe(true)
    expect(matchPublicApiPath('/api/v1/vms', 'POST').ok).toBe(false)
    expect(allowedMethodsForPath('/api/v1/vms')).toEqual(['GET'])
    expect(allowedMethodsForPath('/api/v1/nope')).toEqual([])
  })

  it('opens the next free VMID of a connection to the VM read and write scopes (roadmap#265)', () => {
    expect(matchPublicApiPath('/api/v1/connections/c1/cluster/nextid', 'GET')).toEqual({ ok: true, entryId: 'vm-nextid', params: { id: 'c1' } })
    expect(getAllowlistEntryById('vm-nextid')?.requiredScopes).toEqual(['vms:read', 'vms:power', 'vms:write', 'vms:snapshot', 'vms:migrate', 'vms:delete'])
  })

  it('the VM {action} entry never swallows clone, template, unlock or migrate', () => {
    const guest = '/api/v1/connections/c1/guests/qemu/pve1/100'
    expect(matchPublicApiPath(`${guest}/start`, 'POST').entryId).toBe('vm-power')
    expect(matchPublicApiPath(`${guest}/resume`, 'POST').entryId).toBe('vm-power')
    for (const literal of ['clone', 'template', 'unlock', 'migrate']) {
      expect(matchPublicApiPath(`${guest}/${literal}`, 'POST').entryId).toBe(`vm-${literal}`)
    }
    expect(matchPublicApiPath(`${guest}/console`, 'POST').ok).toBe(false)
    expect(matchPublicApiPath(`${guest}/config`, 'POST').ok).toBe(false)
    expect(allowedMethodsForPath(`${guest}/config`).sort()).toEqual(['GET', 'PUT'])
    expect(allowedMethodsForPath(`${guest}/unlock`).sort()).toEqual(['GET', 'POST'])
  })

  it('backup-jobs/{jobId} never swallows its static sibling backup-jobs/runs', () => {
    const jobs = '/api/v1/connections/c1/backup-jobs'
    expect(matchPublicApiPath(`${jobs}/backup-1a2b`, 'GET').entryId).toBe('backup-job-get')
    for (const method of ['GET', 'PUT', 'DELETE', 'POST']) {
      expect(matchPublicApiPath(`${jobs}/runs`, method).ok, method).toBe(false)
    }
    expect(allowedMethodsForPath(`${jobs}/runs`)).toEqual([])
    // Fail closed on an escaped spelling of an excluded value, and on any escape in that segment.
    for (const spelling of ['%72uns', 'ru%6Es', 'backup%2D1']) {
      expect(matchPublicApiPath(`${jobs}/${spelling}`, 'GET').ok, spelling).toBe(false)
    }
    expect(matchPublicApiPath(`${jobs}/runs/guests`, 'POST').entryId).toBe('backup-job-guests')
  })

  it('keeps the micro-segmentation relay closed to public API tokens, reads and the emergency stop alike', () => {
    expect(matchPublicApiPath('/api/v1/firewall/microseg/c1/policy', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/microseg/c1/emergency-stop', 'POST').ok).toBe(false)
  })

  it('a PBS snapshot id carries its slashes encoded in its one segment only', () => {
    const snap = '/api/v1/pbs/p1/backups/ds1%2Fvm%2F100%2F1760000000'
    expect(matchPublicApiPath(snap, 'DELETE')).toMatchObject({ entryId: 'pbs-backup-delete', params: { backupId: 'ds1%2Fvm%2F100%2F1760000000' } })
    expect(matchPublicApiPath(`${snap}/verify`, 'POST').entryId).toBe('pbs-backup-verify')
    expect(matchPublicApiPath('/api/v1/pbs/p1/backups/ds1%2F..%2Fvm%2F100%2F1', 'DELETE').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/pbs/p1%2Fx/backups/ds1%2Fvm%2F100%2F1', 'DELETE').ok).toBe(false)
  })

  it('ha/{sid} never swallows its static siblings groups, affinity-rules and auto-ha', () => {
    const ha = '/api/v1/connections/c1/ha'
    expect(matchPublicApiPath(`${ha}/vm:100`, 'POST').entryId).toBe('ha-resource-upsert')
    expect(matchPublicApiPath(`${ha}/groups`, 'GET').entryId).toBe('ha-groups-list')
    expect(matchPublicApiPath(`${ha}/affinity-rules`, 'POST').entryId).toBe('ha-affinity-create')
    expect(matchPublicApiPath(`${ha}/auto-ha`, 'GET').entryId).toBe('ha-auto-get')
    for (const sibling of ['groups', 'affinity-rules', 'auto-ha']) {
      expect(matchPublicApiPath(`${ha}/${sibling}`, 'DELETE').ok, sibling).toBe(false)
    }
    expect(matchPublicApiPath(`${ha}/auto-ha`, 'POST').ok).toBe(false)
    // An escaped spelling of a sibling, or of the sid itself, fails closed.
    for (const spelling of ['%67roups', 'auto%2Dha', 'vm%3A100']) {
      expect(matchPublicApiPath(`${ha}/${spelling}`, 'POST').ok, spelling).toBe(false)
    }
  })

  it('a storage volid carries its slash encoded in its one segment only', () => {
    const content = '/api/v1/connections/c1/nodes/pve1/storage/local/content'
    expect(matchPublicApiPath(`${content}/local%3Aiso%2Fdebian.iso`, 'DELETE'))
      .toMatchObject({ entryId: 'storage-content-delete', params: { volid: 'local%3Aiso%2Fdebian.iso' } })
    expect(matchPublicApiPath(`${content}/local%3Aiso%2F..%2Fdebian.iso`, 'DELETE').ok).toBe(false)
    expect(matchPublicApiPath(`${content}/local%3Aiso%5Cdebian.iso`, 'DELETE').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/connections/c1/nodes/pve1/storage/lo%2Fcal/content/local%3Aiso%2Fdebian.iso', 'DELETE').ok).toBe(false)
  })

  it('an IP set entry CIDR carries its slash encoded in its one segment only', () => {
    const entries = '/api/v1/firewall/ipsets/c1/blocklist/entries'
    expect(matchPublicApiPath(`${entries}/10.0.0.0%2F24`, 'DELETE'))
      .toMatchObject({ entryId: 'fw-ipset-entry-delete', params: { cidr: '10.0.0.0%2F24' } })
    expect(matchPublicApiPath(`${entries}/10.0.0.0%2F..`, 'DELETE').ok).toBe(false)
    expect(matchPublicApiPath(`${entries}/10.0.0.0%5C24`, 'DELETE').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/ipsets/c1/block%2Flist/entries/10.0.0.0%2F24', 'DELETE').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/ipsets/c1/block%2Flist', 'DELETE').ok).toBe(false)
  })

  it('the firewall root and its unopened reads stay closed to tokens', () => {
    expect(matchPublicApiPath('/api/v1/firewall', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/logs/c1', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/microseg/c1/analyze', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/vms/c1/pve1/qemu/100/log', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/microseg/c1/vms', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/microseg/c1/vm/pve1/qemu/100', 'GET').ok).toBe(false)
    expect(matchPublicApiPath('/api/v1/firewall/microseg/c1/vm/pve1/qemu/100/simulate', 'GET').ok).toBe(false)
  })

  it('matchesEntry checks the method and isWriteEntry flags non-GET', () => {
    const vms = getAllowlistEntryById('vms-list')!
    expect(matchesEntry(vms, '/api/v1/vms', 'HEAD')).toBe(true)
    expect(matchesEntry(vms, '/api/v1/vms', 'DELETE')).toBe(false)
    expect(isWriteEntry(vms)).toBe(false)
    expect(isWriteEntry({ ...vms, method: 'POST' })).toBe(true)
    expect(isWriteEntry({ ...vms, method: 'POST', readOnly: true })).toBe(false)
  })

  it('the MCP endpoint is the only POST that counts as a read, and answers no other method', () => {
    expect(PUBLIC_API_ALLOWLIST.filter(e => e.readOnly).map(e => e.id)).toEqual(['mcp'])
    expect(matchPublicApiPath('/api/v1/mcp', 'POST')).toMatchObject({ ok: true, entryId: 'mcp' })
    expect(allowHeaderForPath('/api/v1/mcp')).toBe('POST')
    expect(getAllowlistEntryById('mcp')!.requiredScopes).toEqual(['mcp:use'])
  })
})

describe('segmentEnum and encodedSlashSegment (synthetic entries)', () => {
  const base = { requiredScopes: [] as string[], tag: 'VMs', routeFile: 'x', summary: 's', description: 'd', responseSchemaRef: 'R' } as const
  const entry = (e: Partial<AllowlistEntry> & Pick<AllowlistEntry, 'id' | 'method' | 'pattern'>): AllowlistEntry => ({ ...base, ...e })

  it('segmentEnum keeps {action} from swallowing a sibling literal', () => {
    const entries = [
      entry({ id: 'act', method: 'POST', pattern: '/x/{action}', segmentEnum: { action: ['start'] } }),
      entry({ id: 'clone', method: 'POST', pattern: '/x/clone' }),
    ]
    expect(_matchAgainst(entries, '/x/clone', 'POST').entryId).toBe('clone')
    expect(_matchAgainst(entries, '/x/start', 'POST').entryId).toBe('act')
    expect(_matchAgainst(entries, '/x/other', 'POST').ok).toBe(false)
  })

  it('lifts the encoded-slash refusal for the declared segment only', () => {
    const entries = [entry({ id: 'y', method: 'GET', pattern: '/y/{a}/{b}', encodedSlashSegment: 'b' })]
    expect(_matchAgainst(entries, '/y/1/s%2Fns%2Fvm', 'GET')).toEqual({ ok: true, entryId: 'y', params: { a: '1', b: 's%2Fns%2Fvm' } })
    expect(_matchAgainst(entries, '/y/1%2F2/s', 'GET').ok).toBe(false)
    expect(_matchAgainst(entries, '/y/1/..%2Fetc', 'GET').ok).toBe(false)
    expect(_matchAgainst(entries, '/y/1/a%5Cb', 'GET').ok).toBe(false)
    expect(_matchAgainst(entries, '/y/1/a%2F%2Fb', 'GET').ok).toBe(false)
    expect(_matchAgainst(entries, '/y/1/a%2F%zz', 'GET').ok).toBe(false)
    expect(_matchAgainst(entries, '/y/1/plain', 'GET').ok).toBe(true)
  })

  it('an entry without encodedSlashSegment still rejects an encoded slash anywhere', () => {
    const entries = [entry({ id: 'z', method: 'GET', pattern: '/z/{a}' })]
    expect(_matchAgainst(entries, '/z/a%2Fb', 'GET').ok).toBe(false)
    expect(_matchAgainst(entries, '/z/a%5cb', 'GET').ok).toBe(false)
  })
})

describe('Kubernetes cluster overview routes', () => {
  it('lists the node-to-VM link as a read for every Kubernetes scope', () => {
    const e = getAllowlistEntryById('k8s-node-vms')
    expect(e?.method).toBe('GET')
    expect(e?.requiredScopes).toEqual(['k8s:read', 'k8s:write', 'k8s:provision'])
    expect(matchPublicApiPath('/api/v1/k8s/clusters/c1/node-vms', 'GET').entryId).toBe('k8s-node-vms')
  })

  it('lists the certificate expiry as a read for every Kubernetes scope', () => {
    const e = getAllowlistEntryById('k8s-certificates')
    expect(e?.method).toBe('GET')
    expect(e?.requiredScopes).toEqual(['k8s:read', 'k8s:write', 'k8s:provision'])
    expect(matchPublicApiPath('/api/v1/k8s/clusters/c1/certificates', 'GET').entryId).toBe('k8s-certificates')
  })

  it('lists the applications as a read for every Kubernetes scope', () => {
    const e = getAllowlistEntryById('k8s-applications')
    expect(e?.method).toBe('GET')
    expect(e?.requiredScopes).toEqual(['k8s:read', 'k8s:write', 'k8s:provision'])
    expect(matchPublicApiPath('/api/v1/k8s/clusters/c1/applications', 'GET').entryId).toBe('k8s-applications')
  })
})
