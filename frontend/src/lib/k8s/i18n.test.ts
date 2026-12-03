import { describe, it, expect } from 'vitest'
import en from '@/messages/en.json'
import fr from '@/messages/fr.json'
import de from '@/messages/de.json'
import zh from '@/messages/zh-CN.json'
import es from '@/messages/es.json'
import ko from '@/messages/ko.json'

const required = [
  'kubernetes.metrics.byPod', 'kubernetes.metrics.cpu', 'kubernetes.metrics.empty', 'kubernetes.metrics.error.bad_answer', 'kubernetes.metrics.error.tls', 'kubernetes.metrics.error.blocked', 'kubernetes.metrics.error.too_large', 'kubernetes.metrics.error.config', 'kubernetes.metrics.error.forbidden', 'kubernetes.metrics.error.generic', 'kubernetes.metrics.error.no_cadvisor', 'kubernetes.metrics.error.no_prometheus', 'kubernetes.metrics.error.not_found', 'kubernetes.metrics.error.timeout', 'kubernetes.metrics.error.unreachable', 'kubernetes.metrics.line.both', 'kubernetes.metrics.line.noLimit', 'kubernetes.metrics.line.noRequest', 'kubernetes.metrics.line.none', 'kubernetes.metrics.markOom', 'kubernetes.metrics.markRestart', 'kubernetes.metrics.memory', 'kubernetes.metrics.noPods', 'kubernetes.metrics.noRequestTotal', 'kubernetes.metrics.olderRevisions', 'kubernetes.metrics.ooms', 'kubernetes.metrics.openHelm', 'kubernetes.metrics.others', 'kubernetes.metrics.period.1h', 'kubernetes.metrics.period.24h', 'kubernetes.metrics.period.6h', 'kubernetes.metrics.period.7d', 'kubernetes.metrics.requestedTotal', 'kubernetes.metrics.restarts', 'kubernetes.metrics.shared', 'kubernetes.metrics.source.ca', 'kubernetes.metrics.source.cancel', 'kubernetes.metrics.source.clearToken', 'kubernetes.metrics.source.field.invalid_ca', 'kubernetes.metrics.source.field.invalid_matchers', 'kubernetes.metrics.source.field.invalid_mode', 'kubernetes.metrics.source.field.invalid_port', 'kubernetes.metrics.source.field.invalid_service', 'kubernetes.metrics.source.field.invalid_token', 'kubernetes.metrics.source.field.invalid_url', 'kubernetes.metrics.source.insecure', 'kubernetes.metrics.source.invalid', 'kubernetes.metrics.source.matchers', 'kubernetes.metrics.source.matchersHelp', 'kubernetes.metrics.source.mode.auto', 'kubernetes.metrics.source.mode.external', 'kubernetes.metrics.source.mode.service', 'kubernetes.metrics.source.name', 'kubernetes.metrics.source.namespace', 'kubernetes.metrics.source.noCandidates', 'kubernetes.metrics.source.other', 'kubernetes.metrics.source.port', 'kubernetes.metrics.source.save', 'kubernetes.metrics.source.saveError', 'kubernetes.metrics.source.service', 'kubernetes.metrics.source.test', 'kubernetes.metrics.source.tested', 'kubernetes.metrics.source.title', 'kubernetes.metrics.source.token', 'kubernetes.metrics.source.tokenKept', 'kubernetes.metrics.source.updated', 'kubernetes.metrics.source.url', 'kubernetes.metrics.sourceButton', 'kubernetes.metrics.tab', 'kubernetes.metrics.top.cpu', 'kubernetes.metrics.top.empty', 'kubernetes.metrics.top.memory', 'kubernetes.metrics.top.title', 'kubernetes.metrics.total',
  'kubernetes.workers.add', 'kubernetes.workers.addButton', 'kubernetes.workers.addHelp', 'kubernetes.workers.addTitle', 'kubernetes.workers.cancel', 'kubernetes.workers.changing', 'kubernetes.workers.count', 'kubernetes.workers.draining', 'kubernetes.workers.error.connection_busy', 'kubernetes.workers.error.drain', 'kubernetes.workers.error.generic', 'kubernetes.workers.error.invalid', 'kubernetes.workers.error.invalid_request', 'kubernetes.workers.error.not_a_worker', 'kubernetes.workers.error.not_cordoned', 'kubernetes.workers.error.not_deployed', 'kubernetes.workers.error.nothing_to_change', 'kubernetes.workers.error.run_not_changeable', 'kubernetes.workers.error.too_many', 'kubernetes.workers.error.unavailable', 'kubernetes.workers.error.vm_not_node', 'kubernetes.workers.error.workers_not_changeable', 'kubernetes.workers.failed', 'kubernetes.workers.ip', 'kubernetes.workers.remove', 'kubernetes.workers.removeAction', 'kubernetes.workers.removeText', 'kubernetes.workers.removeTitle', 'kubernetes.workers.removeWarning', 'kubernetes.workers.removing', 'kubernetes.workers.sizeCores', 'kubernetes.workers.sizeDisk', 'kubernetes.workers.sizeMemory', 'kubernetes.workers.vmid',
  'kubernetes.upgrade.button', 'kubernetes.upgrade.upToDate', 'kubernetes.upgrade.recommended', 'kubernetes.upgrade.path', 'kubernetes.upgrade.pathHelp', 'kubernetes.upgrade.cancel', 'kubernetes.upgrade.current', 'kubernetes.upgrade.error.connection_busy', 'kubernetes.upgrade.error.generic', 'kubernetes.upgrade.error.invalid', 'kubernetes.upgrade.error.not_deployed', 'kubernetes.upgrade.error.run_not_changeable', 'kubernetes.upgrade.error.unavailable', 'kubernetes.upgrade.error.upgrade_unsupported', 'kubernetes.upgrade.failed', 'kubernetes.upgrade.how', 'kubernetes.upgrade.refusal.format', 'kubernetes.upgrade.refusal.not_newer', 'kubernetes.upgrade.refusal.skips_minor', 'kubernetes.upgrade.refusal.unknown_current', 'kubernetes.upgrade.running', 'kubernetes.upgrade.singleControlPlane', 'kubernetes.upgrade.start', 'kubernetes.upgrade.target', 'kubernetes.upgrade.targetHelp', 'kubernetes.upgrade.title', 'kubernetes.upgrade.unsupported',
  'kubernetes.provision.progress.integrated',
  'kubernetes.delete.destroyRefused',
  'kubernetes.provision.error.cluster_name_taken', 'kubernetes.provision.error.snippet_storage_shared', 'kubernetes.provision.error.snippet_storage_missing', 'kubernetes.provision.progress.nameTaken',
  'kubernetes.provision.review.vms', 'kubernetes.provision.distro.rke2Cni',
  'kubernetes.provision.validation.snippetRequired', 'kubernetes.provision.validation.osImageUrlRequired', 'kubernetes.provision.validation.osImageChecksumRequired', 'kubernetes.provision.validation.osImageChecksumFormat', 'kubernetes.provision.validation.clusterNameRequired', 'kubernetes.provision.validation.connectionRequired', 'kubernetes.provision.validation.nodeRequired', 'kubernetes.provision.validation.imageDatastoreRequired', 'kubernetes.provision.validation.vmDatastoreRequired', 'kubernetes.provision.validation.bridgeRequired', 'kubernetes.provision.validation.gatewayRequired', 'kubernetes.provision.validation.dnsRequired', 'kubernetes.provision.validation.talosVersionRequired', 'kubernetes.provision.validation.kubernetesVersionRequired', 'kubernetes.provision.validation.schematicRequired', 'kubernetes.provision.validation.k3sVersionRequired', 'kubernetes.provision.validation.rke2VersionRequired', 'kubernetes.provision.validation.kubernetesVersionPrefix', 'kubernetes.provision.validation.cniInvalid', 'kubernetes.provision.validation.vipRequired', 'kubernetes.provision.validation.vipInvalid', 'kubernetes.provision.validation.distroRequired', 'kubernetes.provision.validation.controlPlaneRequired', 'kubernetes.provision.validation.controlPlaneCount', 'kubernetes.provision.validation.controlPlaneCores', 'kubernetes.provision.validation.controlPlaneMemory', 'kubernetes.provision.validation.controlPlaneDisk', 'kubernetes.provision.validation.workerCores', 'kubernetes.provision.validation.workerMemory', 'kubernetes.provision.validation.workerDisk', 'kubernetes.provision.validation.rangesOverlap', 'kubernetes.provision.validation.nodeIpMissing', 'kubernetes.provision.validation.nodeIpInvalid', 'kubernetes.provision.validation.nodeIpGateway', 'kubernetes.provision.validation.nodeIpDuplicate', 'kubernetes.provision.validation.vmidDuplicate', 'kubernetes.provision.validation.vipGateway', 'kubernetes.provision.validation.vipNodeIp', 'kubernetes.provision.validation.clusterNameFormat', 'kubernetes.provision.validation.podCidrInvalid', 'kubernetes.provision.validation.serviceCidrInvalid', 'kubernetes.provision.validation.podCidrOverlapNodes', 'kubernetes.provision.validation.serviceCidrOverlapNodes',
  'kubernetes.provision.deployButton', 'kubernetes.provision.distro.cni', 'kubernetes.provision.distro.cniSelect', 'kubernetes.provision.distro.k3s', 'kubernetes.provision.distro.k3sDesc', 'kubernetes.provision.distro.k3sHaNote', 'kubernetes.provision.distro.k3sVersion', 'kubernetes.provision.distro.kubeadm', 'kubernetes.provision.distro.kubeadmChip', 'kubernetes.provision.distro.kubeadmDesc', 'kubernetes.provision.distro.kubeadmHaNote', 'kubernetes.provision.distro.kubeadmVersion', 'kubernetes.provision.distro.kubernetesVersion', 'kubernetes.provision.distro.noSnippetDatastore', 'kubernetes.provision.distro.osImageChecksum', 'kubernetes.provision.distro.osImageUrl', 'kubernetes.provision.distro.podCidr', 'kubernetes.provision.distro.rke2', 'kubernetes.provision.distro.rke2Desc', 'kubernetes.provision.distro.rke2HaNote', 'kubernetes.provision.distro.rke2Version', 'kubernetes.provision.distro.select', 'kubernetes.provision.distro.snippetDatastore', 'kubernetes.provision.distro.snippetDatastoreHelp', 'kubernetes.provision.distro.talos', 'kubernetes.provision.distro.talosDesc', 'kubernetes.provision.distro.talosVersion', 'kubernetes.provision.error.CONNECTION_LICENSE_EXCLUDED', 'kubernetes.provision.error.cidrInvalid', 'kubernetes.provision.error.cidrOverlapEach', 'kubernetes.provision.error.cidrOverlapNodes', 'kubernetes.provision.error.cluster_name_active', 'kubernetes.provision.error.connection_busy', 'kubernetes.provision.error.generic', 'kubernetes.provision.error.invalid_request', 'kubernetes.provision.error.ssh_access_required', 'kubernetes.provision.error.unavailable', 'kubernetes.provision.network.cidrHelp', 'kubernetes.provision.network.controlPlaneNodes', 'kubernetes.provision.network.dns', 'kubernetes.provision.network.dnsHelp', 'kubernetes.provision.network.gateway', 'kubernetes.provision.network.ip', 'kubernetes.provision.network.podCidr', 'kubernetes.provision.network.serviceCidr', 'kubernetes.provision.network.subnetPrefix', 'kubernetes.provision.network.vip', 'kubernetes.provision.network.vipHelp', 'kubernetes.provision.network.vmid', 'kubernetes.provision.network.workerNodes', 'kubernetes.provision.progress.downloadKubeconfig', 'kubernetes.provision.progress.failedTitle', 'kubernetes.provision.progress.hideLogs', 'kubernetes.provision.progress.noRun', 'kubernetes.provision.progress.openCluster', 'kubernetes.provision.progress.phase.applying', 'kubernetes.provision.progress.phase.bootstrapping', 'kubernetes.provision.progress.phase.failed', 'kubernetes.provision.progress.phase.initializing', 'kubernetes.provision.progress.phase.queued', 'kubernetes.provision.progress.phase.ready', 'kubernetes.provision.progress.registerFailed', 'kubernetes.provision.progress.registered', 'kubernetes.provision.progress.registering', 'kubernetes.provision.progress.showLogs', 'kubernetes.provision.progress.steps.apply', 'kubernetes.provision.progress.steps.bootstrap', 'kubernetes.provision.progress.steps.init', 'kubernetes.provision.progress.steps.ready', 'kubernetes.provision.progress.steps.register', 'kubernetes.provision.progress.waitingForLogs', 'kubernetes.provision.review.deployFailed', 'kubernetes.provision.review.deployNow', 'kubernetes.provision.review.summary', 'kubernetes.provision.review.nodes', 'kubernetes.provision.steps.distro', 'kubernetes.provision.steps.network', 'kubernetes.provision.steps.progress', 'kubernetes.provision.steps.review', 'kubernetes.provision.steps.target', 'kubernetes.provision.steps.topology', 'kubernetes.provision.target.bridge', 'kubernetes.provision.target.clusterName', 'kubernetes.provision.target.clusterNameHelp', 'kubernetes.provision.target.connection', 'kubernetes.provision.target.imageDatastore', 'kubernetes.provision.target.noBridges', 'kubernetes.provision.target.noImageDatastore', 'kubernetes.provision.target.noVmDatastore', 'kubernetes.provision.target.node', 'kubernetes.provision.target.vlan', 'kubernetes.provision.target.vlanPlaceholder', 'kubernetes.provision.target.vmDatastore', 'kubernetes.provision.title', 'kubernetes.provision.topology.cores', 'kubernetes.provision.topology.cpCount', 'kubernetes.provision.topology.cpSizing', 'kubernetes.provision.topology.disk', 'kubernetes.provision.topology.memory', 'kubernetes.provision.topology.workerCount', 'kubernetes.provision.topology.workerSizing',
  'kubernetes.delete.destroyNodes', 'kubernetes.delete.destroyNodesWarn', 'kubernetes.delete.destroyFailed',
  'kubernetes.history.action.cordon', 'kubernetes.history.action.create', 'kubernetes.history.action.delete', 'kubernetes.history.action.drain', 'kubernetes.history.action.restart', 'kubernetes.history.action.rollback', 'kubernetes.history.action.scale', 'kubernetes.history.action.uncordon', 'kubernetes.history.action.update', 'kubernetes.history.by', 'kubernetes.history.empty', 'kubernetes.history.error', 'kubernetes.history.failed', 'kubernetes.history.filter.action', 'kubernetes.history.filter.all', 'kubernetes.history.filter.event', 'kubernetes.history.filter.rollout', 'kubernetes.history.partial', 'kubernetes.history.retention', 'kubernetes.history.rollout', 'kubernetes.history.rolloutRestart', 'kubernetes.history.rolloutConfig', 'kubernetes.history.title', 'kubernetes.history.problemsOnly', 'kubernetes.history.storedUnavailable', 'kubernetes.history.mode.chart', 'kubernetes.history.density', 'kubernetes.history.slot', 'kubernetes.history.clusterWide', 'kubernetes.history.search',
  'kubernetes.explorer.compareWith', 'kubernetes.compare.title', 'kubernetes.compare.with', 'kubernetes.compare.onlyChanges', 'kubernetes.compare.noOther', 'kubernetes.compare.error', 'kubernetes.compare.identical', 'kubernetes.compare.changes', 'kubernetes.compare.truncated', 'kubernetes.compare.close',
  'kubernetes.issues.counts', 'kubernetes.issues.empty', 'kubernetes.issues.reason.configError', 'kubernetes.issues.reason.crashLoop', 'kubernetes.issues.reason.evicted', 'kubernetes.issues.reason.imagePull', 'kubernetes.issues.reason.jobFailed', 'kubernetes.issues.reason.nodeCordoned', 'kubernetes.issues.reason.nodeNotReady', 'kubernetes.issues.reason.nodePressure', 'kubernetes.issues.reason.oomKilled', 'kubernetes.issues.reason.pending', 'kubernetes.issues.reason.podFailed', 'kubernetes.issues.reason.pvcPending', 'kubernetes.issues.reason.restarting', 'kubernetes.issues.reason.unschedulable', 'kubernetes.issues.reason.workloadDegraded', 'kubernetes.issues.reason.workloadDown', 'kubernetes.issues.severity.critical', 'kubernetes.issues.severity.warning', 'kubernetes.issues.title',
  'kubernetes.workload.action.delete', 'kubernetes.workload.action.restart', 'kubernetes.workload.action.rollback', 'kubernetes.workload.action.scale', 'kubernetes.workload.body.delete', 'kubernetes.workload.body.restart', 'kubernetes.workload.cancel', 'kubernetes.workload.current', 'kubernetes.workload.currentReplicas', 'kubernetes.workload.done.delete', 'kubernetes.workload.done.restart', 'kubernetes.workload.done.rollback', 'kubernetes.workload.done.scale', 'kubernetes.workload.error.auth_failed', 'kubernetes.workload.error.conflict', 'kubernetes.workload.error.forbidden', 'kubernetes.workload.error.generic', 'kubernetes.workload.error.not_found', 'kubernetes.workload.error.unreachable', 'kubernetes.workload.noRevision', 'kubernetes.workload.replicas', 'kubernetes.workload.revision', 'kubernetes.workload.title.delete', 'kubernetes.workload.title.restart', 'kubernetes.workload.title.rollback', 'kubernetes.workload.title.scale',
  'kubernetes.sectionTitle', 'kubernetes.addCluster',
  'kubernetes.importCluster', 'kubernetes.empty',
  'kubernetes.health.healthy', 'kubernetes.health.degraded',
  'kubernetes.health.unreachable', 'kubernetes.health.auth_failed',
  'kubernetes.health.stale', 'kubernetes.health.unknown',
  'kubernetes.health.integrating', 'kubernetes.health.checking',
  'kubernetes.health.recheck', 'kubernetes.health.lastChecked',
  'kubernetes.importDialog.title', 'kubernetes.importDialog.pasteLabel',
  'kubernetes.importDialog.contextLabel', 'kubernetes.importDialog.nameLabel',
  'kubernetes.importDialog.leastPrivilegeHint', 'kubernetes.delete.confirm',
  'kubernetes.explorer.overview.status.title', 'kubernetes.explorer.overview.status.nodes', 'kubernetes.explorer.overview.status.conditions', 'kubernetes.explorer.overview.status.pods', 'kubernetes.explorer.overview.status.podsByNamespace', 'kubernetes.explorer.overview.status.certificates', 'kubernetes.explorer.overview.status.none', 'kubernetes.explorer.overview.status.notRead', 'kubernetes.explorer.overview.status.healthy', 'kubernetes.explorer.overview.status.active', 'kubernetes.explorer.overview.status.unknown', 'kubernetes.explorer.overview.status.notReady', 'kubernetes.explorer.overview.status.nsCounts', 'kubernetes.explorer.overview.status.certExpired', 'kubernetes.explorer.overview.status.certExpires', 'kubernetes.explorer.overview.status.cert.apiserver', 'kubernetes.explorer.overview.status.cert.ca', 'kubernetes.explorer.overview.status.cert.client', 'kubernetes.explorer.overview.status.count.ok', 'kubernetes.explorer.overview.status.count.warn', 'kubernetes.explorer.overview.status.count.bad', 'kubernetes.explorer.overview.status.count.unknown', 'kubernetes.explorer.overview.history.title', 'kubernetes.explorer.overview.history.metric.cpu', 'kubernetes.explorer.overview.history.metric.ram', 'kubernetes.explorer.overview.history.metric.net', 'kubernetes.explorer.overview.history.metric.disk', 'kubernetes.explorer.overview.history.period.hour', 'kubernetes.explorer.overview.history.period.day', 'kubernetes.explorer.overview.history.period.week', 'kubernetes.explorer.overview.history.period.month', 'kubernetes.explorer.overview.history.period.year', 'kubernetes.explorer.overview.history.none', 'kubernetes.explorer.overview.history.error', 'kubernetes.explorer.overview.history.missing', 'kubernetes.explorer.overview.history.vmOf', 'kubernetes.explorer.overview.history.reason.ambiguous', 'kubernetes.explorer.overview.history.reason.gone', 'kubernetes.explorer.overview.history.reason.no_match', 'kubernetes.explorer.overview.history.reason.no_visibility', 'kubernetes.explorer.overview.history.reason.forbidden', 'kubernetes.explorer.overview.history.reason.connection_unavailable', 'kubernetes.explorer.overview.kpi.nodes', 'kubernetes.explorer.overview.kpi.pods', 'kubernetes.explorer.overview.kpi.workloads', 'kubernetes.explorer.overview.kpi.cpu', 'kubernetes.explorer.overview.kpi.memory', 'kubernetes.explorer.overview.kpi.nodesDetail', 'kubernetes.explorer.overview.kpi.cpuDetail', 'kubernetes.explorer.overview.kpi.podsPending', 'kubernetes.explorer.overview.kpi.podsFailed', 'kubernetes.explorer.overview.kpi.podsCompleted', 'kubernetes.explorer.overview.kpi.podsAllRunning', 'kubernetes.explorer.overview.kpi.workloadsNotReady', 'kubernetes.explorer.overview.kpi.workloadsAllReady', 'kubernetes.explorer.overview.kpi.memoryDetail', 'kubernetes.explorer.overview.kpi.noMetrics', 'kubernetes.explorer.overview.kpi.notRead', 'kubernetes.explorer.overview.kpi.metricsForbidden', 'kubernetes.explorer.overview.kpi.metricsError', 'kubernetes.explorer.overview.lists.restarts',
  'kubernetes.applications.title', 'kubernetes.applications.subtitle', 'kubernetes.applications.total', 'kubernetes.applications.health.unhealthy', 'kubernetes.applications.health.degraded', 'kubernetes.applications.health.healthy', 'kubernetes.applications.health.idle', 'kubernetes.applications.source.argocd', 'kubernetes.applications.source.flux', 'kubernetes.applications.source.helm', 'kubernetes.applications.source.label', 'kubernetes.applications.source.ungrouped', 'kubernetes.applications.filters.status', 'kubernetes.applications.filters.class', 'kubernetes.applications.filters.source', 'kubernetes.applications.filters.env', 'kubernetes.applications.filters.system', 'kubernetes.applications.noEnv', 'kubernetes.applications.search', 'kubernetes.applications.empty', 'kubernetes.applications.error', 'kubernetes.applications.truncated', 'kubernetes.applications.close', 'kubernetes.applications.col.application', 'kubernetes.applications.col.namespace', 'kubernetes.applications.col.env', 'kubernetes.applications.col.class', 'kubernetes.applications.col.ready', 'kubernetes.applications.col.version', 'kubernetes.applications.col.workloads', 'kubernetes.applications.col.source', 'kubernetes.applications.instances', 'kubernetes.applications.versions', 'kubernetes.applications.instancesTitle', 'kubernetes.applications.kind.deployment', 'kubernetes.applications.kind.statefulset', 'kubernetes.applications.kind.daemonset', 'kubernetes.applications.kind.cronjob', 'kubernetes.applications.kind.job', 'kubernetes.applications.kind.service', 'kubernetes.applications.workloads.deployment', 'kubernetes.applications.workloads.statefulset', 'kubernetes.applications.workloads.daemonset', 'kubernetes.applications.workloads.cronjob', 'kubernetes.applications.workloads.job', 'kubernetes.applications.openSource.helm', 'kubernetes.applications.openSource.gitops', 'kubernetes.applications.filters.clear', 'kubernetes.applications.filters.title', 'kubernetes.applications.listLabel', 'kubernetes.explorer.nav.collapse', 'kubernetes.explorer.nav.expand', 'kubernetes.tree.clusters', 'kubernetes.tree.nodes', 'kubernetes.tree.pods', 'kubernetes.fleet.tabProblems', 'kubernetes.fleet.empty', 'kubernetes.fleet.unavailable', 'kubernetes.fleet.sweptAt', 'kubernetes.fleet.notSwept', 'kubernetes.fleet.sweepFailed', 'kubernetes.fleet.incomplete', 'kubernetes.fleet.since', 'kubernetes.fleet.pods', 'kubernetes.fleet.severity', 'kubernetes.fleet.all', 'kubernetes.fleet.critical', 'kubernetes.fleet.warning', 'kubernetes.fleet.cluster', 'kubernetes.fleet.allClusters', 'kubernetes.fleet.object', 'kubernetes.fleet.namespace', 'kubernetes.fleet.reason', 'kubernetes.fleet.duration', 'kubernetes.fleet.clusterWide', 'kubernetes.fleet.counter', 'kubernetes.fleet.certExpires', 'kubernetes.fleet.certExpired', 'kubernetes.fleet.clusterUnreachable', 'kubernetes.fleet.certName.apiserver', 'kubernetes.fleet.certName.ca', 'kubernetes.fleet.certName.client', 'kubernetes.fleet.search', 'kubernetes.fleet.searchNone', 'kubernetes.fleet.searchMore', 'kubernetes.fleet.searchIncomplete', 'kubernetes.fleet.kindOne.pod', 'kubernetes.fleet.kindOne.deployment', 'kubernetes.fleet.kindOne.statefulset', 'kubernetes.fleet.kindOne.daemonset', 'kubernetes.fleet.kindOne.job', 'kubernetes.fleet.kindOne.cronjob', 'kubernetes.fleet.kindOne.service', 'kubernetes.fleet.kindOne.ingress', 'kubernetes.fleet.kindOne.configmap', 'kubernetes.fleet.kindOne.pvc', 'kubernetes.fleet.kindOne.node', 'kubernetes.fleet.kindOne.namespace', 'kubernetes.fleet.anyKind', 'kubernetes.fleet.reasonShort.nodeNotReady', 'kubernetes.fleet.reasonShort.nodePressure', 'kubernetes.fleet.reasonShort.nodeCordoned', 'kubernetes.fleet.reasonShort.crashLoop', 'kubernetes.fleet.reasonShort.imagePull', 'kubernetes.fleet.reasonShort.oomKilled', 'kubernetes.fleet.reasonShort.configError', 'kubernetes.fleet.reasonShort.podFailed', 'kubernetes.fleet.reasonShort.evicted', 'kubernetes.fleet.reasonShort.unschedulable', 'kubernetes.fleet.reasonShort.pending', 'kubernetes.fleet.reasonShort.restarting', 'kubernetes.fleet.reasonShort.workloadDown', 'kubernetes.fleet.reasonShort.workloadDegraded', 'kubernetes.fleet.reasonShort.jobFailed', 'kubernetes.fleet.reasonShort.pvcPending', 'kubernetes.fleet.reasonShort.clusterUnreachable', 'kubernetes.fleet.reasonShort.certExpiring', 'kubernetes.applications.class.service', 'kubernetes.applications.class.worker', 'kubernetes.applications.class.job',
  'kubernetes.explorer.drawer.copy', 'kubernetes.explorer.drawer.copied', 'kubernetes.explorer.drawer.issueNotReady', 'kubernetes.explorer.drawer.completed', 'kubernetes.explorer.drawer.refresh', 'kubernetes.explorer.drawer.pods', 'kubernetes.explorer.drawer.podsTruncated', 'kubernetes.explorer.drawer.open', 'kubernetes.explorer.drawer.issue', 'kubernetes.explorer.drawer.issueMessage', 'kubernetes.explorer.drawer.issueExit', 'kubernetes.explorer.drawer.init', 'kubernetes.explorer.drawer.ready', 'kubernetes.explorer.drawer.notReady', 'kubernetes.explorer.drawer.image', 'kubernetes.explorer.drawer.restarts', 'kubernetes.explorer.drawer.waiting', 'kubernetes.explorer.drawer.lastExitLabel', 'kubernetes.explorer.drawer.lastExit', 'kubernetes.explorer.drawer.lastExitAge', 'kubernetes.explorer.drawer.ports', 'kubernetes.explorer.drawer.requests', 'kubernetes.explorer.drawer.limits', 'kubernetes.explorer.drawer.cpu', 'kubernetes.explorer.drawer.memory',
  'kubernetes.explorer.charts.restartsTitle', 'kubernetes.explorer.charts.noRestarts',
  'kubernetes.explorer.charts.warningsTitle', 'kubernetes.explorer.charts.noWarnings',
  'kubernetes.explorer.charts.forbidden', 'kubernetes.explorer.charts.incomplete',
  'kubernetes.explorer.charts.noPods',
  'kubernetes.explorer.detail.truncated',
  'kubernetes.explorer.detail.section.info', 'kubernetes.explorer.detail.section.capacity',
  'kubernetes.explorer.detail.section.conditions', 'kubernetes.explorer.detail.section.taints',
  'kubernetes.explorer.detail.section.resources', 'kubernetes.explorer.detail.section.volumes',
  'kubernetes.explorer.detail.section.selector', 'kubernetes.explorer.detail.section.ports',
  'kubernetes.explorer.detail.section.rules', 'kubernetes.explorer.detail.section.tls',
  'kubernetes.explorer.detail.section.dataKeys', 'kubernetes.node.ops.cordon',
  'kubernetes.node.ops.uncordon', 'kubernetes.node.ops.drain',
  'kubernetes.node.ops.enterMaintenance',
  'kubernetes.node.ops.exitMaintenance', 'kubernetes.node.ops.scheduling.ready',
  'kubernetes.node.ops.scheduling.disabled', 'kubernetes.node.ops.confirmDrainTitle',
  'kubernetes.node.ops.confirmMaintenanceTitle', 'kubernetes.node.ops.confirmCordonTitle',
  'kubernetes.node.ops.confirmUncordonTitle', 'kubernetes.node.ops.willEvict',
  'kubernetes.node.ops.willSkip', 'kubernetes.node.ops.willRefuse',
  'kubernetes.node.ops.forceLabel', 'kubernetes.node.ops.draining',
  'kubernetes.node.ops.drained', 'kubernetes.node.ops.blockedByPdb',
  'kubernetes.node.ops.evictionFailed', 'kubernetes.node.ops.refusedHint',
  'kubernetes.node.ops.controlPlaneWarning', 'kubernetes.node.ops.lastNodeWarning',
  'kubernetes.node.ops.cancel', 'kubernetes.node.ops.confirm',
  'kubernetes.downloadKubeconfig',
]
function get(obj: any, path: string) { return path.split('.').reduce((o, k) => o?.[k], obj) }

