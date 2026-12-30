'use client'
import { Alert, Button } from '@mui/material'
import { useTranslations } from 'next-intl'

/** Says that a part of the Deployment is left to its YAML, with the way there. */
export function LockedNote({ text, onEditYaml, severity = 'info' }: { text: string; onEditYaml?: () => void; severity?: 'info' | 'warning' }) {
  const t = useTranslations('kubernetes.deployForm')
  return (
    <Alert
      severity={severity} data-testid='deploy-locked'
      action={onEditYaml ? <Button color='inherit' size='small' onClick={onEditYaml} startIcon={<i className='ri-code-s-slash-line' />}>{t('editYaml')}</Button> : undefined}
    >
      {text}
    </Alert>
  )
}
