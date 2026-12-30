export interface CrushBucket {
  id: number
  name: string
  type: string
  children: number[]
  deviceClass?: string
  /** CRUSH weight of an OSD, as its host lists it. */
  weight?: number
}

export interface CrushStep {
  op: string
  num?: number
  type?: string
  item?: string
  deviceClass?: string
}

export interface CrushRule {
  id: number
  name: string
  type: 'replicated' | 'erasure'
  steps: CrushStep[]
}

export type Tolerance = {
  level: 'tolerates' | 'blocks' | 'insufficient' | 'unknown'
  tolerated: number
  domain: string
  domains: number
  needed: number
  /** Domains whose OSDs are all down right now; absent when there is none. */
  lost?: number
}

function cleanLine(raw: string): string {
  const i = raw.indexOf('#')

  return (i >= 0 ? raw.slice(0, i) : raw).trim()
}

function parseStep(tokens: string[]): CrushStep | null {
  const [verb, ...rest] = tokens

  if (verb === 'take') {
    const step: CrushStep = { op: 'take', item: rest[0] }
    const ci = rest.indexOf('class')

    if (ci >= 0 && rest[ci + 1]) step.deviceClass = rest[ci + 1]

    return step
  }

  if (verb === 'choose' || verb === 'chooseleaf') {
    // step choose[leaf] firstn|indep <num> type <type>
    const step: CrushStep = { op: `${verb}_${rest[0]}`, num: Number(rest[1]) }
    const ti = rest.indexOf('type')

    if (ti >= 0) step.type = rest[ti + 1]

    return step
  }

  if (verb === 'emit') return { op: 'emit' }
  if (!verb) return null

  const step: CrushStep = { op: verb }

  if (rest[0] !== undefined && Number.isFinite(Number(rest[0]))) step.num = Number(rest[0])

  return step
}

/** Lit le texte décompilé de GET /nodes/{n}/ceph/crush. */
export function parseCrushMap(text: string): { buckets: CrushBucket[]; rules: CrushRule[]; types: string[] } {
  const types: string[] = []
  const buckets: CrushBucket[] = []
  const rules: CrushRule[] = []
  const idByName = new Map<string, number>()
  const pending: { bucket: CrushBucket; items: string[] }[] = []
  const weights = new Map<string, number>()

  let block: { kind: 'bucket' | 'rule'; bucket?: CrushBucket; items: string[]; rule?: CrushRule } | null = null

  for (const raw of text.split(/\r?\n/)) {
    const line = cleanLine(raw)

    if (!line) continue

    const t = line.split(/\s+/)

    if (block) {
      if (line === '}') {
        if (block.kind === 'bucket' && block.bucket) pending.push({ bucket: block.bucket, items: block.items })
        else if (block.rule) rules.push(block.rule)

        block = null
        continue
      }

      if (block.kind === 'bucket' && block.bucket) {
        // les lignes `id -4 class hdd` sont des ids d'ombre : ignorées
        if (t[0] === 'id' && t.length === 2) block.bucket.id = Number(t[1])
        else if (t[0] === 'item') {
          block.items.push(t[1])
          if (t[2] === 'weight') weights.set(t[1], Number(t[3]))
        }
      } else if (block.rule) {
        if (t[0] === 'id') block.rule.id = Number(t[1])
        else if (t[0] === 'type') block.rule.type = t[1] === 'erasure' ? 'erasure' : 'replicated'
        else if (t[0] === 'step') {
          const step = parseStep(t.slice(1))

          if (step) block.rule.steps.push(step)
        }
      }

      continue
    }

    if (t[0] === 'type' && t.length === 3) {
      types.push(t[2])
    } else if (t[0] === 'device' && t.length >= 3) {
      const id = Number(t[1])
      const bucket: CrushBucket = { id, name: t[2], type: 'osd', children: [] }
      const ci = t.indexOf('class')

      if (ci >= 0 && t[ci + 1]) bucket.deviceClass = t[ci + 1]

      buckets.push(bucket)
      idByName.set(bucket.name, id)
    } else if (t[0] === 'rule' && t[t.length - 1] === '{') {
      block = { kind: 'rule', items: [], rule: { id: 0, name: t[1], type: 'replicated', steps: [] } }
    } else if (t.length === 3 && t[2] === '{' && types.includes(t[0])) {
      block = { kind: 'bucket', items: [], bucket: { id: 0, name: t[1], type: t[0], children: [] } }
    }
  }

  for (const { bucket } of pending) {
    buckets.push(bucket)
    idByName.set(bucket.name, bucket.id)
  }

  for (const { bucket, items } of pending) {
    bucket.children = items.map(n => idByName.get(n)).filter((id): id is number => id !== undefined)
  }

  for (const b of buckets) {
    const weight = b.type === 'osd' ? weights.get(b.name) : undefined

    if (weight !== undefined && Number.isFinite(weight)) b.weight = weight
  }

  return { buckets, rules, types }
}

