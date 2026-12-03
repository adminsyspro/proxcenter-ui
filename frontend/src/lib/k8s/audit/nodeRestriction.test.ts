import { describe, expect, it } from 'vitest'
import { nodeRestrictionFromPods } from './nodeRestriction'

const pod = (container: { command?: string[]; args?: string[] }, name = 'kube-apiserver') => ({ spec: { containers: [{ name, ...container }] } })

describe('nodeRestrictionFromPods', () => {
  it('reads the plugin in the command or in the arguments', () => {
    expect(nodeRestrictionFromPods([pod({ command: ['kube-apiserver', '--enable-admission-plugins=NodeRestriction'] })])).toEqual({ state: 'enabled', source: 'flags' })
    expect(nodeRestrictionFromPods([pod({ command: ['kube-apiserver'], args: ['--enable-admission-plugins=NamespaceLifecycle,NodeRestriction'] })])).toEqual({ state: 'enabled', source: 'flags' })
  })

  it('reads a value given as the next word, and repeated flags', () => {
    expect(nodeRestrictionFromPods([pod({ command: ['kube-apiserver', '--enable-admission-plugins', 'NamespaceLifecycle,NodeRestriction'] })])?.state).toBe('enabled')
    expect(nodeRestrictionFromPods([pod({ command: ['kube-apiserver', '--enable-admission-plugins=A', '--enable-admission-plugins=NodeRestriction'] })])?.state).toBe('enabled')
  })

  it('is disabled when not enabled, or enabled then disabled', () => {
    expect(nodeRestrictionFromPods([pod({ command: ['kube-apiserver', '--authorization-mode=Node,RBAC'] })])).toEqual({ state: 'disabled', source: 'flags' })
    expect(nodeRestrictionFromPods([pod({ command: ['kube-apiserver', '--enable-admission-plugins=NodeRestriction', '--disable-admission-plugins=NodeRestriction'] })])?.state).toBe('disabled')
  })

  it('is disabled when one API server of several lacks it', () => {
    expect(nodeRestrictionFromPods([
      pod({ command: ['kube-apiserver', '--enable-admission-plugins=NodeRestriction'] }),
      pod({ command: ['kube-apiserver'] }),
    ])?.state).toBe('disabled')
  })

  it('finds the API server container among others and answers null without one', () => {
    expect(nodeRestrictionFromPods([{ spec: { containers: [{ name: 'sidecar', command: ['x'] }, { name: 'kube-apiserver', command: ['kube-apiserver', '--enable-admission-plugins=NodeRestriction'] }] } }])?.state).toBe('enabled')
    expect(nodeRestrictionFromPods([])).toBeNull()
    expect(nodeRestrictionFromPods([{ spec: { containers: [{ name: 'other' }] } }])).toBeNull()
  })

  it('reads the deprecated --admission-control list as enabled plugins', () => {
    expect(nodeRestrictionFromPods([pod({ command: ['kube-apiserver', '--admission-control=NamespaceLifecycle,NodeRestriction'] })])?.state).toBe('enabled')
  })
})
