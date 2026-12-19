import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('./client', async () => {
  class PveApplicationError extends Error {
    constructor(message: string, readonly statusCode: number) { super(message) }
  }
  return { pveFetch: fetchMock, PveApplicationError }
})

import { PveApplicationError } from './client'
import { OciRegistryPermissionError, OciRegistryRequestError, OciRegistryUnsupportedError, pullOciImage, queryOciRepoTags } from './ociRegistry'

const conn = { baseUrl: 'https://pve.test', apiToken: 'test' } as any

beforeEach(() => fetchMock.mockReset())

describe('queryOciRepoTags', () => {
  it('asks the node for the tags of the repository, one call', async () => {
    fetchMock.mockResolvedValue(['latest', '3.22', 42])
    await expect(queryOciRepoTags(conn, 'pve 1', 'docker.io/library/alpine')).resolves.toEqual(['latest', '3.22'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(conn, '/nodes/pve%201/query-oci-repo-tags?reference=docker.io%2Flibrary%2Falpine')
  })

  it('reads a non-array answer as no tag', async () => {
    fetchMock.mockResolvedValue(null)
    await expect(queryOciRepoTags(conn, 'pve1', 'nginx')).resolves.toEqual([])
  })

  it('names Proxmox VE 9.1 when the node lacks the API (501)', async () => {
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)("PVE 501: Method 'GET /nodes/pve1/query-oci-repo-tags' not implemented", 501))
    const err = await queryOciRepoTags(conn, 'pve1', 'nginx').catch(e => e)
    expect(err).toBeInstanceOf(OciRegistryUnsupportedError)
    expect(err.statusCode).toBe(501)
    expect(err.message).toContain('Proxmox VE 9.1')
  })

  it('names the privileges the token lacks (403)', async () => {
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)('PVE 403: Permission check failed (/nodes/pve1, Sys.AccessNetwork)', 403))
    const err = await queryOciRepoTags(conn, 'pve1', 'nginx').catch(e => e)
    expect(err).toBeInstanceOf(OciRegistryPermissionError)
    expect(err.message).toContain('Sys.AccessNetwork on /nodes/pve1')
    expect(err.message).toContain('Permission check failed')
  })

  it('reads the reason Proxmox gives when the node fails the lookup (502)', async () => {
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)(
      'PVE 500 /nodes/pve1/query-oci-repo-tags?reference=nginx: {"data":null,"message":"command \'skopeo list-tags docker://nginx\' failed: exit code 1\\n"}', 500))
    const err = await queryOciRepoTags(conn, 'pve1', 'nginx').catch(e => e)
    expect(err).toBeInstanceOf(OciRegistryRequestError)
    expect(err.statusCode).toBe(502)
    expect(err.message).toBe("Node 'pve1' could not list the tags of 'nginx'; type the tag to pull the image: command 'skopeo list-tags docker://nginx' failed: exit code 1")
  })

  it('keeps the whole text when the body is not JSON', async () => {
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)('PVE 503 /nodes/pve1/query-oci-repo-tags: {broken', 503))
    await expect(queryOciRepoTags(conn, 'pve1', 'nginx')).rejects.toThrow('PVE 503 /nodes/pve1/query-oci-repo-tags: {broken')
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)('PVE 500 no body', 500))
    await expect(queryOciRepoTags(conn, 'pve1', 'nginx')).rejects.toThrow("type the tag to pull the image: PVE 500 no body")
  })

  it('passes any other error through', async () => {
    const boom = new Error('socket hang up')
    fetchMock.mockRejectedValueOnce(boom)
    await expect(queryOciRepoTags(conn, 'pve1', 'nginx')).rejects.toBe(boom)
    const other = new (PveApplicationError as any)('PVE 400: bad reference', 400)
    fetchMock.mockRejectedValueOnce(other)
    await expect(queryOciRepoTags(conn, 'pve1', 'nginx')).rejects.toBe(other)
  })
})

describe('pullOciImage', () => {
  it('starts the pull with the reference and returns the UPID', async () => {
    fetchMock.mockResolvedValue('UPID:pve1:ociregistrypull')
    await expect(pullOciImage(conn, 'pve1', 'local', 'nginx:latest')).resolves.toBe('UPID:pve1:ociregistrypull')
    const [, path, opts] = fetchMock.mock.calls[0]
    expect(path).toBe('/nodes/pve1/storage/local/oci-registry-pull')
    expect(opts.method).toBe('POST')
    expect(Object.fromEntries(opts.body)).toEqual({ reference: 'nginx:latest' })
  })

  it('hands the file name when one is given', async () => {
    fetchMock.mockResolvedValue('UPID')
    await pullOciImage(conn, 'pve1', 'local', 'nginx:latest', 'web')
    expect(Object.fromEntries(fetchMock.mock.calls[0][2].body)).toEqual({ reference: 'nginx:latest', filename: 'web' })
  })

  it('translates 501 and 403 like the tag lookup', async () => {
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)('PVE 501', 501))
    await expect(pullOciImage(conn, 'pve1', 'local', 'nginx:latest')).rejects.toBeInstanceOf(OciRegistryUnsupportedError)
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)('PVE 403', 403))
    await expect(pullOciImage(conn, 'pve1', 'local', 'nginx:latest')).rejects.toThrow('Datastore.AllocateTemplate on the target storage')
    fetchMock.mockRejectedValueOnce(new (PveApplicationError as any)('PVE 500 /x: {"message":"storage full"}', 500))
    await expect(pullOciImage(conn, 'pve1', 'local', 'nginx:latest')).rejects.toThrow("Node 'pve1' could not start the pull of 'nginx:latest': storage full")
  })
})
