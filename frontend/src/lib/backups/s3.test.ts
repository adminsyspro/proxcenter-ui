import { describe, expect, it } from 'vitest'
import { checkS3Target, clusterFolder, deleteS3Object, listS3Objects, parseListObjects, signV4, targetFieldError } from './s3'

const target = { name: 'Lab MinIO', endpoint: 'minio.lab:9000', bucket: 'k8s-backups', region: '', folder: 'proxcenter', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK' }

describe('signV4', () => {
  it('matches the GET Bucket example of the AWS Signature V4 documentation', () => {
    const auth = signV4({
      method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/', query: { 'max-keys': '2', prefix: 'J' }, region: 'us-east-1',
      accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', amzDate: '20130524T000000Z',
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    })
    expect(auth).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
  })
})

describe('targetFieldError', () => {
  it('accepts a target k3s can use', () => {
    expect(targetFieldError(target, { requireSecret: true })).toBeNull()
    expect(targetFieldError({ ...target, folder: '', region: 'gra' }, { requireSecret: true })).toBeNull()
    // An existing target keeps its secret when none is sent.
    expect(targetFieldError({ ...target, secretKey: '' }, { requireSecret: false })).toBeNull()
  })

  it('names the first field a node or a shell could not take', () => {
    expect(targetFieldError({ ...target, endpoint: 'https://minio.lab' }, { requireSecret: true })).toBe('endpoint')
    expect(targetFieldError({ ...target, endpoint: 'minio.lab;reboot' }, { requireSecret: true })).toBe('endpoint')
    expect(targetFieldError({ ...target, bucket: 'Backups' }, { requireSecret: true })).toBe('bucket')
    expect(targetFieldError({ ...target, folder: '../x y' }, { requireSecret: true })).toBe('folder')
    expect(targetFieldError({ ...target, region: 'EU West' }, { requireSecret: true })).toBe('region')
    expect(targetFieldError({ ...target, accessKey: '' }, { requireSecret: true })).toBe('accessKey')
    expect(targetFieldError({ ...target, secretKey: 'a\nb' }, { requireSecret: true })).toBe('secretKey')
    expect(targetFieldError({ ...target, name: '' }, { requireSecret: true })).toBe('name')
  })

  it('puts each cluster under its own folder', () => {
    expect(clusterFolder('proxcenter', 'helm-recette', 'cmxbw9erp00024mseue9ye83t')).toBe('proxcenter/helm-recette-ue9ye83t')
    expect(clusterFolder('', 'helm-recette', 'cmxbw9erp00024mseue9ye83t')).toBe('helm-recette-ue9ye83t')
  })
})

describe('checkS3Target', () => {
  it('refuses to dial loopback or the cloud metadata address', async () => {
    expect(await checkS3Target({ ...target, endpoint: '127.0.0.1:9000' })).toEqual({ ok: false, code: 'blocked' })
    expect(await checkS3Target({ ...target, endpoint: '169.254.169.254' })).toEqual({ ok: false, code: 'blocked' })
    expect(await checkS3Target({ ...target, endpoint: '169.254.169.254', insecure: false })).toEqual({ ok: false, code: 'blocked' })
  })

  it('never deletes a key that climbs out of its folder', async () => {
    for (const key of ['', '../x', 'a//b', 'a/./b']) expect(await deleteS3Object(target, key)).toEqual({ ok: false, code: 'bad_response' })
    expect(await deleteS3Object({ ...target, endpoint: '127.0.0.1:9000' }, 'proxcenter/a')).toEqual({ ok: false, code: 'blocked' })
  })
})

describe('listS3Objects', () => {
  it('reads the keys, sizes and dates of a ListObjectsV2 answer', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>k8s-backups</Name><IsTruncated>false</IsTruncated>
      <Contents><Key>proxcenter/c-1/snap-a</Key><LastModified>2026-12-13T21:19:39.000Z</LastModified><Size>9089056</Size></Contents>
      <Contents><Key>proxcenter/c-1/a&amp;b</Key><Size>oops</Size></Contents>
      <Contents><Size>1</Size></Contents></ListBucketResult>`
    expect(parseListObjects(xml)).toEqual({
      truncated: false,
      objects: [
        { key: 'proxcenter/c-1/snap-a', size: 9089056, lastModified: '2026-12-13T21:19:39.000Z' },
        { key: 'proxcenter/c-1/a&b', size: 0, lastModified: null },
      ],
    })
    expect(parseListObjects('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>')).toEqual({ objects: [], truncated: true })
    expect(parseListObjects('')).toEqual({ objects: [], truncated: false })
  })

  it('refuses to list loopback or the cloud metadata address', async () => {
    expect(await listS3Objects({ ...target, endpoint: '127.0.0.1:9000' }, 'proxcenter/')).toEqual({ ok: false, code: 'blocked' })
    expect(await listS3Objects({ ...target, endpoint: '169.254.169.254', insecure: false }, 'proxcenter/')).toEqual({ ok: false, code: 'blocked' })
  })
})
