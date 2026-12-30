'use client'

import { useCallback, useEffect, useState } from 'react'

import {
  Alert, Box, Button, Card, CardContent, Chip, Dialog, DialogActions, DialogContent,
  DialogTitle, IconButton, LinearProgress, Stack, Tooltip, Typography,
} from '@mui/material'
import { DataGrid, type GridColDef } from '@mui/x-data-grid'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

import CreateTokenDialog from './CreateTokenDialog'
import EditTokenScopesDialog from './EditTokenScopesDialog'
import RotateTokenDialog from './RotateTokenDialog'
import ServiceAccountsPanel from './ServiceAccountsPanel'
import FeatureGuard from '@/components/guards/FeatureGuard'
import { tooltipSlotProps } from '@/components/settings/ha/tooltipSlotProps'
import { DESTRUCTIVE_SCOPE_IDS, isWriteScope } from '@/lib/api-tokens/scopes'
import { Features } from '@/lib/license/features'
import { SELF_SERVICE_CLOSED } from '@/lib/api-tokens/selfServiceMessage'

type ApiTokenView = {
  id: string
  tenantId: string
  tenant: { name: string }
  name: string
  description: string | null
  tokenPrefix: string
  scopes: string[]
  connectionIds: string[] | null
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
  lastUsedIp: string | null
  rateLimitPerMin: number
  writeRateLimitPerMin?: number
  // Frozen copy of the creator's email (TOKEN_VIEW_SELECT). Null on tokens
  // minted before the column existed, and on tokens created without a user
  // session -- the grid falls back to the "unknown" label for those.
  createdByEmail?: string | null
  // The service account the token acts as (issue #1404), named instead of its creator.
  serviceAccountId?: string | null
  serviceAccount?: { name: string | null } | null
  createdAt: string
}

// Read scopes stay neutral; write scopes stand out, destructive ones most.
function scopeChipColor(scope: string): 'default' | 'warning' | 'error' {
  if (DESTRUCTIVE_SCOPE_IDS.includes(scope)) return 'error'
  return isWriteScope(scope) ? 'warning' : 'default'
}

// A list row stays on one line: the cell shows the most sensitive scopes (a
// chip too long for the column ellipsizes, the +N chip never does), the full
// list in its granted order on hover.
const INLINE_SCOPES = 2
const SCOPE_SENSITIVITY = { error: 2, warning: 1, default: 0 } as const

function ScopesCell({ scopes }: { scopes: string[] }) {
  const chip = (scope: string) => (
    <Chip key={scope} label={scope} size='small' color={scopeChipColor(scope)} sx={{ minWidth: 0 }} />
  )
  const hidden = scopes.length - INLINE_SCOPES
  const inline = hidden > 0
    ? [...scopes]
      .sort((a, b) => SCOPE_SENSITIVITY[scopeChipColor(b)] - SCOPE_SENSITIVITY[scopeChipColor(a)])
      .slice(0, INLINE_SCOPES)
    : scopes
  const cell = (
    <Box sx={{ display: 'flex', gap: 0.5, minWidth: 0, overflow: 'hidden' }}>
      {inline.map(chip)}
      {hidden > 0 && <Chip label={`+${hidden}`} size='small' variant='outlined' sx={{ flexShrink: 0 }} />}
    </Box>
  )
  if (scopes.length < 2) return cell
  return (
    <Tooltip
      title={<Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, py: 0.5 }}>{scopes.map(chip)}</Box>}
      slotProps={tooltipSlotProps}
    >
      {cell}
    </Tooltip>
  )
}

