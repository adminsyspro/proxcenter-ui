// Node-only startup work, loaded from instrumentation.ts behind a positive
// NEXT_RUNTIME === 'nodejs' check so the Edge bundle tree-shakes it.
// Runs once when the server process starts (both `next start` and the
// standalone start.js), after the Docker entrypoint has applied migrations.
// Replaces the dead one-shot upload-import script (M8): legacy on-disk
// uploads are imported into uploaded_assets so all HA nodes serve identical
// branding, login backgrounds and compliance PDF logos.
import path from 'node:path'

import { Agent, setGlobalDispatcher } from 'undici'

import { startAuditRetentionSweeper } from '@/lib/audit/retentionSweeper'
import { startSessionSweeper } from '@/lib/auth/sessionSweeper'
import { startUserAccessSweeper } from '@/lib/k8s/userAccess/sweeper'
import { startRelayRetentionSweeper } from '@/lib/k8s/relay/retention'
import { startHostHistorySampler } from '@/lib/platform/history'
import { backfillEmailLogos } from '@/lib/branding/emailLogo'
import { importDiskAssets } from '@/lib/branding/importDiskAssets'
import { prisma } from '@/lib/db/prisma'
import { getTrustedProxies } from '@/lib/net/clientIp'
import { sealLegacyPbsTokenSecrets } from '@/lib/db/vdcPbsBindings'
import { startBatchPump } from '@/lib/migration/batch-scheduler'
import { startVdcMoveReconciler } from '@/lib/vdc/move/runner'
import { resolveInstanceId, sweepOrphanedMigrationJobs } from '@/lib/migration/orphan-sweep'
import { cleanupOrphanedWarmSources } from '@/lib/migration/warm/orphan-cleanup'
import { startPortMapRefresher, startSFlowReconciler } from '@/lib/sflow/reconciler'
import { startOrchestratorAuditRelay } from '@/lib/syslog/orchestratorRelay'
import { startCatalogRefresher } from '@/lib/templates/catalogRefresher'
import { isCatalogAutoUpdateEnabled } from '@/lib/templates/catalogStore'
import { startVdcUsageSampler } from '@/lib/vdc/usageHistory/sampler'
import { startGpuUsageSampler } from '@/lib/gpu/billing/sampler'
import { loadKeyring, startKeyringHeartbeat } from '@/lib/crypto/keyring/keyring'
import { startKeyMigration } from '@/lib/crypto/keyring/migrationScheduler'
import { startLicenseUsageSampler } from '@/lib/license/usage/sampler'
import { startVdiReconciler } from '@/lib/vdi/reconcilerRuntime'
import { startTlsListener } from '@/lib/tls/bootstrap'
import { startTlsReconciler } from '@/lib/tls/reconciler'

