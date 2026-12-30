// The PDF of one framework assessment of a Kubernetes cluster: the Proxmox
// report's layout, without the per-node part (a cluster's checks are judged
// over its resources, not per node).
import en from '@/messages/en.json'
import { frameworkLogoDataUri, reportT, type BuildFrameworkReportResult } from '@/lib/compliance/report/buildFrameworkReport'
import { frameworkReportHtml } from '@/lib/compliance/report/frameworkReportHtml'
import { sanitizeFilename } from '@/lib/compliance/report/escapeHtml'
import type { RiskAcceptance } from '@/lib/compliance/riskAcceptance'
import { renderPdf } from '@/lib/reporting/weasyprintClient'
import type { ReportBranding } from '@/lib/reporting/reportBranding'
import { frameworkAssessment, type Cached } from './service'
import type { K8sAuditCheck } from './checks'

const CHECK_NAMES = (en as { compliance: { kubernetes: { checks: Record<string, { name: string }> } } }).compliance.kubernetes.checks
const SKIP_REASONS = (en as { compliance: { kubernetes: { skipReason: Record<string, string> } } }).compliance.kubernetes.skipReason

/** A check's English name, as the report prints it. */
export function k8sCheckName(id: string): string {
  return CHECK_NAMES[id]?.name ?? id
}

/** What the report's detail column says of a check that does not pass: how many resources fail. */
export function k8sCheckDetail(check: K8sAuditCheck): string | undefined {
  if (check.status === 'skip' && check.reason) return SKIP_REASONS[check.reason] ?? check.details
  if (check.status === 'pass' || check.status === 'skip' || check.affected === 0) return check.details
  const found = check.category === 'rbac' ? `${check.affected} found` : `${check.affected} of ${check.total} resources fail`
  return check.incomplete ? `${found} (lists cut at their cap)` : found
}

export interface BuildK8sReportInput {
  frameworkId: string
  clusterName: string
  entry: Cached
  acceptances: RiskAcceptance[]
  branding: ReportBranding
  now?: Date
}

/** The report's HTML, or null for a framework a cluster is not assessed against. */
export function k8sFrameworkReportHtml(input: BuildK8sReportInput): { html: string; filename: string } | null {
  const now = input.now ?? new Date()
  const found = frameworkAssessment(input.entry, input.acceptances, input.frameworkId, c => ({ name: k8sCheckName(c.id), details: k8sCheckDetail(c) }), now)
  if (!found) return null
  const { def, assessment } = found
  const date = now.toISOString().slice(0, 10)
  const html = frameworkReportHtml(
    assessment,
    def,
    {
      connectionName: input.clusterName,
      targetLabel: 'Kubernetes cluster',
      generatedAt: date,
      locale: 'en',
      brandColor: input.branding.brandColor,
      logoDataUri: input.branding.logoDataUri,
      frameworkLogoDataUri: frameworkLogoDataUri(def.id),
      appName: input.branding.appName,
    },
    reportT,
  )
  const base = sanitizeFilename(`${def.id}-${input.clusterName}-${date}`)
  return { html, filename: `${base}.pdf` }
}

export async function buildK8sFrameworkReportPdf(input: BuildK8sReportInput): Promise<BuildFrameworkReportResult> {
  const built = k8sFrameworkReportHtml(input)
  if (!built) return { ok: false, error: 'unknown framework' }
  const out = await renderPdf(built.html)
  if (!out.ok || !out.pdf) return { ok: false, error: out.error || 'PDF generation failed' }
  return { ok: true, pdf: out.pdf, filename: built.filename }
}
