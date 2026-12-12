import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { clearReleaseCache, flavourOf, parseKubeadmPackages, parseReleaseTags, releasesOf } from './releaseTags'

const advert = [
  '001e# service=git-upload-pack',
  '0000015aabc HEAD\u0000multi_ack side-band-64k',
  '003fabc refs/heads/master',
  '0044abc refs/tags/v1.36.6+k3s1',
  '0047abc refs/tags/v1.36.6+k3s1^{}',
  '0048abc refs/tags/v1.37.0-rc1+k3s1',
  '0044abc refs/tags/v1.37.2+k3s1',
  '0044abc refs/tags/v1.37.2+k3s1',
  '0040abc refs/tags/v0.9.1',
  '',
].join('\n')

describe('parseReleaseTags', () => {
  it('keeps release tags once, without candidates nor peeled refs', () => {
    expect(parseReleaseTags(advert)).toEqual(['v1.36.6+k3s1', 'v1.37.2+k3s1'])
  })
})

describe('flavourOf', () => {
  it('reads the distribution of a running version', () => {
    expect(flavourOf('v1.36.6+k3s1')).toBe('k3s')
    expect(flavourOf('v1.36.6+rke2r2')).toBe('rke2r')
    expect(flavourOf('1.34.9')).toBe('kubeadm')
    expect(flavourOf('latest')).toBeNull()
  })
})

/** An apt package index of one minor's repository, as pkgs.k8s.io publishes it. */
const packages = (minor: number, patches: number[]) => patches.flatMap(p => ['cri-tools', 'kubeadm', 'kubelet'].map(pkg =>
  `Package: ${pkg}\nVersion: 1.${minor}.${p}-1.1\nArchitecture: amd64\nFilename: amd64/${pkg}_1.${minor}.${p}-1.1_amd64.deb\n`)).join('\n')

describe('parseKubeadmPackages', () => {
  it('keeps the kubeadm package versions once, without the Debian revision', () => {
    expect(parseKubeadmPackages(packages(37, [0, 1]) + '\n' + packages(37, [1]))).toEqual(['1.37.0', '1.37.1'])
  })
})

describe('releasesOf', () => {
  const fetchMock = vi.fn()
  beforeEach(() => { clearReleaseCache(); fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock) })
  afterEach(() => { vi.unstubAllGlobals() })

  it('reads the tags of the official repository once per hour', async () => {
    fetchMock.mockResolvedValue(new Response(advert))
    expect(await releasesOf('k3s')).toEqual(['v1.36.6+k3s1', 'v1.37.2+k3s1'])
    expect(await releasesOf('k3s')).toEqual(['v1.36.6+k3s1', 'v1.37.2+k3s1'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://github.com/k3s-io/k3s.git/info/refs?service=git-upload-pack')
  })
  it('answers null when the repository cannot be read', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
    expect(await releasesOf('rke2r')).toBeNull()
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    expect(await releasesOf('rke2r')).toBeNull()
    expect(await releasesOf('talos')).toBeNull()
  })
  it('reads the kubeadm repositories from the running minor until one is not published', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const minor = Number(/v1\.(\d+)\/deb\/Packages$/.exec(url)?.[1])
      if (minor === 36) return new Response(packages(36, [5, 6]))
      if (minor === 37) return new Response(packages(37, [0]))
      return new Response('', { status: 403 })
    })
    expect(await releasesOf('kubeadm', 36)).toEqual(['1.36.5', '1.36.6', '1.37.0'])
    expect(fetchMock.mock.calls.map(c => String(c[0]))).toEqual([
      'https://pkgs.k8s.io/core:/stable:/v1.36/deb/Packages',
      'https://pkgs.k8s.io/core:/stable:/v1.37/deb/Packages',
      'https://pkgs.k8s.io/core:/stable:/v1.38/deb/Packages',
    ])
    await releasesOf('kubeadm', 36)
    expect(fetchMock).toHaveBeenCalledTimes(4) // only the unpublished minor is asked again
    expect(await releasesOf('kubeadm')).toBeNull()
  })
  it('answers null for kubeadm when the running minor cannot be read', async () => {
    fetchMock.mockRejectedValue(new Error('offline'))
    expect(await releasesOf('kubeadm', 36)).toBeNull()
  })
})
