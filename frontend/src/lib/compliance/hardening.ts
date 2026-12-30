// src/lib/compliance/hardening.ts
// Pure functions for hardening checks and scoring — no I/O

import { PVE_DEFAULT_POLICY_IN, PVE_DEFAULT_POLICY_OUT } from '@/lib/firewall/pveDefaults'

export type Severity = 'critical' | 'high' | 'medium' | 'low'
// 'accepted' is never produced by a check: it replaces a fail or a warning the
// administrator accepted the risk of (see riskAcceptance.ts).
export type CheckStatus = 'pass' | 'fail' | 'warning' | 'skip' | 'accepted'

/** Why a failing check reads 'accepted'. */
export interface CheckAcceptance {
  justification: string
  acceptedBy: string
  acceptedAt: string
  expiresAt: string | null
}
export type CheckCategory = 'cluster' | 'node' | 'access' | 'vm' | 'os' | 'ssh' | 'network' | 'services' | 'filesystem' | 'logging' | 'workloads' | 'rbac'

export interface HardeningCheck {
  id: string
  name: string
  category: CheckCategory
  severity: Severity
  maxPoints: number
  status: CheckStatus
  earned: number
  entity?: string
  details?: string
  /** Set with status 'accepted': the acceptance, and what the check really found. */
  acceptance?: CheckAcceptance
  rawStatus?: 'fail' | 'warning'
}

/** Checks that count in the score: an accepted risk leaves it, like a skipped check. */
function countsInScore(check: Pick<HardeningCheck, 'status'>): boolean {
  return check.status !== 'skip' && check.status !== 'accepted'
}

import { type SSHHardeningData, SSH_CHECK_FUNCTIONS, runAllSSHChecks } from './ssh-checks'

export interface HardeningData {
  firewallOptions?: { enable?: number; policy_in?: string; policy_out?: string }
  version?: { version?: string; release?: string; repoid?: string }
  nodes?: Array<{ node: string; status?: string }>
  nodeDetails?: Record<string, {
    subscription?: { status?: string; level?: string }
    aptRepos?: { files?: Array<{ file_type?: string; enabled?: number; types?: string; uris?: string[]; suites?: string[]; components?: string[] }> }
      | { standard?: Array<any>; errors?: Array<any> }
    certificates?: Array<{ filename?: string; notafter?: number; notbefore?: number; fingerprint?: string; subject?: string; issuer?: string }>
    firewall?: { enable?: number; log_level_in?: string; log_level_out?: string }
  }>
  users?: Array<{ userid: string; enable?: number; realm?: string; tokens?: Array<{ tokenid: string }> }>
  tfa?: Array<{ userid: string; type?: string; enabled?: number }>
  resources?: Array<{ type: string; vmid?: number; node?: string; name?: string; id?: string }>
  vmFirewalls?: Record<string, { enable?: number }>
  vmSecurityGroups?: Record<string, boolean>
  backupJobs?: Array<{ id?: string; enabled?: number; schedule?: string; type?: string; storage?: string }>
  // GET /storage. Undefined when it could not be read, which is not the same as
  // "no storage": the backup encryption check must not fail on a missing read.
  storages?: Array<{ storage: string; type?: string; 'encryption-key'?: string }>
  haResources?: Array<{ sid?: string; type?: string; state?: string }>
  replicationJobs?: Array<{ id?: string; target?: string; schedule?: string; disable?: number }>
  pools?: Array<{ poolid?: string; members?: Array<{ id: string; type: string }> }>
  vmConfigs?: Record<string, Record<string, any>>
  sshData?: SSHHardeningData
}

const LATEST_PVE_MAJOR = 8

function checkClusterFirewall(data: HardeningData): HardeningCheck {
  const enabled = data.firewallOptions?.enable === 1
  return {
    id: 'cluster_fw_enabled',
    name: 'Cluster firewall enabled',
    category: 'cluster',
    severity: 'high',
    maxPoints: 15,
    status: enabled ? 'pass' : 'fail',
    earned: enabled ? 15 : 0,
    entity: 'Cluster',
    details: enabled ? 'Cluster firewall is enabled' : 'Cluster firewall is disabled — enable it in Datacenter > Firewall > Options',
  }
}

function checkPolicyIn(data: HardeningData): HardeningCheck {
  // Unset means PVE's default, not ACCEPT (#1065); no options at all stays a fail.
  const policy = data.firewallOptions && (data.firewallOptions.policy_in || PVE_DEFAULT_POLICY_IN).toUpperCase()
  const ok = policy === 'DROP' || policy === 'REJECT'
  return {
    id: 'cluster_policy_in',
    name: 'Inbound policy = DROP',
    category: 'cluster',
    severity: 'high',
    maxPoints: 15,
    status: ok ? 'pass' : 'fail',
    earned: ok ? 15 : 0,
    entity: 'Cluster',
    details: ok ? `Inbound policy is ${policy}` : `Inbound policy is ${policy || 'unknown'} — set it to DROP`,
  }
}

function checkPolicyOut(data: HardeningData): HardeningCheck {
  const policy = data.firewallOptions && (data.firewallOptions.policy_out || PVE_DEFAULT_POLICY_OUT).toUpperCase()
  const ok = policy === 'DROP' || policy === 'REJECT'
  return {
    id: 'cluster_policy_out',
    name: 'Outbound policy = DROP',
    category: 'cluster',
    severity: 'medium',
    maxPoints: 10,
    status: ok ? 'pass' : 'warning',
    earned: ok ? 10 : 0,
    entity: 'Cluster',
    details: ok ? `Outbound policy is ${policy}` : `Outbound policy is ${policy || 'unknown'} — consider setting it to DROP`,
  }
}

function checkPveVersion(data: HardeningData): HardeningCheck {
  const ver = data.version?.version || ''
  const major = Number.parseInt(ver.split('.')[0], 10)
  const ok = !Number.isNaN(major) && major >= LATEST_PVE_MAJOR
  return {
    id: 'pve_version',
    name: 'PVE version up to date',
    category: 'cluster',
    severity: 'medium',
    maxPoints: 10,
    status: ok ? 'pass' : 'warning',
    earned: ok ? 10 : 0,
    entity: `PVE ${ver || 'unknown'}`,
    details: ok ? `Running PVE ${ver} (current major)` : `Running PVE ${ver || 'unknown'} — consider upgrading to PVE ${LATEST_PVE_MAJOR}.x`,
  }
}

