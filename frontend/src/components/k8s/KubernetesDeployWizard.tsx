'use client'

// KubernetesDeployWizard: the multi-step, multi-distro (Talos / k3s / RKE2 / kubeadm) provisioning wizard. Pure
// presentational JSX cloned from templates/DeployWizard's step architecture
// (STEP_LABELS, one renderXStep() per step, switch(activeStep), canProceed
// gate, MUI Dialog/Stepper, Back/Next/Deploy footer). ALL provisioning logic
// (shape, defaults, validation, request building, tfvars preview) lives in
// the tested @/lib/k8s/provision/* modules; this file only wires state to
// those functions and to the two network calls needed to submit + follow a
// run (POST /provision, then ProvisionProgress for polling).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControl,
  FormHelperText,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Step,
  StepLabel,
  Stepper,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material'

import { defaultWizardState, MIN_CORES, MIN_MEMORY, MIN_DISK } from '@/lib/k8s/provision/types'
import type { WizardState, WizardNodeAddr } from '@/lib/k8s/provision/types'
import { validateProvision } from '@/lib/k8s/provision/validate'
import { buildProvisionRequest } from '@/lib/k8s/provision/buildRequest'
import { defaultRanges, effectiveRanges, rangeErrors, rangesConfigurable } from '@/lib/k8s/provision/networks'
import ProvisionProgress from '@/components/k8s/ProvisionProgress'
import { SizeSlider, CORES_MARKS, MEMORY_MARKS, DISK_MARKS, formatCores, formatMemory, formatDisk } from '@/components/k8s/SizeSlider'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { BricksStep } from '@/components/k8s/provision/BricksStep'
import { StorageOptionContent } from '@/components/k8s/provision/StorageOptionContent'
import { HostOptionContent } from '@/components/k8s/provision/HostOptionContent'
import { PlacementAlerts, PlacementTable, type PlacementRow } from '@/components/k8s/provision/PlacementTable'
import { combineHostChoices, pickBridge, type BridgeChoice, type HostReading } from '@/lib/k8s/provision/hostChoices'
import { applyPlacement, autoPlace, diskShortfalls, placementWarnings } from '@/lib/k8s/provision/placement'
import { fillVmids, nextFreeVmid } from '@/lib/k8s/provision/vmids'
import { useK8sNodeQuota } from '@/components/k8s/license/useK8sNodeQuota'
import { nodeQuotaErrorText, precheckRefusal, quotaRefusalText } from '@/components/k8s/license/quotaText'

interface KubernetesDeployWizardProps {
  open: boolean
  onClose: () => void
  onCreated?: (clusterId: string) => void
  /** A deployed cluster finished integrating: its health is stored. */
  onIntegrated?: (clusterId: string) => void
}

const STEP_TARGET = 0
const STEP_DISTRO = 1
const STEP_TOPOLOGY = 2
const STEP_NETWORK = 3
const STEP_BRICKS = 4
const STEP_REVIEW = 5
const STEP_PROGRESS = 6

const STEP_LABELS = [
  'kubernetes.provision.steps.target',
  'kubernetes.provision.steps.distro',
  'kubernetes.provision.steps.topology',
  'kubernetes.provision.steps.network',
  'kubernetes.provision.steps.bricks',
  'kubernetes.provision.steps.review',
  'kubernetes.provision.steps.progress',
] as const

/** The validation issues the Bricks step answers for. */
const BRICK_ISSUES = new Set(['csiStorageRequired', 'metallbRangeRequired', 'metallbRangeInvalid', 'metallbRangeConflict'])

interface Connection {
  id: string
  name: string
  type: string
}

interface NodeInfo {
  node: string
  status: string
  cpu: number
  maxcpu: number
  mem: number
  maxmem: number
}

interface StorageInfo {
  storage: string
  content?: string
  type: string
  enabled?: number
  shared?: number
  total?: number
  used?: number
  avail?: number
}



/** One IP + VMID row for a control-plane or worker node, labelled with its
 *  derived name (clusterName-role-index, matching buildRequest.ts). Declared
 *  at module scope for the same stable-identity reason as SizeSlider. */
function NodeAddrRow({
  label,
  ip,
  vmid,
  onIpChange,
  onVmidChange,
}: {
  label: string
  ip: string
  vmid: number
  onIpChange: (ip: string) => void
  onVmidChange: (vmid: number) => void
}) {
  const t = useTranslations()
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '160px 1fr 130px', gap: 2, alignItems: 'center' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        <img src="/images/kubernetes-logo.svg" alt="" width={16} height={16} style={{ flexShrink: 0 }} />
        <Typography variant="body2" sx={{ opacity: 0.7 }}>
          {label}
        </Typography>
      </Box>
      <TextField
        size="small"
        label={t('kubernetes.provision.network.ip')}
        value={ip}
        onChange={e => onIpChange(e.target.value.trim())}
        placeholder="10.0.1.10"
      />
      <TextField
        size="small"
        type="number"
        label={t('kubernetes.provision.network.vmid')}
        value={vmid || ''}
        onChange={e => onVmidChange(Number.parseInt(e.target.value, 10) || 0)}
        slotProps={{ htmlInput: { min: 100 } }}
      />
    </Box>
  )
}

/** Storage name + capacity bar rendered inside a datastore <MenuItem>, shared
 *  by the image- and VM-datastore selects. Declared at module scope for the
 *  same stable-identity reason as SizeSlider/NodeAddrRow. */
/** Selectable distribution card (Talos / k3s). Declared at module scope for
 *  the same stable-identity reason as SizeSlider. The name renders in the
 *  default font: user-facing distro names are never monospace. */
function DistroCard({
  selected,
  logo,
  name,
  description,
  chip,
  onSelect,
}: {
  selected: boolean
  logo: string
  name: string
  description: string
  chip: string
  onSelect: () => void
}) {
  return (
    <Box
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect()
        }
      }}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        p: 2,
        border: '2px solid',
        borderColor: selected ? 'primary.main' : 'divider',
        borderRadius: 2,
        cursor: 'pointer',
        bgcolor: selected ? 'action.selected' : 'transparent',
        '&:hover': { borderColor: selected ? 'primary.main' : 'text.disabled' },
      }}
    >
      <img src={logo} alt="" width={28} height={28} style={{ flexShrink: 0 }} />
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="subtitle1">{name}</Typography>
        <Typography variant="body2" sx={{ opacity: 0.6 }}>
          {description}
        </Typography>
      </Box>
      <Chip label={chip} size="small" sx={{ ml: 'auto', flexShrink: 0 }} />
    </Box>
  )
}

