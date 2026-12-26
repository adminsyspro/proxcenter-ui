// src/app/api/v1/templates/custom-images/route.ts
import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"

import { getSessionPrisma, getCurrentTenantId, DEFAULT_TENANT_ID } from "@/lib/tenant"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { authOptions } from "@/lib/auth/config"
import { createCustomImageSchema } from "@/lib/schemas"
import { prisma as basePrisma } from "@/lib/db/prisma"
import { authorizeImageLocations, authorizeImageVolume, SourceVolumeError } from '@/lib/templates/sourceVolume'
import { loadGrantSummaries, replaceTenantGrants } from '@/lib/templates/catalogGrants'
import { isNodeUrlFetchRefused, URL_IMAGE_REFUSED } from '@/lib/vdc/nodeUrlFetch'
import { withAudit } from "@/lib/audit/withAudit"
import { withoutImageSource } from '@/lib/templates/imageSource'

export const runtime = "nodejs"

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
}

export async function GET(req: Request) {
  try {
    const prisma = await getSessionPrisma()
    const denied = await checkPermission(PERMISSIONS.VM_VIEW)
    if (denied) return denied

    const images = await prisma.customImage.findMany({
      orderBy: { createdAt: 'desc' },
    })

    // Where an image sits and who it is granted to serve its edition only.
    if (await checkPermission(PERMISSIONS.VM_CREATE)) return NextResponse.json({ data: images.map(withoutImageSource) })

    // Provider list: each row carries its per-tenant / per-vDC grants (#903).
    const tenantId = await getCurrentTenantId()
    if (tenantId !== DEFAULT_TENANT_ID) return NextResponse.json({ data: images })
    const grants = await loadGrantSummaries('image', images.map(i => i.id))
    return NextResponse.json({ data: images.map(i => ({ ...i, grants: grants.get(i.id) ?? { tenantIds: [], vdcIds: [] } })) })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

async function handlePost(req: Request) {
  try {
    const prisma = await getSessionPrisma()
    const denied = await checkPermission(PERMISSIONS.VM_CREATE)
    if (denied) return denied

    const session = await getServerSession(authOptions)
    const rawBody = await req.json().catch(() => null)
    if (!rawBody) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })

    const parseResult = createCustomImageSchema.safeParse(rawBody)
    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parseResult.error.flatten() },
        { status: 400 }
      )
    }

    const body = parseResult.data

    const tenantId = await getCurrentTenantId()

    if (body.sourceType === 'url' && await isNodeUrlFetchRefused(tenantId)) {
      return NextResponse.json({ error: URL_IMAGE_REFUSED }, { status: 403 })
    }

    if (body.sourceType === 'volume') {
      await authorizeImageVolume({ tenantId, source: body })
      await authorizeImageLocations({ tenantId, source: body, locations: body.extraLocations })
    }

    // Only the provider (tenant 'default') can publish a shared catalogue
    // entry. For any other tenant we silently force isShared=false.
    const wantShared = !!(body as any).isShared
    const isShared = wantShared && tenantId === DEFAULT_TENANT_ID

    // Resolve tenant slug for namespacing the image: a custom image uploaded
    // by tenant `acme` becomes `custom-acme-<image>` so the file ends up
    // namespaced on shared PVE storage too (the deploy pipeline derives the
    // PVE volume name from this slug). Shared catalogue entries skip the
    // tenant prefix to keep them clean (e.g. `custom-ubuntu-cloud`).
    const tenantRow = !isShared
      ? await basePrisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } })
      : null
    const tenantSlug = tenantRow?.slug || tenantId.replace(/[^a-z0-9-]/gi, '').toLowerCase()

    // Generate unique slug
    const nameSlug = slugify(body.name) || 'custom-image'
    const baseSlug = isShared
      ? `custom-${nameSlug}`
      : `custom-${tenantSlug}-${nameSlug}`
    let slug = baseSlug
    let suffix = 0
    while (await prisma.customImage.findUnique({ where: { tenantId_slug: { tenantId, slug } } })) {
      suffix++
      slug = `${baseSlug}-${suffix}`
    }

    const image = await prisma.customImage.create({
      data: {
        slug,
        name: body.name,
        vendor: body.vendor,
        version: body.version,
        arch: body.arch,
        format: body.format,
        sourceType: body.sourceType,
        downloadUrl: body.downloadUrl || null,
        checksumUrl: body.checksumUrl || null,
        insecureTls: body.sourceType === 'url' && body.insecureTls,
        volumeId: body.volumeId || null,
        sourceConnectionId: body.sourceType === 'volume' ? body.sourceConnectionId : null,
        sourceNode: body.sourceType === 'volume' ? body.sourceNode : null,
        extraLocations: body.sourceType === 'volume' ? body.extraLocations : [],
        defaultDiskSize: body.defaultDiskSize,
        minMemory: body.minMemory,
        recommendedMemory: body.recommendedMemory,
        minCores: body.minCores,
        recommendedCores: body.recommendedCores,
        ostype: body.ostype,
        tags: body.tags || null,
        isShared,
        createdBy: session?.user?.id || null,
      },
    })

    // Per-tenant grants (#903): provider only, like isShared.
    if (tenantId === DEFAULT_TENANT_ID && body.grantTenantIds) {
      await replaceTenantGrants('image', image.id, body.grantTenantIds, session?.user?.id || null)
    }

    // Audit
    const { audit } = await import("@/lib/audit")
    await audit({
      action: "create",
      category: "templates",
      resourceType: "custom_image",
      resourceId: image.id,
      resourceName: image.name,
      details: { slug: image.slug, sourceType: image.sourceType },
      status: "success",
    })

    return NextResponse.json({ data: image }, { status: 201 })
  } catch (e: any) {
    if (e instanceof SourceVolumeError) return NextResponse.json({ error: e.message }, { status: e.status })
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const POST = withAudit({ category: "templates", resourceType: "custom_image" }, handlePost)
