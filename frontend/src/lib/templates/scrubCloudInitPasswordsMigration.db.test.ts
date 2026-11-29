/**
 * Deployment records and blueprints written before the cloud-init password
 * stopped being stored still carry it in clear. The migration removes it from
 * those rows and leaves the rest of each document as it was. Replayed here on
 * seeded rows; the SQL is idempotent.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

const SQL = readFileSync(
  path.resolve(__dirname, '../../../prisma/migrations/20261129120000_scrub_stored_cloud_init_passwords/migration.sql'),
  'utf8',
)

async function runMigration() {
  const statements = SQL.split(/;\s*\n/).map(s => s.trim()).filter(Boolean)
  await prismaTest.$transaction(async tx => {
    await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${testSchema}"`)
    for (const s of statements) await tx.$executeRawUnsafe(s)
  })
}

async function deployment(id: string, config: unknown) {
  await prismaTest.deployment.create({
    data: { id, connectionId: 'c1', node: 'pve1', vmid: 100, config: config as never },
  })
}

async function blueprint(id: string, cloudInit: unknown) {
  await prismaTest.blueprint.create({
    data: { id, name: id, imageSlug: 'debian-12', hardware: { cores: 2 }, cloudInit: cloudInit as never },
  })
}

async function deploymentConfig(id: string) {
  return (await prismaTest.deployment.findUniqueOrThrow({ where: { id } })).config
}

async function blueprintCloudInit(id: string) {
  return (await prismaTest.blueprint.findUniqueOrThrow({ where: { id } })).cloudInit
}

beforeEach(async () => {
  await truncate(['deployments', 'catalog_grants', 'blueprints'])
})

describe('scrub of the stored cloud-init passwords', () => {
  it('removes the password of a deployment record and keeps the rest', async () => {
    await deployment('with-password', {
      storage: 'local-lvm',
      hardware: { cores: 2, memory: 2048 },
      cloudInit: { ciuser: 'admin', cipassword: 'S3cret-Audit', sshKeys: 'ssh-ed25519 AAAA', ipconfig0: 'ip=dhcp' },
    })

    await runMigration()

    expect(await deploymentConfig('with-password')).toEqual({
      storage: 'local-lvm',
      hardware: { cores: 2, memory: 2048 },
      cloudInit: { ciuser: 'admin', sshKeys: 'ssh-ed25519 AAAA', ipconfig0: 'ip=dhcp' },
    })
  })

  it('leaves alone the deployment records that hold no password', async () => {
    await deployment('clean', { storage: 'local-lvm', cloudInit: { ciuser: 'admin' } })
    await deployment('no-cloud-init', { storage: 'local-lvm' })
    await deployment('null-cloud-init', { storage: 'local-lvm', cloudInit: null })
    await deployment('odd-cloud-init', { storage: 'local-lvm', cloudInit: 'cipassword' })
    await prismaTest.deployment.create({ data: { id: 'no-config', connectionId: 'c1', node: 'pve1', vmid: 101 } })

    await runMigration()

    expect(await deploymentConfig('clean')).toEqual({ storage: 'local-lvm', cloudInit: { ciuser: 'admin' } })
    expect(await deploymentConfig('no-cloud-init')).toEqual({ storage: 'local-lvm' })
    expect(await deploymentConfig('null-cloud-init')).toEqual({ storage: 'local-lvm', cloudInit: null })
    expect(await deploymentConfig('odd-cloud-init')).toEqual({ storage: 'local-lvm', cloudInit: 'cipassword' })
    expect(await deploymentConfig('no-config')).toBeNull()
  })

  it('removes the password a blueprint kept and leaves the others alone', async () => {
    await blueprint('legacy', { ciuser: 'admin', cipassword: 'S3cret-Audit', ipconfig0: 'ip=dhcp' })
    await blueprint('clean', { ciuser: 'admin', ipconfig0: 'ip=dhcp' })
    await prismaTest.blueprint.create({ data: { id: 'none', name: 'none', imageSlug: 'debian-12', hardware: {} } })

    await runMigration()

    expect(await blueprintCloudInit('legacy')).toEqual({ ciuser: 'admin', ipconfig0: 'ip=dhcp' })
    expect(await blueprintCloudInit('clean')).toEqual({ ciuser: 'admin', ipconfig0: 'ip=dhcp' })
    expect(await blueprintCloudInit('none')).toBeNull()
  })

  it('leaves no password anywhere and changes nothing when replayed', async () => {
    await deployment('d1', { cloudInit: { cipassword: 'S3cret-Audit', ciuser: 'a' } })
    await blueprint('b1', { cipassword: 'S3cret-Audit', ciuser: 'a' })

    await runMigration()
    const afterFirst = [await deploymentConfig('d1'), await blueprintCloudInit('b1')]
    await runMigration()

    expect([await deploymentConfig('d1'), await blueprintCloudInit('b1')]).toEqual(afterFirst)
    const leftovers = await prismaTest.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT count(*) AS n FROM "${testSchema}"."deployments" WHERE "config"::text LIKE '%S3cret-Audit%'`,
    )
    expect(Number(leftovers[0].n)).toBe(0)
  })
})