const CHOOSE_OP = /^choose(leaf)?_(firstn|indep)$/
export const isChoose = (s: CrushStep) => CHOOSE_OP.test(s.op)

/** Op de réglage (set_chooseleaf_tries, ...) : sans effet sur le placement. */
const isSetOp = (s: CrushStep) => s.op.startsWith('set_')

/**
 * Forme reconnue : un seul `take` en tête, un seul `emit`, uniquement des
 * choose/chooseleaf (firstn ou indep) et des set_*. Sinon le verdict serait faux.
 */
export function isSupportedRule(rule: Pick<CrushRule, 'steps'>): boolean {
  const takes = rule.steps.filter(s => s.op === 'take').length
  const emits = rule.steps.filter(s => s.op === 'emit').length

  if (takes !== 1 || emits !== 1) return false

  return rule.steps.every(s => s.op === 'take' || s.op === 'emit' || isChoose(s) || isSetOp(s))
}

export interface RuleSegment {
  take: CrushStep
  chooses: CrushStep[]
}

/** The take ... emit blocks of a rule; null when it holds a step this model does not know. */
export function ruleSegments(rule: Pick<CrushRule, 'steps'>): RuleSegment[] | null {
  const out: RuleSegment[] = []
  let open: RuleSegment | null = null

  for (const s of rule.steps) {
    if (isSetOp(s)) continue
    if (s.op === 'take' && !open) open = { take: s, chooses: [] }
    else if (s.op === 'emit' && open) {
      out.push(open)
      open = null
    } else if (isChoose(s) && open) open.chooses.push(s)
    else return null
  }

  return out.length > 0 && !open ? out : null
}

/** Résout `num` contre size : 0 = size, > 0 = num, < 0 = size + num. */
export function resolveNum(num: number | undefined, size: number): number {
  const n = num ?? 0

  if (n > 0) return n
  if (n === 0) return size

  return size + n
}

/**
 * Domaine de panne d'une règle : type du premier `choose*` après le `take`.
 * `perDomain` = produit des `num` résolus (voir resolveNum) des steps
 * choose/chooseleaf qui suivent le premier, borné à size, 1 s'il n'y en a pas.
 * `size` absent (0) : `num 0` ne dit rien sur le nombre de copies et compte
 * pour 1, et un `num` négatif aussi. Sans `choose`, le domaine est `osd`.
 */
export function ruleFailureDomain(
  rule: Pick<CrushRule, 'steps'>,
  size = 0,
): { domain: string; perDomain: number; deviceClass: string | null } {
  const take = rule.steps.find(s => s.op === 'take')
  const deviceClass = take?.deviceClass ?? null
  const idx = rule.steps.findIndex(isChoose)

  if (idx < 0) return { domain: 'osd', perDomain: 1, deviceClass }

  const domain = rule.steps[idx].type || 'osd'
  let perDomain = 1

  for (const step of rule.steps.slice(idx + 1)) {
    if (isChoose(step)) perDomain *= Math.max(1, resolveNum(step.num, size))
  }

  if (size > 0) perDomain = Math.min(perDomain, size)

  return { domain, perDomain, deviceClass }
}

/**
 * Tolerance of a pool whose rule takes several buckets in turn, each with a fixed share of the copies: the stretch rule
 * of the Ceph documentation. Null for any other rule. The buckets that hold the most copies are lost first.
 */
