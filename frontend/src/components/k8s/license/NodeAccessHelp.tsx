'use client'

import { Alert, Stack, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { CommandsBlock } from '@/components/k8s/CommandsBlock'
import { nodeReaderRbacYaml, type K8sSubject } from '@/lib/k8s/license/nodeAccess'

/**
 * Why a kubeconfig cannot be imported under the K8S add-on: it may not read
 * the node list. The read-only role to apply, bound to its identity (or
 * placeholders when the cluster did not say who it is), with a copy button.
 */
export default function NodeAccessHelp({ subject }: { subject: K8sSubject | null }) {
  const t = useTranslations('kubernetes.nodeQuota')
  return (
    <Alert severity="error" variant="outlined" sx={{ '& .MuiAlert-message': { minWidth: 0, flex: 1 } }}>
      <Stack spacing={1}>
        <Typography variant="body2">{t('nodesForbidden')}</Typography>
        <CommandsBlock commands={[nodeReaderRbacYaml(subject)]} />
        {!subject && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('nodesForbiddenPlaceholder')}</Typography>}
      </Stack>
    </Alert>
  )
}
