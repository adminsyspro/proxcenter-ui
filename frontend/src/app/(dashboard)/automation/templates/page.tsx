'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useSearchParams, useRouter } from 'next/navigation'
import { Box, Card, Tab, Tabs } from '@mui/material'

import { Features, useLicense } from '@/contexts/LicenseContext'
import { usePageTitle } from '@/contexts/PageTitleContext'
import { useRBAC } from '@/contexts/RBACContext'
import type { CloudImage } from '@/lib/templates/cloudImages'
import { ImageCatalogTab, ProxmoxTemplatesTab, BlueprintsTab, DeploymentsTab, DeployWizard } from '@/components/templates'
import { TableSkeleton } from '@/components/skeletons'
import { TabActionsSlot } from '@/components/templates/catalogue/TabActions'
import TemplatesTab, { useTemplates } from '@/components/vdi/TemplatesTab'
import { getImageBySlug } from '@/lib/templates/cloudImages'

/**
 * Resolve an image slug for a blueprint or a retry. The catalog API knows the
 * remote catalog (images added since this release) and the custom images; the
 * embedded list is the offline fallback and still resolves a slug the remote
 * catalog retired.
 */
async function resolveImage(slug: string): Promise<CloudImage | null> {
  try {
    const res = await fetch('/api/v1/templates/catalog')
    const data = await res.json()
    const fromApi = (data.data?.images || []).find((img: any) => img.slug === slug)
    if (fromApi) return fromApi
  } catch { /* fall through to the embedded list */ }
  return getImageBySlug(slug) || null
}

type TabId = 'catalog' | 'proxmox' | 'blueprints' | 'deployments' | 'vdi'