const SUB_LEVEL_NAMES: Record<string, string> = {
  c: 'Community', b: 'Basic', s: 'Standard', p: 'Premium',
}

function checkNodeSubscriptions(data: HardeningData): HardeningCheck {
  const nodes = data.nodes || []
  if (nodes.length === 0) {
    return { id: 'node_subscriptions', name: 'Valid subscriptions', category: 'node', severity: 'medium', maxPoints: 10, status: 'skip', earned: 0, entity: 'Nodes', details: 'No nodes found' }
  }

  const failed: string[] = []
  const levels: string[] = []
  for (const n of nodes) {
    const sub = data.nodeDetails?.[n.node]?.subscription
    const active = sub?.status === 'Active' || sub?.status === 'active'
    if (!active) failed.push(n.node)
    else levels.push(SUB_LEVEL_NAMES[sub?.level?.toLowerCase() || ''] || sub?.level || 'Unknown')
  }

  const ok = failed.length === 0
  const levelSummary = [...new Set(levels)].join(', ')
  return {
    id: 'node_subscriptions',
    name: 'Valid subscriptions',
    category: 'node',
    severity: 'medium',
    maxPoints: 10,
    status: ok ? 'pass' : 'warning',
    earned: ok ? 10 : 0,
    entity: `${nodes.length} nodes`,
    details: ok
      ? `${nodes.length}/${nodes.length} nodes — ${levelSummary}`
      : `${failed.length}/${nodes.length} nodes without subscription: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '...' : ''}`,
  }
}

function checkNoEnterpriseRepoWithoutSub(data: HardeningData): HardeningCheck {
  const nodes = data.nodes || []
  if (nodes.length === 0) {
    return { id: 'apt_repo_consistency', name: 'APT repository consistency', category: 'node', severity: 'low', maxPoints: 5, status: 'skip', earned: 0, entity: 'Nodes', details: 'No nodes found' }
  }

  const problems: string[] = []
  for (const n of nodes) {
    const nd = data.nodeDetails?.[n.node]
    const sub = nd?.subscription
    const active = sub?.status === 'Active' || sub?.status === 'active'

    let hasEnterpriseRepo = false
    const repos = nd?.aptRepos
    if (repos) {
      const fileList = Array.isArray((repos as any).files) ? (repos as any).files : []
      for (const file of fileList) {
        if (file.enabled) {
          const uriList = Array.isArray(file.uris) ? file.uris : []
          const isEnterprise = uriList.some((u: string) => {
            try { return new URL(u).hostname === 'enterprise.proxmox.com' || new URL(u).hostname.endsWith('.enterprise.proxmox.com') } catch { return false }
          })
          if (isEnterprise) { hasEnterpriseRepo = true; break }
        }
      }
      // PVE sends `standard-repos`; `standard` never existed, so this list was
      // always empty and only the file/URI scan above ever caught anything.
      const stdList = Array.isArray((repos as any)['standard-repos']) ? (repos as any)['standard-repos'] : []
      for (const repo of stdList) {
        if (repo?.handle?.includes('enterprise') && repo?.status === 1) { hasEnterpriseRepo = true; break }
      }
    }
    if (hasEnterpriseRepo && !active) problems.push(n.node)
  }

  const ok = problems.length === 0
  return {
    id: 'apt_repo_consistency',
    name: 'APT repository consistency',
    category: 'node',
    severity: 'low',
    maxPoints: 5,
    status: ok ? 'pass' : 'fail',
    earned: ok ? 5 : 0,
    entity: `${nodes.length} nodes`,
    details: ok
      ? `${nodes.length}/${nodes.length} nodes — repositories consistent`
      : `${problems.length} node(s) with enterprise repo but no subscription: ${problems.slice(0, 3).join(', ')}${problems.length > 3 ? '...' : ''}`,
  }
}

function checkTlsCertificates(data: HardeningData): HardeningCheck {
  const nodes = data.nodes || []
  if (nodes.length === 0) {
    return { id: 'tls_certificates', name: 'Valid TLS certificates', category: 'node', severity: 'high', maxPoints: 15, status: 'skip', earned: 0, entity: 'Nodes', details: 'No nodes found' }
  }

  const now = Date.now() / 1000
  const thirtyDays = 30 * 86400
  const expired: string[] = []
  const expiringSoon: string[] = []
  const selfSigned: string[] = []

  for (const n of nodes) {
    const certs = data.nodeDetails?.[n.node]?.certificates
    if (!certs || certs.length === 0) continue
    const pveProxy = certs.find(c => c.filename === 'pveproxy-ssl.pem' || c.filename === '/etc/pve/local/pveproxy-ssl.pem')
    const cert = pveProxy || certs[0]
    const expiry = cert?.notafter || 0
    if (expiry < now) expired.push(n.node)
    else if (expiry < now + thirtyDays) expiringSoon.push(n.node)
    else if (cert?.issuer === cert?.subject) selfSigned.push(n.node)
  }

  const hasIssues = expired.length > 0
  const hasWarnings = expiringSoon.length > 0 || selfSigned.length > 0
  let status: CheckStatus = 'pass'
  let earned = 15
  const parts: string[] = []

  if (hasIssues) {
    status = 'fail'; earned = 0
    parts.push(`${expired.length} expired: ${expired.slice(0, 3).join(', ')}${expired.length > 3 ? '...' : ''}`)
  }
  if (expiringSoon.length > 0) {
    if (!hasIssues) { status = 'warning'; earned = 10 }
    parts.push(`${expiringSoon.length} expiring soon`)
  }
  if (selfSigned.length > 0) {
    if (!hasIssues && !hasWarnings) { status = 'warning'; earned = 10 }
    parts.push(`${selfSigned.length} self-signed`)
  }

  return {
    id: 'tls_certificates',
    name: 'Valid TLS certificates',
    category: 'node',
    severity: 'high',
    maxPoints: 15,
    status,
    earned,
    entity: `${nodes.length} nodes`,
    details: parts.length > 0 ? parts.join(', ') : `${nodes.length}/${nodes.length} nodes — certificates valid`,
  }
}

