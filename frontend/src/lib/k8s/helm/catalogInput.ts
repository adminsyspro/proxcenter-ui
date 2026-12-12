import { NextResponse } from 'next/server'

const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/i
const VERSION = /^[0-9A-Za-z.+_-]{1,64}$/

export const CATALOG_PAGE_SIZE = 20

export const isCatalogName = (v: unknown): v is string => typeof v === 'string' && NAME.test(v)
export const isChartVersion = (v: unknown): v is string => typeof v === 'string' && VERSION.test(v)

export const invalidRequest = () => NextResponse.json({ error: 'invalid_request' }, { status: 400 })

/** A failed catalog call as an answer: the stable code at the orchestrator's status. */
export const catalogFailure = (r: { status?: number; code?: string }) => NextResponse.json({ error: r.code }, { status: r.status })
