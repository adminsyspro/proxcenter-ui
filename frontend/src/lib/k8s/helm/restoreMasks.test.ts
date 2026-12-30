import { describe, it, expect } from 'vitest'
import { MASK_RE } from './overrides'
import { maskValue } from './redact'
import { restoreMasks } from './restoreMasks'

const MASK = '[redacted:0a1b2c3d]'

describe('MASK_RE', () => {
  it('matches what maskValue produces, and nothing around it', () => {
    expect(MASK_RE.test(maskValue('s3cret'))).toBe(true)
    expect(MASK_RE.test(`${MASK}x`)).toBe(false)
    expect(MASK_RE.test('[redacted:0A1B2C3D]')).toBe(false)
  })
})

describe('restoreMasks', () => {
  it('puts the real value back where the mask is, whatever its hex', () => {
    expect(restoreMasks({ adminPassword: MASK }, { adminPassword: 's3cret' })).toEqual({ ok: true, values: { adminPassword: 's3cret' } })
    expect(restoreMasks({ adminPassword: '[redacted:ffffffff]' }, { adminPassword: 's3cret' })).toEqual({ ok: true, values: { adminPassword: 's3cret' } })
  })
  it('restores a masked number as the number', () => {
    expect(restoreMasks({ db: { port: 1, token: MASK } }, { db: { token: 1234 } })).toEqual({ ok: true, values: { db: { port: 1, token: 1234 } } })
  })
  it('restores a value masked because its parent is sensitive', () => {
    expect(restoreMasks({ auth: { user: MASK } }, { auth: { user: 'admin' } })).toEqual({ ok: true, values: { auth: { user: 'admin' } } })
  })
  it('refuses a mask moved to a key that is not masked', () => {
    expect(restoreMasks({ note: MASK }, { adminPassword: 's3cret', note: 'x' })).toEqual({ ok: false, error: 'mask_misplaced', path: 'note' })
  })
  it('refuses a mask at a path real does not have', () => {
    expect(restoreMasks({ adminPassword: MASK }, {})).toEqual({ ok: false, error: 'mask_misplaced', path: 'adminPassword' })
    expect(restoreMasks({ db: { password: MASK } }, { db: 'x' })).toEqual({ ok: false, error: 'mask_misplaced', path: 'db.password' })
    expect(restoreMasks({ auth: MASK }, { auth: { token: 't' } })).toEqual({ ok: false, error: 'mask_misplaced', path: 'auth' })
  })
  it('refuses a mask where real holds an empty value, which is never masked', () => {
    expect(restoreMasks({ password: MASK }, { password: '' })).toEqual({ ok: false, error: 'mask_misplaced', path: 'password' })
    expect(restoreMasks({ password: MASK }, { password: null })).toEqual({ ok: false, error: 'mask_misplaced', path: 'password' })
  })
  it('restores under a list of the same length', () => {
    const real = { users: [{ name: 'a', password: 'p' }, { name: 'b', password: 'q' }] }
    expect(restoreMasks({ users: [{ name: 'a', password: MASK }, { name: 'c', password: MASK }] }, real)).toEqual({
      ok: true,
      values: { users: [{ name: 'a', password: 'p' }, { name: 'c', password: 'q' }] },
    })
    expect(restoreMasks({ tokens: [MASK, 'clear'] }, { tokens: ['t1', 't2'] })).toEqual({ ok: true, values: { tokens: ['t1', 'clear'] } })
  })
  it('refuses a mask under a list of another length, at the list path', () => {
    expect(restoreMasks({ users: [{ password: MASK }, { password: 'x' }] }, { users: [{ password: 'p' }] })).toEqual({ ok: false, error: 'mask_misplaced', path: 'users' })
    expect(restoreMasks({ users: [{ password: MASK }] }, { users: { password: 'p' } })).toEqual({ ok: false, error: 'mask_misplaced', path: 'users' })
    expect(restoreMasks({ a: { l: [[MASK]] } }, { a: { l: [['x', 'y']] } })).toEqual({ ok: false, error: 'mask_misplaced', path: 'a.l[0]' })
  })
  it('lets a list without masks through whatever its length', () => {
    expect(restoreMasks({ users: [{ password: 'new' }, { password: 'x' }] }, { users: [{ password: 'p' }] })).toEqual({ ok: true, values: { users: [{ password: 'new' }, { password: 'x' }] } })
  })
  it('passes a clear value at a sensitive key as it is', () => {
    expect(restoreMasks({ adminPassword: 'typed-by-user', n: null, l: [] }, { adminPassword: 's3cret' })).toEqual({ ok: true, values: { adminPassword: 'typed-by-user', n: null, l: [] } })
  })
  it('names the path with dots and indices, quoting keys that hold a dot or a bracket', () => {
    expect(restoreMasks({ a: { b: [0, 1, { c: MASK }] } }, { a: { b: [0, 1, { c: 'x' }] } })).toEqual({ ok: false, error: 'mask_misplaced', path: 'a.b[2].c' })
    expect(restoreMasks({ 'x.y': { 'k[0]': MASK } }, {})).toEqual({ ok: false, error: 'mask_misplaced', path: '["x.y"]["k[0]"]' })
  })
  it('does not read a mask target through the prototype', () => {
    expect(restoreMasks({ toString: MASK }, {})).toEqual({ ok: false, error: 'mask_misplaced', path: 'toString' })
  })
  it('does not change its inputs', () => {
    const delta = { a: { password: MASK }, l: [{ token: MASK }] }
    const real = { a: { password: 'p' }, l: [{ token: 't' }] }
    const before = structuredClone(delta)
    restoreMasks(delta, real)
    expect(delta).toEqual(before)
  })
})