function checkNodeFirewall(data: HardeningData): HardeningCheck {
  const nodes = data.nodes || []
  if (nodes.length === 0) {
    return { id: 'node_firewalls', name: 'Node firewalls enabled', category: 'node', severity: 'medium', maxPoints: 10, status: 'skip', earned: 0, entity: 'Nodes', details: 'No nodes found' }
  }

  const disabled: string[] = []
  for (const n of nodes) {
    const fw = data.nodeDetails?.[n.node]?.firewall
    if (fw?.enable !== 1) disabled.push(n.node)
  }

  const ok = disabled.length === 0
  return {
    id: 'node_firewalls',
    name: 'Node firewalls enabled',
    category: 'node',
    severity: 'medium',
    maxPoints: 10,
    status: ok ? 'pass' : 'fail',
    earned: ok ? 10 : 0,
    entity: `${nodes.length} nodes`,
    details: ok
      ? `${nodes.length}/${nodes.length} nodes — firewall enabled`
      : `${disabled.length}/${nodes.length} nodes without firewall: ${disabled.slice(0, 3).join(', ')}${disabled.length > 3 ? '...' : ''}`,
  }
}

function checkRootTfa(data: HardeningData): HardeningCheck {
  const rootUser = data.tfa?.find(u => u.userid === 'root@pam')
  const hasTfa = rootUser && rootUser.type && rootUser.type !== 'none'
  return {
    id: 'root_tfa',
    name: 'TFA for root@pam',
    category: 'access',
    severity: 'critical',
    maxPoints: 20,
    status: hasTfa ? 'pass' : 'fail',
    earned: hasTfa ? 20 : 0,
    entity: 'root@pam',
    details: hasTfa ? `root@pam has TFA (${rootUser?.type})` : 'root@pam has no TFA — enable TOTP or WebAuthn',
  }
}

function checkAdminsTfa(data: HardeningData): HardeningCheck {
  // Admins = users that are enabled and not in @pve realm typically, but we check all enabled users
  const enabledUsers = (data.users || []).filter(u => u.enable !== 0 && u.userid !== 'root@pam')
  if (enabledUsers.length === 0) {
    return {
      id: 'admins_tfa',
      name: 'TFA for admin users',
      category: 'access',
      severity: 'high',
      maxPoints: 15,
      status: 'skip',
      earned: 0,
      entity: 'Users',
      details: 'No additional users found',
    }
  }

  const tfaMap = new Map((data.tfa || []).map(t => [t.userid, t]))
  const withoutTfa = enabledUsers.filter(u => {
    const t = tfaMap.get(u.userid)
    return !t || !t.type || t.type === 'none'
  })

  const allHaveTfa = withoutTfa.length === 0
  return {
    id: 'admins_tfa',
    name: 'TFA for admin users',
    category: 'access',
    severity: 'high',
    maxPoints: 15,
    status: allHaveTfa ? 'pass' : 'fail',
    earned: allHaveTfa ? 15 : 0,
    entity: `${enabledUsers.length} users`,
    details: allHaveTfa
      ? `All ${enabledUsers.length} users have TFA`
      : `${withoutTfa.length}/${enabledUsers.length} users without TFA: ${withoutTfa.slice(0, 3).map(u => u.userid).join(', ')}${withoutTfa.length > 3 ? '...' : ''}`,
  }
}

function checkDefaultApiTokens(data: HardeningData): HardeningCheck {
  const users = data.users || []
  const tokensCount = users.reduce((acc, u) => acc + (u.tokens?.length || 0), 0)
  // "default" tokens = tokens with common insecure names
  const suspectNames = ['test', 'default', 'tmp', 'temp']
  const defaultTokens = users.flatMap(u =>
    (u.tokens || []).filter(t => suspectNames.some(s => t.tokenid.toLowerCase().includes(s)))
  )
  const ok = defaultTokens.length === 0
  return {
    id: 'no_default_tokens',
    name: 'No default API tokens',
    category: 'access',
    severity: 'medium',
    maxPoints: 10,
    status: ok ? 'pass' : 'warning',
    earned: ok ? 10 : 0,
    entity: `${tokensCount} tokens`,
    details: ok
      ? `${tokensCount} API tokens, none with suspicious names`
      : `Found ${defaultTokens.length} token(s) with suspicious names (test, default, tmp)`,
  }
}

function checkVmFirewalls(data: HardeningData): HardeningCheck {
  const vms = (data.resources || []).filter(r => r.type === 'qemu' || r.type === 'lxc')
  if (vms.length === 0) {
    return {
      id: 'vm_firewalls',
      name: 'Firewall on all VMs',
      category: 'vm',
      severity: 'high',
      maxPoints: 15,
      status: 'skip',
      earned: 0,
      entity: 'VMs',
      details: 'No VMs found',
    }
  }

  const vmFws = data.vmFirewalls || {}
  const checked = vms.filter(v => {
    const key = `${v.node}/${v.type}/${v.vmid}`
    return vmFws[key] !== undefined
  })
  const withFw = checked.filter(v => {
    const key = `${v.node}/${v.type}/${v.vmid}`
    return vmFws[key]?.enable === 1
  })
  const withoutFw = checked.length - withFw.length
  const allEnabled = withoutFw === 0 && checked.length > 0

  return {
    id: 'vm_firewalls',
    name: 'Firewall on all VMs',
    category: 'vm',
    severity: 'high',
    maxPoints: 15,
    status: allEnabled ? 'pass' : 'fail',
    earned: allEnabled ? 15 : 0,
    entity: `${checked.length}/${vms.length} VMs checked`,
    details: allEnabled
      ? `All ${withFw.length} checked VMs have firewall enabled`
      : `${withoutFw} VM(s) without firewall enabled`,
  }
}

