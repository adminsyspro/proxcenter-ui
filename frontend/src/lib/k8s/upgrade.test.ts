import { describe, it, expect } from 'vitest'
import { nextMinor, talosMaxMinor, upgradeRefusal } from './upgrade'

describe('upgradeRefusal', () => {
  it.each([
    ['v1.36.6+k3s1', 'v1.37.2+k3s1', null],
    ['v1.36.6+k3s1', 'v1.36.7+k3s1', null],
    ['v1.36.6+k3s1', 'v1.36.6+k3s2', null],
    ['v1.36.6+rke2r2', 'v1.37.2+rke2r1', null],
    ['v1.36.6+k3s1', 'v1.36.6+k3s1', 'not_newer'],
    ['v1.36.6+k3s1', 'v1.35.9+k3s3', 'not_newer'],
    ['v1.36.6+k3s2', 'v1.36.6+k3s1', 'not_newer'],
    ['v1.36.6+k3s1', 'v1.38.0+k3s1', 'skips_minor'],
    ['v1.36.6+k3s1', 'v1.37.2+rke2r1', 'format'],
    ['v1.36.6+k3s1', '1.37.2', 'format'],
    ['v1.36.6+k3s1', 'v1.37.2+k3s1 ', 'format'],
    ['latest', 'v1.35.0+k3s1', 'unknown_current'],
    ['1.36.5', '1.37.3', null],
    ['1.36.5', '1.36.7', null],
    ['1.36.5', '1.36.5', 'not_newer'],
    ['1.36.5', '1.38.0', 'skips_minor'],
    ['1.36.5', 'v1.37.3', 'format'],
    ['1.36.5', 'v1.37.2+k3s1', 'format'],
    ['v1.36.6+k3s1', '1.37.3', 'format'],
  ])('%s -> %s', (current, target, want) => {
    expect(upgradeRefusal(current, target)).toBe(want)
  })
})

describe('talosMaxMinor', () => {
  it('follows the Talos compatibility tables', () => {
    expect(talosMaxMinor('v1.13.5')).toBe(36)
    expect(talosMaxMinor('v1.14.7')).toBe(37)
    expect(talosMaxMinor('1.12.0')).toBe(35)
    expect(talosMaxMinor('latest')).toBeNull()
  })
})

describe('nextMinor', () => {
  it('names the next minor line', () => {
    expect(nextMinor('v1.36.6+k3s1')).toBe('v1.37')
    expect(nextMinor('1.36.5')).toBe('1.37')
    expect(nextMinor('latest')).toBeNull()
  })
})

const k3sReleases = ['v1.35.9+k3s1', 'v1.36.5+k3s1', 'v1.36.6+k3s1', 'v1.36.7+k3s1', 'v1.37.0+k3s1', 'v1.37.2+k3s1', 'v1.37.1+k3s1', 'v1.38.1+k3s1', 'v1.38.0+k3s1', 'v1.37.2+rke2r1']

describe('upgradeCandidates', () => {
  it('lists the newer patches and the next minor line, newest first', async () => {
    const { upgradeCandidates } = await import('./upgrade')
    expect(upgradeCandidates('v1.36.6+k3s1', k3sReleases)).toEqual(['v1.37.2+k3s1', 'v1.37.1+k3s1', 'v1.37.0+k3s1', 'v1.36.7+k3s1'])
    expect(upgradeCandidates('v1.38.1+k3s1', k3sReleases)).toEqual([])
  })
})

describe('upgradePath', () => {
  it('names one step per minor line when the newest is further than one', async () => {
    const { upgradePath } = await import('./upgrade')
    expect(upgradePath('v1.36.6+k3s1', k3sReleases)).toEqual(['v1.37.2+k3s1', 'v1.38.1+k3s1'])
    expect(upgradePath('v1.37.0+k3s1', k3sReleases)).toEqual([])
    expect(upgradePath('latest', k3sReleases)).toEqual([])
  })
  it('works on kubeadm releases', async () => {
    const { upgradeCandidates, upgradePath, minorOf } = await import('./upgrade')
    const kubeadm = ['1.36.5', '1.36.7', '1.36.6', '1.37.0', '1.37.3', '1.38.1', 'v1.37.2+k3s1']
    expect(upgradeCandidates('1.36.5', kubeadm)).toEqual(['1.37.3', '1.37.0', '1.36.7', '1.36.6'])
    expect(upgradePath('1.36.5', kubeadm)).toEqual(['1.37.3', '1.38.1'])
    expect(minorOf('1.36.5')).toBe(36)
    expect(minorOf('v1.37.2+k3s1')).toBe(37)
    expect(minorOf('latest')).toBeNull()
  })
})
