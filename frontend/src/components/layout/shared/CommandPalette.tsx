'use client'

import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import type { KeyboardEvent } from 'react'

import { useRouter } from 'next/navigation'

import {
  Box,
  Chip,
  CircularProgress,
  Dialog,
  InputBase,
  Typography
} from '@mui/material'

import { useTranslations } from 'next-intl'

import { menuData } from '@/@menu/menuData'
import { useMenuAccess } from '@/@menu/menuAccess'
import { useRBAC } from '@/contexts/RBACContext'
import { commandPaletteRowSx } from './commandPaletteRowSx'
import type { MatchResult } from './commandPaletteMatch'
import { buildPaletteActions, buildPalettePages, paletteItemUrl, searchPalette } from './commandPaletteSearch'
import type { PaletteGuest, PaletteItem, PaletteNode, PalettePbs } from './commandPaletteSearch'
import { NodeIcon, StatusIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'

// ---------------------------------------------------------------------------
// VM status helpers
// ---------------------------------------------------------------------------
const statusColor = (status?: string) => {
  switch (status) {
    case 'running':
    case 'online': return '#4caf50'
    case 'stopped':
    case 'offline': return '#f44336'
    default: return '#9e9e9e'
  }
}

// While the server's address index warms up (first /api/v1/vms call of the
// process), the palette re-polls the list this many times, this often.
const WARMUP_MAX_POLLS = 5
const WARMUP_POLL_MS = 4000

interface MatchHintProps {
  item: Partial<MatchResult> & { staleIps?: string[] }
  active: boolean
  tCmd: (key: string) => string
}

interface CommandPaletteProps {
  open: boolean
  onClose: () => void
}

interface VmsCache {
  data: PaletteGuest[] | null
  timestamp: number
  warming?: boolean
}

interface InfraCache {
  data: { nodes: PaletteNode[]; pbsServers: PalettePbs[] } | null
  timestamp: number
}

/** A cluster of GET /api/v1/inventory: its nodes do not carry the connection yet. */
interface InventoryCluster {
  id: string
  name?: string
  nodes?: Array<Omit<PaletteNode, 'connId' | 'connName'>>
}

// ---------------------------------------------------------------------------
// Why did this row match? Shown only for IP, MAC and notes hits: name and
// vmid are already on the row (#223, #861).
// ---------------------------------------------------------------------------
const MatchHint = ({ item, active, tCmd }: Readonly<MatchHintProps>) => {
  if (!item.hit || (item.via !== 'ip' && item.via !== 'mac' && item.via !== 'description')) return null

  const label = item.via === 'ip' ? 'IP' : item.via === 'mac' ? 'MAC' : tCmd('notes')
  const stale = item.via === 'ip' && Array.isArray(item.staleIps) && item.staleIps.includes(item.hit)
    ? ` • ${tCmd('lastKnownIp')}`
    : ''

  return (
    <Typography
      variant='caption'
      sx={{
        display: 'block',
        opacity: active ? 0.9 : 0.6,
        fontSize: '0.65rem',
        fontFamily: item.via === 'description' ? undefined : '"JetBrains Mono", monospace',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap'
      }}
    >
      <Box component='span' sx={{ opacity: 0.7, mr: 0.75 }}>{label}</Box>
      {item.hit}{stale}
    </Typography>
  )
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
const CommandPalette = ({ open, onClose }: Readonly<CommandPaletteProps>) => {
  const router = useRouter()
  const t = useTranslations()
  const tCmd = useTranslations('commandPalette')
  const { isAdmin } = useRBAC()
  const access = useMenuAccess()
  const { isVdcTenant } = access

  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [vms, setVms] = useState<PaletteGuest[]>([])
  const [vmsLoading, setVmsLoading] = useState(false)
  const [nodes, setNodes] = useState<PaletteNode[]>([])
  const [pbsServers, setPbsServers] = useState<PalettePbs[]>([])
  const [infraLoading, setInfraLoading] = useState(false)
  const vmsCacheRef = useRef<VmsCache>({ data: null, timestamp: 0 })
  const infraCacheRef = useRef<InfraCache>({ data: null, timestamp: 0 })
  const warmupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const resultsContainerRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Array<HTMLDivElement | null>>([])

  // Reset state when dialog opens / closes
  useEffect(() => {
    // Flipped by the cleanup: a response landing after the palette closed
    // must neither touch state nor schedule another poll.
    const active = { current: true }

    if (open) {
      setQuery('')
      setActiveIndex(0)

      // Fetch VMs with 60s cache
      const cache = vmsCacheRef.current
      const now = Date.now()

      // The server builds its address index in the background on the first
      // call (#223): while it says it is still warming, poll a few more times
      // so IP and MAC search works without closing the palette. A response
      // that lands after the palette closed only feeds the cache.
      const loadVms = (attempt: number) => {
        const firstPass = attempt === 0
        if (firstPass) setVmsLoading(true)
        fetch('/api/v1/vms')
          .then(res => res.ok ? res.json() : null)
          .then(json => {
            if (!json) {
              if (firstPass && active.current) setVms([])

              return
            }

            const vmList = json?.data?.vms || json?.data || []
            const list = Array.isArray(vmList) ? vmList : []
            const warming = Boolean(json?.data?.ipIndexWarming)

            vmsCacheRef.current = { data: list, timestamp: Date.now(), warming }
            if (!active.current) return
            setVms(list)

            if (warming && attempt < WARMUP_MAX_POLLS) {
              warmupTimerRef.current = setTimeout(() => loadVms(attempt + 1), WARMUP_POLL_MS)
            }
          })
          .catch(() => { if (firstPass && active.current) setVms([]) })
          .finally(() => { if (firstPass && active.current) setVmsLoading(false) })
      }

      // A cached list fetched while the index was warming has no live IPs: refetch it.
      if (cache.data && !cache.warming && now - cache.timestamp < 60000) {
        setVms(cache.data)
      } else {
        loadVms(0)
      }

      // Fetch nodes & PBS servers with 60s cache
      const infraCache = infraCacheRef.current

      if (infraCache.data && now - infraCache.timestamp < 60000) {
        setNodes(infraCache.data.nodes)
        setPbsServers(infraCache.data.pbsServers)
      } else {
        setInfraLoading(true)
        fetch('/api/v1/inventory')
          .then(res => res.ok ? res.json() : null)
          .then(json => {
            if (!json?.data) {
              setNodes([])
              setPbsServers([])

              return
            }

            // Flatten clusters[].nodes[] with connId/connName from parent cluster
            const clusters: InventoryCluster[] = json.data.clusters || []
            const nodeList: PaletteNode[] = clusters.flatMap(cluster =>
              (cluster.nodes || []).map(node => ({
                ...node,
                connId: cluster.id,
                connName: cluster.name
              }))
            )

            const pbsList: PalettePbs[] = json.data.pbsServers || []

            infraCacheRef.current = { data: { nodes: nodeList, pbsServers: pbsList }, timestamp: Date.now() }
            setNodes(nodeList)
            setPbsServers(pbsList)
          })
          .catch(() => { setNodes([]); setPbsServers([]) })
          .finally(() => setInfraLoading(false))
      }
    }

    return () => {
      active.current = false
      if (warmupTimerRef.current) {
        clearTimeout(warmupTimerRef.current)
        warmupTimerRef.current = null
      }
    }
  }, [open])

  // -----------------------------------------------------------------------
  // 1. Pages — flatten menuData, filter by RBAC + License
  // -----------------------------------------------------------------------
  const pages = useMemo(() => buildPalettePages(menuData(t), access), [t, access])

  // -----------------------------------------------------------------------
  // 2. Actions — static list filtered by RBAC/License
  // -----------------------------------------------------------------------
  const actions = useMemo(() => buildPaletteActions(tCmd, access, isAdmin), [tCmd, access, isAdmin])

  // -----------------------------------------------------------------------
  // 3. Filtered results — fuzzy search across all 3 sources
  // -----------------------------------------------------------------------
  const { filteredPages, filteredVms, filteredNodes, filteredPbs, filteredActions, flatResults } = useMemo(
    () => searchPalette(query, { pages, vms, nodes, pbsServers, actions, isVdcTenant }),
    [query, pages, vms, nodes, pbsServers, actions, isVdcTenant]
  )

  // Reset activeIndex when results change
  useEffect(() => {
    setActiveIndex(0)
  }, [flatResults.length])

  // -----------------------------------------------------------------------
  // Navigate to the selected result
  // -----------------------------------------------------------------------
  const navigateTo = useCallback((item: PaletteItem) => {
    router.push(paletteItemUrl(item))
    onClose()
  }, [router, onClose])

  // -----------------------------------------------------------------------
  // Keyboard navigation
  // -----------------------------------------------------------------------
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex(prev => {
        const next = prev + 1 >= flatResults.length ? 0 : prev + 1
        itemRefs.current[next]?.scrollIntoView({ block: 'nearest' })

        return next
      })
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(prev => {
        const next = prev - 1 < 0 ? flatResults.length - 1 : prev - 1
        itemRefs.current[next]?.scrollIntoView({ block: 'nearest' })

        return next
      })
    } else if (e.key === 'Enter') {
      e.preventDefault()

      if (flatResults[activeIndex]) {
        navigateTo(flatResults[activeIndex])
      }
    }
  }, [flatResults, activeIndex, navigateTo])

  // Track flat index for rendering
  let flatIdx = -1

  const nextIdx = () => {
    flatIdx++

    return flatIdx
  }

  const hasResults = flatResults.length > 0
  const showNoResults = query.trim() && !hasResults && !vmsLoading && !infraLoading

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth='sm'
      slotProps={{ paper: {
        sx: {
          borderRadius: 3,
          overflow: 'hidden'
        }
      } }}
    >
      {/* Search input header */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1.5,
          px: 2.5,
          py: 1.5,
          borderBottom: '1px solid',
          borderColor: 'divider'
        }}
      >
        <i className='ri-search-line' style={{ fontSize: 20, opacity: 0.5 }} />
        <InputBase
          autoFocus
          fullWidth
          placeholder={tCmd('placeholder')}
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          sx={{ fontSize: '0.95rem' }}
        />
        <Chip
          size='small'
          label='ESC'
          variant='outlined'
          onClick={onClose}
          sx={{ cursor: 'pointer', fontWeight: 600, fontSize: '0.65rem' }}
        />
      </Box>

      {/* Results area */}
      <Box
        ref={resultsContainerRef}
        sx={{
          maxHeight: 400,
          overflowY: 'auto',
          py: 1
        }}
      >
        {/* Loading VMs indicator */}
        {vmsLoading && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 2.5, py: 1 }}>
            <CircularProgress size={14} />
            <Typography variant='caption' sx={{ opacity: 0.6 }}>
              {tCmd('loadingVms')}
            </Typography>
          </Box>
        )}

        {/* PAGES section */}
        {filteredPages.length > 0 && (
          <>
            <Typography
              variant='overline'
              sx={{
                px: 2.5,
                py: 0.5,
                display: 'block',
                opacity: 0.5,
                fontSize: '0.65rem',
                letterSpacing: 1.2,
                fontWeight: 700
              }}
            >
              {tCmd('pages')}
            </Typography>
            {filteredPages.map((page, i) => {
              const idx = nextIdx()

              return (
                <Box
                  key={`page-${page.href}`}
                  ref={(el: HTMLDivElement | null) => { itemRefs.current[idx] = el }}
                  onClick={() => navigateTo({ ...page, _type: 'page' })}
                  sx={commandPaletteRowSx(activeIndex === idx)}
                >
                  <i
                    className={page.icon || 'ri-file-line'}
                    style={{
                      fontSize: 18,
                      opacity: activeIndex === idx ? 1 : 0.6
                    }}
                  />
                  <Typography variant='body2' sx={{ fontWeight: 500 }}>
                    {page.label}
                  </Typography>
                </Box>
              )
            })}
          </>
        )}

        {/* VIRTUAL MACHINES section */}
        {filteredVms.length > 0 && (
          <>
            <Typography
              variant='overline'
              sx={{
                px: 2.5,
                py: 0.5,
                mt: 1,
                display: 'block',
                opacity: 0.5,
                fontSize: '0.65rem',
                letterSpacing: 1.2,
                fontWeight: 700
              }}
            >
              {tCmd('virtualMachines')}
            </Typography>
            {filteredVms.map((vm, i) => {
              const idx = nextIdx()

              return (
                <Box
                  key={`vm-${vm.vmid}-${vm.node}`}
                  ref={(el: HTMLDivElement | null) => { itemRefs.current[idx] = el }}
                  onClick={() => navigateTo({ ...vm, _type: 'vm' })}
                  sx={commandPaletteRowSx(activeIndex === idx)}
                >
                  {/* Same guest icon and status badge as the inventory tree */}
                  <StatusIcon status={vm.status} type='vm' template={vm.template} vmType={vm.type} lock={vm.lock} size={18} />
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Typography
                        variant='body2'
                        sx={{
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {vm.name || `VM ${vm.vmid}`}
                      </Typography>
                      <Typography
                        variant='caption'
                        sx={{
                          opacity: activeIndex === idx ? 0.8 : 0.5,
                          fontSize: '0.7rem',
                          fontFamily: '"JetBrains Mono", monospace'
                        }}
                      >
                        ({vm.vmid})
                      </Typography>
                    </Box>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                      <Typography
                        variant='caption'
                        sx={{
                          opacity: activeIndex === idx ? 0.8 : 0.5,
                          fontSize: '0.65rem'
                        }}
                      >
                        {vm.status}
                      </Typography>
                      {(vm.connectionName || (!isVdcTenant && vm.node)) && (
                        <>
                          <Typography
                            component='span'
                            sx={{
                              opacity: activeIndex === idx ? 0.6 : 0.3,
                              fontSize: '0.6rem'
                            }}
                          >
                            •
                          </Typography>
                          <Typography
                            variant='caption'
                            sx={{
                              opacity: activeIndex === idx ? 0.8 : 0.5,
                              fontSize: '0.65rem'
                            }}
                          >
                            {vm.connectionName || (isVdcTenant ? '' : vm.node)}
                          </Typography>
                        </>
                      )}
                    </Box>
                    <MatchHint item={vm} active={activeIndex === idx} tCmd={tCmd} />
                  </Box>
                </Box>
              )
            })}
          </>
        )}

        {/* NODES section */}
        {filteredNodes.length > 0 && (
          <>
            <Typography
              variant='overline'
              sx={{
                px: 2.5,
                py: 0.5,
                mt: 1,
                display: 'block',
                opacity: 0.5,
                fontSize: '0.65rem',
                letterSpacing: 1.2,
                fontWeight: 700
              }}
            >
              {tCmd('nodes')}
            </Typography>
            {filteredNodes.map((node, i) => {
              const idx = nextIdx()

              return (
                <Box
                  key={`node-${node.connId}-${node.node}`}
                  ref={(el: HTMLDivElement | null) => { itemRefs.current[idx] = el }}
                  onClick={() => navigateTo({ ...node, _type: 'node' })}
                  sx={commandPaletteRowSx(activeIndex === idx)}
                >
                  <NodeIcon status={node.status} maintenance={node.maintenance} size={18} />
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Typography
                        variant='body2'
                        sx={{
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {node.node}
                      </Typography>
                    </Box>
                    {node.connName && (
                      <Typography
                        variant='caption'
                        sx={{
                          opacity: activeIndex === idx ? 0.8 : 0.5,
                          fontSize: '0.65rem'
                        }}
                      >
                        {node.connName}
                      </Typography>
                    )}
                    <MatchHint item={node} active={activeIndex === idx} tCmd={tCmd} />
                  </Box>
                </Box>
              )
            })}
          </>
        )}

        {/* PBS SERVERS section */}
        {filteredPbs.length > 0 && (
          <>
            <Typography
              variant='overline'
              sx={{
                px: 2.5,
                py: 0.5,
                mt: 1,
                display: 'block',
                opacity: 0.5,
                fontSize: '0.65rem',
                letterSpacing: 1.2,
                fontWeight: 700
              }}
            >
              {tCmd('pbsServers')}
            </Typography>
            {filteredPbs.map((pbs, i) => {
              const idx = nextIdx()
              const datastoreCount = pbs.stats?.datastoreCount ?? 0

              return (
                <Box
                  key={`pbs-${pbs.id}`}
                  ref={(el: HTMLDivElement | null) => { itemRefs.current[idx] = el }}
                  onClick={() => navigateTo({ ...pbs, _type: 'pbs' })}
                  sx={commandPaletteRowSx(activeIndex === idx)}
                >
                  <i
                    className='ri-shield-check-line'
                    style={{
                      fontSize: 18,
                      opacity: activeIndex === idx ? 1 : 0.6
                    }}
                  />
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Typography
                        variant='body2'
                        sx={{
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {pbs.name}
                      </Typography>
                      <Box
                        sx={{
                          width: 7,
                          height: 7,
                          borderRadius: '50%',
                          bgcolor: statusColor(pbs.status),
                          flexShrink: 0
                        }}
                      />
                    </Box>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                      {pbs.version && (
                        <Typography
                          variant='caption'
                          sx={{
                            opacity: activeIndex === idx ? 0.8 : 0.5,
                            fontSize: '0.65rem',
                            fontFamily: '"JetBrains Mono", monospace'
                          }}
                        >
                          v{pbs.version}
                        </Typography>
                      )}
                      {datastoreCount > 0 && (
                        <>
                          {pbs.version && (
                            <Typography
                              component='span'
                              sx={{
                                opacity: activeIndex === idx ? 0.6 : 0.3,
                                fontSize: '0.6rem'
                              }}
                            >
                              •
                            </Typography>
                          )}
                          <Typography
                            variant='caption'
                            sx={{
                              opacity: activeIndex === idx ? 0.8 : 0.5,
                              fontSize: '0.65rem'
                            }}
                          >
                            {datastoreCount} datastore{datastoreCount > 1 ? 's' : ''}
                          </Typography>
                        </>
                      )}
                    </Box>
                  </Box>
                </Box>
              )
            })}
          </>
        )}

        {/* ACTIONS section */}
        {filteredActions.length > 0 && (
          <>
            <Typography
              variant='overline'
              sx={{
                px: 2.5,
                py: 0.5,
                mt: 1,
                display: 'block',
                opacity: 0.5,
                fontSize: '0.65rem',
                letterSpacing: 1.2,
                fontWeight: 700
              }}
            >
              {tCmd('actions')}
            </Typography>
            {filteredActions.map((action, i) => {
              const idx = nextIdx()

              return (
                <Box
                  key={`action-${action.href}`}
                  ref={(el: HTMLDivElement | null) => { itemRefs.current[idx] = el }}
                  onClick={() => navigateTo({ ...action, _type: 'action' })}
                  sx={commandPaletteRowSx(activeIndex === idx)}
                >
                  <i
                    className={action.icon}
                    style={{
                      fontSize: 18,
                      opacity: activeIndex === idx ? 1 : 0.6
                    }}
                  />
                  <Typography variant='body2' sx={{ fontWeight: 500 }}>
                    {action.label}
                  </Typography>
                </Box>
              )
            })}
          </>
        )}

        {/* No results */}
        {showNoResults && (
          <Box sx={{ py: 4, textAlign: 'center' }}>
            <i
              className='ri-search-line'
              style={{ fontSize: 32, opacity: 0.3 }}
            />
            <Typography variant='body2' sx={{ mt: 1, fontWeight: 600, opacity: 0.7 }}>
              {tCmd('noResults')}
            </Typography>
            <Typography variant='caption' sx={{ opacity: 0.5 }}>
              {tCmd('noResultsDesc')}
            </Typography>
          </Box>
        )}
      </Box>

      {/* Footer with keyboard hints */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 2,
          px: 2.5,
          py: 1,
          borderTop: '1px solid',
          borderColor: 'divider',
          bgcolor: theme => theme.palette.action.hover
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Chip size='small' label='↑↓' variant='outlined' sx={{ height: 20, fontSize: '0.6rem', fontWeight: 700 }} />
          <Typography variant='caption' sx={{ opacity: 0.5, fontSize: '0.65rem' }}>
            {tCmd('navigate')}
          </Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Chip size='small' label='↵' variant='outlined' sx={{ height: 20, fontSize: '0.6rem', fontWeight: 700 }} />
          <Typography variant='caption' sx={{ opacity: 0.5, fontSize: '0.65rem' }}>
            {tCmd('select')}
          </Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Chip size='small' label='esc' variant='outlined' sx={{ height: 20, fontSize: '0.6rem', fontWeight: 700 }} />
          <Typography variant='caption' sx={{ opacity: 0.5, fontSize: '0.65rem' }}>
            {tCmd('close')}
          </Typography>
        </Box>
      </Box>
    </Dialog>
  )
}

export default CommandPalette