function checkVmSecurityGroups(data: HardeningData): HardeningCheck {
  const vms = (data.resources || []).filter(r => r.type === 'qemu' || r.type === 'lxc')
  if (vms.length === 0) {
    return {
      id: 'vm_security_groups',
      name: 'VMs have security groups',
      category: 'vm',
      severity: 'medium',
      maxPoints: 10,
      status: 'skip',
      earned: 0,
      entity: 'VMs',
      details: 'No VMs found',
    }
  }

  const sgMap = data.vmSecurityGroups || {}
  const checked = vms.filter(v => {
    const key = `${v.node}/${v.type}/${v.vmid}`
    return sgMap[key] !== undefined
  })
  const withSg = checked.filter(v => {
    const key = `${v.node}/${v.type}/${v.vmid}`
    return sgMap[key] === true
  })
  const withoutSg = checked.length - withSg.length
  const allHaveSg = withoutSg === 0 && checked.length > 0

  return {
    id: 'vm_security_groups',
    name: 'VMs have security groups',
    category: 'vm',
    severity: 'medium',
    maxPoints: 10,
    status: allHaveSg ? 'pass' : 'warning',
    earned: allHaveSg ? 10 : 0,
    entity: `${checked.length}/${vms.length} VMs checked`,
    details: allHaveSg
      ? `All ${withSg.length} checked VMs have security group rules`
      : `${withoutSg} VM(s) without security group rules`,
  }
}

function checkBackupSchedule(data: HardeningData): HardeningCheck {
  const jobs = data.backupJobs || []
  const enabledJobs = jobs.filter(j => j.enabled !== 0)
  const hasJobs = enabledJobs.length > 0
  return {
    id: 'backup_schedule',
    name: 'Backup jobs configured',
    category: 'cluster',
    severity: 'high',
    maxPoints: 15,
    status: hasJobs ? 'pass' : 'fail',
    earned: hasJobs ? 15 : 0,
    entity: `${enabledJobs.length} jobs`,
    details: hasJobs
      ? `${enabledJobs.length} backup job(s) configured and enabled`
      : 'No backup jobs configured — create scheduled backups in Datacenter > Backup',
  }
}

// Proxmox VE encrypts a backup only when it goes to a Proxmox Backup Server
// storage that carries a client-side encryption key. The key itself lives in
// /etc/pve/priv/storage/<id>.enc; storage.cfg, and so GET /storage, keeps only
// its fingerprint in `encryption-key`. vzdump archives on a dir, NFS or CIFS
// storage are never encrypted by Proxmox.
function checkBackupEncryption(data: HardeningData): HardeningCheck {
  const base = { id: 'backup_encryption', name: 'Backups encrypted', category: 'cluster' as const, severity: 'medium' as const, maxPoints: 10, entity: 'Backup jobs' }
  const enabledJobs = (data.backupJobs || []).filter(j => j.enabled !== 0)
  if (enabledJobs.length === 0) {
    return { ...base, status: 'skip', earned: 0, details: 'No enabled backup job' }
  }
  if (!data.storages) {
    return { ...base, status: 'skip', earned: 0, details: 'Storage configuration could not be read' }
  }

  const byId = new Map(data.storages.map(s => [s.storage, s]))
  const unencrypted: string[] = []
  for (const job of enabledJobs) {
    const target = job.storage ? byId.get(job.storage) : undefined
    let reason: string | null = null
    if (!job.storage) reason = 'no target storage'
    else if (!target) reason = 'unknown storage'
    else if (target.type !== 'pbs') reason = `${target.type ?? 'unknown'} storage, not encrypted by Proxmox`
    else if (!target['encryption-key']) reason = 'PBS storage without encryption key'
    if (reason) unencrypted.push(`${job.id ?? 'job'} -> ${job.storage ?? '?'} (${reason})`)
  }

  const ok = unencrypted.length === 0
  const shown = unencrypted.slice(0, 5).join('; ')
  const more = unencrypted.length > 5 ? `; +${unencrypted.length - 5} more` : ''
  return {
    ...base,
    entity: `${enabledJobs.length} jobs`,
    status: ok ? 'pass' : 'fail',
    earned: ok ? base.maxPoints : 0,
    details: ok
      ? `All ${enabledJobs.length} enabled backup job(s) write to an encrypted Proxmox Backup Server storage`
      : `${unencrypted.length} of ${enabledJobs.length} enabled backup job(s) write unencrypted backups: ${shown}${more}`,
  }
}

function checkHaEnabled(data: HardeningData): HardeningCheck {
  const resources = data.haResources || []
  const hasHA = resources.length > 0
  return {
    id: 'ha_enabled',
    name: 'High availability configured',
    category: 'cluster',
    severity: 'medium',
    maxPoints: 10,
    status: hasHA ? 'pass' : 'warning',
    earned: hasHA ? 10 : 0,
    entity: `${resources.length} HA resources`,
    details: hasHA
      ? `${resources.length} HA resource(s) configured`
      : 'No HA resources configured — consider adding critical VMs to HA',
  }
}

function checkStorageReplication(data: HardeningData): HardeningCheck {
  const jobs = data.replicationJobs || []
  const activeJobs = jobs.filter(j => !j.disable)
  const hasReplication = activeJobs.length > 0
  return {
    id: 'storage_replication',
    name: 'Storage replication configured',
    category: 'cluster',
    severity: 'medium',
    maxPoints: 10,
    status: hasReplication ? 'pass' : 'warning',
    earned: hasReplication ? 10 : 0,
    entity: `${activeJobs.length} jobs`,
    details: hasReplication
      ? `${activeJobs.length} active replication job(s) configured`
      : 'No storage replication configured — consider replicating critical data',
  }
}

function checkPoolIsolation(data: HardeningData): HardeningCheck {
  const pools = data.pools || []
  const nonEmptyPools = pools.filter(p => (p.members?.length || 0) > 0)
  const hasPools = nonEmptyPools.length > 0
  return {
    id: 'pool_isolation',
    name: 'Resource pool isolation',
    category: 'cluster',
    severity: 'medium',
    maxPoints: 10,
    status: hasPools ? 'pass' : 'warning',
    earned: hasPools ? 10 : 0,
    entity: `${nonEmptyPools.length} pools`,
    details: hasPools
      ? `${nonEmptyPools.length} resource pool(s) with assigned VMs`
      : 'No resource pools configured — use pools to isolate workloads',
  }
}

