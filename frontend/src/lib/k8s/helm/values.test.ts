import { describe, it, expect } from 'vitest'
import { coalesceValues } from './values'

describe('coalesceValues', () => {
  it('merges maps key by key, the user-supplied value winning', () => {
    const defaults = { replicaCount: 1, image: { repository: 'nginx', tag: '1.27' }, auth: { user: 'admin' }, list: [1, 2] }
    const supplied = { image: { tag: '1.29' }, list: [3], extra: true }
    expect(coalesceValues(defaults, supplied)).toEqual({ replicaCount: 1, image: { repository: 'nginx', tag: '1.29' }, auth: { user: 'admin' }, list: [3], extra: true })
  })
  it('drops a default the user set to null, and nulls of their own', () => {
    expect(coalesceValues({ a: 1, b: { c: 2, d: 3 } }, { a: null, b: { d: null }, e: null })).toEqual({ b: { c: 2 } })
    expect(coalesceValues({ a: null }, {})).toEqual({})
  })
  it('replaces a map by a scalar and the reverse', () => {
    expect(coalesceValues({ a: { b: 1 } }, { a: 'flat' })).toEqual({ a: 'flat' })
    expect(coalesceValues({ a: 'flat' }, { a: { b: 1 } })).toEqual({ a: { b: 1 } })
  })
  it('takes anything that is not a map as empty', () => {
    expect(coalesceValues(null, undefined)).toEqual({})
    expect(coalesceValues([1], { a: 1 })).toEqual({ a: 1 })
  })
})