function ApiTokensPanel() {
  const t = useTranslations('settings.apiTokens')
  const [tokens, setTokens] = useState<ApiTokenView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [deletingToken, setDeletingToken] = useState<ApiTokenView | null>(null)
  const [rotatingToken, setRotatingToken] = useState<ApiTokenView | null>(null)
  const [editingToken, setEditingToken] = useState<ApiTokenView | null>(null)
  // A customer tenant whose provider has not opened self-service (issue #1404).
  const [closed, setClosed] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/v1/settings/api-tokens')
      if (res.status === 403) {
        const body = await res.json().catch(() => null)
        if (body?.error === SELF_SERVICE_CLOSED) {
          setClosed(true)
          return
        }
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      setTokens(Array.isArray(json?.data) ? json.data : [])
    } catch {
      setError(t('loadError'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  async function confirmDelete() {
    if (!deletingToken) return
    try {
      const res = await fetch(`/api/v1/settings/api-tokens/${deletingToken.id}`, { method: 'DELETE' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setSuccess(t('deleteSuccess'))
      await load()
    } catch {
      setError(t('loadError'))
    } finally {
      setDeletingToken(null)
    }
  }


  // The widths add up to less than the page leaves on a 1600 px screen: the
  // actions sit in the last column, which a wider grid pushes out of sight.
  const columns: GridColDef[] = [
    {
      field: 'tokenPrefix',
      headerName: t('columns.prefix'),
      width: 150,
      // Leading key icon marks every row's identity cell; the prefix text
      // itself stays plain, selectable text (no wrapper blocks selection).
      renderCell: params => (
        <Stack direction='row' sx={{ alignItems: 'center' }} spacing={1}>
          <i className='ri-key-2-line' />
          <Typography variant='body2' sx={{ fontFamily: 'monospace' }}>{params.value}</Typography>
        </Stack>
      ),
    },
    { field: 'name', headerName: t('columns.name'), flex: 1, minWidth: 120 },
    {
      field: 'tenant',
      headerName: t('columns.tenant'),
      flex: 1,
      minWidth: 110,
      // Human-readable tenant name, joined server-side (TOKEN_VIEW_SELECT) --
      // no monospace, this is a name, not an identifier.
      valueGetter: (_value, row: ApiTokenView) => row.tenant?.name ?? '',
    },
    {
      field: 'scopes',
      headerName: t('columns.scopes'),
      flex: 1,
      minWidth: 220,
      sortable: false,
      renderCell: params => <ScopesCell scopes={params.value as string[]} />,
    },
    {
      field: 'expiresAt',
      headerName: t('columns.expires'),
      width: 110,
      renderCell: params => (params.value ? new Date(params.value as string).toLocaleDateString() : t('never')),
    },
    {
      field: 'lastUsedAt',
      headerName: t('columns.lastUsed'),
      width: 190,
      renderCell: params => {
        const row = params.row as ApiTokenView
        if (!row.lastUsedAt) return t('never')
        return `${new Date(row.lastUsedAt).toLocaleString()}${row.lastUsedIp ? ` (${row.lastUsedIp})` : ''}`
      },
    },
    {
      field: 'createdByEmail',
      headerName: t('columns.createdBy'),
      flex: 1,
      minWidth: 150,
      // Offboarding (#632): without this the grid never says who minted a
      // credential, so an admin cannot tie a live token to a departing
      // person. Plain text like the tenant column -- an email is a name,
      // not an identifier, so no monospace.
      renderCell: params => {
        const account = (params.row as ApiTokenView).serviceAccount
        if (account) {
          return (
            <Stack direction='row' spacing={1} sx={{ alignItems: 'center', minWidth: 0 }}>
              <i className='ri-robot-2-line' />
              <Typography variant='body2' noWrap>{t('serviceAccounts.createdByAccount', { name: account.name ?? '' })}</Typography>
            </Stack>
          )
        }
        return params.value ? (params.value as string) : t('unknownCreator')
      },
    },
    {
      field: 'actions',
      headerName: '',
      width: 140,
      sortable: false,
      renderCell: params => {
        const row = params.row as ApiTokenView

        // The action deletes the row outright, so nothing writes revokedAt any
        // more. The chip is kept for LEGACY rows: databases created before the
        // change still hold tokens that were soft-revoked, they are still
        // refused at authentication, and the grid has to keep saying so.
        //
        // The delete button shows for those rows TOO, and that is the point.
        // Rendering the chip *instead of* the button left a legacy revoked
        // token permanently stuck in the table with no way to remove it -- the
        // backend deletes it happily, only the UI refused to ask. A row the
        // operator cannot act on is worse than one that is merely dead.
        return (
          <Stack direction='row' spacing={1} sx={{ alignItems: 'center' }}>
            {row.revokedAt && <Chip label={t('revoked')} size='small' color='warning' variant='outlined' />}
            {!row.revokedAt && (
              <Tooltip title={t('edit')} slotProps={tooltipSlotProps}>
                <IconButton size='small' aria-label={t('edit')} onClick={() => setEditingToken(row)}>
                  <i className='ri-edit-line' />
                </IconButton>
              </Tooltip>
            )}
            {!row.revokedAt && (
              <Tooltip title={t('rotate')} slotProps={tooltipSlotProps}>
                <IconButton size='small' aria-label={t('rotate')} onClick={() => setRotatingToken(row)}>
                  <i className='ri-refresh-line' />
                </IconButton>
              </Tooltip>
            )}
            <Tooltip title={t('delete')} slotProps={tooltipSlotProps}>
              <IconButton size='small' aria-label={t('delete')} onClick={() => setDeletingToken(row)}>
                <i className='ri-delete-bin-line' />
              </IconButton>
            </Tooltip>
          </Stack>
        )
      },
    },
  ]

  if (closed) return <Alert severity='info'>{t('selfServiceClosed')}</Alert>

  return (
    <Box>
      {error && <Alert severity='error' sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
      {success && <Alert severity='success' sx={{ mb: 2 }} onClose={() => setSuccess('')}>{success}</Alert>}

      <Card>
        <CardContent>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
            <Box>
              <Typography variant='h6'>{t('title')}</Typography>
              <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('subtitle')}</Typography>
            </Box>
            <Stack direction='row' spacing={1}>
              {/* Documentation of what a token can call, rendered in-product
                  (#827): a real link so it opens in a new tab if wanted. */}
              <Button
                component={Link}
                href='/settings/api-reference'
                variant='outlined'
                startIcon={<i className='ri-book-2-line' />}
              >
                {t('referenceButton')}
              </Button>
              <Button variant='contained' startIcon={<i className='ri-add-line' />} onClick={() => setCreateOpen(true)}>
                {t('newToken')}
              </Button>
            </Stack>
          </Box>

          {loading ? (
            <LinearProgress />
          ) : (
            <DataGrid
              rows={tokens}
              columns={columns}
              autoHeight
              disableRowSelectionOnClick
              getRowId={row => row.id}
              pageSizeOptions={[10, 25]}
              initialState={{ pagination: { paginationModel: { pageSize: 10 } } }}
              sx={{ '& .MuiDataGrid-cell': { display: 'flex', alignItems: 'center' } }}
            />
          )}
        </CardContent>
      </Card>

      <ServiceAccountsPanel onTokensChanged={load} />

      <CreateTokenDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreated={load} />

      {editingToken && (
        <EditTokenScopesDialog
          key={editingToken.id}
          token={editingToken}
          onClose={() => setEditingToken(null)}
          onSaved={() => {
            setEditingToken(null)
            setSuccess(t('editSuccess'))
            void load()
          }}
        />
      )}

      <RotateTokenDialog
        token={rotatingToken}
        url={`/api/v1/settings/api-tokens/${rotatingToken?.id}/rotate`}
        // An account token keeps acting as its account: the rotator does not take it over.
        confirm={rotatingToken?.serviceAccountId ? t('serviceAccounts.rotateTokenConfirm') : t('rotateConfirm')}
        onClose={() => setRotatingToken(null)}
        onRotated={() => void load()}
        onRefused={status => {
          setError(status === 403 ? t('rotateForbidden') : t('rotateError'))
          setRotatingToken(null)
        }}
      />

      <Dialog open={!!deletingToken} onClose={() => setDeletingToken(null)}>
        <DialogTitle>{t('delete')}</DialogTitle>
        <DialogContent>
          <Typography variant='body2'>{t('deleteConfirm')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeletingToken(null)}>{t('dialog.cancel')}</Button>
          <Button color='error' variant='contained' onClick={confirmDelete}>{t('dialog.confirm')}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}

export default function ApiTokensTab() {
  // The tab stays visible; only its body is gated (spec D6/D15, HaTab pattern).
  return (
    <FeatureGuard feature={Features.API_ACCESS} featureName='ProxCenter API Access'>
      <ApiTokensPanel />
    </FeatureGuard>
  )
}