function checkVmVlanIsolation(data: HardeningData): HardeningCheck {
  const vms = (data.resources || []).filter(r => r.type === 'qemu' || r.type === 'lxc')
  if (vms.length === 0) {
    return { id: 'vm_vlan_isolation', name: 'VMs use VLAN isolation', category: 'vm', severity: 'high', maxPoints: 15, status: 'skip', earned: 0, entity: 'VMs', details: 'No VMs found' }
  }

  const configs = data.vmConfigs || {}
  let checked = 0, withVlan = 0
  for (const vm of vms) {
    const key = `${vm.node}/${vm.type}/${vm.vmid}`
    const cfg = configs[key]
    if (!cfg) continue
    checked++
    let hasVlan = false
    for (const [k, v] of Object.entries(cfg)) {
      if (k.startsWith('net') && typeof v === 'string' && v.includes('tag=')) {
        hasVlan = true
        break
      }
    }
    if (hasVlan) withVlan++
  }

  if (checked === 0) {
    return { id: 'vm_vlan_isolation', name: 'VMs use VLAN isolation', category: 'vm', severity: 'high', maxPoints: 15, status: 'skip', earned: 0, entity: 'VMs', details: 'No VM configs available' }
  }

  const ratio = withVlan / checked
  const status: CheckStatus = ratio >= 0.8 ? 'pass' : ratio >= 0.5 ? 'warning' : 'fail'
  const earned = status === 'pass' ? 15 : status === 'warning' ? 8 : 0

  return {
    id: 'vm_vlan_isolation',
    name: 'VMs use VLAN isolation',
    category: 'vm',
    severity: 'high',
    maxPoints: 15,
    status,
    earned,
    entity: `${checked}/${vms.length} VMs checked`,
    details: `${withVlan}/${checked} VMs use VLAN tags for network isolation`,
  }
}

function checkVmGuestAgent(data: HardeningData): HardeningCheck {
  const qemuVms = (data.resources || []).filter(r => r.type === 'qemu')
  if (qemuVms.length === 0) {
    return { id: 'vm_guest_agent', name: 'QEMU guest agent enabled', category: 'vm', severity: 'low', maxPoints: 5, status: 'skip', earned: 0, entity: 'VMs', details: 'No QEMU VMs found' }
  }

  const configs = data.vmConfigs || {}
  let checked = 0, withAgent = 0
  for (const vm of qemuVms) {
    const key = `${vm.node}/${vm.type}/${vm.vmid}`
    const cfg = configs[key]
    if (!cfg) continue
    checked++
    const agent = cfg.agent
    if (agent && (agent === 1 || String(agent).startsWith('1'))) withAgent++
  }

  if (checked === 0) {
    return { id: 'vm_guest_agent', name: 'QEMU guest agent enabled', category: 'vm', severity: 'low', maxPoints: 5, status: 'skip', earned: 0, entity: 'VMs', details: 'No VM configs available' }
  }

  const allEnabled = withAgent / checked >= 0.8
  return {
    id: 'vm_guest_agent',
    name: 'QEMU guest agent enabled',
    category: 'vm',
    severity: 'low',
    maxPoints: 5,
    status: allEnabled ? 'pass' : 'warning',
    earned: allEnabled ? 5 : 0,
    entity: `${checked}/${qemuVms.length} VMs checked`,
    details: `${withAgent}/${checked} QEMU VMs have guest agent enabled`,
  }
}

function checkVmSecureBoot(data: HardeningData): HardeningCheck {
  const qemuVms = (data.resources || []).filter(r => r.type === 'qemu')
  if (qemuVms.length === 0) {
    return { id: 'vm_secure_boot', name: 'UEFI boot enabled', category: 'vm', severity: 'medium', maxPoints: 10, status: 'skip', earned: 0, entity: 'VMs', details: 'No QEMU VMs found' }
  }

  const configs = data.vmConfigs || {}
  let checked = 0, withUefi = 0
  for (const vm of qemuVms) {
    const key = `${vm.node}/${vm.type}/${vm.vmid}`
    const cfg = configs[key]
    if (!cfg) continue
    checked++
    if (cfg.bios === 'ovmf' || cfg.efidisk0) withUefi++
  }

  if (checked === 0) {
    return { id: 'vm_secure_boot', name: 'UEFI boot enabled', category: 'vm', severity: 'medium', maxPoints: 10, status: 'skip', earned: 0, entity: 'VMs', details: 'No VM configs available' }
  }

  const ratio = withUefi / checked
  const status: CheckStatus = ratio >= 0.7 ? 'pass' : ratio >= 0.3 ? 'warning' : 'fail'
  const earned = status === 'pass' ? 10 : status === 'warning' ? 5 : 0

  return {
    id: 'vm_secure_boot',
    name: 'UEFI boot enabled',
    category: 'vm',
    severity: 'medium',
    maxPoints: 10,
    status,
    earned,
    entity: `${checked}/${qemuVms.length} VMs checked`,
    details: `${withUefi}/${checked} QEMU VMs use UEFI/secure boot`,
  }
}

function checkVmNoUsbPassthrough(data: HardeningData): HardeningCheck {
  const vms = (data.resources || []).filter(r => r.type === 'qemu' || r.type === 'lxc')
  if (vms.length === 0) {
    return { id: 'vm_no_usb_passthrough', name: 'No USB/PCI passthrough', category: 'vm', severity: 'high', maxPoints: 15, status: 'skip', earned: 0, entity: 'VMs', details: 'No VMs found' }
  }

  const configs = data.vmConfigs || {}
  let checked = 0
  const withUsb: string[] = []
  for (const vm of vms) {
    const key = `${vm.node}/${vm.type}/${vm.vmid}`
    const cfg = configs[key]
    if (!cfg) continue
    checked++
    for (const k of Object.keys(cfg)) {
      if (/^(usb|hostpci)\d+$/.test(k)) {
        withUsb.push(vm.name || String(vm.vmid))
        break
      }
    }
  }

  if (checked === 0) {
    return { id: 'vm_no_usb_passthrough', name: 'No USB/PCI passthrough', category: 'vm', severity: 'high', maxPoints: 15, status: 'skip', earned: 0, entity: 'VMs', details: 'No VM configs available' }
  }

  const ok = withUsb.length === 0
  return {
    id: 'vm_no_usb_passthrough',
    name: 'No USB/PCI passthrough',
    category: 'vm',
    severity: 'high',
    maxPoints: 15,
    status: ok ? 'pass' : 'warning',
    earned: ok ? 15 : 0,
    entity: `${checked}/${vms.length} VMs checked`,
    details: ok
      ? 'No VMs have USB/PCI passthrough devices'
      : `${withUsb.length} VM(s) with USB/PCI passthrough: ${withUsb.slice(0, 3).join(', ')}${withUsb.length > 3 ? '...' : ''}`,
  }
}