describe('kubernetes i18n parity', () => {
  for (const locale of [['en', en], ['fr', fr], ['de', de], ['zh-CN', zh], ['es', es], ['ko', ko]] as const) {
    for (const key of required) {
      it(`${locale[0]} has ${key}`, () => {
        const v = get(locale[1], key)
        expect(typeof v).toBe('string')
        expect(v).not.toContain(String.fromCharCode(0x2014)) // no em-dash
      })
    }
  }
})

/** Every leaf of a subtree, as dotted paths. */
function leaves(obj: any, prefix: string): string[] {
  return Object.entries(obj ?? {}).flatMap(([k, v]) => (v && typeof v === 'object' ? leaves(v, `${prefix}.${k}`) : [`${prefix}.${k}`]))
}

describe('kubernetes registries i18n parity', () => {
  const keys = leaves((en as any).kubernetes.registries, 'kubernetes.registries')
  it('has the registry messages', () => {
    expect(keys.length).toBeGreaterThan(100)
  })
  for (const [name, messages] of [['fr', fr], ['de', de], ['zh-CN', zh], ['es', es], ['ko', ko]] as const) {
    it(`${name} has every registry message, without em-dash`, () => {
      expect(leaves((messages as any).kubernetes.registries, 'kubernetes.registries').sort()).toEqual([...keys].sort())
      for (const key of keys) expect(get(messages, key)).not.toContain(String.fromCharCode(0x2014))
    })
  }
})

