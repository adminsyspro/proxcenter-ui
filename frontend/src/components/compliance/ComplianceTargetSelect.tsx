'use client'
import { useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Autocomplete, TextField } from '@mui/material'
import { useTranslations } from 'next-intl'
import { Features, useLicense } from '@/contexts/LicenseContext'
import { usePVEConnections } from '@/hooks/useConnections'
import { useAuditClusters } from './kubernetes/useAuditClusters'

export type ComplianceTargetKind = 'pve' | 'k8s'
export type ComplianceTarget = { id: string; name?: string; kind: ComplianceTargetKind; [k: string]: unknown }

/** A Proxmox connection or a Kubernetes cluster, by its icon. */
export function TargetIcon({ kind }: { kind: ComplianceTargetKind }) {
  return kind === 'k8s'
    ? <img src="/images/kubernetes-logo.svg" alt="" width={16} height={16} style={{ marginRight: 8, flexShrink: 0 }} />
    : <i className="ri-server-line" style={{ fontSize: 16, marginRight: 8, opacity: 0.75 }} />
}

/**
 * What the Hardening and Frameworks tabs assess: the Proxmox connections and,
 * licensed, the tenant's Kubernetes clusters. Picks the cluster a link names
 * (?cluster=<id>, from the cluster explorer), else the first connection.
 */
export function useComplianceTarget() {
  const { data } = usePVEConnections()
  const { hasFeature } = useLicense()
  const clusters = useAuditClusters(hasFeature(Features.KUBERNETES))
  const linkedCluster = useSearchParams()?.get('cluster')
  // undefined until the user picks (the default applies), null once cleared.
  const [picked, setSelected] = useState<ComplianceTarget | null | undefined>(undefined)

  const targets = useMemo<ComplianceTarget[]>(() => [
    ...(data?.data ?? []).map((c: any) => ({ ...c, kind: 'pve' as const })),
    ...clusters.map(c => ({ ...c, kind: 'k8s' as const })),
  ], [data, clusters])

  const selected = picked === undefined ? defaultTarget(targets, linkedCluster) : picked
  const cluster = selected?.kind === 'k8s' ? selected : null
  const connection = selected?.kind === 'pve' ? selected : null
  return { targets, selected, setSelected, cluster, connection }
}

/** The cluster a link names, once listed; else, without a link, the first connection. */
function defaultTarget(targets: ComplianceTarget[], linkedCluster: string | null | undefined): ComplianceTarget | null {
  if (linkedCluster) return targets.find(x => x.kind === 'k8s' && x.id === linkedCluster) ?? null
  return targets.find(x => x.kind === 'pve') ?? null
}

/** The selector of the Hardening and Frameworks tabs: connections and clusters, grouped. */
export default function ComplianceTargetSelect({ targets, value, onChange }: {
  targets: ComplianceTarget[]
  value: ComplianceTarget | null
  onChange: (target: ComplianceTarget | null) => void
}) {
  const t = useTranslations('compliance')
  return (
    <Autocomplete
      options={targets}
      groupBy={opt => (opt.kind === 'k8s' ? t('kubernetes.group') : t('proxmoxGroup'))}
      getOptionLabel={opt => opt.name || opt.id}
      isOptionEqualToValue={(a, b) => a.id === b.id && a.kind === b.kind}
      renderOption={(props, opt) => {
        const { key, ...rest } = props as typeof props & { key: string }
        return (
          <li key={key} {...rest}>
            <TargetIcon kind={opt.kind} />
            {opt.name || opt.id}
          </li>
        )
      }}
      value={value}
      onChange={(_, v) => onChange(v)}
      renderInput={params => (
        <TextField
          {...params}
          label={t('selectConnection')}
          size="small"
          slotProps={{ ...params.slotProps, input: { ...params.slotProps.input, startAdornment: value ? <TargetIcon kind={value.kind} /> : null } }}
        />
      )}
      sx={{ minWidth: 280 }}
    />
  )
}