function checkVmCpuIsolation(data: HardeningData): HardeningCheck {
  const qemuVms = (data.resources || []).filter(r => r.type === 'qemu')
  if (qemuVms.length === 0) {
    return { id: 'vm_cpu_isolation', name: 'CPU type isolation', category: 'vm', severity: 'medium', maxPoints: 10, status: 'skip', earned: 0, entity: 'VMs', details: 'No QEMU VMs found' }
  }

  const configs = data.vmConfigs || {}
  let checked = 0
  const withHostCpu: string[] = []
  for (const vm of qemuVms) {
    const key = `${vm.node}/${vm.type}/${vm.vmid}`
    const cfg = configs[key]
    if (!cfg) continue
    checked++
    if (cfg.cpu === 'host') {
      withHostCpu.push(vm.name || String(vm.vmid))
    }
  }

  if (checked === 0) {
    return { id: 'vm_cpu_isolation', name: 'CPU type isolation', category: 'vm', severity: 'medium', maxPoints: 10, status: 'skip', earned: 0, entity: 'VMs', details: 'No VM configs available' }
  }

  const ok = withHostCpu.length === 0
  return {
    id: 'vm_cpu_isolation',
    name: 'CPU type isolation',
    category: 'vm',
    severity: 'medium',
    maxPoints: 10,
    status: ok ? 'pass' : 'warning',
    earned: ok ? 10 : 5,
    entity: `${checked}/${qemuVms.length} VMs checked`,
    details: ok
      ? `All ${checked} QEMU VMs use isolated CPU types`
      : `${withHostCpu.length} VM(s) use host CPU type (less isolation): ${withHostCpu.slice(0, 3).join(', ')}${withHostCpu.length > 3 ? '...' : ''}`,
  }
}

function checkVmIpFilter(data: HardeningData): HardeningCheck {
  const vms = (data.resources || []).filter(r => r.type === 'qemu' || r.type === 'lxc')
  if (vms.length === 0) {
    return { id: 'vm_ip_filter', name: 'VM IP filter enabled', category: 'vm', severity: 'high', maxPoints: 15, status: 'skip', earned: 0, entity: 'VMs', details: 'No VMs found' }
  }

  const vmFws = data.vmFirewalls || {}
  let checked = 0, withFilter = 0
  for (const vm of vms) {
    const key = `${vm.node}/${vm.type}/${vm.vmid}`
    const fw = vmFws[key] as any
    if (!fw) continue
    checked++
    if (fw.ipfilter === 1 || fw.ipfilter === true) withFilter++
  }

  if (checked === 0) {
    return { id: 'vm_ip_filter', name: 'VM IP filter enabled', category: 'vm', severity: 'high', maxPoints: 15, status: 'skip', earned: 0, entity: 'VMs', details: 'No VM firewall data available' }
  }

  const ratio = withFilter / checked
  const status: CheckStatus = ratio >= 0.8 ? 'pass' : ratio >= 0.5 ? 'warning' : 'fail'
  const earned = status === 'pass' ? 15 : status === 'warning' ? 8 : 0

  return {
    id: 'vm_ip_filter',
    name: 'VM IP filter enabled',
    category: 'vm',
    severity: 'high',
    maxPoints: 15,
    status,
    earned,
    entity: `${checked}/${vms.length} VMs checked`,
    details: `${withFilter}/${checked} VMs have IP filter enabled`,
  }
}

function checkLeastPrivilegeUsers(data: HardeningData): HardeningCheck {
  const users = data.users || []
  const enabledUsers = users.filter(u => u.enable !== 0)
  if (enabledUsers.length === 0) {
    return { id: 'least_privilege_users', name: 'Least privilege access', category: 'access', severity: 'medium', maxPoints: 10, status: 'skip', earned: 0, entity: 'Users', details: 'No users found' }
  }

  const pamUsers = enabledUsers.filter(u => u.userid?.endsWith('@pam'))
  const tooManyPam = pamUsers.length > 3 || (enabledUsers.length > 5 && pamUsers.length / enabledUsers.length > 0.5)

  return {
    id: 'least_privilege_users',
    name: 'Least privilege access',
    category: 'access',
    severity: 'medium',
    maxPoints: 10,
    status: tooManyPam ? 'warning' : 'pass',
    earned: tooManyPam ? 0 : 10,
    entity: `${enabledUsers.length} users`,
    details: tooManyPam
      ? `${pamUsers.length}/${enabledUsers.length} users have direct PAM access — consider using PVE or LDAP realms`
      : `${pamUsers.length} PAM user(s) out of ${enabledUsers.length} total — access is properly segmented`,
  }
}

function checkNodeFirewallLogging(data: HardeningData): HardeningCheck {
  const nodes = data.nodes || []
  if (nodes.length === 0) {
    return { id: 'node_firewall_logging', name: 'Firewall logging enabled', category: 'node', severity: 'low', maxPoints: 5, status: 'skip', earned: 0, entity: 'Nodes', details: 'No nodes found' }
  }

  const withoutLogging: string[] = []
  for (const n of nodes) {
    const fw = data.nodeDetails?.[n.node]?.firewall as any
    const logIn = fw?.log_level_in
    const logOut = fw?.log_level_out
    if ((!logIn || logIn === 'nolog') && (!logOut || logOut === 'nolog')) {
      withoutLogging.push(n.node)
    }
  }

  const ok = withoutLogging.length === 0
  return {
    id: 'node_firewall_logging',
    name: 'Firewall logging enabled',
    category: 'node',
    severity: 'low',
    maxPoints: 5,
    status: ok ? 'pass' : 'warning',
    earned: ok ? 5 : 0,
    entity: `${nodes.length} nodes`,
    details: ok
      ? `All ${nodes.length} nodes have firewall logging enabled`
      : `${withoutLogging.length}/${nodes.length} nodes without firewall logging: ${withoutLogging.slice(0, 3).join(', ')}${withoutLogging.length > 3 ? '...' : ''}`,
  }
}

// Helper: SSH skip placeholder when SSH is unavailable
function sshSkip(id: string, name: string, category: CheckCategory, severity: Severity, maxPoints: number): HardeningCheck {
  return { id, name, category, severity, maxPoints, status: 'skip', earned: 0, entity: 'SSH', details: 'SSH not configured — enable SSH in connection settings for OS-level checks' }
}

