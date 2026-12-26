// src/lib/orchestrator/requestBody.ts
// What a caller's JSON object may look like once sent to the orchestrator.
// Its decoder matches keys whatever their case and keeps the last one, where a
// route reads the exact key: a route therefore forwards a body rebuilt from the
// fields it knows (knownFields), and no body with two spellings of a key leaves
// (assertUnambiguousBody). Free of any import, like ./path.

/** A body refused before any call; carries the 400 the routes answer with. */
export class OrchestratorBodyError extends Error {
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'OrchestratorBodyError'
  }
}

/**
 * The known fields of an object. `true`: the value goes as it is (a scalar, a
 * list of scalars, a map whose keys are data). An object or a list of one
 * object: the value is rebuilt the same way.
 */
export interface BodyShape {
  readonly [field: string]: true | BodyShape | readonly [BodyShape]
}

type JsonObject = Record<string, any>

const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v)

const LONG_S = /\u017F/g
const KELVIN = /\u212A/g

/** A key as the orchestrator compares it: case ignored, and the two letters outside ASCII that fold into it. */
export function foldKey(key: string): string {
  return key.replace(LONG_S, 's').replace(KELVIN, 'k').toLowerCase()
}

function misspelled(key: string, field: string): OrchestratorBodyError {
  return new OrchestratorBodyError(`Field names are case sensitive: use "${field}", not "${key.slice(0, 64)}"`)
}

function shapedValue(value: unknown, shape: true | BodyShape | readonly [BodyShape], field: string): unknown {
  // A scalar or null in place of an object is left to the orchestrator's own type check.
  if (shape === true || value === null || typeof value !== 'object') return value
  if (!Array.isArray(shape)) return knownFields(value, shape as BodyShape, field)
  if (!Array.isArray(value)) throw new OrchestratorBodyError(`"${field}" must be a list`)
  return value.map(item => (item === null || typeof item !== 'object' ? item : knownFields(item, shape[0], field)))
}

/**
 * A copy of `body` holding the fields of `shape` only, at every level. Another
 * spelling of a known field is refused, an unknown field is left out.
 */
export function knownFields(body: unknown, shape: BodyShape, name = 'body'): JsonObject {
  if (!isObject(body)) throw new OrchestratorBodyError(`"${name}" must be a JSON object`)

  const fields = new Map(Object.keys(shape).map(field => [foldKey(field), field]))

  for (const key of Object.keys(body)) {
    const field = fields.get(foldKey(key))
    if (field !== undefined && field !== key) throw misspelled(key, field)
  }

  const out: JsonObject = {}
  for (const field of Object.keys(shape)) {
    if (Object.hasOwn(body, field) && body[field] !== undefined) out[field] = shapedValue(body[field], shape[field], field)
  }
  return out
}

function refusal(error: unknown): Response {
  if (!(error instanceof OrchestratorBodyError)) throw error
  return Response.json({ error: error.message }, { status: error.status })
}

/** knownFields for a route: the body to work on (untyped, as req.json() gives it), or the 400 to answer. */
export function readKnownFields(body: unknown, shape: BodyShape): { body: any } | { response: Response } {
  try {
    return { body: knownFields(body, shape) }
  } catch (error) {
    return { response: refusal(error) }
  }
}

/** Fields whose value is a map keyed by data (Helm values, bridges, nodes, connections): their keys are not field names. */
const DATA_FIELDS = new Set([
  'values', 'network_mapping', 'restore_points', 'node_filter', 'vmid_filter', 'storage_filter', 'cluster_modes', 'excluded_nodes',
  'ssh_overrides', 'sshPasswords', 'guest_macs', 'connection_policies', 'connections', 'labels', 'annotations',
])

/**
 * Refuses a body in which an object, at any depth, holds two spellings of one
 * key, or a key written with a letter that folds into ASCII. The net under the
 * routes: it cannot tell a single misspelled key, knownFields does.
 */
export function assertUnambiguousBody(body: unknown): void {
  if (Array.isArray(body)) return body.forEach(assertUnambiguousBody)
  if (!isObject(body)) return

  const seen = new Set<string>()
  for (const key of Object.keys(body)) {
    const folded = foldKey(key)
    if (seen.has(folded)) throw new OrchestratorBodyError(`The body holds two spellings of the field "${folded.slice(0, 64)}"`)
    if (folded !== key.toLowerCase() || key.includes('\u212A')) throw misspelled(key, folded)
    seen.add(folded)
    if (!DATA_FIELDS.has(key)) assertUnambiguousBody(body[key])
  }
}

/** assertUnambiguousBody for a route that relays the caller's object: the 400 to answer, or null. */
export function refuseAmbiguousBody(body: unknown): Response | null {
  try {
    assertUnambiguousBody(body)
    return null
  } catch (error) {
    return refusal(error)
  }
}
