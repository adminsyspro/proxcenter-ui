import type { MenuDataItem } from './types'

// Menu data with translation support
// Pass the t function from useTranslations() to get translated labels
// requiredFeature: feature ID from license that is required to access this menu item
// requires.globalPermission: one of its permissions must be held over the whole tenant, not on a part of it
// requires.notVdcTenant: hidden for a vDC tenant (neither the provider nor an MSP tenant)
export const menuData = (t: (key: string) => string = key => key): MenuDataItem[] => [
  {
    label: t('navigation.dashboard'),
    icon: 'ri-dashboard-line',
    href: '/home',
    requires: { hasVdc: false }, // provider / tenant-without-vdc landing
  },
  {
    label: t('navigation.myVdc'),
    icon: 'ri-cloud-line',
    href: '/my-vdc',
    permissions: ['sdn.vnet.view'],
    requires: { hasVdc: true }, // tenant cockpit
  },

  {
    isSection: true,
    label: t('navigation.infrastructure'),
    icon: 'ri-server-line',
    children: [
      {
        label: t('navigation.inventory'),
        icon: 'ri-database-fill',
        href: '/infrastructure/inventory',
        permissions: ['vm.view', 'node.view', 'k8s.view'] // At least one: a Kubernetes team reaches its clusters here
      },
      {
        label: t('navigation.topology'),
        icon: 'ri-mind-map',
        href: '/infrastructure/topology',
        permissions: ['vm.view', 'node.view'],
        // Cluster-wide layout (nodes / shared storages / SDN graph) is a
        // provider concern. Hidden for tenants (isProviderTenant) and for
        // VM / tag / pool scoped roles (infraScope). Both would re-leak the
        // node names we hide everywhere else in those views, even though such
        // roles legitimately keep vm.view to see and start/stop their guests.
        requires: { isProviderTenant: true, infraScope: true }
      },
      {
        label: t('navigation.gpu'),
        icon: 'ri-cpu-line',
        href: '/infrastructure/gpu',
        permissions: ['vm.view', 'node.view'],
        // Provider and MSP tenants only: a vDC tenant has no GPU page (lib/gpu/guard.ts).
        requiredFeature: 'gpu_management',
        requires: { notVdcTenant: true }
      },
      {
        // VDI pools (roadmap#285): provider, MSP and vDC tenants alike, each in its scope.
        // Never with a right on a part of the tenant (lib/vdi/guard.ts).
        label: t('navigation.vdi'),
        icon: 'ri-computer-line',
        href: '/infrastructure/vdi',
        permissions: ['vdi.manage'],
        requiredFeature: 'vdi',
        requires: { globalPermission: true }
      },
      {
        label: t('navigation.storage'),
        icon: 'ri-database-2-fill',
        href: '/storage/overview',
        permissions: ['storage.admin']
      },
      {
        label: t('navigation.ceph'),
        icon: 'simple-icons-ceph',
        href: '/storage/ceph',
        permissions: ['storage.admin']
      },
      {
        label: t('navigation.backups'),
        icon: 'ri-file-copy-fill',
        href: '/operations/backups',
        permissions: ['backup.view', 'backup.job.view']
      },
      {
        label: t('navigation.templates'),
        icon: 'ri-instance-line',
        // Tenants need to see the catalogue to deploy cloud images into their
        // vDC. Provider keeps automation.view for full management (upload,
        // delete, blueprints). Tenants only need vm.create to use the wizard.
        href: '/automation/templates',
        permissions: ['automation.view', 'vm.create'],
        // Its VDI tab (roadmap#285), which has the gate of the VDI page.
        orElse: [{ permissions: ['vdi.manage'], requiredFeature: 'vdi', requires: { globalPermission: true } }]
      }
    ]
  },

  {
    isSection: true,
    label: t('navigation.orchestration'),
    icon: 'ri-robot-line',
    permissions: ['automation.view'], // Provider-scope orchestration: DRS, SR, flows, resources
    requires: { isProviderTenant: true }, // Hidden in tenant view: these pages drive fleet-wide ops the tenant can't act on
    requiredFeature: 'drs', // Whole section requires DRS feature
    children: [
      {
        label: t('navigation.drs'),
        icon: 'ri-loop-left-fill',
        href: '/automation/drs',
        permissions: ['automation.view'],
        requires: { isProviderTenant: true },
        requiredFeature: 'drs'
      },
      {
        label: t('navigation.siteRecovery'),
        icon: 'ri-shield-star-line',
        href: '/automation/site-recovery',
        permissions: ['automation.view'],
        requires: { isProviderTenant: true },
        requiredFeature: 'ceph_replication'
      },
      {
        label: t('navigation.networkSecurity'),
        icon: 'ri-shield-flash-fill',
        href: '/automation/network',
        permissions: ['automation.view'],
        requires: { isProviderTenant: true },
        requiredFeature: 'microsegmentation'
      },
      {
        label: t('navigation.resources'),
        icon: 'ri-pie-chart-fill',
        href: '/infrastructure/resources',
        permissions: ['automation.view'],
        requires: { isProviderTenant: true },
        requiredFeature: 'green_metrics' // Requires Enterprise license
      }
    ]
  },

  {
    isSection: true,
    label: t('navigation.operations'),
    icon: 'ri-pulse-line',
    children: [
      {
        label: t('navigation.events'),
        icon: 'ri-calendar-event-line',
        href: '/operations/events',
        permissions: ['events.view']
      },
      {
        label: t('navigation.availability'),
        icon: 'ri-heart-pulse-line',
        href: '/operations/availability',
        // Every availability API answers 403 without connection.view (ui#1540).
        permissions: ['connection.view'],
        requires: { hasVdc: false }, // Provider and whole-connection tenants only, never a vDC
        requiredFeature: 'sla_monitoring'
      },
      {
        label: t('navigation.changes'),
        icon: 'ri-git-commit-line',
        href: '/operations/changes',
        // The API's own check (not changes.view): every tenant system role,
        // vDC ones included, carries it, and a role without it would only
        // reach a 403 page (ui#1540).
        permissions: ['connection.view'],
        requiredFeature: 'change_tracking'
      },
      {
        label: t('navigation.alerts'),
        icon: 'ri-notification-3-line',
        href: '/operations/alerts',
        // The API's own check (not alerts.view), as Change Tracking (ui#1540).
        permissions: ['connection.view'],
        requiredFeature: 'alerts'
      },
      {
        label: t('navigation.jobs'),
        icon: 'ri-play-list-2-line',
        href: '/operations/task-center',
        permissions: ['tasks.view'],
        requiredFeature: 'task_center' // Requires Enterprise license
      },
      {
        label: t('navigation.reports'),
        icon: 'ri-file-chart-line',
        href: '/operations/reports',
        // Every tenant system role carries reports.view, so vDC tenant menus
        // keep the entry; a custom role without it no longer lands on a 403 page.
        permissions: ['reports.view'],
        requiredFeature: 'reports'
      }
    ]
  },

  {
    isSection: true,
    label: t('navigation.securityAccess'),
    icon: 'ri-shield-keyhole-line',
    // Section gate removed so the Audit item can appear for vDC tenants
    // (scoping evaluation). Each child still enforces its own permissions,
    // so users/rbac/compliance stay admin-only as before.
    children: [
      {
        label: t('navigation.users'),
        icon: 'ri-user-line',
        href: '/security/users',
        permissions: ['admin.users']
      },
      {
        label: t('navigation.rbacRoles'),
        icon: 'ri-lock-2-line',
        href: '/security/rbac',
        permissions: ['admin.rbac'],
        requiredFeature: 'rbac' // Requires Enterprise license
      },
      {
        label: t('navigation.auditLogs'),
        icon: 'ri-file-search-line',
        href: '/security/audit',
        permissions: ['admin.audit']
      },
      {
        label: t('navigation.compliance'),
        icon: 'ri-shield-check-line',
        href: '/security/compliance',
        permissions: ['admin.compliance'],
        requiredFeature: 'compliance'
      }
    ]
  },

  {
    isSection: true,
    label: t('navigation.settings'),
    icon: 'ri-settings-4-line',
    permissions: ['admin.settings', 'connection.manage'],
    children: [
      {
        label: t('navigation.settings'),
        icon: 'ri-settings-3-line',
        href: '/settings',
        permissions: ['connection.manage', 'admin.settings']
      }
    ]
  }
]