// Map of check ID -> check function for dynamic lookup
const PVE_CHECK_FUNCTIONS: Record<string, (data: HardeningData) => HardeningCheck> = {
  cluster_fw_enabled: checkClusterFirewall,
  cluster_policy_in: checkPolicyIn,
  cluster_policy_out: checkPolicyOut,
  pve_version: checkPveVersion,
  node_subscriptions: checkNodeSubscriptions,
  apt_repo_consistency: checkNoEnterpriseRepoWithoutSub,
  tls_certificates: checkTlsCertificates,
  node_firewalls: checkNodeFirewall,
  root_tfa: checkRootTfa,
  admins_tfa: checkAdminsTfa,
  no_default_tokens: checkDefaultApiTokens,
  vm_firewalls: checkVmFirewalls,
  vm_security_groups: checkVmSecurityGroups,
  backup_schedule: checkBackupSchedule,
  backup_encryption: checkBackupEncryption,
  ha_enabled: checkHaEnabled,
  storage_replication: checkStorageReplication,
  pool_isolation: checkPoolIsolation,
  vm_vlan_isolation: checkVmVlanIsolation,
  vm_guest_agent: checkVmGuestAgent,
  vm_secure_boot: checkVmSecureBoot,
  vm_no_usb_passthrough: checkVmNoUsbPassthrough,
  vm_cpu_isolation: checkVmCpuIsolation,
  vm_ip_filter: checkVmIpFilter,
  least_privilege_users: checkLeastPrivilegeUsers,
  node_firewall_logging: checkNodeFirewallLogging,
}

// SSH check metadata for skip placeholders
const SSH_CHECK_META: Array<{ id: string; name: string; category: CheckCategory; severity: Severity; maxPoints: number }> = [
  { id: 'os_kernel_modules', name: 'Dangerous kernel modules disabled', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'os_coredumps_disabled', name: 'Core dumps disabled', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'os_mount_options', name: 'Secure mount options on /dev/shm, /tmp', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'os_auto_updates', name: 'Automatic security updates', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'os_cpu_microcode', name: 'CPU microcode installed', category: 'os', severity: 'low', maxPoints: 5 },
  { id: 'os_disk_encryption', name: 'Disk encryption (LUKS/ZFS)', category: 'os', severity: 'low', maxPoints: 5 },
  { id: 'os_sysctl_hardening', name: 'Kernel security parameters', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'access_pam_faillock', name: 'Account lockout (PAM faillock)', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'access_password_aging', name: 'Password aging policy', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'access_pw_quality', name: 'Password quality enforcement', category: 'os', severity: 'medium', maxPoints: 10 },
  { id: 'access_shell_timeout', name: 'Shell idle timeout (TMOUT)', category: 'os', severity: 'low', maxPoints: 5 },
  { id: 'access_login_banner', name: 'Login warning banner', category: 'os', severity: 'low', maxPoints: 5 },
  { id: 'ssh_strong_ciphers', name: 'SSH strong ciphers only', category: 'ssh', severity: 'high', maxPoints: 15 },
  { id: 'ssh_strong_kex', name: 'SSH strong key exchange', category: 'ssh', severity: 'high', maxPoints: 15 },
  { id: 'ssh_strong_macs', name: 'SSH strong MACs', category: 'ssh', severity: 'medium', maxPoints: 10 },
  { id: 'ssh_root_login', name: 'SSH root login restricted', category: 'ssh', severity: 'high', maxPoints: 15 },
  { id: 'ssh_max_auth_tries', name: 'SSH MaxAuthTries <= 4', category: 'ssh', severity: 'medium', maxPoints: 10 },
  { id: 'ssh_empty_passwords', name: 'SSH empty passwords disabled', category: 'ssh', severity: 'critical', maxPoints: 20 },
  { id: 'ssh_idle_timeout', name: 'SSH idle timeout configured', category: 'ssh', severity: 'medium', maxPoints: 10 },
  { id: 'ssh_file_perms', name: 'SSH file permissions', category: 'ssh', severity: 'high', maxPoints: 15 },
  { id: 'net_ip_forward', name: 'IP forwarding disabled', category: 'network', severity: 'medium', maxPoints: 10 },
  { id: 'net_icmp_redirects', name: 'ICMP redirects disabled', category: 'network', severity: 'medium', maxPoints: 10 },
  { id: 'net_source_routing', name: 'Source routing disabled', category: 'network', severity: 'medium', maxPoints: 10 },
  { id: 'net_syn_cookies', name: 'TCP SYN cookies enabled', category: 'network', severity: 'medium', maxPoints: 10 },
  { id: 'net_rp_filter', name: 'Reverse path filtering enabled', category: 'network', severity: 'medium', maxPoints: 10 },
  { id: 'svc_unnecessary_disabled', name: 'Unnecessary services disabled', category: 'services', severity: 'low', maxPoints: 5 },
  { id: 'svc_apparmor', name: 'AppArmor enabled', category: 'services', severity: 'medium', maxPoints: 10 },
  { id: 'svc_auditd', name: 'Audit daemon installed and running', category: 'services', severity: 'medium', maxPoints: 10 },
  { id: 'svc_ntp_sync', name: 'NTP time synchronization', category: 'services', severity: 'medium', maxPoints: 10 },
  { id: 'svc_fail2ban', name: 'Fail2Ban installed and running', category: 'services', severity: 'medium', maxPoints: 10 },
  { id: 'fs_permissions', name: 'Critical file permissions', category: 'filesystem', severity: 'high', maxPoints: 15 },
  { id: 'fs_suid_audit', name: 'SUID/SGID files audit', category: 'filesystem', severity: 'medium', maxPoints: 10 },
  { id: 'fs_world_writable', name: 'No world-writable files', category: 'filesystem', severity: 'medium', maxPoints: 10 },
  { id: 'fs_integrity', name: 'File integrity monitoring', category: 'filesystem', severity: 'medium', maxPoints: 10 },
  { id: 'log_journald_persistent', name: 'Journald persistent storage', category: 'logging', severity: 'medium', maxPoints: 10 },
  { id: 'log_syslog_forwarding', name: 'Syslog remote forwarding', category: 'logging', severity: 'medium', maxPoints: 10 },
  { id: 'log_file_permissions', name: 'Log file permissions', category: 'logging', severity: 'low', maxPoints: 5 },
]

