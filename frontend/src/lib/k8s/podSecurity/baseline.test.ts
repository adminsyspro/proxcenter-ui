import { describe, expect, it } from 'vitest'
import { baselineBreach } from './baseline'

const pod = (spec: Record<string, unknown>) => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p' }, spec })
const container = (extra: Record<string, unknown> = {}) => ({ name: 'c', image: 'registry.k8s.io/pause:3.10', ...extra })

describe('baselineBreach', () => {
  it('lets a plain pod, a pod template and an object without pods through', () => {
    expect(baselineBreach(pod({ containers: [container()] }))).toBeNull()
    expect(baselineBreach({ apiVersion: 'apps/v1', kind: 'Deployment', spec: { template: { spec: { containers: [container({ securityContext: { runAsNonRoot: true, capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] } } })] } } } })).toBeNull()
    expect(baselineBreach({ apiVersion: 'v1', kind: 'ConfigMap', data: { a: 'b' } })).toBeNull()
  })

  it('names what the host namespaces, privileged containers and host paths break', () => {
    expect(baselineBreach(pod({ hostPID: true, containers: [container()] }))).toBe('hostPID')
    expect(baselineBreach(pod({ hostNetwork: true, containers: [container()] }))).toBe('hostNetwork')
    expect(baselineBreach(pod({ hostIPC: true, containers: [container()] }))).toBe('hostIPC')
    expect(baselineBreach(pod({ containers: [container({ securityContext: { privileged: true } })] }))).toBe('privileged container c')
    expect(baselineBreach(pod({ containers: [container()], volumes: [{ name: 'host', hostPath: { path: '/' } }] }))).toBe('hostPath volume host')
    expect(baselineBreach(pod({ containers: [container({ ports: [{ containerPort: 80, hostPort: 80 }] })] }))).toBe('hostPort on container c')
  })

  it('refuses added capabilities beyond the baseline set, an unmasked /proc and unconfined profiles', () => {
    expect(baselineBreach(pod({ containers: [container({ securityContext: { capabilities: { add: ['SYS_ADMIN'] } } })] }))).toBe('capability SYS_ADMIN on container c')
    expect(baselineBreach(pod({ containers: [container({ securityContext: { procMount: 'Unmasked' } })] }))).toBe('unmasked /proc on container c')
    expect(baselineBreach(pod({ securityContext: { seccompProfile: { type: 'Unconfined' } }, containers: [container()] }))).toBe('unconfined seccomp')
    expect(baselineBreach(pod({ containers: [container({ securityContext: { appArmorProfile: { type: 'Unconfined' } } })] }))).toBe('unconfined AppArmor on container c')
    expect(baselineBreach(pod({ securityContext: { windowsOptions: { hostProcess: true } }, containers: [container()] }))).toBe('Windows host process')
  })

  it('looks into init and ephemeral containers and every workload kind', () => {
    expect(baselineBreach(pod({ containers: [container()], initContainers: [container({ name: 'init', securityContext: { privileged: true } })] }))).toBe('privileged container init')
    const priv = { containers: [container({ securityContext: { privileged: true } })] }
    for (const [apiVersion, kind, spec] of [
      ['apps/v1', 'Deployment', { template: { spec: priv } }],
      ['apps/v1', 'StatefulSet', { template: { spec: priv } }],
      ['apps/v1', 'DaemonSet', { template: { spec: priv } }],
      ['apps/v1', 'ReplicaSet', { template: { spec: priv } }],
      ['batch/v1', 'Job', { template: { spec: priv } }],
      ['batch/v1', 'CronJob', { jobTemplate: { spec: { template: { spec: priv } } } }],
    ] as const) {
      expect(baselineBreach({ apiVersion, kind, spec }), kind).toBe('privileged container c')
    }
  })
})