export default function TemplatesPage() {
  const t = useTranslations()
  const { setPageInfo } = usePageTitle()
  const { hasPermission, hasAnyPermission, hasGlobalPermission, loading: rightsLoading } = useRBAC()
  const { hasFeature, loading: licenseLoading } = useLicense()
  const canCreate = hasPermission('vm.create')
  const [mounted, setMounted] = useState(false)
  const [chosenTab, setTab] = useState<TabId>('catalog')

  // The same gate as the VDI page: the right over the whole tenant, and the
  // licence (roadmap#285). The routes check both by themselves.
  const canVdiNow = hasGlobalPermission('vdi.manage') && hasFeature(Features.VDI)
  // An administrator of the VDI alone comes for that tab only (see the menu entry).
  const access = canVdiNow ? (hasAnyPermission(['automation.view', 'vm.create']) ? 'both' : 'vdi') : 'templates'
  // They are read again each time the session blinks: the tabs, and a form or
  // a deployment that is open, stay meanwhile as they were.
  const accessLoading = rightsLoading || licenseLoading
  const [knownAccess, setKnownAccess] = useState<typeof access | null>(null)
  if (!accessLoading && access !== knownAccess) setKnownAccess(access)
  const canVdi = knownAccess === 'both' || knownAccess === 'vdi'
  const onlyVdi = knownAccess === 'vdi'
  const tab = onlyVdi ? 'vdi' : chosenTab === 'vdi' && !canVdi ? 'catalog' : chosenTab
  const { failed: buildFailed } = useTemplates(canVdi)
  // Where the open tab puts its buttons.
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null)

  // The buttons come after the tabs and take room from them: on a narrow screen the open tab may end up out of sight.
  useEffect(() => {
    const tabs = actionsSlot?.parentElement?.querySelector('.MuiTabs-scroller')
    if (!tabs) return
    let later: ReturnType<typeof setTimeout>
    const seen = new ResizeObserver(() => {
      clearTimeout(later)
      // Once the tabs have ended their own scrolling (300 ms), which aims at the room there was before.
      later = setTimeout(() => tabs.querySelector('[role=tab][aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }), 400)
    })
    seen.observe(tabs)
    return () => { clearTimeout(later); seen.disconnect() }
  }, [actionsSlot])

  // Deploy wizard state
  const [wizardOpen, setWizardOpen] = useState(false)
  const [selectedImage, setSelectedImage] = useState<CloudImage | null>(null)
  const [selectedBlueprint, setSelectedBlueprint] = useState<any>(null)
  // Resume mode — set when the user clicks an active deployment in the
  // navbar TasksDropdown. The wizard reopens at the Progress step bound
  // to this deployment id and the form fields stay hidden.
  const [resumeDeploymentId, setResumeDeploymentId] = useState<string | null>(null)

  // Read the resume deployment id from the URL on mount. Cleared from
  // the URL once consumed so a refresh doesn't reopen the same dialog.
  const searchParams = useSearchParams()
  const router = useRouter()

  useEffect(() => { setMounted(true) }, [])

  useEffect(() => {
    const depId = searchParams?.get('deployment')
    if (!depId) return
    setResumeDeploymentId(depId)
    setSelectedImage(null)
    setSelectedBlueprint(null)
    setWizardOpen(true)
    // Strip the query param so a second mount (back-button) doesn't
    // trigger another reopen.
    const url = new URL(window.location.href)
    url.searchParams.delete('deployment')
    router.replace(url.pathname + (url.search || ''), { scroll: false })
  }, [searchParams, router])

  // ?tab=vdi, from the form of a VDI pool.
  useEffect(() => {
    if (searchParams?.get('tab') === 'vdi') setTab('vdi')
  }, [searchParams])

  useEffect(() => {
    setPageInfo(t('templates.title'), onlyVdi ? t('navigation.vdi') : t('templates.catalogSubtitle'), 'ri-instance-line')
    return () => setPageInfo('', '', '')
  }, [setPageInfo, t, onlyVdi])

  const handleDeployImage = useCallback((image: CloudImage) => {
    setSelectedImage(image)
    setSelectedBlueprint(null)
    setWizardOpen(true)
  }, [])

  const handleDeployBlueprint = useCallback(async (blueprint: any) => {
    const image = await resolveImage(blueprint.imageSlug)
    setSelectedImage(image || null)
    setSelectedBlueprint(blueprint)
    setWizardOpen(true)
  }, [])

  const handleWizardClose = useCallback(() => {
    setWizardOpen(false)
    setSelectedImage(null)
    setSelectedBlueprint(null)
    setResumeDeploymentId(null)
  }, [])

  const handleRetryDeployment = useCallback(async (deployment: any) => {
    const image = deployment.imageSlug ? await resolveImage(deployment.imageSlug) : null
    setSelectedImage(image || null)

    // Build a prefill object from the deployment's saved config. Since
    // step 2.5 the API returns config as a parsed object; tolerate the
    // legacy string shape for older cached clients.
    let config: any = null
    if (deployment.config) {
      if (typeof deployment.config === 'string') {
        try { config = JSON.parse(deployment.config) } catch { /* ignore */ }
      } else {
        config = deployment.config
      }
    }

    setSelectedBlueprint({
      imageSlug: deployment.imageSlug,
      hardware: config?.hardware ? JSON.stringify(config.hardware) : null,
      cloudInit: config?.cloudInit ? JSON.stringify(config.cloudInit) : null,
      _retryFrom: {
        connectionId: deployment.connectionId,
        node: deployment.node,
        storage: config?.storage,
        vmName: config?.vmName,
        // A provider deployment into a tenant vDC retries into that vDC.
        targetVdcId: config?.targetVdcId,
        ha: config?.ha === true,
      },
    })
    setWizardOpen(true)
  }, [])

  // Until the rights are known, nobody is shown tabs that go away.
  if (!mounted || !knownAccess) {
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, p: 2 }}>
        <TableSkeleton rows={5} columns={4} />
      </Box>
    )
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, height: '100%' }}>
      <Card variant="outlined" sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <Box sx={{ borderBottom: 1, borderColor: 'divider', display: 'flex', alignItems: 'center' }}>
          <Tabs value={tab} onChange={(_, v) => setTab(v)} variant='scrollable' scrollButtons='auto' sx={{ flex: 1, minWidth: 0, '&&': { borderBlockEnd: 0 } }}>
            {!onlyVdi && <Tab
              value='catalog'
              label={t('templates.tabs.catalog')}
              icon={<i className="ri-cloud-line" style={{ fontSize: 18 }} />}
              iconPosition="start"
              sx={{ minHeight: 48 }}
            />}
            {!onlyVdi && <Tab
              value='proxmox'
              label={t('templates.tabs.proxmox')}
              icon={<i className="ri-file-copy-line" style={{ fontSize: 18 }} />}
              iconPosition="start"
              sx={{ minHeight: 48 }}
            />}
            {!onlyVdi && <Tab
              value='blueprints'
              label={t('templates.tabs.blueprints')}
              icon={<i className="ri-draft-line" style={{ fontSize: 18 }} />}
              iconPosition="start"
              sx={{ minHeight: 48 }}
            />}
            {!onlyVdi && <Tab
              value='deployments'
              label={t('templates.tabs.deployments')}
              icon={<i className="ri-rocket-2-line" style={{ fontSize: 18 }} />}
              iconPosition="start"
              sx={{ minHeight: 48 }}
            />}
            {canVdi && <Tab
              value='vdi'
              label={t('navigation.vdi')}
              // Seen from the other tabs: a preparation takes long enough to be left alone.
              icon={buildFailed
                ? <Box component='i' className='ri-error-warning-line' role='img' aria-label={t('vdi.templates.steps.error')} sx={{ fontSize: 18, color: 'error.main' }} />
                : <i className='ri-computer-line' style={{ fontSize: 18 }} />}
              iconPosition='start'
              sx={{ minHeight: 48 }}
            />}
          </Tabs>
          <Box ref={setActionsSlot} sx={{ flexShrink: 0, ml: 4, mr: 4.5 }} />
        </Box>

        <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto' }}>
          <TabActionsSlot.Provider value={actionsSlot}>
          {tab === 'catalog' && <ImageCatalogTab onDeploy={canCreate ? handleDeployImage : undefined} />}
          {tab === 'proxmox' && <ProxmoxTemplatesTab />}
          {tab === 'blueprints' && <BlueprintsTab onDeploy={canCreate ? handleDeployBlueprint : undefined} />}
          {tab === 'deployments' && <DeploymentsTab onRetry={handleRetryDeployment} />}
          {tab === 'vdi' && <TemplatesTab />}
          </TabActionsSlot.Provider>
        </Box>
      </Card>

      <DeployWizard
        open={wizardOpen}
        onClose={handleWizardClose}
        image={selectedImage}
        prefillBlueprint={selectedBlueprint}
        resumeDeploymentId={resumeDeploymentId}
      />
    </Box>
  )
}
