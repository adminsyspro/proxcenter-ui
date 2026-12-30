'use client'

import React, { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useRBAC } from '@/contexts/RBACContext'
import { useTenant } from '@/contexts/TenantContext'

import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  Divider,
  FormControl,
  FormControlLabel,
  IconButton,
  InputAdornment,
  InputLabel,
  MenuItem,
  Select,
  Slider,
  Stack,
  Switch,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
  useTheme,
} from '@mui/material'
import { alpha } from '@mui/material/styles'

import AppDialogTitle from '@/components/ui/AppDialogTitle'
import { onPrimaryTextColor } from '@/lib/theme/onPrimary'
import NumericTextField from '@/components/ui/NumericTextField'
import { usedVmidsOnConnection } from '@/components/hardware/utils'
import BridgePicker from '@/components/hardware/BridgePicker'
import NicFirewallControl from '@/components/hardware/NicFirewallControl'
import { startEffectLoad } from '@/lib/effectLoad'
import { FALLBACK_BRIDGES, bridgeEntryOption, toBridgeEntries, type BridgeEntry } from '@/components/hardware/bridgeChoices'
import { isStorageOnNode, mergeStoragesByName } from '@/components/hardware/storageChoices'
import { AllVmItem } from './InventoryTree'
import { isPlacementUnavailable } from '@/lib/vdc/placementCode'

