// src/lib/vdc/quotaErrors.ts
// Kept apart from quota.ts so the routes' tests, which mock quota.ts whole,
// still meet the real class.

/**
 * The quota of a vDC could not be read (its pool, or a storage tier the
 * operation draws on), so the operation is refused rather than let through
 * as if nothing were used. The message names nothing of the cluster: the
 * detail goes to the server log.
 */
export class QuotaUnverifiableError extends Error {
  readonly code = 'VDC_QUOTA_UNVERIFIABLE'

  constructor() {
    super('The quota of this virtual datacenter cannot be verified right now. Please retry in a moment.')
    this.name = 'QuotaUnverifiableError'
  }
}