describe('kubernetes helm i18n parity', () => {
  const keys = leaves((en as any).kubernetes.helm, 'kubernetes.helm')
  it('has the helm messages', () => {
    expect(keys.length).toBeGreaterThan(60)
  })
  for (const [name, messages] of [['fr', fr], ['de', de], ['zh-CN', zh], ['es', es], ['ko', ko]] as const) {
    it(`${name} has every helm message, without em-dash`, () => {
      expect(leaves((messages as any).kubernetes.helm, 'kubernetes.helm').sort()).toEqual([...keys].sort())
      for (const key of keys) expect(get(messages, key)).not.toContain(String.fromCharCode(0x2014))
    })
  }
})

describe('kubernetes pod access i18n parity', () => {
  const keys = [
    ...leaves((en as any).kubernetes.podAccess, 'kubernetes.podAccess'),
    ...leaves((en as any).settings.kubernetes.podAccess, 'settings.kubernetes.podAccess'),
    'audit.actions.consoleClose',
  ]
  it('has the pod access messages', () => {
    expect(keys.length).toBeGreaterThan(40)
  })
  for (const [name, messages] of [['fr', fr], ['de', de], ['zh-CN', zh], ['es', es], ['ko', ko]] as const) {
    it(`${name} has every pod access message, without em-dash`, () => {
      for (const key of keys) {
        expect(typeof get(messages, key), key).toBe('string')
        expect(get(messages, key)).not.toContain(String.fromCharCode(0x2014))
      }
      expect(leaves((messages as any).kubernetes.podAccess, 'kubernetes.podAccess')).toHaveLength(leaves((en as any).kubernetes.podAccess, 'kubernetes.podAccess').length)
    })
  }
})

