import { describe, expect, it } from 'vitest'

import { sameServer, savedSecretUse } from './savedSecret'

describe('sameServer', () => {
  it('compares scheme, host and port, default ports filled in', () => {
    expect(sameServer('ldaps://DC.lab', 'ldaps://dc.lab:636/')).toBe(true)
    expect(sameServer('ldap://dc.lab', 'ldap://dc.lab:389')).toBe(true)
    expect(sameServer('https://idp.lab/a', 'https://idp.lab:443/b')).toBe(true)
  })

  it('tells another scheme, host or port apart, and an address it cannot read', () => {
    expect(sameServer('ldaps://dc.lab', 'ldap://dc.lab')).toBe(false)
    expect(sameServer('ldap://dc.lab', 'ldap://dc.lab.example')).toBe(false)
    expect(sameServer('ldap://dc.lab', 'ldap://dc.lab:1389')).toBe(false)
    expect(sameServer('https://idp.lab', 'https://idp.lab@other.example')).toBe(false)
    expect(sameServer('', '')).toBe(false)
    expect(sameServer(null, 'https://idp.lab')).toBe(false)
  })
})

describe('savedSecretUse', () => {
  it('keeps the secret while every address is one it was saved for', () => {
    expect(savedSecretUse(['https://idp.lab', null], ['https://idp.lab/realm', 'https://idp.lab/token'])).toBe('keep')
  })

  it('asks for it again when one address is new', () => {
    expect(savedSecretUse(['https://idp.lab', null], ['https://idp.lab', 'https://other.example/token'])).toBe('retype')
  })

  it('drops it when no address is left', () => {
    expect(savedSecretUse(['https://idp.lab'], ['', null])).toBe('drop')
  })
})
