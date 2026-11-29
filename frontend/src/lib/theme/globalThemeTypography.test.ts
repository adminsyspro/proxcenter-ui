import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import globalThemesConfig from '@configs/globalThemesConfig'
import globalThemeSignatures, { getThemeSignature, MONO_STACK, SYSTEM_FAMILIES } from '@configs/globalThemeSignatures'

import { buildSignatureTypography } from './globalThemeTypography'

describe('theme signatures', () => {
  it('cover every theme but ProxCenter', () => {
    const ids = globalThemesConfig.map(theme => theme.id).filter(id => id !== 'default')

    expect(Object.keys(globalThemeSignatures).sort()).toEqual([...ids].sort())
    expect(getThemeSignature('default')).toBeUndefined()
    expect(getThemeSignature(undefined)).toBeUndefined()
    expect(getThemeSignature('terminal')?.font.body).toBe(MONO_STACK)
  })

  it('only name fonts that the application serves itself', () => {
    const layout = readFileSync(join(__dirname, '../../app/layout.tsx'), 'utf8')
    const served = new Set(
      [...layout.matchAll(/@fontsource\/([a-z0-9-]+)\//g)].map(([, pkg]) => pkg)
    )

    const named = Object.values(globalThemeSignatures).flatMap(signature =>
      [signature.font.body, signature.font.heading]
        .filter((stack): stack is string => Boolean(stack))
        .map(stack => /^"([^"]+)"/.exec(stack)?.[1] ?? '')
    )

    for (const family of named.filter(name => !SYSTEM_FAMILIES.includes(name))) {
      expect(served).toContain(family.toLowerCase().replace(/\s+/g, '-'))
    }
  })

  it('never loads fonts from an external service', () => {
    const css = readFileSync(join(__dirname, '../../app/globals.css'), 'utf8')

    expect(css).not.toContain('fonts.googleapis.com')
  })
})

describe('buildSignatureTypography', () => {
  it('sets the body font and styles every heading with the heading font', () => {
    const { typography } = buildSignatureTypography(globalThemeSignatures.cyberpunk)

    expect(typography.fontFamily).toBe(globalThemeSignatures.cyberpunk.font.body)
    expect(typography.h1).toEqual({
      fontFamily: globalThemeSignatures.cyberpunk.font.heading,
      fontWeight: 600,
      textTransform: 'uppercase',
      letterSpacing: '0.08em'
    })
    expect(typography.h6).toEqual(typography.h1)
  })

  it('falls back on the body font for headings and leaves unset options out', () => {
    const { typography } = buildSignatureTypography({ font: { body: '"Lato", sans-serif' } })

    expect(typography.h4).toEqual({ fontFamily: '"Lato", sans-serif' })
  })
})
