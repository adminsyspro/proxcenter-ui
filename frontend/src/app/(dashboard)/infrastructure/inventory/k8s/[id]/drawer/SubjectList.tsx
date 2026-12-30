'use client'
import { Box, Button, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { AccessSubjectRef } from '@/lib/k8s/access/subjectKey'

export const SUBJECT_ICON: Record<AccessSubjectRef['kind'], string> = {
  User: 'ri-user-line',
  Group: 'ri-group-line',
  ServiceAccount: 'ri-user-settings-line',
}

export const subjectLabel = (s: AccessSubjectRef) => (s.kind === 'ServiceAccount' && s.namespace ? `${s.namespace}/${s.name}` : s.name)

/** The subjects of a binding (or a service account itself); each opens its rights when the explorer allows it. */
export function SubjectList({ subjects, onOpenAccess }: { subjects: AccessSubjectRef[]; onOpenAccess?: (key: string) => void }) {
  const t = useTranslations('kubernetes.explorer.drawer')
  return (
    <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0 }}>
      {subjects.map(s => (
        <Box component="li" key={s.key} sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.4, px: 0.5 }}>
          <Box component="i" className={SUBJECT_ICON[s.kind]} sx={{ color: 'text.secondary', fontSize: 15, flexShrink: 0 }} aria-hidden />
          <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.8rem' }} title={subjectLabel(s)}>{subjectLabel(s)}</Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>{t(`subjectKind.${s.kind}`)}</Typography>
          {onOpenAccess && (
            <Button size="small" onClick={() => onOpenAccess(s.key)} aria-label={`${t('viewRights')} ${subjectLabel(s)}`} sx={{ flexShrink: 0, textTransform: 'none' }}>
              {t('viewRights')}
            </Button>
          )}
        </Box>
      ))}
    </Box>
  )
}