describe('kubernetes audit i18n parity', () => {
  const keys = leaves((en as any).compliance.kubernetes, 'compliance.kubernetes')
  it('has the audit messages, each check named, described and remediated', () => {
    expect(keys.length).toBeGreaterThan(90)
    for (const id of Object.keys((en as any).compliance.kubernetes.checks)) {
      for (const leaf of ['name', 'description', 'remediation']) expect(keys).toContain(`compliance.kubernetes.checks.${id}.${leaf}`)
    }
  })
  for (const [name, messages] of [['fr', fr], ['de', de], ['zh-CN', zh], ['es', es], ['ko', ko]] as const) {
    it(`${name} has every audit message, without em-dash`, () => {
      expect(leaves((messages as any).compliance.kubernetes, 'compliance.kubernetes').sort()).toEqual([...keys].sort())
      for (const key of keys) expect(get(messages, key)).not.toContain(String.fromCharCode(0x2014))
    })
  }
})

describe('kubernetes access and quotas i18n (lot 7)', () => {
  const kinds = ['serviceaccount', 'role', 'clusterrole', 'rolebinding', 'clusterrolebinding', 'resourcequota', 'limitrange']
  const cols = ['rules', 'wildcard', 'aggregated', 'role', 'subjects', 'automount', 'top', 'topRatio', 'types', 'defaultCpu', 'defaultMemory', 'quota']
  const keys = [
    ...kinds.map(k => `kubernetes.explorer.kind.${k}`),
    ...cols.map(c => `kubernetes.explorer.col.${c}`),
    'kubernetes.explorer.group.access',
    ...['rules', 'selectors', 'quota', 'limits', 'pullSecrets'].map(k => `kubernetes.explorer.detail.section.${k}`),
    ...['role', 'subjects', 'viewRights', 'subjectKind.User', 'subjectKind.Group', 'subjectKind.ServiceAccount'].map(k => `kubernetes.explorer.drawer.${k}`),
    ...leaves((en as any).kubernetes.explorer.value, 'kubernetes.explorer.value'),
    ...leaves((en as any).kubernetes.access, 'kubernetes.access'),
    ...leaves((en as any).settings.kubernetes.audit, 'settings.kubernetes.audit'),
  ]
  for (const [name, messages] of [['en', en], ['fr', fr], ['de', de], ['zh-CN', zh], ['es', es], ['ko', ko]] as const) {
    it(`${name} has every message of the lot, without em-dash`, () => {
      for (const key of keys) {
        expect(typeof get(messages, key), key).toBe('string')
        expect(get(messages, key)).not.toContain(String.fromCharCode(0x2014))
      }
    })
  }
})
