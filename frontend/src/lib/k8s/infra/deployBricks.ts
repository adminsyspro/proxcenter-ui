// The bricks ticked in the deploy wizard, checked when the deployment is
// asked for: the MetalLB range against the node subnet, the nodes, the API
// address and the gateway, before any VM exists. For k3s, the packaged parts
// they replace are switched off at deployment.
import { checkMetallbRange, parseMetallbRange, type BrickId } from './bricks'

const STORAGE_ID = /^[A-Za-z][A-Za-z0-9._-]{0,99}$/

export type DeployBricks =
  | { ok: true; bricks: { brick: BrickId; options: Record<string, unknown> }[]; flags: { disableServiceLB?: true; disableLocalStorage?: true }; error?: undefined; reason?: undefined; address?: undefined }
  | { ok: false; error: string; reason?: string; address?: string; bricks?: undefined; flags?: undefined }

function subnetOf(gateway: string, prefix: number): string {
  const n = gateway.split('.').map(Number).reduce((a, b) => (a << 8) + b, 0) >>> 0
  const size = 2 ** (32 - prefix)
  const net = Math.floor(n / size) * size
  return `${[net >>> 24, (net >>> 16) & 255, (net >>> 8) & 255, net & 255].join('.')}/${prefix}`
}

type Brick = { brick: BrickId; options: Record<string, unknown> }
type Failure = Extract<DeployBricks, { ok: false }>
type Flags = NonNullable<Extract<DeployBricks, { ok: true }>['flags']>

/** The CSI brick asked for: its storages and the class made default. */
function csiBrick(asked: any, k3s: boolean, flags: Flags): Brick | Failure {
  const storages: unknown = asked.storages
  if (!Array.isArray(storages) || storages.length === 0) return { ok: false, error: 'no_storages' }
  if (!storages.every(s => typeof s === 'string' && STORAGE_ID.test(s))) return { ok: false, error: 'invalid_storage' }
  const def = typeof asked.defaultStorage === 'string' && storages.includes(asked.defaultStorage) ? asked.defaultStorage : undefined
  if (k3s && def) flags.disableLocalStorage = true
  return { brick: 'csi', options: { storages, ...(def ? { defaultStorage: def, makeDefault: true } : {}) } }
}

/** The addresses the MetalLB range must leave alone: the nodes, the API address, the gateway. */
function reservedOf(body: any, gateway: string): string[] {
  const nodes = [...(body?.controlPlane ?? []), ...(body?.workers ?? [])].map((n: any) => String(n?.ip ?? '')).filter(Boolean)
  return [...nodes, ...(body?.controlPlaneVip ? [String(body.controlPlaneVip)] : []), gateway]
}

/** The MetalLB brick asked for: its range, inside the node subnet and clear of the reserved addresses. */
function metallbBrick(body: any, asked: any, k3s: boolean, flags: Flags): Brick | Failure {
  const range = parseMetallbRange(String(asked.range ?? ''))
  if (!range.ok) return { ok: false, error: 'invalid_range', reason: range.error }
  const gateway = String(body?.gateway ?? '')
  const cidr = subnetOf(gateway, Number(body?.subnetPrefix))
  const fits = checkMetallbRange(range, { cidr, reserved: reservedOf(body, gateway) })
  if (!fits.ok) return { ok: false, error: 'range_conflict', reason: fits.error, ...(fits.address ? { address: fits.address } : {}) }
  if (k3s) flags.disableServiceLB = true
  return { brick: 'metallb', options: { range: String(asked.range).trim(), cidr, gateway } }
}

export function parseDeployBricks(body: any): DeployBricks {
  const asked = body?.bricks ?? {}
  const k3s = body?.distro === 'k3s'
  const flags: Flags = {}
  const bricks: Brick[] = []
  const wanted = [asked.csi ? () => csiBrick(asked.csi, k3s, flags) : null, asked.metallb ? () => metallbBrick(body, asked.metallb, k3s, flags) : null]
  for (const make of wanted) {
    if (!make) continue
    const made = make()
    if ('ok' in made) return made
    bricks.push(made)
  }
  return { ok: true, bricks, flags }
}