function takenInTurnTolerance(pool: { size: number; minSize: number }, rule: CrushRule, buckets: CrushBucket[], upOsds?: ReadonlySet<number>): Tolerance | null {
  const parts = ruleSegments(rule)

  if (!parts || parts.length < 2) return null

  const byId = new Map(buckets.map(b => [b.id, b]))
  const tops = parts.map(p => buckets.find(b => b.name === p.take.item))
  const domain = tops[0]?.type ?? ''

  if (tops.some(b => b?.type !== domain) || new Set(tops).size !== tops.length) return null

  const isUp = (id: number, seen = new Set<number>()): boolean => {
    if (seen.has(id)) return false
    seen.add(id)

    const b = byId.get(id)

    if (!b) return false

    return b.type === 'osd' ? !upOsds || upOsds.has(id) : b.children.some(c => isUp(c, seen))
  }

  let left = pool.size
  let copies = 0
  const alive: number[] = []

  for (const [i, { chooses }] of parts.entries()) {
    const share = Math.min(left, chooses.reduce((n, s) => n * Math.max(0, resolveNum(s.num, pool.size)), 1))

    left -= share
    if (!isUp((tops[i] as CrushBucket).id)) continue
    alive.push(share)
    copies += share
  }

  if (left > 0) return null

  const lost = parts.length - alive.length
  let tolerated = 0

  for (const share of alive.sort((a, b) => b - a)) {
    copies -= share
    if (copies < Math.max(1, pool.minSize)) break
    tolerated++
  }

  return { level: tolerated >= 1 ? 'tolerates' : 'blocks', tolerated, domain, domains: parts.length, needed: parts.length, ...(lost > 0 && { lost }) }
}

/**
 * Tolérance d'un pool (taille et min_size viennent du pool, pas de la CRUSH map).
 * `upOsds` : OSD actifs ; un domaine qui n'en a plus aucun est déjà perdu et se déduit de ce que le pool supporte encore,
 * sauf si les autres domaines suffisent à porter toutes les copies : Ceph les y reconstruit.
 */
export function poolTolerance(pool: { size: number; minSize: number }, rule: CrushRule, buckets: CrushBucket[], upOsds?: ReadonlySet<number>): Tolerance {
  const unknown: Tolerance = { level: 'unknown', tolerated: 0, domain: '', domains: 0, needed: 0 }

  if (!isSupportedRule(rule)) return takenInTurnTolerance(pool, rule, buckets, upOsds) ?? unknown

  const { domain, perDomain, deviceClass } = ruleFailureDomain(rule, pool.size)
  const byId = new Map(buckets.map(b => [b.id, b]))
  const rootName = rule.steps.find(s => s.op === 'take')?.item
  const root = buckets.find(b => b.name === rootName)

  if (!root) return unknown

  const holdsOsd = (id: number, seen: Set<number>, among?: ReadonlySet<number>): boolean => {
    if (seen.has(id)) return false

    seen.add(id)

    const b = byId.get(id)

    if (!b) return false
    if (b.type === 'osd') return (!deviceClass || b.deviceClass === deviceClass) && (!among || among.has(id))

    return b.children.some(c => holdsOsd(c, seen, among))
  }

  // domaines atteignables depuis le bucket du take, pas toute la carte
  let domains = 0
  let lost = 0
  const visited = new Set<number>()

  const walk = (id: number) => {
    if (visited.has(id)) return

    visited.add(id)

    const b = byId.get(id)

    if (!b) return
    if (b.type === domain) {
      if (holdsOsd(b.id, new Set())) {
        domains++
        if (upOsds && !holdsOsd(b.id, new Set(), upOsds)) lost++
      }

      return
    }

    b.children.forEach(walk)
  }

  walk(root.id)

  const needed = Math.ceil(pool.size / perDomain)

  if (domains < needed) return { level: 'insufficient', tolerated: 0, domain, domains, needed }

  const tolerated = Math.max(0, Math.floor((pool.size - pool.minSize) / perDomain))

  if (lost > 0 && domains - lost < needed) {
    const left = Math.max(0, tolerated - lost)

    return { level: left >= 1 ? 'tolerates' : 'blocks', tolerated: left, domain, domains, needed, lost }
  }

  return { level: tolerated >= 1 ? 'tolerates' : 'blocks', tolerated, domain, domains, needed }
}