// Unified CHECK_FUNCTIONS: PVE checks + SSH check wrappers
const CHECK_FUNCTIONS: Record<string, (data: HardeningData) => HardeningCheck> = {
  ...PVE_CHECK_FUNCTIONS,
  ...Object.fromEntries(
    SSH_CHECK_META.map(m => [
      m.id,
      (data: HardeningData) => {
        if (!data.sshData || data.sshData.nodes.length === 0) {
          return sshSkip(m.id, m.name, m.category, m.severity, m.maxPoints)
        }
        const fn = SSH_CHECK_FUNCTIONS[m.id]
        return fn ? fn(data.sshData) : sshSkip(m.id, m.name, m.category, m.severity, m.maxPoints)
      },
    ])
  ),
}

export function runAllChecks(data: HardeningData): HardeningCheck[] {
  const pveChecks = [
    checkClusterFirewall(data),
    checkPolicyIn(data),
    checkPolicyOut(data),
    checkPveVersion(data),
    checkNodeSubscriptions(data),
    checkNoEnterpriseRepoWithoutSub(data),
    checkTlsCertificates(data),
    checkNodeFirewall(data),
    checkRootTfa(data),
    checkAdminsTfa(data),
    checkDefaultApiTokens(data),
    checkVmFirewalls(data),
    checkVmSecurityGroups(data),
    checkBackupSchedule(data),
    checkBackupEncryption(data),
    checkHaEnabled(data),
    checkStorageReplication(data),
    checkPoolIsolation(data),
    checkVmVlanIsolation(data),
    checkVmGuestAgent(data),
    checkVmSecureBoot(data),
    checkVmNoUsbPassthrough(data),
    checkVmCpuIsolation(data),
    checkVmIpFilter(data),
    checkLeastPrivilegeUsers(data),
    checkNodeFirewallLogging(data),
  ]

  // SSH checks: run real checks if SSH data available, otherwise skip placeholders
  const sshChecks = data.sshData && data.sshData.nodes.length > 0
    ? runAllSSHChecks(data.sshData)
    : SSH_CHECK_META.map(m => sshSkip(m.id, m.name, m.category, m.severity, m.maxPoints))

  return [...pveChecks, ...sshChecks]
}

export interface CheckConfig {
  checkId: string
  enabled: boolean
  weight: number
  controlRef?: string
  category?: string
}

export interface WeightedHardeningCheck extends HardeningCheck {
  weight: number
  weightedMaxPoints: number
  weightedEarned: number
  controlRef?: string
  frameworkCategory?: string
}

export function runChecksWithProfile(
  data: HardeningData,
  checkConfigs: CheckConfig[]
): WeightedHardeningCheck[] {
  const results: WeightedHardeningCheck[] = []

  for (const config of checkConfigs) {
    if (!config.enabled) continue

    const checkFn = CHECK_FUNCTIONS[config.checkId]
    if (!checkFn) continue

    const check = checkFn(data)
    const weight = Math.max(0.5, Math.min(2.0, config.weight))

    results.push({
      ...check,
      weight,
      weightedMaxPoints: Math.round(check.maxPoints * weight),
      weightedEarned: Math.round(check.earned * weight),
      controlRef: config.controlRef,
      frameworkCategory: config.category,
    })
  }

  return results
}

export function computeWeightedScore(checks: WeightedHardeningCheck[]): HardeningScore {
  const applicable = checks.filter(countsInScore)
  const earned = applicable.reduce((sum, c) => sum + c.weightedEarned, 0)
  const maxApplicable = applicable.reduce((sum, c) => sum + c.weightedMaxPoints, 0)
  const score = maxApplicable > 0 ? Math.round((earned / maxApplicable) * 100) : 0

  const passed = checks.filter(c => c.status === 'pass').length
  const failed = checks.filter(c => c.status === 'fail').length
  const warnings = checks.filter(c => c.status === 'warning').length
  const skipped = checks.filter(c => c.status === 'skip').length
  const accepted = checks.filter(c => c.status === 'accepted').length
  const critical = checks.filter(c => c.status === 'fail' && c.severity === 'critical').length

  return {
    score,
    earned,
    maxApplicable,
    total: checks.length,
    passed,
    failed,
    warnings,
    skipped,
    accepted,
    critical,
    color: score >= 80 ? 'success' : score >= 50 ? 'warning' : 'error',
  }
}

export interface HardeningScore {
  score: number
  earned: number
  maxApplicable: number
  total: number
  passed: number
  failed: number
  warnings: number
  skipped: number
  /** Failing checks whose risk was accepted: out of the score, never counted as failed. */
  accepted: number
  critical: number
  color: 'success' | 'warning' | 'error'
}

export function computeScore(checks: HardeningCheck[]): HardeningScore {
  const applicable = checks.filter(countsInScore)
  const earned = applicable.reduce((sum, c) => sum + c.earned, 0)
  const maxApplicable = applicable.reduce((sum, c) => sum + c.maxPoints, 0)
  const score = maxApplicable > 0 ? Math.round((earned / maxApplicable) * 100) : 0

  const passed = checks.filter(c => c.status === 'pass').length
  const failed = checks.filter(c => c.status === 'fail').length
  const warnings = checks.filter(c => c.status === 'warning').length
  const skipped = checks.filter(c => c.status === 'skip').length
  const accepted = checks.filter(c => c.status === 'accepted').length
  const critical = checks.filter(c => c.status === 'fail' && c.severity === 'critical').length

  return {
    score,
    earned,
    maxApplicable,
    total: checks.length,
    passed,
    failed,
    warnings,
    skipped,
    accepted,
    critical,
    color: score >= 80 ? 'success' : score >= 50 ? 'warning' : 'error',
  }
}

// Canonical list of every check id runAllChecks can emit (PVE + SSH).
// Consumers (e.g. the framework crosswalk integrity test) validate against this.
export const ALL_CHECK_IDS: readonly string[] = [
  ...Object.keys(PVE_CHECK_FUNCTIONS),
  ...SSH_CHECK_META.map(m => m.id),
]