export async function registerNode(): Promise<void> {
  // undici 8 negotiates HTTP/2 through ALPN by default. Every hypervisor API we
  // call was only ever exercised over HTTP/1.1, so the process-wide dispatcher
  // behind every `request()` without an explicit one stays on h1; the explicit
  // Agents in lib/ pin `allowH2: false` themselves (see lib/http/insecure-fetch.ts).
  setGlobalDispatcher(new Agent({ allowH2: false }))

  globalThis.__proxcenterTrustedProxies = getTrustedProxies

  if (process.env.DEMO_MODE === 'true') return

  // The data keys must be in memory before anything decrypts (the PBS
  // secret sealing below, the TLS key, every connection). A failure keeps
  // the boot going on the legacy key; the heartbeat retries every 30 s.
  try {
    await loadKeyring()
  } catch (err) {
    console.error('[startup] keyring load failed:', (err as Error).message)
  }
  startKeyringHeartbeat()
  // Moves the stored secrets to the active data key, a minute at a time.
  startKeyMigration()

  try {
    const root = path.join(process.cwd(), 'data', 'uploads')
    const res = await importDiskAssets(root)
    if (res.imported > 0 || res.skipped > 0) {
      console.log(`[startup] disk-asset import: imported=${res.imported} skipped=${res.skipped}`)
    }
  } catch (err) {
    // Boot must never depend on this import: the assets are also served
    // from disk on node 1, and the next boot retries.
    console.error('[startup] disk-asset import failed (non-fatal):', err)
  }

  try {
    // After the disk import, so imported logos get their copy too: logos
    // uploaded before the emails carried one get the PNG copy they need.
    const created = await backfillEmailLogos()
    if (created > 0) console.log(`[startup] email logo copies created: ${created}`)
  } catch (err) {
    // Boot must never depend on this: until a copy exists the emails show
    // the brand name, and the next boot retries.
    console.error('[startup] email logo backfill failed (non-fatal):', err)
  }

  try {
    // vDC PBS token secrets written before they were encrypted are still in
    // clear in the database: encrypted in place, once.
    const sealed = await sealLegacyPbsTokenSecrets()
    if (sealed > 0) console.log(`[startup] vDC PBS token secrets encrypted: ${sealed}`)
  } catch (err) {
    // Boot must never depend on this: a plaintext row is still read as is,
    // and the next boot retries.
    console.error('[startup] vDC PBS token secret encryption failed (non-fatal):', err)
  }

  try {
    const swept = await sweepOrphanedMigrationJobs({ prisma, instanceId: resolveInstanceId() })
    if (swept.total > 0) {
      console.log(`[startup] orphaned migration jobs failed: owned=${swept.owned} foreign=${swept.foreign}`)
      // A warm run killed by the restart could not clean its source VM (warm
      // snapshot, CBT it enabled). Done in the background: it talks to vSphere
      // and boot must not wait on, or fail with, a source host.
      void cleanupOrphanedWarmSources(swept.jobIds).catch(err => console.error('[startup] warm source cleanup failed (non-fatal):', err))
    }
  } catch (err) {
    // Boot must never depend on the sweep: the rows stay non-terminal and the
    // next boot retries.
    console.error('[startup] orphaned migration sweep failed (non-fatal):', err)
  }

  try {
    // Bounds how long a dead session row's ipAddress/userAgent survives for a
    // user who never signs in again. Runs on every HA replica; no leader
    // election needed since the purge is an idempotent deleteMany.
    startSessionSweeper()
  } catch (err) {
    // Boot must never depend on this: the rows stay in place and the next
    // boot retries starting the sweeper.
    console.error('[startup] session sweeper failed to start (non-fatal):', err)
  }

  try {
    // Keeps the personal kubectl accesses in step with the rights of their
    // users (an assignment that expires, an SSO sync, a token past its
    // lifetime). One empty read per pass when nobody holds an access.
    startUserAccessSweeper()
  } catch (err) {
    console.error('[startup] Kubernetes user access sweeper failed to start (non-fatal):', err)
  }

  try {
    // The kubectl relay's ended sessions kept as long as each cluster says.
    // One replica purges, under a lease.
    startRelayRetentionSweeper()
  } catch (err) {
    console.error('[startup] kubectl relay retention sweeper failed to start (non-fatal):', err)
  }

  try {
    // Applies the audit retention of the security policy, which used to be
    // saved and never read. Every replica starts it; a database lease lets
    // exactly one of them purge.
    startAuditRetentionSweeper()
  } catch (err) {
    // Boot must never depend on this: the rows stay in place and the next
    // boot retries starting the sweeper.
    console.error('[startup] audit retention sweeper failed to start (non-fatal):', err)
  }

  try {
    // OVS forgets its sFlow configuration when a node's bridges are recreated,
    // so a reboot silently stops the flow panels. Nothing used to notice.
    // Idempotent, so it runs on every replica without leader election.
    startSFlowReconciler()
    // The port maps attribute the sFlow samples to guests, so to the zones of the volume history: pushed on a timer,
    // not only when somebody opens Settings > sFlow.
    startPortMapRefresher()
  } catch (err) {
    // Boot must never depend on this: the nodes simply stay as they are and
    // the next boot retries starting the reconciler.
    console.error('[startup] sFlow reconciler failed to start (non-fatal):', err)
  }

  try {
    // vDC usage history (#902): measures every vDC at the cadence set in the
    // vDC settings, whether or not anybody opens a page. Every replica starts
    // it; a database lease lets exactly one of them sample.
    startVdcUsageSampler()
  } catch (err) {
    // Boot must never depend on this: the history simply misses the periods
    // until the next boot starts the sampler.
    console.error('[startup] vDC usage sampler failed to start (non-fatal):', err)
  }

  try {
    // Platform status: host load and memory of the last 24 hours, kept in
    // memory so the charts are already drawn when an administrator opens the
    // tab. Every replica samples its own host.
    startHostHistorySampler()
  } catch (err) {
    console.error('[startup] host history sampler failed to start (non-fatal):', err)
  }

  try {
    // GPU chargeback (#672): GPU-hours per VM and owner, Enterprise
    // (gpu_management) only. A database lease lets one replica count.
    startGpuUsageSampler()
  } catch (err) {
    console.error('[startup] GPU usage sampler failed to start (non-fatal):', err)
  }

  try {
    // VDI pools (roadmap#285): keeps every pool at its size through a PVE
    // queue capped per node, and closes the sessions their portal stopped
    // reporting. Only with the VDI option of the licence; a database lease lets one replica run it.
    startVdiReconciler()
  } catch (err) {
    console.error('[startup] VDI reconciler failed to start (non-fatal):', err)
  }

  try {
    // What the licences count (Proxmox nodes, Kubernetes nodes, VDI users),
    // read every hour for the levels by day of the licence page. Every
    // replica: only a higher level is written.
    startLicenseUsageSampler()
  } catch (err) {
    console.error('[startup] license usage sampler failed to start (non-fatal):', err)
  }

  try {
    // Bulk migrations (roadmap#53): starts the queued jobs of every running
    // batch, so a batch carries on after this restart and without the
    // browser that launched it. Every replica starts it; a database lease
    // lets exactly one of them pump.
    startBatchPump()
  } catch (err) {
    // Boot must never depend on this: the batches stay queued and the next
    // job end, resume or boot pumps them.
    console.error('[startup] migration batch pump failed to start (non-fatal):', err)
  }

  try {
    // Moves between vDCs (#1335): resumes the moves whose follower died
    // (restart, lost replica) so the guest still joins its target vDC. Every
    // replica starts it; a database lease lets exactly one reconcile.
    startVdcMoveReconciler()
  } catch (err) {
    // Boot must never depend on this: the moves stay in the database and the
    // next boot resumes them.
    console.error('[startup] vDC move reconciler failed to start (non-fatal):', err)
  }

  try {
    // The built-in cloud image catalog is also published as JSON in the
    // public repo. One fetch a day keeps new distribution releases showing
    // up without a ProxCenter release. TEMPLATE_CATALOG_AUTO_UPDATE=false
    // (air-gapped sites) leaves only the manual button on the catalog tab.
    if (isCatalogAutoUpdateEnabled()) startCatalogRefresher()
  } catch (err) {
    // Boot must never depend on this: the embedded catalog keeps serving.
    console.error('[startup] catalog refresher failed to start (non-fatal):', err)
  }

  try {
    // Audit rows the Go orchestrator writes (DRS, rolling updates, drains,
    // replication, #1105) reach the syslog destinations through this relay.
    // Every replica starts it; a row lock on the cursor lets one forward.
    startOrchestratorAuditRelay()
  } catch (err) {
    // Boot must never depend on this: the rows stay in the database and the
    // next boot resumes from the cursor.
    console.error('[startup] orchestrator audit relay failed to start (non-fatal):', err)
  }

  try {
    // Opens the built-in HTTPS listener when the operator turned it on, and
    // forges the first self-signed certificate on a fresh database. A failure
    // leaves the plain HTTP listener up, which is the way back in.
    await startTlsListener()

    // Hourly: reload a certificate renewed by another replica, renew an ACME
    // one before it expires, purge spent challenges. Idempotent, and the
    // renewal itself is taken under an advisory lock.
    startTlsReconciler()
  } catch (err) {
    console.error('[startup] TLS listener failed to start (non-fatal):', err)
  }
}
