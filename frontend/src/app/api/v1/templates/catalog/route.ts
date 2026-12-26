// src/app/api/v1/templates/catalog/route.ts
import { NextResponse } from "next/server"

import { getCurrentTenantId, getTenantConnectionIds, DEFAULT_TENANT_ID } from "@/lib/tenant"
import { prisma } from "@/lib/db/prisma"
import { checkPermission, getCurrentRbacInfraScope, mayHaveVisibleGuests, PERMISSIONS } from "@/lib/rbac"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { customImageToCloudImage } from "@/lib/templates/cloudImages"
import { getEffectiveCatalog } from "@/lib/templates/catalogStore"
import { customImageScopeWhere } from "@/lib/templates/customImageScope"
import { granteeVdcIds, loadGrantSummaries } from "@/lib/templates/catalogGrants"
import { isBuiltInCatalogHidden } from "@/lib/templates/builtInCatalogAccess"

export const runtime = "nodejs"

async function handleGet(req: Request) {
  try {
    const denied = await checkPermission(PERMISSIONS.VM_VIEW)
    if (denied) return denied

    const tenantId = await getCurrentTenantId()
    const isProvider = tenantId === DEFAULT_TENANT_ID
    const { searchParams } = new URL(req.url)
    const vendor = searchParams.get("vendor")

    // Built-in images: the remote catalog when a valid one is stored, the
    // embedded document otherwise. Shared with every tenant, unless the
    // provider turned the catalogue off for this one.
    const effective = await getEffectiveCatalog()
    const builtInHidden = await isBuiltInCatalogHidden(tenantId)
    const catalogImages = builtInHidden ? [] : effective.images
    const builtIn = vendor ? catalogImages.filter(img => img.vendor === vendor) : catalogImages
    const builtInWithFlag = builtIn.map(img => ({ ...img, isCustom: false, isShared: true }))

    // Custom images visible to the caller:
    //  - the provider sees ALL its own custom images (shared and private)
    //  - tenants see THEIR own custom images PLUS shared catalogue entries
    //    flagged isShared=true on the provider tenant, PLUS the provider
    //    entries granted to the tenant or to the vDC in view (#903).
    // The clause lives in lib/templates/customImageScope so the deploy route
    // resolves a slug with exactly this scope: when the two drifted apart, a
    // shared template was listed here and then refused at deploy.
    const customRows = await granteeVdcIds(tenantId)
      .then(vdcIds => prisma.customImage.findMany({
        where: customImageScopeWhere(tenantId, vdcIds),
        orderBy: { createdAt: 'desc' },
      }))
      .catch(() => [])
    // The provider gets the grants of each entry for the visibility column;
    // a tenant learns which cards are its own (editable) and which it only
    // sees through sharing or a grant.
    const grants = isProvider
      ? await loadGrantSummaries('image', customRows.map(r => r.id)).catch(() => new Map())
      : new Map()
    // The clusters holding a volume image are named among those of the caller:
    // the wizard only compares them with the cluster picked there.
    const tenantConnections = await getTenantConnectionIds()
    const rbacScope = await getCurrentRbacInfraScope(PERMISSIONS.VM_VIEW)
    const named = (id: string) => tenantConnections.has(id) && (rbacScope === null || mayHaveVisibleGuests(rbacScope, id))
    // The volume names a storage: for those who deploy, as in the custom images.
    const deploys = !(await checkPermission(PERMISSIONS.VM_CREATE))
    const toCard = (row: (typeof customRows)[number]) => {
      const { connectionIds, ...image } = customImageToCloudImage(row)
      const card = deploys ? image : { ...image, volumeId: null }
      return connectionIds ? { ...card, connectionIds: connectionIds.filter(named) } : card
    }
    let customImages = customRows.map(row => ({
      ...toCard(row),
      ownedByCaller: row.tenantId === tenantId,
      ...(isProvider ? { grants: grants.get(row.id) ?? { tenantIds: [], vdcIds: [] } } : {}),
    }))
    if (vendor) {
      customImages = customImages.filter(img => img.vendor === vendor)
    }

    // Merge: built-in first, then custom
    const images = [...builtInWithFlag, ...customImages]

    // Build vendor list: built-in vendors + any custom vendors
    const customVendorIds = new Set(customRows.map(r => r.vendor))
    const extraVendors = [...customVendorIds]
      .filter(v => !effective.vendors.some(bv => bv.id === v))
      .map(v => ({ id: v, name: v.charAt(0).toUpperCase() + v.slice(1), icon: 'ri-image-line' }))
    // Without the catalogue, only the vendors of the images left are filters.
    const builtInVendors = builtInHidden
      ? effective.vendors.filter(v => customVendorIds.has(v.id))
      : effective.vendors

    // meta carries the mirror URL, and lastError embeds that URL on an HTTP
    // failure. TEMPLATE_CATALOG_URL can point at an internal mirror with a
    // signed token, so both are provider-only. Tenants keep source, dates and
    // lastResult, which is everything the tab renders for them.
    // Without the catalogue, its freshness means nothing to the tenant.
    let meta: typeof effective.meta | null = null
    if (isProvider) meta = effective.meta
    else if (!builtInHidden) meta = { ...effective.meta, url: null, lastError: null }

    return NextResponse.json({
      data: {
        images,
        vendors: [...builtInVendors, ...extraVendors],
        meta,
      },
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const GET = withPublicApiGuard("templates-catalog", handleGet)