function CreateLxcDialog({
  open,
  onClose,
  allVms = [],
  onCreated,
  defaultConnId,
  defaultNode,
}: {
  open: boolean
  onClose: () => void
  allVms: AllVmItem[]
  onCreated?: (vmid: string, connId: string, node: string) => void
  defaultConnId?: string
  defaultNode?: string
}) {
  const t = useTranslations()
  const theme = useTheme()
  const { isAdmin } = useRBAC()
  // Tenants other than the provider get the cloud abstraction: no node
  // picker, smart auto-placement on the least-loaded node.
  const { currentTenant, loading: tenantLoading, isFullClusterView } = useTenant()
  const hideNodePicker = !tenantLoading && !!currentTenant && !isFullClusterView

  // MSP tenant VMID range (null when no enforcement applies)
  const tenantVmidRange = useMemo(() => {
    const start = currentTenant?.vmidRangeStart
    const end = currentTenant?.vmidRangeEnd
    return typeof start === 'number' && typeof end === 'number' ? { start, end } : null
  }, [currentTenant])

  const [activeTab, setActiveTab] = useState(0)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Données dynamiques
  const [connections, setConnections] = useState<any[]>([])
  const [nodes, setNodes] = useState<any[]>([])
  // Kept with the connection they were read on: until the storages of a newly
  // chosen cluster arrive, those of the previous one must not be used for it.
  const [loadedStorages, setLoadedStorages] = useState<{ connId: string; rows: any[] }>({ connId: '', rows: [] })
  const [templates, setTemplates] = useState<any[]>([])
  const [loadingTemplates, setLoadingTemplates] = useState(false)
  const [pools, setPools] = useState<any[]>([])
  // True when the API narrowed the list to the caller's own pools: the
  // container must land in one of them, so the picker is shown to non-admins.
  const [poolsRestricted, setPoolsRestricted] = useState(false)
  const [bridges, setBridges] = useState<BridgeEntry[]>([])
  const bridgeOptions = useMemo(() => bridges.map(bridgeEntryOption), [bridges])
  const [loadingData, setLoadingData] = useState(false)
  // vDC tenant: no host of the vDC could take the container (vdc-placement 503).
  const [placementFailed, setPlacementFailed] = useState(false)

  // vDC tenant: the host is the server's pick (GET vdc-placement), asked when
  // the dialog loads and again when a creation is refused for its host.
  const placeContainer = async (connId: string, signal?: AbortSignal) => {
    let node = ''
    if (connId) {
      try {
        const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/vdc-placement`, { signal })
        const json = res.ok ? await res.json() : null
        node = typeof json?.data?.node === 'string' ? json.data.node : ''
      } catch {
        node = ''
      }
    }
    if (signal?.aborted) return
    setSelectedConnection(connId)
    setSelectedNodeValue(node)
    setResolvedNode(node)
    setPlacementFailed(!node)
  }

  // Formulaire - Général
  const [selectedConnection, setSelectedConnection] = useState('')
  const [selectedNodeValue, setSelectedNodeValue] = useState('')
  const [resolvedNode, setResolvedNode] = useState('')
  const [pendingClusterSelect, setPendingClusterSelect] = useState<string | null>(null)
  const [ctid, setCtid] = useState('')
  const [ctidError, setCtidError] = useState<string | null>(null)
  const [hostname, setHostname] = useState('')
  const [unprivileged, setUnprivileged] = useState(true)
  const [nesting, setNesting] = useState(false)
  const [resourcePool, setResourcePool] = useState('')
  const [rootPassword, setRootPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [sshKeys, setSshKeys] = useState('')
  const [startOnBoot, setStartOnBoot] = useState(false)

  // Formulaire - Template
  const [chosenTemplateStorage, setChosenTemplateStorage] = useState('')
  const [template, setTemplate] = useState('')

  // Formulaire - Disks
  const [chosenRootStorage, setChosenRootStorage] = useState('')
  const [rootSize, setRootSize] = useState(8)

  const storages = useMemo(
    () => (loadedStorages.connId === selectedConnection ? loadedStorages.rows : []),
    [loadedStorages, selectedConnection],
  )
  // One entry per storage name, whatever its nodes: picking a template moves
  // the container to a node that has it. Until the user chooses, a storage of
  // the target node.
  const templateStoragesList = useMemo(
    () => mergeStoragesByName(storages.filter(s => s.content?.includes('vztmpl'))),
    [storages],
  )
  const templateStorage = (
    templateStoragesList.find(s => s.storage === chosenTemplateStorage)
    ?? templateStoragesList.find(s => isStorageOnNode(s, resolvedNode))
    ?? templateStoragesList[0]
  )?.storage ?? ''
  // The rootfs is created on the target node, on a storage that takes
  // containers: a choice the current node does not have gives way to one it has.
  const diskStoragesList = useMemo(
    () => storages.filter(s => s.content?.includes('rootdir') && isStorageOnNode(s, resolvedNode)),
    [storages, resolvedNode],
  )
  const rootStorage = (diskStoragesList.find(s => s.storage === chosenRootStorage) ?? diskStoragesList[0])?.storage ?? ''

  // Formulaire - CPU
  const [cpuCores, setCpuCores] = useState(1)
  const [cpuLimit, setCpuLimit] = useState(0)
  const [cpuUnits, setCpuUnits] = useState(1024)

  // Formulaire - Memory
  const [memorySize, setMemorySize] = useState(512)
  const [swapSize, setSwapSize] = useState(512)

  // Formulaire - Network
  const [networkName, setNetworkName] = useState('eth0')
  const [networkBridge, setNetworkBridge] = useState('vmbr0')
  const [ipConfig, setIpConfig] = useState('dhcp')
  const [ip4, setIp4] = useState('')
  const [gw4, setGw4] = useState('')
  const [ip6Config, setIp6Config] = useState('auto')
  const [ip6, setIp6] = useState('')
  const [gw6, setGw6] = useState('')
  const [firewall, setFirewall] = useState(true)
  const [vlanTag, setVlanTag] = useState('')
  const [mtu, setMtu] = useState('')
  const [rateLimit, setRateLimit] = useState('')

  // Formulaire - DNS
  const [dnsServer, setDnsServer] = useState('')
  const [searchDomain, setSearchDomain] = useState('')

  // UI collapse states
  const [securityExpanded, setSecurityExpanded] = useState(false)
  const [bootSectionExpanded, setBootSectionExpanded] = useState(false)
  const [cpuAdvancedExpanded, setCpuAdvancedExpanded] = useState(false)
  const [netAdvancedExpanded, setNetAdvancedExpanded] = useState(false)

  // Client-side fallback, range-aware (see CreateVmDialog.fallbackNextVmid) and
  // scoped to the target connection (#724).
  const fallbackNextCtid = (connId?: string) => {
    const usedIds = new Set(usedVmidsOnConnection(allVms, connId))
    const startId = tenantVmidRange ? tenantVmidRange.start : 100
    const maxId = tenantVmidRange ? tenantVmidRange.end : 999999999
    let nextId = startId
    while (usedIds.has(nextId) && nextId <= maxId) nextId++
    if (nextId > maxId && tenantVmidRange) {
      setCtid('')
      setCtidError(t('inventory.createLxc.ctIdRangeExhausted', { start: tenantVmidRange.start, end: tenantVmidRange.end }))
      return
    }
    setCtid(String(nextId))
    setCtidError(null)
  }

  // Ask the server for the next CT ID (range-aware for MSP tenants), falling
  // back to the client-side estimate when the API is unreachable. A load
  // aborted through `signal` (connection changed, dialog closed) writes nothing.
  const loadNextCtid = async (connId: string, signal?: AbortSignal) => {
    try {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/cluster/nextid`, { signal })
      const json = await res.json().catch(() => null)
      if (signal?.aborted) return
      if (res.ok && json?.data) {
        setCtid(String(json.data))
        setCtidError(null)
        return
      }
      if (tenantVmidRange && json?.error) {
        setCtid('')
        setCtidError(String(json.error))
        return
      }
    } catch (e) {
      if (signal?.aborted) return
      console.error('Error loading next CT ID from API:', e)
    }
    fallbackNextCtid(connId)
  }

  // Prefills the CT ID while no connection is selected; once one is, the server proposes it (loadNextCtid). The
  // inventory refreshes allVms every few seconds: an ID already there, typed or proposed, stays.
  useEffect(() => {
    if (allVms.length > 0 && !ctid && !selectedConnection) fallbackNextCtid()
  }, [allVms])

  // Valider le CTID quand il change
  const handleCtidChange = (value: string) => {
    const numericValue = value.replace(/[^0-9]/g, '')

    setCtid(numericValue)

    if (!numericValue) {
      setCtidError(null)

return
    }

    const ctidNum = Number.parseInt(numericValue, 10)

    if (ctidNum < 100) {
      setCtidError(t('inventory.createLxc.ctIdMin'))

return
    }

    if (ctidNum > 999999999) {
      setCtidError(t('inventory.createLxc.ctIdMax'))

return
    }

    if (tenantVmidRange && (ctidNum < tenantVmidRange.start || ctidNum > tenantVmidRange.end)) {
      setCtidError(t('inventory.createLxc.ctIdOutOfRange', { start: tenantVmidRange.start, end: tenantVmidRange.end }))
      return
    }

    // Sur la connexion cible uniquement: le même id sur un autre cluster ne
    // gêne pas cette création (#724).
    const isUsed = usedVmidsOnConnection(allVms, selectedConnection).includes(ctidNum)

    if (isUsed) {
      setCtidError(t('inventory.createLxc.ctIdInUse', { id: ctidNum }))

return
    }

    setCtidError(null)
  }

  // Générer le prochain CTID disponible pour la connexion sélectionnée
  const generateNextCtid = () => {
    if (selectedConnection) {
      void loadNextCtid(selectedConnection)
      return
    }
    fallbackNextCtid()
  }

  // Charger toutes les connexions et tous leurs nodes
  // Effect loaders take the effect's `signal` (startEffectLoad): once the
  // dialog closes or the selection changes, a late answer writes nothing.
  const loadAllData = async (signal?: AbortSignal) => {
    setLoadingData(true)

    try {
      // includeGuestScoped: a tag/pool scoped user is absent from the plain
      // connection list, which would leave the Node picker empty and block the
      // wizard on its first tab (issue #262).
      const connRes = await fetch('/api/v1/connections?type=pve&includeGuestScoped=1', { signal })
      const connJson = await connRes.json()
      if (signal?.aborted) return
      const connectionsList = connJson.data || []

      setConnections(connectionsList)

      const allNodes: any[] = []

      // A vDC tenant neither sees nor chooses the hosts: the server places its
      // container (GET vdc-placement), so it never loads the node list.
      await Promise.all(
        (hideNodePicker ? [] : connectionsList).map(async (conn: any) => {
          try {
            const nodesRes = await fetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/nodes`, { signal })
            const nodesJson = await nodesRes.json()
            const nodesList = nodesJson.data || []

            nodesList.forEach((node: any) => {
              const cpuPct = node.maxcpu ? (node.cpu || 0) * 100 : 0
              const memPct = node.maxmem ? ((node.mem || 0) / node.maxmem) * 100 : 0
              allNodes.push({
                ...node,
                connId: conn.id,
                connName: conn.name,
                cpuPct,
                memPct,
              })
            })
          } catch (e) {
            console.error(`Error loading nodes for connection ${conn.id}:`, e)
          }
        })
      )

      if (signal?.aborted) return
      setNodes(allNodes)

      if (hideNodePicker) {
        // The hinted cluster, else the first one the tenant reaches.
        await placeContainer(defaultConnId || connectionsList[0]?.id || '', signal)
      } else if (allNodes.length > 0) {
        if (defaultConnId && defaultNode) {
          const match = allNodes.find((n: any) => n.connId === defaultConnId && n.node === defaultNode)
          const target = match || allNodes[0]
          setSelectedNodeValue(target.node)
          setResolvedNode(target.node)
          setSelectedConnection(target.connId)
        } else if (defaultConnId) {
          const clusterNodes = allNodes.filter((n: any) => n.connId === defaultConnId)
          if (clusterNodes.length > 0) {
            setPendingClusterSelect(defaultConnId)
            setSelectedConnection(defaultConnId)
          } else {
            setSelectedNodeValue(allNodes[0].node)
            setResolvedNode(allNodes[0].node)
            setSelectedConnection(allNodes[0].connId)
          }
        } else {
          setSelectedNodeValue(allNodes[0].node)
          setResolvedNode(allNodes[0].node)
          setSelectedConnection(allNodes[0].connId)
        }
      }

    } catch (e) {
      if (!signal?.aborted) console.error('Error loading data:', e)
    } finally {
      if (!signal?.aborted) setLoadingData(false)
    }
  }

  // Grouper les nodes par cluster avec stats agrégées
  const groupedNodes = useMemo(() => {
    const groups: {
      connId: string
      connName: string
      isCluster: boolean
      nodes: any[]
      avgCpu: number
      avgMem: number
    }[] = []

    const connMap = new Map<string, any[]>()
    nodes.forEach(n => {
      if (!connMap.has(n.connId)) {
        connMap.set(n.connId, [])
      }
      connMap.get(n.connId)!.push(n)
    })

    connMap.forEach((nodeList, connId) => {
      const connName = nodeList[0]?.connName || connId
      const onlineNodes = nodeList.filter(n => n.status === 'online')
      const avgCpu = onlineNodes.length > 0
        ? onlineNodes.reduce((sum, n) => sum + (n.cpuPct || 0), 0) / onlineNodes.length
        : 0
      const avgMem = onlineNodes.length > 0
        ? onlineNodes.reduce((sum, n) => sum + (n.memPct || 0), 0) / onlineNodes.length
        : 0

      groups.push({
        connId,
        connName,
        isCluster: nodeList.length > 1,
        nodes: nodeList.sort((a, b) => a.node.localeCompare(b.node)),
        avgCpu,
        avgMem,
      })
    })

    return groups.sort((a, b) => a.connName.localeCompare(b.connName))
  }, [nodes])

  // Trouver le meilleur node d'un cluster
  const findBestNode = (connId: string): string | null => {
    const group = groupedNodes.find(g => g.connId === connId)
    if (!group) return null

    const onlineNodes = group.nodes.filter(n => n.status === 'online')
    if (onlineNodes.length === 0) return null

    const bestNode = onlineNodes.reduce((best, node) => {
      const score = (node.cpuPct || 0) + (node.memPct || 0)
      const bestScore = (best.cpuPct || 0) + (best.memPct || 0)
      return score < bestScore ? node : best
    }, onlineNodes[0])

    return bestNode.node
  }

  useEffect(() => {
    if (!open) return
    setActiveTab(0)
    setError(null)
    setSelectedNodeValue('')
    setResolvedNode('')
    setSelectedConnection('')
    setPendingClusterSelect(null)
    return startEffectLoad(signal => loadAllData(signal))
  }, [open])

  useEffect(() => {
    if (!open || !selectedConnection || !resolvedNode) return
    return startEffectLoad(async signal => {
      await Promise.all([loadStorages(selectedConnection, signal), loadBridges(selectedConnection, resolvedNode, signal)])
    })
  }, [open, selectedConnection, resolvedNode])

  // Ask the server for the next free CT ID whenever the connection changes
  // (range-aware for MSP tenants; mirrors CreateVmDialog's reload-on-connection-change).
  useEffect(() => {
    if (!open || !selectedConnection) return
    return startEffectLoad(signal => loadNextCtid(selectedConnection, signal))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectedConnection])

  // Charger les pools de ressources quand la connexion change
  useEffect(() => {
    if (!open || !selectedConnection) {
      setPools([])
      setPoolsRestricted(false)
      return
    }

    const loadPools = async (signal: AbortSignal) => {
      try {
        const res = await fetch(`/api/v1/connections/${encodeURIComponent(selectedConnection)}/pools`, { signal })
        const json = await res.json()
        if (signal.aborted) return

        if (json.data && Array.isArray(json.data)) {
          setPools(json.data.map((p: any) => ({ poolid: p.poolid, comment: p.comment })))

          // Pool-scoped caller: the list is their whole scope and the container
          // has to land in it, so preselect when there is only one candidate
          // instead of showing a one-option dropdown (issue #262).
          setPoolsRestricted(!!json.restricted)
          if (json.restricted && json.data.length === 1) setResourcePool(json.data[0].poolid)
        }
      } catch (e) {
        if (signal.aborted) return
        console.error('Error loading pools:', e)
        setPools([])
        setPoolsRestricted(false)
      }
    }

    return startEffectLoad(loadPools)
  }, [open, selectedConnection])

  // Appliquer la sélection cluster en attente une fois groupedNodes calculé
  useEffect(() => {
    if (pendingClusterSelect && groupedNodes.length > 0) {
      const group = groupedNodes.find(g => g.connId === pendingClusterSelect)
      if (group && group.isCluster) {
        handleNodeChange(`cluster:${pendingClusterSelect}`)
      } else if (group) {
        const nodeName = group.nodes[0]?.node || ''
        setSelectedNodeValue(nodeName)
        setResolvedNode(nodeName)
        setSelectedConnection(pendingClusterSelect)
      }
      setPendingClusterSelect(null)
    }
  }, [pendingClusterSelect, groupedNodes])

  // A template the newly chosen node does not have cannot be used there.
  const dropTemplateMissingOn = (node: string) => {
    const picked = templates.find(tmpl => tmpl.filename === template)
    if (picked && !picked.availableOn.includes(node)) setTemplate('')
  }

  // Quand on sélectionne un node ou cluster
  const handleNodeChange = (value: string) => {
    setSelectedNodeValue(value)
    if (value.startsWith('cluster:')) {
      const connId = value.replaceAll('cluster:', '')
      const bestNode = findBestNode(connId)
      if (bestNode) {
        dropTemplateMissingOn(bestNode)
        setResolvedNode(bestNode)
        setSelectedConnection(connId)
      }
    } else {
      dropTemplateMissingOn(value)
      setResolvedNode(value)
      const nodeData = nodes.find(n => n.node === value)
      if (nodeData) {
        setSelectedConnection(nodeData.connId)
      }
    }
  }

  const loadStorages = async (connId: string, signal?: AbortSignal) => {
    try {
      const storagesRes = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/storage`, { signal })
      const storagesJson = await storagesRes.json()
      if (signal?.aborted) return

      setLoadedStorages({ connId, rows: storagesJson.data || [] })
    } catch (e) {
      if (!signal?.aborted) console.error('Error loading storages:', e)
    }
  }

  // Load bridges from node via network-choices endpoint
  const loadBridges = async (connId: string, node: string, signal?: AbortSignal) => {
    try {
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/network-choices?node=${encodeURIComponent(node)}`,
        { signal },
      )
      if (signal?.aborted) return
      if (res.ok) {
        const json = await res.json()
        if (signal?.aborted) return
        // Natural order, bridges then VNets then shared bridges (#195).
        const bridgeList = toBridgeEntries(json.data)

        if (bridgeList.length > 0) {
          setBridges(bridgeList)
          if (!bridgeList.some(b => b.iface === networkBridge)) {
            setNetworkBridge(bridgeList[0].iface)
          }
        } else {
          setBridges([...FALLBACK_BRIDGES])
        }
      } else {
        setBridges([...FALLBACK_BRIDGES])
      }
    } catch (e) {
      if (signal?.aborted) return
      console.error('Error loading bridges:', e)
      setBridges([...FALLBACK_BRIDGES])
    }
  }

  // Load available templates from EVERY node that hosts the selected storage,
  // not just resolvedNode. `local` is per-node: a template downloaded on pve2
  // doesn't appear on pve1's `local`. The original code queried only
  // resolvedNode (chosen by findBestNode based on load), so users with a
  // template on a non-default node saw an empty list.
  useEffect(() => {
    if (!selectedConnection || !templateStorage) {
      setTemplates([])
      return
    }

    // Candidate nodes = every entry in `storages` that matches this storage
    // name. Shared storages (NFS, Ceph, ...) are aggregated with a `nodes`
    // array; non-shared storages produce one row per node with `node`.
    const candidateNodes = Array.from(new Set(
      storages
        .filter((s: any) => s.storage === templateStorage)
        .flatMap((s: any) => Array.isArray(s.nodes) && s.nodes.length > 0 ? s.nodes : (s.node ? [s.node] : []))
        .filter(Boolean)
    )) as string[]

    if (candidateNodes.length === 0) {
      setTemplates([])
      return
    }

    let cancelled = false
    setLoadingTemplates(true)

    void Promise.all(candidateNodes.map(async (n) => {
      try {
        const res = await fetch(
          `/api/v1/connections/${encodeURIComponent(selectedConnection)}/nodes/${encodeURIComponent(n)}/storage/${encodeURIComponent(templateStorage)}/content?content=vztmpl`
        )
        if (!res.ok) return { node: n, items: [] }
        const json = await res.json()
        return { node: n, items: Array.isArray(json.data) ? json.data : [] }
      } catch {
        return { node: n, items: [] }
      }
    })).then(results => {
      if (cancelled) return
      // Merge by filename. For shared storages we'd see the same volid
      // on every node; for non-shared we see it only on the node that has
      // it. `availableOn` carries which nodes can actually create using
      // this template — used downstream to switch resolvedNode if the
      // current one doesn't host the picked template.
      const merged = new Map<string, any>()
      for (const { node: n, items } of results) {
        for (const item of items) {
          const volid = item.volid || ''
          const filename = volid.includes('/') ? volid.split('/').pop()! : volid
          const existing = merged.get(filename)
          if (existing) {
            if (!existing.availableOn.includes(n)) existing.availableOn.push(n)
          } else {
            merged.set(filename, {
              volid,
              filename,
              size: item.size || 0,
              format: item.format || '',
              availableOn: [n],
            })
          }
        }
      }
      const list = Array.from(merged.values()).sort((a, b) => a.filename.localeCompare(b.filename))
      setTemplates(list)
    }).finally(() => {
      if (!cancelled) setLoadingTemplates(false)
    })

    return () => { cancelled = true }
  }, [selectedConnection, templateStorage, storages])

  const handleCreate = async () => {
    setCreating(true)
    setError(null)

    try {
      if (rootPassword && rootPassword !== confirmPassword) {
        throw new Error(t('inventory.createLxc.passwordsDoNotMatch'))
      }

      const payload: any = {
        vmid: Number.parseInt(ctid, 10),
        hostname: hostname,
        cores: cpuCores,
        memory: memorySize,
        swap: swapSize,
        unprivileged: unprivileged ? 1 : 0,
        onboot: startOnBoot ? 1 : 0,
        rootfs: `${rootStorage}:${rootSize}`,
      }

      if (templateStorage && template) {
        payload.ostemplate = `${templateStorage}:vztmpl/${template}`
      }

      if (cpuLimit > 0) payload.cpulimit = cpuLimit
      if (cpuUnits !== 1024) payload.cpuunits = cpuUnits
      if (nesting) payload.features = 'nesting=1'

      // Network
      let net0 = `name=${networkName},bridge=${networkBridge}`

      if (ipConfig === 'static' && ip4) {
        net0 += `,ip=${ip4}`
        if (gw4) net0 += `,gw=${gw4}`
      } else if (ipConfig === 'dhcp') {
        net0 += ',ip=dhcp'
      }

      if (ip6Config === 'static' && ip6) {
        net0 += `,ip6=${ip6}`
        if (gw6) net0 += `,gw6=${gw6}`
      } else if (ip6Config === 'auto') {
        net0 += ',ip6=auto'
      } else if (ip6Config === 'dhcp') {
        net0 += ',ip6=dhcp'
      }

      if (firewall) net0 += ',firewall=1'
      if (vlanTag) net0 += `,tag=${vlanTag}`
      if (rateLimit) net0 += `,rate=${rateLimit}`
      payload.net0 = net0

      if (dnsServer) payload.nameserver = dnsServer
      if (searchDomain) payload.searchdomain = searchDomain
      if (rootPassword) payload.password = rootPassword
      if (sshKeys) payload['ssh-public-keys'] = sshKeys
      if (resourcePool) payload.pool = resourcePool

      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(selectedConnection)}/guests/lxc/${encodeURIComponent(resolvedNode)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }
      )

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))

        // The host can no longer take the container: ask for another one; the
        // form stays as typed for the next attempt.
        if (hideNodePicker && isPlacementUnavailable(err)) void placeContainer(selectedConnection)

        throw new Error(err?.error || `HTTP ${res.status}`)
      }

      onCreated?.(ctid, selectedConnection, resolvedNode)
      onClose()
    } catch (e: any) {
      setError(e?.message || t('inventory.createLxc.errorCreatingContainer'))
    } finally {
      setCreating(false)
    }
  }

  const tabs = [
    t('inventory.createLxc.tabs.general'),
    t('inventory.createLxc.tabs.template'),
    t('inventory.createLxc.tabs.disks'),
    t('inventory.createLxc.tabs.cpu'),
    t('inventory.createLxc.tabs.memory'),
    t('inventory.createLxc.tabs.network'),
    t('inventory.createLxc.tabs.dns'),
    t('inventory.createLxc.tabs.confirm'),
  ]

  const formatGib = (mib: number) => mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 === 0 ? 0 : 1)} GiB` : `${mib} MiB`

  const renderTabContent = () => {
    switch (activeTab) {
      case 0: // General
        return (
          <Stack spacing={1.5}>
            {/* Node picker hidden for tenants: the server places the
                container in the vDC. Picker stays for the provider. */}
            {hideNodePicker && placementFailed && (
              <Alert severity="warning">{t('inventory.createVm.noVdcNode')}</Alert>
            )}
            {!hideNodePicker && (
            <FormControl fullWidth size="small">
              <InputLabel>{t('inventory.createLxc.node')}</InputLabel>
              <Select
                value={selectedNodeValue}
                onChange={(e) => handleNodeChange(e.target.value)}
                label={t('inventory.createLxc.node')}
                MenuProps={{ slotProps: { paper: { sx: { maxHeight: 400 } } } }}
              >
                {groupedNodes.map(group => [
                  isAdmin && group.isCluster && (
                    <MenuItem
                      key={`cluster:${group.connId}`}
                      value={`cluster:${group.connId}`}
                      sx={{
                        bgcolor: 'action.hover',
                        borderBottom: '1px solid',
                        borderColor: 'divider',
                        '&:hover': { bgcolor: 'action.selected' }
                      }}
                    >
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, width: '100%' }}>
                        <Box sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 16, height: 16, flexShrink: 0 }}>
                          <i className="ri-server-fill" style={{ fontSize: 16, color: theme.palette.primary.main }} />
                          <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 8, height: 8, borderRadius: '50%', bgcolor: group.nodes.every((nn: any) => nn.status === 'online') ? 'success.main' : 'warning.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                        </Box>
                        <Box sx={{ flex: 1 }}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {group.connName}
                            <Typography component="span" sx={{ ml: 1, opacity: 0.6, fontSize: '0.8em' }}>
                              ({t('inventory.createLxc.auto')})
                            </Typography>
                          </Typography>
                        </Box>
                        <Stack direction="row" spacing={1.5} sx={{ mr: 1 }}>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 70 }}>
                            <Typography variant="caption" sx={{ fontSize: 10, opacity: 0.7 }}>CPU</Typography>
                            <Box sx={{ width: 40, height: 14, position: 'relative', bgcolor: 'action.disabledBackground', borderRadius: 0, overflow: 'hidden' }}>
                              <Box sx={{ width: `${Math.min(100, group.avgCpu)}%`, height: '100%', bgcolor: group.avgCpu > 90 ? 'error.main' : 'primary.main', borderRadius: 0 }} />
                              <Typography variant="caption" sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.5rem', fontWeight: 700, color: '#fff', lineHeight: 1, textShadow: '0 0 2px rgba(0,0,0,0.5)' }}>{group.avgCpu.toFixed(0)}%</Typography>
                            </Box>
                          </Box>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 70 }}>
                            <Typography variant="caption" sx={{ fontSize: 10, opacity: 0.7 }}>RAM</Typography>
                            <Box sx={{ width: 40, height: 14, position: 'relative', bgcolor: 'action.disabledBackground', borderRadius: 0, overflow: 'hidden' }}>
                              <Box sx={{ width: `${Math.min(100, group.avgMem)}%`, height: '100%', bgcolor: group.avgMem > 90 ? 'error.main' : 'primary.main', borderRadius: 0 }} />
                              <Typography variant="caption" sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.5rem', fontWeight: 700, color: '#fff', lineHeight: 1, textShadow: '0 0 2px rgba(0,0,0,0.5)' }}>{group.avgMem.toFixed(0)}%</Typography>
                            </Box>
                          </Box>
                        </Stack>
                      </Box>
                    </MenuItem>
                  ),
                  ...group.nodes.map(n => {
                    const isMaintenance = n.hastate === 'maintenance'
                    const isDisabled = n.status !== 'online' || isMaintenance

                    return (
                    <MenuItem
                      key={`${n.connId}-${n.node}`}
                      value={n.node}
                      disabled={isDisabled}
                      sx={{ pl: (isAdmin && group.isCluster) ? 4 : 2 }}
                    >
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, width: '100%' }}>
                        <Box sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                          <img
                            src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'}
                            alt="" width={14} height={14}
                            style={{ opacity: n.status === 'online' ? 0.8 : 0.3 }}
                          />
                          <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: isMaintenance ? 'warning.main' : n.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                        </Box>
                        <Box sx={{ flex: 1 }}>
                          <Typography variant="body2" sx={{ opacity: isDisabled ? 0.5 : 1 }}>
                            {n.node}
                            {!group.isCluster && (
                              <Typography component="span" sx={{ ml: 1, opacity: 0.6, fontSize: '0.8em' }}>
                                ({n.connName})
                              </Typography>
                            )}
                          </Typography>
                        </Box>
                        {n.status === 'online' && !isMaintenance && (
                          <Stack direction="row" spacing={1.5} sx={{ mr: 1 }}>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 70 }}>
                              <Typography variant="caption" sx={{ fontSize: 10, opacity: 0.7 }}>CPU</Typography>
                              <Box sx={{ width: 40, height: 14, position: 'relative', bgcolor: 'action.disabledBackground', borderRadius: 0, overflow: 'hidden' }}>
                                <Box sx={{ width: `${Math.min(100, n.cpuPct || 0)}%`, height: '100%', bgcolor: (n.cpuPct || 0) > 90 ? 'error.main' : 'primary.main', borderRadius: 0 }} />
                                <Typography variant="caption" sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.5rem', fontWeight: 700, color: '#fff', lineHeight: 1, textShadow: '0 0 2px rgba(0,0,0,0.5)' }}>{(n.cpuPct || 0).toFixed(0)}%</Typography>
                              </Box>
                            </Box>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 70 }}>
                              <Typography variant="caption" sx={{ fontSize: 10, opacity: 0.7 }}>RAM</Typography>
                              <Box sx={{ width: 40, height: 14, position: 'relative', bgcolor: 'action.disabledBackground', borderRadius: 0, overflow: 'hidden' }}>
                                <Box sx={{ width: `${Math.min(100, n.memPct || 0)}%`, height: '100%', bgcolor: (n.memPct || 0) > 90 ? 'error.main' : 'primary.main', borderRadius: 0 }} />
                                <Typography variant="caption" sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.5rem', fontWeight: 700, color: '#fff', lineHeight: 1, textShadow: '0 0 2px rgba(0,0,0,0.5)' }}>{(n.memPct || 0).toFixed(0)}%</Typography>
                              </Box>
                            </Box>
                          </Stack>
                        )}
                        {isMaintenance && (
                          <Chip label="maintenance" size="small" color="warning" sx={{ height: 18, fontSize: 10 }} />
                        )}
                        {n.status !== 'online' && !isMaintenance && (
                          <Chip label="offline" size="small" sx={{ height: 18, fontSize: 10 }} />
                        )}
                      </Box>
                    </MenuItem>
                    )
                  })
                ]).flat().filter(Boolean)}
              </Select>
            </FormControl>
            )}
            {/* Resource pool selector, hidden for vDC tenants (pool assigned
                automatically). Pool-scoped callers keep it: the list is their
                own scope and the container has to land inside it (issue #262). */}
            {(isAdmin || poolsRestricted) && (
              <FormControl fullWidth size="small">
                <InputLabel>{t('inventory.createLxc.resourcePool')}</InputLabel>
                <Select value={resourcePool} onChange={(e) => setResourcePool(e.target.value)} label={t('inventory.createLxc.resourcePool')}>
                  {!poolsRestricted && <MenuItem value="">({t('common.none')})</MenuItem>}
                  {pools.map((p) => (
                    <MenuItem key={p.poolid} value={p.poolid}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <i className="ri-folder-line" style={{ fontSize: 14, opacity: 0.7 }} />
                        <Box>
                          <Typography variant="body2">{p.poolid}</Typography>
                          {p.comment && (
                            <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', fontSize: '0.65rem' }}>
                              {p.comment}
                            </Typography>
                          )}
                        </Box>
                      </Box>
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            )}

            {/* CT ID is a Proxmox implementation detail — hidden from tenants
                (auto-generated via generateNextCtid). Provider keeps it visible. */}
            {!hideNodePicker && (
              <TextField
                label="CT ID"
                value={ctid}
                onChange={(e) => handleCtidChange(e.target.value)}
                size="small"
                error={!!ctidError}
                helperText={ctidError}
                slotProps={{
                  htmlInput: { inputMode: 'numeric', pattern: '[0-9]*' }, input: {
                    endAdornment: (
                      <InputAdornment position="end">
                        <Tooltip title={t('inventory.createLxc.generateCtId')}>
                          <IconButton size="small" onClick={generateNextCtid} edge="end">
                            <i className="ri-refresh-line" style={{ fontSize: 18 }} />
                          </IconButton>
                        </Tooltip>
                      </InputAdornment>
                    )
                  }
                }}
              />
            )}

            <TextField label={t('inventory.createLxc.hostname')} value={hostname} onChange={(e) => setHostname(e.target.value)} size="small" />

            {/* Container options */}
            <Box sx={{ display: 'flex', gap: 2 }}>
              <FormControlLabel
                control={<Switch checked={unprivileged} onChange={(e) => setUnprivileged(e.target.checked)} size="small" />}
                label={<Typography variant="body2" sx={{ fontSize: 12 }}>{t('inventory.createLxc.unprivilegedContainer')}</Typography>}
              />
              <FormControlLabel
                control={<Switch checked={nesting} onChange={(e) => setNesting(e.target.checked)} size="small" />}
                label={<Typography variant="body2" sx={{ fontSize: 12 }}>{t('inventory.createLxc.nesting')}</Typography>}
              />
            </Box>

            {/* Boot — collapsible */}
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, overflow: 'hidden' }}>
              <Box
                onClick={() => setBootSectionExpanded(v => !v)}
                sx={{ display: 'flex', alignItems: 'center', gap: 1.5, px: 2, py: 1.25, cursor: 'pointer', '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.04) } }}
              >
                <i className={bootSectionExpanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 18, opacity: 0.5 }} />
                <i className="ri-timer-line" style={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13 }}>{t('inventory.createVm.bootShutdown')}</Typography>
                <Box sx={{ flex: 1 }} />
                {startOnBoot && <Chip label={t('inventory.createLxc.startAtBoot')} size="small" variant="outlined" color="success" sx={{ fontSize: 10, height: 20 }} />}
              </Box>
              <Collapse in={bootSectionExpanded}>
                <Box sx={{ px: 2, pb: 2, pt: 0.5 }}>
                  <FormControlLabel
                    control={<Switch checked={startOnBoot} onChange={(e) => setStartOnBoot(e.target.checked)} size="small" />}
                    label={t('inventory.createLxc.startAtBoot')}
                  />
                </Box>
              </Collapse>
            </Box>

            {/* Security — collapsible */}
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, overflow: 'hidden' }}>
              <Box
                onClick={() => setSecurityExpanded(v => !v)}
                sx={{ display: 'flex', alignItems: 'center', gap: 1.5, px: 2, py: 1.25, cursor: 'pointer', '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.04) } }}
              >
                <i className={securityExpanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 18, opacity: 0.5 }} />
                <i className="ri-lock-line" style={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13 }}>{t('inventory.createLxc.security')}</Typography>
                <Box sx={{ flex: 1 }} />
                {rootPassword && <Chip label={t('inventory.createLxc.passwordSet')} size="small" variant="outlined" sx={{ fontSize: 10, height: 20 }} />}
                {sshKeys && <Chip label="SSH" size="small" variant="outlined" color="info" sx={{ fontSize: 10, height: 20 }} />}
              </Box>
              <Collapse in={securityExpanded}>
                <Box sx={{ px: 2, pb: 2, pt: 0.5 }}>
                  <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5, mb: 1.5 }}>
                    <TextField
                      label={t('inventory.createLxc.password')}
                      value={rootPassword}
                      onChange={(e) => setRootPassword(e.target.value)}
                      size="small"
                      type="password"
                    />
                    <TextField
                      label={t('inventory.createLxc.confirmPassword')}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      size="small"
                      type="password"
                      error={confirmPassword !== '' && rootPassword !== confirmPassword}
                    />
                  </Box>
                  <TextField
                    label={t('inventory.createLxc.sshPublicKey')}
                    value={sshKeys}
                    onChange={(e) => setSshKeys(e.target.value)}
                    size="small"
                    multiline
                    rows={2}
                    fullWidth
                    placeholder="ssh-rsa AAAA..."
                  />
                </Box>
              </Collapse>
            </Box>
          </Stack>
        )

      case 1: // Template
        return (
          <Stack spacing={1.5}>
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, p: 2 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
                <i className="ri-file-list-3-line" style={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13 }}>{t('inventory.createLxc.tabs.template')}</Typography>
              </Box>
              <Stack spacing={1.5}>
                <FormControl fullWidth size="small">
                  <InputLabel>{t('inventory.createLxc.storage')}</InputLabel>
                  <Select value={templateStorage} onChange={(e) => { setChosenTemplateStorage(e.target.value); setTemplate('') }} label={t('inventory.createLxc.storage')}>
                    {templateStoragesList.map(s => (
                      <MenuItem key={s.storage} value={s.storage}>
                        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 1 }}>
                          <span>{s.storage}</span>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, opacity: 0.5 }}>
                            <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={12} height={12} />
                            <Typography variant="caption">
                              {s.nodes.join(', ')}
                            </Typography>
                          </Box>
                        </Box>
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
                <FormControl fullWidth size="small">
                  <InputLabel>{t('inventory.createLxc.template')}</InputLabel>
                  <Select
                    value={template}
                    onChange={(e) => {
                      const filename = e.target.value
                      setTemplate(filename)
                      // The storage it was picked on stays, even when the
                      // container moves to another node below.
                      setChosenTemplateStorage(templateStorage)
                      // For non-shared storages (e.g. `local`), the template
                      // only exists on the nodes listed in `availableOn`. If
                      // resolvedNode (picked earlier by findBestNode) isn't
                      // one of them, the create call would fail with
                      // "template doesn't exist". Auto-realign to a hosting
                      // node so the LXC lands where the template actually is.
                      const tmpl = templates.find((tt: any) => tt.filename === filename)
                      if (tmpl && Array.isArray(tmpl.availableOn) && tmpl.availableOn.length > 0
                        && !tmpl.availableOn.includes(resolvedNode)) {
                        setResolvedNode(tmpl.availableOn[0])
                        if (!selectedNodeValue.startsWith('cluster:')) setSelectedNodeValue(tmpl.availableOn[0])
                      }
                    }}
                    label={t('inventory.createLxc.template')}
                    disabled={loadingTemplates || templates.length === 0}
                    startAdornment={loadingTemplates ? <CircularProgress size={16} sx={{ mr: 1 }} /> : undefined}
                  >
                    {templates.map((tmpl: any) => (
                      <MenuItem key={tmpl.filename} value={tmpl.filename}>
                        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 1 }}>
                          <Typography variant="body2" sx={{ fontSize: 12 }}>{tmpl.filename}</Typography>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0 }}>
                            {Array.isArray(tmpl.availableOn) && tmpl.availableOn.length > 0 && (
                              <Typography variant="caption" sx={{ opacity: 0.5 }}>
                                {tmpl.availableOn.join(', ')}
                              </Typography>
                            )}
                            {tmpl.size > 0 && (
                              <Typography variant="caption" sx={{ opacity: 0.5 }}>
                                {(tmpl.size / 1024 / 1024).toFixed(0)} MB
                              </Typography>
                            )}
                          </Box>
                        </Box>
                      </MenuItem>
                    ))}
                  </Select>
                  {!loadingTemplates && templates.length === 0 && templateStorage && (
                    <Typography variant="caption" sx={{ mt: 0.5, opacity: 0.6 }}>
                      {t('inventory.createLxc.noTemplatesFound')}
                    </Typography>
                  )}
                </FormControl>
              </Stack>
            </Box>
          </Stack>
        )

      case 2: // Disks
        return (
          <Stack spacing={1.5}>
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, p: 2 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
                <i className="ri-hard-drive-3-line" style={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13 }}>rootfs</Typography>
                <Box sx={{ flex: 1 }} />
                <Chip label={`${rootSize} GiB`} size="small" color="primary" sx={{ fontSize: 11, fontWeight: 700 }} />
              </Box>
              <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5 }}>
                <FormControl fullWidth size="small">
                  <InputLabel>{t('inventory.createLxc.storage')}</InputLabel>
                  <Select value={rootStorage} onChange={(e) => setChosenRootStorage(e.target.value)} label={t('inventory.createLxc.storage')}>
                    {diskStoragesList.map(s => (
                      <MenuItem key={s.storage} value={s.storage}>{s.storage} ({s.type})</MenuItem>
                    ))}
                  </Select>
                </FormControl>
                <NumericTextField
                  label={t('inventory.createLxc.diskSizeGib')}
                  value={rootSize}
                  onChange={setRootSize}
                  fallback={1}
                  min={1}
                  max={1000}
                  size="small"
                  type="number"
                  slotProps={{ htmlInput: { min: 1, max: 1000 } }}
                />
              </Box>
            </Box>
          </Stack>
        )

      case 3: // CPU
        {
          const cpuPresets = [1, 2, 4, 8, 16]
          return (
            <Stack spacing={2}>
              {/* Quick presets */}
              <Box>
                <Typography variant="body2" sx={{ fontWeight: 600, mb: 1 }}>{t('inventory.createLxc.cores')}: {cpuCores}</Typography>
                <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
                  {cpuPresets.map(v => (
                    <Chip
                      key={v}
                      label={`${v} core${v > 1 ? 's' : ''}`}
                      size="small"
                      variant={cpuCores === v ? 'filled' : 'outlined'}
                      color={cpuCores === v ? 'primary' : 'default'}
                      onClick={() => setCpuCores(v)}
                      sx={{ fontWeight: cpuCores === v ? 700 : 400, cursor: 'pointer' }}
                    />
                  ))}
                </Box>
              </Box>

              <NumericTextField
                label={t('inventory.createLxc.cores')}
                value={cpuCores}
                onChange={setCpuCores}
                fallback={1}
                min={1}
                max={128}
                size="small"
                type="number"
                slotProps={{ htmlInput: { min: 1, max: 128 } }}
                sx={{ maxWidth: 200 }}
              />

              {/* Advanced — collapsible */}
              <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, overflow: 'hidden' }}>
                <Box
                  onClick={() => setCpuAdvancedExpanded(v => !v)}
                  sx={{ display: 'flex', alignItems: 'center', gap: 1.5, px: 2, py: 1.25, cursor: 'pointer', '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.04) } }}
                >
                  <i className={cpuAdvancedExpanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 18, opacity: 0.5 }} />
                  <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13 }}>{t('inventory.createVm.advancedOptions')}</Typography>
                </Box>
                <Collapse in={cpuAdvancedExpanded}>
                  <Box sx={{ px: 2, pb: 2, pt: 0.5, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5 }}>
                    <NumericTextField
                      label={t('inventory.createLxc.cpuLimit')}
                      value={cpuLimit}
                      onChange={setCpuLimit}
                      fallback={0}
                      parse={Number.parseFloat}
                      format={(n) => (n === 0 ? '' : String(n))}
                      min={0}
                      max={cpuCores}
                      size="small"
                      type="number"
                      placeholder={t('inventory.createLxc.unlimited')}
                      slotProps={{ htmlInput: { min: 0, max: cpuCores, step: 0.1 } }}
                    />
                    <NumericTextField
                      label={t('inventory.createLxc.cpuUnits')}
                      value={cpuUnits}
                      onChange={setCpuUnits}
                      fallback={1024}
                      size="small"
                      type="number"
                    />
                  </Box>
                </Collapse>
              </Box>
            </Stack>
          )
        }

      case 4: // Memory
        {
          const memoryMarks = [128, 256, 512, 1024, 2048, 4096, 8192, 16384]
          const memoryToSlider = (mib: number) => {
            for (let i = memoryMarks.length - 1; i >= 0; i--) {
              if (mib >= memoryMarks[i]) return i + (mib - memoryMarks[i]) / (memoryMarks[Math.min(i + 1, memoryMarks.length - 1)] - memoryMarks[i])
            }
            return 0
          }
          const sliderToMemory = (val: number) => {
            const idx = Math.floor(val)
            const frac = val - idx
            if (idx >= memoryMarks.length - 1) return memoryMarks[memoryMarks.length - 1]
            const raw = memoryMarks[idx] + frac * (memoryMarks[idx + 1] - memoryMarks[idx])
            return Math.round(raw / 32) * 32 || 32
          }

          return (
            <Stack spacing={2}>
              {/* Memory label + presets */}
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
                <Typography variant="body2" sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                  {t('inventory.createLxc.memoryMib')}: {formatGib(memorySize)}
                </Typography>
                <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
                  {[256, 512, 1024, 2048, 4096, 8192].map(v => (
                    <Chip
                      key={v}
                      label={formatGib(v)}
                      size="small"
                      variant={memorySize === v ? 'filled' : 'outlined'}
                      color={memorySize === v ? 'primary' : 'default'}
                      onClick={() => setMemorySize(v)}
                      sx={{ fontWeight: memorySize === v ? 700 : 400, cursor: 'pointer', height: 24, fontSize: 11 }}
                    />
                  ))}
                </Box>
              </Box>

              {/* Slider */}
              <Box sx={{ px: 1 }}>
                <Slider
                  value={memoryToSlider(memorySize)}
                  min={0}
                  max={memoryMarks.length - 1}
                  step={0.01}
                  onChange={(_, val) => setMemorySize(sliderToMemory(val as number))}
                  marks={memoryMarks.map((m, i) => ({ value: i, label: formatGib(m) }))}
                  valueLabelDisplay="auto"
                  valueLabelFormat={() => formatGib(memorySize)}
                  sx={{ '& .MuiSlider-markLabel': { fontSize: '0.6rem' } }}
                />
              </Box>

              <NumericTextField
                label={t('inventory.createLxc.memoryMib')}
                value={memorySize}
                onChange={setMemorySize}
                fallback={128}
                min={16}
                size="small"
                type="number"
                slotProps={{ htmlInput: { min: 16, step: 32 } }}
                sx={{ maxWidth: 200 }}
              />

              <Divider />

              {/* Swap */}
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
                <Typography variant="body2" sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                  {t('inventory.createLxc.swapMib')}: {formatGib(swapSize)}
                </Typography>
                <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
                  {[0, 256, 512, 1024, 2048].map(v => (
                    <Chip
                      key={v}
                      label={v === 0 ? 'None' : formatGib(v)}
                      size="small"
                      variant={swapSize === v ? 'filled' : 'outlined'}
                      color={swapSize === v ? 'primary' : 'default'}
                      onClick={() => setSwapSize(v)}
                      sx={{ fontWeight: swapSize === v ? 700 : 400, cursor: 'pointer', height: 24, fontSize: 11 }}
                    />
                  ))}
                </Box>
              </Box>

              <NumericTextField
                label={t('inventory.createLxc.swapMib')}
                value={swapSize}
                onChange={setSwapSize}
                fallback={0}
                min={0}
                size="small"
                type="number"
                slotProps={{ htmlInput: { min: 0, step: 32 } }}
                sx={{ maxWidth: 200 }}
              />
            </Stack>
          )
        }

      case 5: // Network
        return (
          <Stack spacing={1.5}>
            {/* Main network card */}
            <Box sx={{ border: '1px solid', borderColor: 'primary.main', borderRadius: 2, overflow: 'hidden' }}>
              <Box sx={{ bgcolor: alpha(theme.palette.primary.main, 0.04), px: 2, py: 1.25, display: 'flex', alignItems: 'center', gap: 1.5 }}>
                <Chip label="net0" size="small" sx={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 11, fontWeight: 700, height: 24 }} />
                <Typography variant="body2" sx={{ fontSize: 12, fontWeight: 700 }}>{networkBridge}</Typography>
                <Typography variant="body2" sx={{ fontSize: 12, opacity: 0.6 }}>{networkName}</Typography>
                <Chip label={ipConfig.toUpperCase()} size="small" variant="outlined" sx={{ fontSize: 10, height: 20 }} />
                {firewall && <Chip label="FW" size="small" color="success" variant="outlined" sx={{ fontSize: 10, height: 20 }} />}
              </Box>

              <Box sx={{ px: 2, pb: 2, pt: 1.5 }}>
                {/* Essential fields */}
                <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5, mb: 1.5 }}>
                  <TextField
                    label={t('inventory.createLxc.networkName')}
                    value={networkName}
                    onChange={(e) => setNetworkName(e.target.value)}
                    size="small"
                  />
                  <BridgePicker
                    freeSolo
                    options={bridgeOptions}
                    value={networkBridge}
                    onChange={setNetworkBridge}
                    label={t('inventory.createLxc.bridge')}
                  />
                </Box>

                {/* IPv4 + IPv6 */}
                <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5, mb: 1.5 }}>
                  <FormControl fullWidth size="small">
                    <InputLabel>{t('inventory.createLxc.ipv4')}</InputLabel>
                    <Select value={ipConfig} onChange={(e) => setIpConfig(e.target.value)} label={t('inventory.createLxc.ipv4')}>
                      <MenuItem value="dhcp">{t('inventory.createLxc.dhcp')}</MenuItem>
                      <MenuItem value="static">{t('inventory.createLxc.static')}</MenuItem>
                      <MenuItem value="manual">{t('inventory.createLxc.manual')}</MenuItem>
                    </Select>
                  </FormControl>
                  <FormControl fullWidth size="small">
                    <InputLabel>{t('inventory.createLxc.ipv6')}</InputLabel>
                    <Select value={ip6Config} onChange={(e) => setIp6Config(e.target.value)} label={t('inventory.createLxc.ipv6')}>
                      <MenuItem value="auto">{t('inventory.createLxc.slaac')}</MenuItem>
                      <MenuItem value="dhcp">{t('inventory.createLxc.dhcp')}</MenuItem>
                      <MenuItem value="static">{t('inventory.createLxc.static')}</MenuItem>
                      <MenuItem value="manual">{t('inventory.createLxc.manual')}</MenuItem>
                    </Select>
                  </FormControl>
                </Box>

                {ipConfig === 'static' && (
                  <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5, mb: 1.5 }}>
                    <TextField label={t('inventory.createLxc.ipv4Cidr')} value={ip4} onChange={(e) => setIp4(e.target.value)} size="small" placeholder="192.168.1.100/24" />
                    <TextField label={t('inventory.createLxc.gatewayIpv4')} value={gw4} onChange={(e) => setGw4(e.target.value)} size="small" placeholder="192.168.1.1" />
                  </Box>
                )}

                {ip6Config === 'static' && (
                  <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5, mb: 1.5 }}>
                    <TextField label={t('inventory.createLxc.ipv6Cidr')} value={ip6} onChange={(e) => setIp6(e.target.value)} size="small" />
                    <TextField label={t('inventory.createLxc.gatewayIpv6')} value={gw6} onChange={(e) => setGw6(e.target.value)} size="small" />
                  </Box>
                )}

                {/* Advanced — collapsible */}
                <Typography
                  variant="caption"
                  sx={{ fontWeight: 700, display: 'block', opacity: 0.5, mb: 1, mt: 0.5, textTransform: 'uppercase', letterSpacing: 0.5, cursor: 'pointer' }}
                  onClick={() => setNetAdvancedExpanded(v => !v)}
                >
                  <i className={netAdvancedExpanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 14, verticalAlign: 'middle', marginRight: 4 }} />
                  {t('inventory.createVm.advancedOptions')}
                </Typography>
                <Collapse in={netAdvancedExpanded}>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 1.5 }}>
                    <NicFirewallControl variant="switch" newNic checked={firewall} onChange={setFirewall} label={<Typography variant="body2" sx={{ fontSize: 12 }}>{t('inventory.createLxc.firewall')}</Typography>} />
                  </Box>
                  <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 1.5 }}>
                    <TextField label={t('inventory.createLxc.vlanTag')} value={vlanTag} onChange={(e) => setVlanTag(e.target.value)} size="small" placeholder={t('inventory.createLxc.noVlan')} />
                    <TextField label={t('inventory.createLxc.mtu')} value={mtu} onChange={(e) => setMtu(e.target.value)} size="small" placeholder={t('inventory.createLxc.sameasBridge')} />
                    <TextField label={t('inventory.createLxc.rateLimitMbs')} value={rateLimit} onChange={(e) => setRateLimit(e.target.value)} size="small" placeholder={t('inventory.createLxc.unlimited')} />
                  </Box>
                </Collapse>
              </Box>
            </Box>
          </Stack>
        )

      case 6: // DNS
        return (
          <Stack spacing={1.5}>
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, p: 2 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
                <i className="ri-global-line" style={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13 }}>DNS</Typography>
              </Box>
              <Stack spacing={1.5}>
                <TextField
                  label={t('inventory.createLxc.dnsDomain')}
                  value={searchDomain}
                  onChange={(e) => setSearchDomain(e.target.value)}
                  size="small"
                  fullWidth
                  placeholder={t('inventory.createLxc.useHostSettings')}
                />
                <TextField
                  label={t('inventory.createLxc.dnsServers')}
                  value={dnsServer}
                  onChange={(e) => setDnsServer(e.target.value)}
                  size="small"
                  fullWidth
                  placeholder={t('inventory.createLxc.useHostSettings')}
                />
              </Stack>
            </Box>
          </Stack>
        )

      case 7: // Confirm
        {
          const confirmCard = (icon: string, title: string, items: React.ReactNode) => (
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 2, p: 1.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.75 }}>
                <i className={icon} style={{ fontSize: 16, opacity: 0.6 }} />
                <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 12, textTransform: 'uppercase', letterSpacing: 0.5, opacity: 0.6 }}>{title}</Typography>
              </Box>
              {items}
            </Box>
          )
          return (
            <Box>
              {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
              <Alert severity="info" sx={{ mb: 2 }}>
                {t('inventory.createLxc.reviewSettingsLxc')}
              </Alert>
              <Stack spacing={1.5}>
                {/* General */}
                {confirmCard('ri-instance-line', 'General', (
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
                    <Chip label={`Node: ${resolvedNode}`} size="small" variant="outlined" sx={{ fontSize: 11 }} />
                    <Chip label={`CT ${ctid}`} size="small" variant="outlined" sx={{ fontSize: 11 }} />
                    {hostname && <Chip label={hostname} size="small" color="primary" sx={{ fontSize: 11 }} />}
                    {unprivileged && <Chip label="Unprivileged" size="small" variant="outlined" color="info" sx={{ fontSize: 11 }} />}
                    {nesting && <Chip label="Nesting" size="small" variant="outlined" sx={{ fontSize: 11 }} />}
                  </Box>
                ))}

                {/* Template */}
                {confirmCard('ri-file-list-3-line', t('inventory.createLxc.tabs.template'), (
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
                    <Chip label={template ? `${templateStorage}:vztmpl/${template}` : `(${t('common.none')})`} size="small" variant="outlined" sx={{ fontSize: 11 }} />
                  </Box>
                ))}

                {/* Disk + CPU + Memory */}
                <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 1.5 }}>
                  {confirmCard('ri-hard-drive-3-line', 'rootfs', (
                    <Box sx={{ display: 'flex', gap: 0.75 }}>
                      <Chip label={`${rootSize} GiB`} size="small" color="primary" sx={{ fontSize: 11, fontWeight: 700 }} />
                      <Chip label={rootStorage} size="small" variant="outlined" sx={{ fontSize: 11 }} />
                    </Box>
                  ))}
                  {confirmCard('ri-cpu-line', 'CPU', (
                    <Box sx={{ display: 'flex', gap: 0.75 }}>
                      <Chip label={`${cpuCores} core${cpuCores > 1 ? 's' : ''}`} size="small" color="primary" sx={{ fontSize: 11, fontWeight: 700 }} />
                    </Box>
                  ))}
                  {confirmCard('ri-ram-line', t('inventory.createLxc.tabs.memory'), (
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
                      <Chip label={formatGib(memorySize)} size="small" color="primary" sx={{ fontSize: 11, fontWeight: 700 }} />
                      <Chip label={`Swap: ${formatGib(swapSize)}`} size="small" variant="outlined" sx={{ fontSize: 11 }} />
                    </Box>
                  ))}
                </Box>

                {/* Network */}
                {confirmCard('ri-global-line', t('inventory.createLxc.tabs.network'), (
                  <Box sx={{ display: 'flex', gap: 0.75, alignItems: 'center' }}>
                    <Chip label="net0" size="small" sx={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 10, fontWeight: 700, height: 22 }} />
                    <Typography variant="body2" sx={{ fontSize: 12 }}>{networkName} on {networkBridge} ({ipConfig})</Typography>
                    {firewall && <Chip label="FW" size="small" color="success" variant="outlined" sx={{ fontSize: 10, height: 20 }} />}
                  </Box>
                ))}
              </Stack>
            </Box>
          )
        }

      default:
        return null
    }
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <AppDialogTitle
        onClose={onClose}
        icon={<i className="ri-instance-line" style={{ fontSize: 20 }} />}
        sx={{
          bgcolor: theme.palette.mode === 'dark' ? 'rgba(0,150,200,0.15)' : 'primary.light',
          color:
            theme.palette.mode === 'dark' ? 'primary.light' : onPrimaryTextColor(theme.palette.primary.light),
          py: 1.5
        }}
      >
        {t('inventory.createLxc.title')}
      </AppDialogTitle>

      <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs
          value={activeTab}
          onChange={(_, v) => setActiveTab(v)}
          variant="scrollable"
          scrollButtons="auto"
        >
          {tabs.map((label, idx) => (
            <Tab
              key={label}
              label={label}
              sx={{
                minWidth: 80,
                fontWeight: activeTab === idx ? 700 : 400,
              }}
            />
          ))}
        </Tabs>
      </Box>

      <DialogContent sx={{ minHeight: 350, pt: 3 }}>
        {loadingData ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
            <CircularProgress />
          </Box>
        ) : (
          renderTabContent()
        )}
      </DialogContent>

      <DialogActions sx={{ px: 3, py: 2, borderTop: 1, borderColor: 'divider' }}>
        <Button onClick={onClose} disabled={creating}>{t('common.cancel')}</Button>
        <Box sx={{ flex: 1 }} />
        <Button
          onClick={() => setActiveTab(prev => Math.max(0, prev - 1))}
          disabled={activeTab === 0 || creating}
        >
          {t('common.back')}
        </Button>
        {activeTab < tabs.length - 1 ? (
          <Button onClick={() => setActiveTab(prev => prev + 1)} variant="contained">
            {t('common.next')}
          </Button>
        ) : (
          <Button
            onClick={handleCreate}
            variant="contained"
            color="primary"
            disabled={creating || !ctid || !resolvedNode || !!ctidError}
            startIcon={creating ? <CircularProgress size={16} /> : null}
          >
            {t('common.create')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}


export default CreateLxcDialog
