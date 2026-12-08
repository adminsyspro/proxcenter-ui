// The tool behind an API group of custom resources, for the explorer to name
// it: "MetalLB · metallb.io". Unknown groups keep their name alone.

const TOOLS: [RegExp, string][] = [
  [/^frrk8s\.metallb\.io$/, 'MetalLB'],
  [/^metallb\.io$/, 'MetalLB'],
  [/^hub\.traefik\.io$/, 'Traefik Hub'],
  [/^traefik\.(io|containo\.us)$/, 'Traefik'],
  [/^gateway\.networking\.(k8s|x-k8s)\.io$/, 'Gateway API'],
  [/^(helm|k3s)\.cattle\.io$/, 'k3s'],
  [/(^|\.)cert-manager\.io$/, 'cert-manager'],
  [/^argoproj\.io$/, 'Argo CD'],
  [/\.toolkit\.fluxcd\.io$/, 'Flux'],
  [/^velero\.io$/, 'Velero'],
  [/^postgresql\.cnpg\.io$/, 'CloudNativePG'],
  [/^monitoring\.coreos\.com$/, 'Prometheus Operator'],
  [/(^|\.)cilium\.io$/, 'Cilium'],
  [/^snapshot\.storage\.k8s\.io$/, 'Volume snapshots'],
  [/(^|\.)kyverno\.io$/, 'Kyverno'],
  [/\.gatekeeper\.sh$/, 'Gatekeeper'],
  [/^longhorn\.io$/, 'Longhorn'],
  [/^aquasecurity\.github\.io$/, 'Trivy Operator'],
  [/^opencost\.io$/, 'OpenCost'],
  [/(^|\.)istio\.io$/, 'Istio'],
  [/^linkerd\.io$|\.linkerd\.io$/, 'Linkerd'],
  [/(^|\.)tigera\.io$|^crd\.projectcalico\.org$/, 'Calico'],
  [/^rke\.cattle\.io$|^rke2\.io$/, 'RKE2'],
  [/(^|\.)talos\.dev$/, 'Talos'],
]

/** The tool that adds this API group, or null. */
export function crdTool(group: string): string | null {
  return TOOLS.find(([re]) => re.test(group))?.[1] ?? null
}
