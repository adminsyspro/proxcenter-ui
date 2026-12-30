import { describe, expect, it } from 'vitest'

import { QuotaUnverifiableError } from './quota'
import { quotaUnverifiableResponse } from './quotaHttp'

describe('quotaUnverifiableResponse', () => {
  it('answers 503 with the code for a quota that cannot be verified', async () => {
    const res = quotaUnverifiableResponse(new QuotaUnverifiableError())

    expect(res?.status).toBe(503)
    expect(await res?.json()).toEqual({
      error: 'The quota of this virtual datacenter cannot be verified right now. Please retry in a moment.',
      code: 'VDC_QUOTA_UNVERIFIABLE',
    })
  })

  it('leaves any other error to the caller', () => {
    expect(quotaUnverifiableResponse(new Error('x'))).toBeNull()
  })
})
