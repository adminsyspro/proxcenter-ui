'use client'
import { useState } from 'react'
import { Box, Button, Chip, Table, TableBody, TableCell, TableHead, TablePagination, TableRow, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import RiskAcceptanceNote from '../RiskAcceptanceNote'
import { CIS_KUBERNETES_URL, NSA_CISA_URL, REMEDIATION_YAML, type AuditCheck, type CheckRefs } from './k8sAuditUi'

const FINDINGS_PAGE = 10

function Section({ icon, title, children }: { icon: string; title: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <i className={icon} style={{ fontSize: 15, opacity: 0.75 }} />
        <Typography variant="caption" sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4 }}>{title}</Typography>
      </Box>
      {children}
    </Box>
  )
}

/** References, remediation, failing resources and the risk acceptance of one check. */
export function AuditCheckDetail({ check, refs, canAccept, onAccept }: {
  check: AuditCheck
  refs?: CheckRefs
  canAccept: boolean
  onAccept: (check: AuditCheck) => void
}) {
  const t = useTranslations('compliance.kubernetes')
  const tr = useTranslations('compliance.riskAcceptance')
  const [page, setPage] = useState(0)
  const failing = check.status === 'fail' || check.status === 'warning' || check.status === 'accepted'
  const visible = check.findings.slice(page * FINDINGS_PAGE, (page + 1) * FINDINGS_PAGE)

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, py: 2, px: 3, pl: 7, bgcolor: 'action.hover' }}>
      <Typography variant="body2">{t(`checks.${check.id}.description`)}</Typography>

      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
        {refs?.cis && (
          <Chip component="a" href={CIS_KUBERNETES_URL} target="_blank" rel="noopener noreferrer" clickable size="small" variant="outlined" color="primary"
            icon={<i className="ri-external-link-line" style={{ fontSize: 14 }} />} label={t('cisRef', { section: refs.cis })} />
        )}
        {refs?.nsa && (
          <Chip component="a" href={NSA_CISA_URL} target="_blank" rel="noopener noreferrer" clickable size="small" variant="outlined" color="primary"
            icon={<i className="ri-external-link-line" style={{ fontSize: 14 }} />} label={t('nsaRef', { topic: t(`nsa.${refs.nsa}`) })} />
        )}
        {!refs?.cis && !refs?.nsa && <Chip size="small" variant="outlined" label={t('goodPractice')} />}
        {refs?.controls.map(c => (
          <Chip key={c.frameworkId} size="small" variant="outlined" label={`${c.framework} : ${c.ids.join(', ')}`} />
        ))}
      </Box>

      {check.status === 'skip' && check.reason && t.has(`skipReason.${check.reason}`) && (
        <Section icon="ri-indeterminate-circle-line" title={t('notEvaluated')}>
          <Typography variant="body2">{t(`skipReason.${check.reason}`)}</Typography>
        </Section>
      )}

      {failing && (
        <Section icon="ri-tools-line" title={t('remediation')}>
          <Typography variant="body2">{t(`checks.${check.id}.remediation`)}</Typography>
          {REMEDIATION_YAML[check.id] && (
            <Box component="pre" sx={{ m: 0, p: 1.5, borderRadius: 1, border: '1px solid', borderColor: 'divider', bgcolor: 'background.paper', fontFamily: 'monospace', fontSize: '0.78rem', whiteSpace: 'pre-wrap' }}>
              {REMEDIATION_YAML[check.id]}
            </Box>
          )}
        </Section>
      )}

      {check.findings.length > 0 && (
        <Section icon="ri-focus-3-line" title={t('findings', { count: check.affected })}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('col.kind')}</TableCell>
                <TableCell>{t('col.namespace')}</TableCell>
                <TableCell>{t('col.name')}</TableCell>
                <TableCell>{t('col.container')}</TableCell>
                <TableCell>{t('col.detail')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map((f, i) => (
                <TableRow key={`${f.kind}/${f.namespace}/${f.name}/${f.container}/${i}`}>
                  <TableCell>{f.kind}</TableCell>
                  <TableCell>{f.namespace ?? ''}</TableCell>
                  <TableCell sx={{ fontWeight: 600 }}>{f.name}</TableCell>
                  <TableCell>{f.container ?? ''}</TableCell>
                  <TableCell>{check.id === 'k8s_node_restriction' && f.detail && t.has(`nodeRestrictionSource.${f.detail}`) ? t(`nodeRestrictionSource.${f.detail}`) : (f.detail ?? '')}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {check.findings.length > FINDINGS_PAGE && (
            <TablePagination component="div" count={check.findings.length} page={page} rowsPerPage={FINDINGS_PAGE} rowsPerPageOptions={[FINDINGS_PAGE]} onPageChange={(_, p) => setPage(p)} />
          )}
          {check.affected > check.findings.length && (
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('moreFindings', { count: check.affected - check.findings.length })}</Typography>
          )}
        </Section>
      )}

      {check.incomplete && <Typography variant="caption" sx={{ color: 'warning.main' }}>{t('incomplete')}</Typography>}

      {(check.acceptance || (failing && canAccept)) && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {check.status === 'accepted' && check.acceptance && <RiskAcceptanceNote acceptance={check.acceptance} />}
          {canAccept && failing && (
            <Button
              size="small" variant="outlined" color={check.status === 'accepted' ? 'error' : 'primary'} sx={{ ml: 'auto', flexShrink: 0 }}
              startIcon={<i className={check.status === 'accepted' ? 'ri-close-circle-line' : 'ri-shield-check-line'} />}
              onClick={() => onAccept(check)}
            >
              {check.status === 'accepted' ? tr('revoke') : tr('accept')}
            </Button>
          )}
        </Box>
      )}
    </Box>
  )
}
