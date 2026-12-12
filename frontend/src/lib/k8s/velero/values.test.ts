import { describe, expect, it } from 'vitest'
import { VELERO_PLUGIN_IMAGE, VELERO_SECRET, veleroCredentialsFile, veleroPrefix, veleroValues } from './values'

const target = { endpoint: 's3.lab:9000', bucket: 'k8s-backups', folder: 'proxcenter', region: '', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK' }

describe('veleroValues', () => {
  it('points the default location at the bucket under the cluster folder, through the Secret ProxCenter writes', () => {
    const v = veleroValues(target, 'proxcenter/helm-recette-vlk2bgjl/velero') as any
    expect(v.configuration.backupStorageLocation).toEqual([{
      name: 'default', provider: 'aws', bucket: 'k8s-backups', prefix: 'proxcenter/helm-recette-vlk2bgjl/velero', default: true,
      credential: { name: VELERO_SECRET, key: 'cloud' },
      config: { region: 'us-east-1', s3ForcePathStyle: 'true', s3Url: 'http://s3.lab:9000' },
    }])
    expect(v.configuration.volumeSnapshotLocation).toEqual([])
    expect(v.configuration.uploaderType).toBe('kopia')
    expect(v.configuration.defaultVolumesToFsBackup).toBe(true)
    expect(v.credentials).toEqual({ useSecret: true, existingSecret: VELERO_SECRET })
    expect(v.snapshotsEnabled).toBe(false)
    expect(v.deployNodeAgent).toBe(true)
    expect(v.initContainers).toEqual([expect.objectContaining({ name: 'velero-plugin-for-aws', image: VELERO_PLUGIN_IMAGE })])
  })

  it('uses https, the region and the certificate switch as the storage says', () => {
    const v = veleroValues({ ...target, insecure: false, region: 'gra', skipTlsVerify: true }, 'p') as any
    expect(v.configuration.backupStorageLocation[0].config).toEqual({ region: 'gra', s3ForcePathStyle: 'true', s3Url: 'https://s3.lab:9000', insecureSkipTLSVerify: 'true' })
  })

  it('never carries the keys: they stay in the Secret', () => {
    expect(JSON.stringify(veleroValues(target, 'p'))).not.toMatch(/"AK"|"SK"/)
  })
})

describe('veleroCredentialsFile and veleroPrefix', () => {
  it('writes the AWS credentials file the plugin reads', () => {
    expect(veleroCredentialsFile('AK', 'SK')).toBe('[default]\naws_access_key_id=AK\naws_secret_access_key=SK\n')
  })

  it('puts Velero in a velero folder under the cluster folder', () => {
    expect(veleroPrefix('proxcenter', 'helm-recette', 'cmxhm1e5m0000w7sevlk2bgjl')).toBe('proxcenter/helm-recette-vlk2bgjl/velero')
    expect(veleroPrefix('', 'helm-recette', 'cmxhm1e5m0000w7sevlk2bgjl')).toBe('helm-recette-vlk2bgjl/velero')
  })
})