export default function KubernetesDeployWizard({ open, onClose, onCreated, onIntegrated }: KubernetesDeployWizardProps) {
  const t = useTranslations()

  const [state, setState] = useState<WizardState>(defaultWizardState())
  const [activeStep, setActiveStep] = useState(STEP_TARGET)

  const [connections, setConnections] = useState<Connection[]>([])
  const [nodes, setNodes] = useState<NodeInfo[]>([])
  const [imageDatastores, setImageDatastores] = useState<StorageInfo[]>([])
  const [vmDatastores, setVmDatastores] = useState<StorageInfo[]>([])
  const [snippetDatastores, setSnippetDatastores] = useState<StorageInfo[]>([])
  const [bridges, setBridges] = useState<BridgeChoice[]>([])
  // Each chosen host's storages, for the free space of the VM datastore.
  const [hostStorages, setHostStorages] = useState<Record<string, StorageInfo[]>>({})

  const [deploying, setDeploying] = useState(false)
  const [deployError, setDeployError] = useState<string | null>(null)
  const [runId, setRunId] = useState<string | null>(null)

  // Best-effort next-free VMID counter for this connection. Consumed (and
  // incremented) each time the topology step grows the CP/worker arrays, so
  // newly added nodes start with a sensible VMID instead of 0. Nice-to-have
  // only: if the fetch fails we just fall back to 0 (user types it in).
  const nextVmidRef = useRef<number | null>(null)
  // The VMIDs the guests of the connection hold: never proposed.
  const heldVmidsRef = useRef<Set<number>>(new Set())

  const setField = useCallback(<K extends keyof WizardState>(key: K, value: WizardState[K]) => {
    setState(s => ({ ...s, [key]: value }))
  }, [])

  // Reset the whole wizard every time it is (re)opened.
  useEffect(() => {
    if (!open) return
    setState(defaultWizardState())
    setActiveStep(STEP_TARGET)
    setDeploying(false)
    setDeployError(null)
    setRunId(null)
    nextVmidRef.current = null
    heldVmidsRef.current = new Set()
  }, [open])

  // Target step: connections.
  useEffect(() => {
    if (!open) return
    fetch('/api/v1/connections?type=pve')
      .then(r => r.json())
      .then(res => {
        const conns: Connection[] = res.data || []
        setConnections(conns)
        if (conns.length === 1) setField('connectionId', conns[0].id)
      })
      .catch(() => {})
  }, [open, setField])

  // Target step: nodes for the selected connection, plus a best-effort
  // next-VMID prefetch (consumed later by the topology step).
  useEffect(() => {
    const connectionId = state.connectionId
    if (!connectionId) {
      setNodes([])
      return
    }
    fetch(`/api/v1/connections/${encodeURIComponent(connectionId)}/nodes`)
      .then(r => r.json())
      .then(res => {
        const list = ((res.data || []) as NodeInfo[]).filter(n => n.status === 'online')
        setNodes(list)
        // Every online host by default: the control plane is spread over them.
        setState(s => (s.connectionId === connectionId && s.hosts.length === 0 ? { ...s, hosts: list.map(n => n.node) } : s))
      })
      .catch(() => setNodes([]))

    // The next free VMID, and the VMIDs held after it (one cluster resource
    // list): Proxmox gives the lowest free one, the following may be taken.
    const base = `/api/v1/connections/${encodeURIComponent(connectionId)}`
    Promise.all([
      fetch(`${base}/cluster/nextid`).then(r => r.json()),
      fetch(`${base}/resources`).then(r => r.json()).catch(() => null),
    ])
      .then(([res, guests]) => {
        const n = Number(res.data)
        if (!Number.isFinite(n) || n <= 0) {
          nextVmidRef.current = null
          return
        }
        const held = (Array.isArray(guests?.data) ? guests.data : [])
          .map((g: { vmid?: unknown }) => Number(g.vmid))
          .filter((v: number) => Number.isInteger(v))
        heldVmidsRef.current = new Set(held)
        // The nodes that exist already (the first control-plane node) get
        // theirs now; the ones added later take the following.
        setState(s => {
          const filled = fillVmids(s, n, held)
          nextVmidRef.current = filled.next
          return { ...s, controlPlane: filled.controlPlane, workers: filled.workers }
        })
      })
      .catch(() => {
        nextVmidRef.current = null
      })
  }, [state.connectionId])

  // Target step: the datastores and bridges every chosen host offers (one
  // storage list and one network list read per host, when the choice changes).
  const hostsKey = state.hosts.join(',')
  useEffect(() => {
    const { connectionId } = state
    const hosts = hostsKey ? hostsKey.split(',') : []
    if (!connectionId || hosts.length === 0) {
      setImageDatastores([])
      setVmDatastores([])
      setSnippetDatastores([])
      setBridges([])
      return
    }
    let stale = false
    const base = `/api/v1/connections/${encodeURIComponent(connectionId)}`
    Promise.all(hosts.map(async (host): Promise<HostReading> => {
      const [storages, choices] = await Promise.all([
        fetch(`${base}/nodes/${encodeURIComponent(host)}/storages`).then(r => r.json()).then(res => (res.data || []) as StorageInfo[]),
        fetch(`${base}/network-choices?node=${encodeURIComponent(host)}`).then(r => r.json()).then(res => (Array.isArray(res?.data) ? res.data : [])),
      ])
      return { storages, choices }
    }))
      .then(readings => {
        if (stale) return
        const c = combineHostChoices(readings)
        setHostStorages(Object.fromEntries(hosts.map((h, i) => [h, readings[i].storages as StorageInfo[]])))
        setImageDatastores(c.imageDatastores)
        setVmDatastores(c.vmDatastores)
        setSnippetDatastores(c.snippetDatastores)
        setBridges(c.bridges)
        // A choice no longer offered by every host is dropped; a single offer is taken.
        const keep = (current: string, list: { name: string }[]) =>
          list.some(x => x.name === current) ? current : (list.length === 1 ? list[0].name : '')
        setState(s => {
          const image = keep(s.imageDatastore, c.imageDatastores.map(x => ({ name: x.storage })))
          return {
            ...s,
            imageDatastore: image,
            imageDatastoreShared: c.imageDatastores.find(x => x.storage === image)?.shared === 1,
            vmDatastore: keep(s.vmDatastore, c.vmDatastores.map(x => ({ name: x.storage }))),
            snippetDatastore: keep(s.snippetDatastore, c.snippetDatastores.map(x => ({ name: x.storage }))),
            bridge: pickBridge(s.bridge, c.bridges),
          }
        })
      })
      .catch(() => {
        if (stale) return
        setImageDatastores([])
        setVmDatastores([])
        setSnippetDatastores([])
        setBridges([])
      })
    return () => {
      stale = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.connectionId, hostsKey])

  // The automatic placement, recomputed as hosts, node counts or sizes change;
  // once the operator picks a host by hand, only the nodes without one take it.
  const hostCaps = useMemo(() => nodes.filter(n => state.hosts.includes(n.node)), [nodes, state.hosts])
  const autoPlacement = useMemo(
    () => autoPlace(hostCaps, state.controlPlane.length, state.workers.length, state.cpMemory, state.workerMemory),
    [hostCaps, state.controlPlane.length, state.workers.length, state.cpMemory, state.workerMemory],
  )
  const placed = useMemo(() => applyPlacement(state, autoPlacement, state.placementEdited), [state, autoPlacement])

  const handleConnectionChange = (id: string) => {
    setState(s => ({ ...s, connectionId: id, hosts: [], placementEdited: false, imageDatastore: '', imageDatastoreShared: false, vmDatastore: '', snippetDatastore: '', bridge: '', vlan: 0 }))
  }
  // A new host choice redoes the automatic placement.
  const handleHostsChange = (hosts: string[]) => {
    setState(s => ({ ...s, hosts, placementEdited: false }))
  }
  const handleImageDatastoreChange = (storage: string) => {
    setState(s => ({ ...s, imageDatastore: storage, imageDatastoreShared: imageDatastores.find(x => x.storage === storage)?.shared === 1 }))
  }
  const handlePlacementChange = (role: 'cp' | 'worker', index: number, host: string) => {
    setState(s => {
      // The hosts shown so far become the operator's, then this one changes.
      const base = applyPlacement(s, autoPlacement, s.placementEdited)
      const move = (list: WizardNodeAddr[]) => list.map((n, i) => (i === index ? { ...n, pveNode: host } : n))
      return role === 'cp'
        ? { ...base, placementEdited: true, controlPlane: move(base.controlPlane) }
        : { ...base, placementEdited: true, workers: move(base.workers) }
    })
  }
  const handleBridgeChange = (iface: string) => {
    const chosen = bridges.find(b => b.iface === iface)
    setState(s => ({ ...s, bridge: iface, vlan: chosen?.type === 'vnet' ? 0 : s.vlan }))
  }

  const takeNextVmid = (): number => {
    if (nextVmidRef.current == null) return 0
    const v = nextFreeVmid(nextVmidRef.current, heldVmidsRef.current)
    nextVmidRef.current = v + 1
    return v
  }

  const handleCpCountChange = (count: number) => {
    setState(s => {
      const list = s.controlPlane
      if (count === list.length) return s
      if (count < list.length) return { ...s, controlPlane: list.slice(0, count) }
      const additions: WizardNodeAddr[] = Array.from({ length: count - list.length }, () => ({ ip: '', vmid: takeNextVmid() }))
      return { ...s, controlPlane: [...list, ...additions] }
    })
  }
  const handleWorkerCountChange = (count: number) => {
    setState(s => {
      const list = s.workers
      if (count === list.length) return s
      if (count < list.length) return { ...s, workers: list.slice(0, count) }
      const additions: WizardNodeAddr[] = Array.from({ length: count - list.length }, () => ({ ip: '', vmid: takeNextVmid() }))
      return { ...s, workers: [...list, ...additions] }
    })
  }
  const updateCpNode = (index: number, patch: Partial<WizardNodeAddr>) => {
    setState(s => ({ ...s, controlPlane: s.controlPlane.map((n, i) => (i === index ? { ...n, ...patch } : n)) }))
  }
  const updateWorkerNode = (index: number, patch: Partial<WizardNodeAddr>) => {
    setState(s => ({ ...s, workers: s.workers.map((n, i) => (i === index ? { ...n, ...patch } : n)) }))
  }

  const handleNext = useCallback(() => setActiveStep(s => Math.min(s + 1, STEP_REVIEW)), [])
  const handleBack = useCallback(() => setActiveStep(s => Math.max(s - 1, STEP_TARGET)), [])

  // The text of a refused deployment: the route answers with a code; a
  // validation refusal also carries the orchestrator's sentence.
  const deployErrorText = useCallback((body: { error?: unknown; message?: unknown; vmids?: unknown } | null): string => {
    // The K8S add-on: its node quota, or a node count the orchestrator cannot read.
    const quotaText = nodeQuotaErrorText(t, body)
    if (quotaText) return quotaText
    const code = typeof body?.error === 'string' ? body.error : ''
    if (code === 'invalid_request' && typeof body?.message === 'string') {
      return t('kubernetes.provision.error.invalid_request', { message: body.message })
    }
    if (code === 'vmid_taken' && Array.isArray(body?.vmids)) {
      return t('kubernetes.provision.error.vmid_taken', { vmids: body.vmids.join(', ') })
    }
    const key = `kubernetes.provision.error.${code}`
    return code && t.has(key) ? t(key) : t('kubernetes.provision.error.generic')
  }, [t])

  const handleDeploy = useCallback(async () => {
    setDeploying(true)
    setDeployError(null)
    try {
      const req = buildProvisionRequest(placed)
      const idem = crypto.randomUUID()
      const res = await fetch('/api/v1/k8s/clusters/provision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': idem },
        body: JSON.stringify(req),
      })
      const body = await res.json().catch(() => ({}))
      if (res.status === 202 && body?.runId) {
        setRunId(body.runId)
        setActiveStep(STEP_PROGRESS)
      } else {
        setDeployError(deployErrorText(body))
      }
    } catch {
      // Network failure or an unreadable answer: nothing more precise to say.
      setDeployError(t('kubernetes.provision.error.generic'))
    } finally {
      setDeploying(false)
    }
  }, [placed, t, deployErrorText])

  const validationErrors = useMemo(() => validateProvision(placed), [placed])

  // The K8S add-on quota, known before the call: a deployment that would take
  // the installation above its nodes licensed is refused here already (the
  // orchestrator decides at the call, under its lock).
  const { figures: nodeQuota, full: nodeQuotaFull } = useK8sNodeQuota(open)
  const quotaRefusal = useMemo(
    () => precheckRefusal(nodeQuota, state.controlPlane.length + state.workers.length, nodeQuotaFull),
    [nodeQuota, nodeQuotaFull, state.controlPlane.length, state.workers.length],
  )

  // Pod and service ranges against the node network, checked as addresses are typed.
  const networkRangeErrors = useMemo(
    () => rangeErrors({
      distro: state.distro,
      podCIDR: state.podCIDR,
      serviceCIDR: state.serviceCIDR,
      subnetPrefix: state.subnetPrefix,
      nodeIps: [...state.controlPlane, ...state.workers].map(n => n.ip).filter(Boolean),
    }),
    [state.distro, state.podCIDR, state.serviceCIDR, state.subnetPrefix, state.controlPlane, state.workers],
  )
  const rangeErrorText = (field: 'pod' | 'service'): string | null => {
    const e = networkRangeErrors.find(x => x.field === field)
    if (!e) return null
    if (e.code === 'cidrInvalid') return t('kubernetes.provision.error.cidrInvalid', { cidr: e.cidr })
    if (e.code === 'cidrOverlapNodes') return t('kubernetes.provision.error.cidrOverlapNodes', { cidr: e.cidr, nodes: e.nodes })
    return t('kubernetes.provision.error.cidrOverlapEach')
  }

  // kubeadm always serves its API on the VIP; the others need one once there are several servers.
  const needsVip = state.distro === 'kubeadm' || state.controlPlane.length >= 2
  const canProceed = useMemo(() => {
    switch (activeStep) {
      case STEP_TARGET:
        return (
          !!state.clusterName.trim() &&
          !!state.connectionId &&
          state.hosts.length > 0 &&
          !!state.imageDatastore &&
          !!state.vmDatastore &&
          !!state.bridge
        )
      case STEP_DISTRO:
        // Mirrors validateProvision's per-distro required fields (FT2).
        if (state.distro === 'talos') {
          return !!state.talosVersion && !!state.kubernetesVersion && !!state.schematicId
        }
        if (state.distro === 'k3s') {
          return !!state.k3sVersion && !!state.snippetDatastore && !!state.osImageUrl && !!state.osImageChecksum
        }
        if (state.distro === 'rke2') {
          return !!state.rke2Version && !!state.snippetDatastore && !!state.osImageUrl && !!state.osImageChecksum
        }
        if (state.distro === 'kubeadm') {
          return (
            !!state.kubeadmVersion &&
            (state.cni === 'calico' || state.cni === 'cilium') &&
            !!state.snippetDatastore &&
            !!state.osImageUrl &&
            !!state.osImageChecksum
          )
        }
        return false
      case STEP_TOPOLOGY: {
        const cpCount = state.controlPlane.length
        const allPlaced = [...placed.controlPlane, ...placed.workers].every(n => !!n.pveNode && state.hosts.includes(n.pveNode))
        return allPlaced && (cpCount === 1 || (cpCount >= 3 && cpCount % 2 === 1))
      }
      case STEP_NETWORK: {
        if (needsVip && !state.controlPlaneVip) return false
        if (!state.gateway || state.dns.length === 0) return false
        if (networkRangeErrors.length > 0) return false
        const allNodes = [...state.controlPlane, ...state.workers]
        if (allNodes.length === 0) return false
        const seenIps = new Set<string>()
        for (const n of allNodes) {
          if (!n.ip || !n.vmid) return false
          if (seenIps.has(n.ip)) return false
          seenIps.add(n.ip)
        }
        return true
      }
      case STEP_BRICKS:
        return !validationErrors.some(i => BRICK_ISSUES.has(i.key))
      case STEP_REVIEW:
        return validationErrors.length === 0
      default:
        return false
    }
  }, [activeStep, state, placed, validationErrors, networkRangeErrors, needsVip])

  // ---- Step renderers ------------------------------------------------

  const renderTargetStep = () => {
    const selectedBridgeIsVnet = bridges.find(b => b.iface === state.bridge)?.type === 'vnet'
    const selectedBridgeIsolated = bridges.find(b => b.iface === state.bridge)?.isolated === true
    return (
      <Stack spacing={2}>
        <TextField
          size="small"
          fullWidth
          required
          label={t('kubernetes.provision.target.clusterName')}
          value={state.clusterName}
          onChange={e => setField('clusterName', e.target.value)}
          placeholder="talos-prod"
          helperText={t('kubernetes.provision.target.clusterNameHelp')}
        />

        <FormControl size="small" fullWidth required>
          <InputLabel>{t('kubernetes.provision.target.connection')}</InputLabel>
          <Select
            value={state.connectionId}
            label={t('kubernetes.provision.target.connection')}
            onChange={e => handleConnectionChange(e.target.value)}
          >
            {connections.map(c => (
              <MenuItem key={c.id} value={c.id}>
                {c.name}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        <FormControl size="small" fullWidth required disabled={!state.connectionId}>
          <InputLabel>{t('kubernetes.provision.target.hosts')}</InputLabel>
          <Select
            multiple
            value={state.hosts}
            label={t('kubernetes.provision.target.hosts')}
            onChange={e => handleHostsChange(typeof e.target.value === 'string' ? e.target.value.split(',') : e.target.value)}
            renderValue={selected => [...(selected as string[])].sort((a, b) => a.localeCompare(b)).join(', ')}
          >
            {nodes.map(n => (
              <MenuItem key={n.node} value={n.node}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                  <Checkbox size="small" checked={state.hosts.includes(n.node)} sx={{ p: 0.25 }} />
                  <HostOptionContent host={n} />
                </Box>
              </MenuItem>
            ))}
          </Select>
          <FormHelperText>{t('kubernetes.provision.target.hostsHelp')}</FormHelperText>
        </FormControl>

        <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
          <FormControl size="small" fullWidth required disabled={state.hosts.length === 0}>
            <InputLabel>{t('kubernetes.provision.target.imageDatastore')}</InputLabel>
            <Select
              value={state.imageDatastore}
              label={t('kubernetes.provision.target.imageDatastore')}
              onChange={e => handleImageDatastoreChange(e.target.value)}
            >
              {imageDatastores.map(s => (
                <MenuItem key={s.storage} value={s.storage}>
                  <StorageOptionContent s={s} />
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" fullWidth required disabled={state.hosts.length === 0}>
            <InputLabel>{t('kubernetes.provision.target.vmDatastore')}</InputLabel>
            <Select
              value={state.vmDatastore}
              label={t('kubernetes.provision.target.vmDatastore')}
              onChange={e => setField('vmDatastore', e.target.value)}
            >
              {vmDatastores.map(s => (
                <MenuItem key={s.storage} value={s.storage}>
                  <StorageOptionContent s={s} />
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        </Box>

        {state.hosts.length > 0 && imageDatastores.length === 0 && (
          <Alert severity="warning" variant="outlined">
            {t('kubernetes.provision.target.noImageDatastore')}
          </Alert>
        )}
        {state.hosts.length > 0 && vmDatastores.length === 0 && (
          <Alert severity="warning" variant="outlined">
            {t('kubernetes.provision.target.noVmDatastore')}
          </Alert>
        )}

        <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 140px', gap: 2 }}>
          <FormControl size="small" fullWidth required disabled={state.hosts.length === 0}>
            <InputLabel>{t('kubernetes.provision.target.bridge')}</InputLabel>
            <Select value={state.bridge} label={t('kubernetes.provision.target.bridge')} onChange={e => handleBridgeChange(e.target.value)}>
              {bridges.map(b => (
                <MenuItem key={b.iface} value={b.iface}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, width: '100%', minWidth: 0 }}>
                    {b.type === 'vnet' && (
                      <Box component="i" className="ri-shield-keyhole-line" sx={{ fontSize: 14, color: 'primary.main' }} />
                    )}
                    <Typography variant="body2" sx={{ flexShrink: 0 }}>{b.displayName || b.iface}</Typography>
                    {b.comments && (
                      <Typography variant="caption" color="text.secondary" noWrap title={b.comments} sx={{ minWidth: 0 }}>{b.comments}</Typography>
                    )}
                    <Typography variant="caption" color={b.isolated ? 'warning.main' : 'text.secondary'} sx={{ ml: 'auto', flexShrink: 0 }}>
                      {b.isolated ? t('kubernetes.provision.target.bridgeIsolated') : b.network}
                    </Typography>
                  </Box>
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <TextField
            size="small"
            type="number"
            label={t('kubernetes.provision.target.vlan')}
            value={state.vlan || ''}
            onChange={e => setField('vlan', Number.parseInt(e.target.value, 10) || 0)}
            disabled={selectedBridgeIsVnet}
            placeholder={t('kubernetes.provision.target.vlanPlaceholder')}
            slotProps={{ htmlInput: { min: 1, max: 4094 } }}
          />
        </Box>

        {selectedBridgeIsolated && (
          <Alert severity="warning" variant="outlined">
            {t('kubernetes.provision.target.isolatedBridge', { bridge: state.bridge })}
          </Alert>
        )}

        {state.hosts.length > 0 && bridges.length === 0 && (
          <Alert severity="warning" variant="outlined">
            {t('kubernetes.provision.target.noBridges')}
          </Alert>
        )}
      </Stack>
    )
  }

  const renderDistroStep = () => (
    <Stack spacing={2}>
      <Typography variant="body2" sx={{ opacity: 0.7 }}>
        {t('kubernetes.provision.distro.select')}
      </Typography>

      <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
        <DistroCard
          selected={state.distro === 'talos'}
          logo="/images/talos-logo.webp"
          name={t('kubernetes.provision.distro.talos')}
          description={t('kubernetes.provision.distro.talosDesc')}
          chip={t('kubernetes.provision.distro.cni')}
          onSelect={() => setField('distro', 'talos')}
        />
        <DistroCard
          selected={state.distro === 'k3s'}
          logo="/images/k3s-logo.png"
          name={t('kubernetes.provision.distro.k3s')}
          description={t('kubernetes.provision.distro.k3sDesc')}
          chip={t('kubernetes.provision.distro.cni')}
          onSelect={() => setField('distro', 'k3s')}
        />
        <DistroCard
          selected={state.distro === 'rke2'}
          logo="/images/rke2-logo.svg"
          name={t('kubernetes.provision.distro.rke2')}
          description={t('kubernetes.provision.distro.rke2Desc')}
          chip={t('kubernetes.provision.distro.rke2Cni')}
          onSelect={() => setField('distro', 'rke2')}
        />
        <DistroCard
          selected={state.distro === 'kubeadm'}
          logo="/images/kubernetes-logo.svg"
          name={t('kubernetes.provision.distro.kubeadm')}
          description={t('kubernetes.provision.distro.kubeadmDesc')}
          chip={t('kubernetes.provision.distro.kubeadmChip')}
          onSelect={() => {
            setField('distro', 'kubeadm')
            if (state.controlPlane.length === 1) handleCpCountChange(3)
          }}
        />
      </Box>

      {state.distro === 'talos' && (
        <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
          <Box>
            <Typography variant="caption" sx={{ opacity: 0.6 }}>
              {t('kubernetes.provision.distro.talosVersion')}
            </Typography>
            <Typography variant="body2">{state.talosVersion}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" sx={{ opacity: 0.6 }}>
              {t('kubernetes.provision.distro.kubernetesVersion')}
            </Typography>
            <Typography variant="body2">{state.kubernetesVersion}</Typography>
          </Box>
        </Box>
      )}

      {state.distro === 'k3s' && (
        <Stack spacing={2}>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
            <TextField
              size="small"
              required
              label={t('kubernetes.provision.distro.k3sVersion')}
              value={state.k3sVersion}
              onChange={e => setField('k3sVersion', e.target.value.trim())}
            />
            <FormControl size="small" fullWidth required>
              <InputLabel>{t('kubernetes.provision.distro.snippetDatastore')}</InputLabel>
              <Select
                value={state.snippetDatastore}
                label={t('kubernetes.provision.distro.snippetDatastore')}
                onChange={e => setField('snippetDatastore', e.target.value)}
              >
                {snippetDatastores.map(s => (
                  <MenuItem key={s.storage} value={s.storage}>
                    <StorageOptionContent s={s} />
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
          <Typography variant="caption" sx={{ opacity: 0.6 }}>
            {t('kubernetes.provision.distro.snippetDatastoreHelp')}
          </Typography>
          {snippetDatastores.length === 0 && (
            <Alert severity="warning" variant="outlined">
              {t('kubernetes.provision.distro.noSnippetDatastore')}
            </Alert>
          )}
          <TextField
            size="small"
            fullWidth
            required
            label={t('kubernetes.provision.distro.osImageUrl')}
            value={state.osImageUrl}
            onChange={e => setField('osImageUrl', e.target.value.trim())}
          />
          <TextField
            size="small"
            fullWidth
            required
            label={t('kubernetes.provision.distro.osImageChecksum')}
            value={state.osImageChecksum}
            onChange={e => setField('osImageChecksum', e.target.value.trim())}
          />
          <Alert severity="info" variant="outlined">
            {t('kubernetes.provision.distro.k3sHaNote')}
          </Alert>
        </Stack>
      )}

      {state.distro === 'rke2' && (
        <Stack spacing={2}>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
            <TextField
              size="small"
              required
              label={t('kubernetes.provision.distro.rke2Version')}
              value={state.rke2Version}
              onChange={e => setField('rke2Version', e.target.value.trim())}
            />
            <FormControl size="small" fullWidth required>
              <InputLabel>{t('kubernetes.provision.distro.snippetDatastore')}</InputLabel>
              <Select
                value={state.snippetDatastore}
                label={t('kubernetes.provision.distro.snippetDatastore')}
                onChange={e => setField('snippetDatastore', e.target.value)}
              >
                {snippetDatastores.map(s => (
                  <MenuItem key={s.storage} value={s.storage}>
                    <StorageOptionContent s={s} />
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
          <Typography variant="caption" sx={{ opacity: 0.6 }}>
            {t('kubernetes.provision.distro.snippetDatastoreHelp')}
          </Typography>
          {snippetDatastores.length === 0 && (
            <Alert severity="warning" variant="outlined">
              {t('kubernetes.provision.distro.noSnippetDatastore')}
            </Alert>
          )}
          <TextField
            size="small"
            fullWidth
            required
            label={t('kubernetes.provision.distro.osImageUrl')}
            value={state.osImageUrl}
            onChange={e => setField('osImageUrl', e.target.value.trim())}
          />
          <TextField
            size="small"
            fullWidth
            required
            label={t('kubernetes.provision.distro.osImageChecksum')}
            value={state.osImageChecksum}
            onChange={e => setField('osImageChecksum', e.target.value.trim())}
          />
          <Alert severity="info" variant="outlined">
            {t('kubernetes.provision.distro.rke2HaNote')}
          </Alert>
        </Stack>
      )}

      {state.distro === 'kubeadm' && (
        <Stack spacing={2}>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
            <TextField
              size="small"
              required
              label={t('kubernetes.provision.distro.kubeadmVersion')}
              value={state.kubeadmVersion}
              onChange={e => setField('kubeadmVersion', e.target.value.trim())}
            />
            <FormControl size="small" fullWidth required>
              <InputLabel>{t('kubernetes.provision.distro.snippetDatastore')}</InputLabel>
              <Select
                value={state.snippetDatastore}
                label={t('kubernetes.provision.distro.snippetDatastore')}
                onChange={e => setField('snippetDatastore', e.target.value)}
              >
                {snippetDatastores.map(s => (
                  <MenuItem key={s.storage} value={s.storage}>
                    <StorageOptionContent s={s} />
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
          <Typography variant="caption" sx={{ opacity: 0.6 }}>
            {t('kubernetes.provision.distro.snippetDatastoreHelp')}
          </Typography>
          {snippetDatastores.length === 0 && (
            <Alert severity="warning" variant="outlined">
              {t('kubernetes.provision.distro.noSnippetDatastore')}
            </Alert>
          )}
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2, alignItems: 'center' }}>
            <Box>
              <Typography variant="caption" sx={{ opacity: 0.7, fontWeight: 600, display: 'block', mb: 1 }}>
                {t('kubernetes.provision.distro.cniSelect')}
              </Typography>
              <ToggleButtonGroup
                value={state.cni}
                exclusive
                size="small"
                onChange={(_, v) => {
                  if (v) setField('cni', v)
                }}
              >
                <ToggleButton value="calico">Calico</ToggleButton>
                <ToggleButton value="cilium">Cilium</ToggleButton>
              </ToggleButtonGroup>
            </Box>
          </Box>
          <TextField
            size="small"
            fullWidth
            required
            label={t('kubernetes.provision.distro.osImageUrl')}
            value={state.osImageUrl}
            onChange={e => setField('osImageUrl', e.target.value.trim())}
          />
          <TextField
            size="small"
            fullWidth
            required
            label={t('kubernetes.provision.distro.osImageChecksum')}
            value={state.osImageChecksum}
            onChange={e => setField('osImageChecksum', e.target.value.trim())}
          />
          <Alert severity="info" variant="outlined">
            {t('kubernetes.provision.distro.kubeadmHaNote')}
          </Alert>
        </Stack>
      )}
    </Stack>
  )

  const placementRows: PlacementRow[] = [
    ...placed.controlPlane.map((n, i) => ({ name: `${state.clusterName || 'cluster'}-cp-${i + 1}`, role: 'cp' as const, index: i, host: n.pveNode ?? '' })),
    ...placed.workers.map((n, i) => ({ name: `${state.clusterName || 'cluster'}-worker-${i + 1}`, role: 'worker' as const, index: i, host: n.pveNode ?? '' })),
  ]
  const warnings = placementWarnings(
    hostCaps,
    { controlPlane: placed.controlPlane.map(n => n.pveNode ?? ''), workers: placed.workers.map(n => n.pveNode ?? '') },
    state.cpMemory,
    state.workers.map(() => state.workerMemory),
  )

  const shortfalls = diskShortfalls(
    hostStorages,
    state.vmDatastore,
    { controlPlane: placed.controlPlane.map(n => n.pveNode ?? ''), workers: placed.workers.map(n => n.pveNode ?? '') },
    state.cpDisk,
    state.workers.map(() => state.workerDisk),
  )

  const renderTopologyStep = () => (
    <Stack spacing={3}>
      <Box>
        <Typography variant="caption" sx={{ opacity: 0.7, fontWeight: 600, display: 'block', mb: 1 }}>
          {t('kubernetes.provision.topology.cpCount')}
        </Typography>
        <ToggleButtonGroup
          value={state.controlPlane.length}
          exclusive
          size="small"
          onChange={(_, v) => {
            if (v) handleCpCountChange(v)
          }}
        >
          <ToggleButton value={1}>1</ToggleButton>
          <ToggleButton value={3}>3</ToggleButton>
          <ToggleButton value={5}>5</ToggleButton>
        </ToggleButtonGroup>
      </Box>

      <Divider />

      <Typography variant="overline" sx={{ opacity: 0.6 }}>
        {t('kubernetes.provision.topology.cpSizing')}
      </Typography>
      <SizeSlider
        label={t('kubernetes.provision.topology.cores')}
        value={state.cpCores}
        min={MIN_CORES}
        marks={CORES_MARKS}
        onChange={v => setField('cpCores', v)}
        formatValue={formatCores}
      />
      <SizeSlider
        label={t('kubernetes.provision.topology.memory')}
        value={state.cpMemory}
        min={MIN_MEMORY}
        marks={MEMORY_MARKS}
        unit="MB"
        onChange={v => setField('cpMemory', v)}
        formatValue={formatMemory}
      />
      <SizeSlider
        label={t('kubernetes.provision.topology.disk')}
        value={state.cpDisk}
        min={MIN_DISK}
        marks={DISK_MARKS}
        unit="GB"
        onChange={v => setField('cpDisk', v)}
        formatValue={formatDisk}
      />

      <Divider />

      <TextField
        size="small"
        type="number"
        label={t('kubernetes.provision.topology.workerCount')}
        value={state.workers.length}
        onChange={e => handleWorkerCountChange(Math.max(0, Number.parseInt(e.target.value, 10) || 0))}
        slotProps={{ htmlInput: { min: 0, max: 32 } }}
        sx={{ width: 180 }}
      />

      {state.workers.length > 0 && (
        <>
          <Typography variant="overline" sx={{ opacity: 0.6 }}>
            {t('kubernetes.provision.topology.workerSizing')}
          </Typography>
          <SizeSlider
            label={t('kubernetes.provision.topology.cores')}
            value={state.workerCores}
            min={MIN_CORES}
            marks={CORES_MARKS}
            onChange={v => setField('workerCores', v)}
            formatValue={formatCores}
          />
          <SizeSlider
            label={t('kubernetes.provision.topology.memory')}
            value={state.workerMemory}
            min={MIN_MEMORY}
            marks={MEMORY_MARKS}
            unit="MB"
            onChange={v => setField('workerMemory', v)}
            formatValue={formatMemory}
          />
          <SizeSlider
            label={t('kubernetes.provision.topology.disk')}
            value={state.workerDisk}
            min={MIN_DISK}
            marks={DISK_MARKS}
            unit="GB"
            onChange={v => setField('workerDisk', v)}
            formatValue={formatDisk}
          />
        </>
      )}

      <Divider />
      <PlacementTable
        rows={placementRows}
        hosts={hostCaps}
        edited={state.placementEdited}
        onHostChange={handlePlacementChange}
        onAuto={() => setField('placementEdited', false)}
        sharedControlPlaneHosts={warnings.sharedControlPlaneHosts}
        overloadedHosts={warnings.overloadedHosts}
        vmDatastore={state.vmDatastore}
        diskShortfalls={shortfalls}
      />
    </Stack>
  )

  const renderNetworkStep = () => (
    <Stack spacing={2}>
      <Box sx={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: 2 }}>
        <TextField
          size="small"
          type="number"
          label={t('kubernetes.provision.network.subnetPrefix')}
          value={state.subnetPrefix}
          onChange={e => setField('subnetPrefix', Number.parseInt(e.target.value, 10) || 24)}
          slotProps={{ htmlInput: { min: 1, max: 32 } }}
        />
        <TextField
          size="small"
          label={t('kubernetes.provision.network.gateway')}
          value={state.gateway}
          onChange={e => setField('gateway', e.target.value.trim())}
          placeholder="10.0.0.1"
        />
      </Box>
      {rangesConfigurable(state.distro) ? (
        <Box>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
            <TextField
              size="small"
              label={t('kubernetes.provision.network.podCidr')}
              value={state.podCIDR}
              onChange={e => setField('podCIDR', e.target.value.trim())}
              placeholder={defaultRanges(state.distro).pod}
              error={!!rangeErrorText('pod')}
              helperText={rangeErrorText('pod') ?? undefined}
              // The default range shows as the placeholder: keep the label up.
              slotProps={{ inputLabel: { shrink: true } }}
            />
            <TextField
              size="small"
              label={t('kubernetes.provision.network.serviceCidr')}
              value={state.serviceCIDR}
              onChange={e => setField('serviceCIDR', e.target.value.trim())}
              placeholder={defaultRanges(state.distro).service}
              error={!!rangeErrorText('service')}
              helperText={rangeErrorText('service') ?? undefined}
              // The default range shows as the placeholder: keep the label up.
              slotProps={{ inputLabel: { shrink: true } }}
            />
          </Box>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1, px: 1.75 }}>
            {t('kubernetes.provision.network.cidrHelp')}
          </Typography>
        </Box>
      ) : (
        networkRangeErrors.length > 0 && (
          <Alert severity="error">{rangeErrorText('pod') ?? rangeErrorText('service')}</Alert>
        )
      )}
      <TextField
        size="small"
        fullWidth
        required={needsVip}
        label={t('kubernetes.provision.network.vip')}
        value={state.controlPlaneVip}
        onChange={e => setField('controlPlaneVip', e.target.value.trim())}
        placeholder={t('kubernetes.provision.network.vipPlaceholder')}
        helperText={state.distro === 'kubeadm' ? t('kubernetes.provision.network.vipHelp') : t('kubernetes.provision.bricks.vipNeeded')}
      />
      <TextField
        size="small"
        fullWidth
        label={t('kubernetes.provision.network.dns')}
        value={state.dns.join(', ')}
        onChange={e =>
          setField(
            'dns',
            e.target.value
              .split(/[\s,]+/)
              .map(v => v.trim())
              .filter(Boolean),
          )
        }
        placeholder="1.1.1.1, 8.8.8.8"
        helperText={t('kubernetes.provision.network.dnsHelp')}
      />

      <Divider />
      <Typography variant="overline" sx={{ opacity: 0.6 }}>
        {t('kubernetes.provision.network.controlPlaneNodes')}
      </Typography>
      <Stack spacing={1.5}>
        {state.controlPlane.map((n, i) => (
          <NodeAddrRow
            key={i}
            label={`${state.clusterName || 'cluster'}-cp-${i + 1}`}
            ip={n.ip}
            vmid={n.vmid}
            onIpChange={ip => updateCpNode(i, { ip })}
            onVmidChange={vmid => updateCpNode(i, { vmid })}
          />
        ))}
      </Stack>

      {state.workers.length > 0 && (
        <>
          <Divider />
          <Typography variant="overline" sx={{ opacity: 0.6 }}>
            {t('kubernetes.provision.network.workerNodes')}
          </Typography>
          <Stack spacing={1.5}>
            {state.workers.map((n, i) => (
              <NodeAddrRow
                key={i}
                label={`${state.clusterName || 'cluster'}-worker-${i + 1}`}
                ip={n.ip}
                vmid={n.vmid}
                onIpChange={ip => updateWorkerNode(i, { ip })}
                onVmidChange={vmid => updateWorkerNode(i, { vmid })}
              />
            ))}
          </Stack>
        </>
      )}
    </Stack>
  )

  const bricks = state.bricks ?? defaultWizardState().bricks!
  const bricksSummary = [
    ...(bricks.csi ? [`${t('kubernetes.provision.bricks.csi')} (${(bricks.csiStorages.length ? bricks.csiStorages : [state.vmDatastore]).join(', ')})`] : []),
    ...(bricks.metallb ? [`${t('kubernetes.provision.bricks.metallb')} (${bricks.metallbRange})`] : []),
  ].join(', ') || t('kubernetes.provision.bricks.none')

  const renderBricksStep = () => {
    const brickIssues = validationErrors.filter(i => BRICK_ISSUES.has(i.key))
    return (
      <Stack spacing={2}>
        <BricksStep
          bricks={bricks}
          onChange={next => setField('bricks', next)}
          storages={vmDatastores}
          vmDatastore={state.vmDatastore}
          distro={state.distro}
        />
        {brickIssues.length > 0 && (
          <Alert severity="warning">
            {brickIssues.map(i => <Typography key={i.key} variant="body2">{t(`kubernetes.provision.validation.${i.key}`, i.values)}</Typography>)}
          </Alert>
        )}
      </Stack>
    )
  }

  const renderReviewStep = () => {
    const ranges = effectiveRanges(state)
    const connectionName = connections.find(c => c.id === state.connectionId)?.name ?? state.connectionId
    const distroVersion: Record<string, string> = {
      talos: `${state.talosVersion} (Kubernetes ${state.kubernetesVersion})`,
      k3s: state.k3sVersion,
      rke2: state.rke2Version,
      kubeadm: `${state.kubeadmVersion} (${state.cni})`,
    }
    const sizing = (cores: number, memory: number, disk: number) =>
      `${formatCores(cores)}, ${formatMemory(memory)}, ${formatDisk(disk)}`
    const nodeName = (role: 'cp' | 'worker', i: number) => `${state.clusterName || 'cluster'}-${role}-${i + 1}`
    const rows: [string, string][] = [
      [t('kubernetes.provision.target.clusterName'), state.clusterName],
      [t('kubernetes.provision.steps.distro'), [t(`kubernetes.provision.distro.${state.distro}`), distroVersion[state.distro] ?? ''].join(' ')],
      [t('kubernetes.provision.target.connection'), `${connectionName} / ${state.hosts.join(', ')}`],
      [t('kubernetes.provision.target.vmDatastore'), state.vmDatastore],
      [t('kubernetes.provision.target.imageDatastore'), state.imageDatastore],
      [t('kubernetes.provision.target.bridge'), state.vlan ? `${state.bridge}, VLAN ${state.vlan}` : state.bridge],
      [t('kubernetes.provision.network.gateway'), `${state.gateway} (/${state.subnetPrefix}), DNS ${state.dns.join(', ')}`],
      [t('kubernetes.provision.topology.cpSizing'), sizing(state.cpCores, state.cpMemory, state.cpDisk)],
      ...(state.workers.length > 0
        ? [[t('kubernetes.provision.topology.workerSizing'), sizing(state.workerCores, state.workerMemory, state.workerDisk)] as [string, string]]
        : []),
      [`${t('kubernetes.provision.network.podCidr')} / ${t('kubernetes.provision.network.serviceCidr')}`, `${ranges.pod} / ${ranges.service}`],
      ...(state.controlPlaneVip ? [[t('kubernetes.provision.network.vip'), state.controlPlaneVip] as [string, string]] : []),
      [t('kubernetes.provision.bricks.review'), bricksSummary],
    ]
    const nodes = [
      ...placed.controlPlane.map((n, i) => ({ name: nodeName('cp', i), ...n })),
      ...placed.workers.map((n, i) => ({ name: nodeName('worker', i), ...n })),
    ]
    return (
      <Stack spacing={2}>
        {validationErrors.length > 0 && (
          <Alert severity="warning">
            <Stack spacing={0.5}>
              {validationErrors.map(issue => (
                <Typography key={issue.key + JSON.stringify(issue.values ?? {})} variant="body2">
                  {t(`kubernetes.provision.validation.${issue.key}`, issue.values)}
                </Typography>
              ))}
            </Stack>
          </Alert>
        )}

        <Box>
          <Typography variant="overline" sx={{ opacity: 0.6 }}>
            {t('kubernetes.provision.review.summary')}
          </Typography>
          <Typography variant="body2" sx={{ mb: 1 }}>
            {state.clusterName} &middot; {t('kubernetes.provision.review.nodes', { cp: state.controlPlane.length, workers: state.workers.length })}
          </Typography>
          {rows.map(([label, value]) => (
            <Box key={label} sx={{ display: 'flex', gap: 2, py: 0.4, borderBottom: '1px solid', borderColor: 'divider' }}>
              <Typography variant="body2" color="text.secondary" sx={{ width: 220, flexShrink: 0 }}>{label}</Typography>
              <Typography variant="body2" noWrap title={value} sx={{ minWidth: 0 }}>{value}</Typography>
            </Box>
          ))}
        </Box>

        <Box>
          <Typography variant="overline" sx={{ opacity: 0.6 }}>
            {t('kubernetes.provision.review.vms')}
          </Typography>
          {nodes.map(n => (
            <Box key={n.name} sx={{ display: 'flex', gap: 2, py: 0.4, borderBottom: '1px solid', borderColor: 'divider' }}>
              <Typography variant="body2" sx={{ width: 220, flexShrink: 0 }} noWrap title={n.name}>{n.name}</Typography>
              <Typography variant="body2" color="text.secondary" sx={{ width: 140 }}>{n.ip}</Typography>
              <Typography variant="body2" color="text.secondary" sx={{ width: 110 }}>VMID {n.vmid}</Typography>
              <Typography variant="body2" color="text.secondary" noWrap>{n.pveNode}</Typography>
            </Box>
          ))}
        </Box>

        <PlacementAlerts vmDatastore={state.vmDatastore} diskShortfalls={shortfalls} sharedControlPlaneHosts={warnings.sharedControlPlaneHosts} overloadedHosts={warnings.overloadedHosts} />

        {quotaRefusal && !deployError && <Alert severity="error">{quotaRefusalText(t, quotaRefusal)}</Alert>}
        {deployError && <Alert severity="error">{deployError}</Alert>}
      </Stack>
    )
  }

  const renderProgressStep = () => {
    if (!runId) {
      return <Alert severity="error">{deployError || t('kubernetes.provision.progress.noRun')}</Alert>
    }
    return (
      <ProvisionProgress
        key={runId}
        runId={runId}
        clusterName={state.clusterName}
        connectionId={state.connectionId}
        onDone={id => onCreated?.(id)}
        onIntegrated={id => onIntegrated?.(id)}
        onClose={onClose}
      />
    )
  }

  let stepContent: ReactNode = null
  switch (activeStep) {
    case STEP_TARGET:
      stepContent = renderTargetStep()
      break
    case STEP_DISTRO:
      stepContent = renderDistroStep()
      break
    case STEP_TOPOLOGY:
      stepContent = renderTopologyStep()
      break
    case STEP_NETWORK:
      stepContent = renderNetworkStep()
      break
    case STEP_BRICKS:
      stepContent = renderBricksStep()
      break
    case STEP_REVIEW:
      stepContent = renderReviewStep()
      break
    case STEP_PROGRESS:
      stepContent = renderProgressStep()
      break
  }

  const isProgressStep = activeStep === STEP_PROGRESS

  return (
    <Dialog open={open} onClose={deploying ? undefined : onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <img src="/images/kubernetes-logo.svg" alt="" width={24} height={24} style={{ flexShrink: 0 }} />
        {t('kubernetes.provision.title')}
      </DialogTitle>

      <DialogContent>
        <Stepper activeStep={activeStep} sx={{ mt: 3, mb: 3 }} alternativeLabel>
          {STEP_LABELS.map(label => (
            <Step key={label}>
              <StepLabel>{t(label as any)}</StepLabel>
            </Step>
          ))}
        </Stepper>

        {/* A step may open on a field: its floating label needs room under the step names. */}
        <Box sx={{ minHeight: 300, pt: 1.5 }}>{stepContent}</Box>
      </DialogContent>

      {!isProgressStep && (
        <DialogActions>
          <Button onClick={onClose} disabled={deploying}>
            {t('common.cancel')}
          </Button>
          <Box sx={{ flex: 1 }} />
          {activeStep > STEP_TARGET && (
            <Button onClick={handleBack} disabled={deploying}>
              {t('common.back')}
            </Button>
          )}
          {activeStep < STEP_REVIEW ? (
            <Button variant="contained" onClick={handleNext} disabled={!canProceed}>
              {t('common.next')}
            </Button>
          ) : (
            <Button
              variant="contained"
              color="success"
              onClick={handleDeploy}
              disabled={deploying || !canProceed || !!quotaRefusal}
              startIcon={deploying ? <K8sSpinner size={18} /> : <i className="ri-rocket-2-line" style={{ fontSize: 16 }} />}
            >
              {t('kubernetes.provision.review.deployNow')}
            </Button>
          )}
        </DialogActions>
      )}

      {isProgressStep && (
        <DialogActions>
          <Button variant="contained" onClick={onClose}>
            {t('common.close')}
          </Button>
        </DialogActions>
      )}
    </Dialog>
  )
}
