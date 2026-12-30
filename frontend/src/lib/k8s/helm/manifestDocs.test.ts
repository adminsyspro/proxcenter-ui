import { describe, it, expect } from 'vitest'
import { manifestDocuments, manifestFits, MAX_DOCUMENT_TOKENS } from './manifestDocs'

const config = (i: number) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm-${i}\ndata:\n  a: "b"\n`

describe('manifestFits', () => {
  it('takes a large manifest made of ordinary objects', () => {
    expect(manifestFits(Array.from({ length: 6_000 }, (_, i) => config(i)).join('---\n'))).toBe(true)
  })
  it('counts a block of text as one value, however long', () => {
    expect(manifestFits(`kind: ConfigMap\ndata:\n  board.json: |\n${'    {"a": [1, 2, 3]},\n'.repeat(200_000)}`)).toBe(true)
  })
  it('refuses one object of too many values', () => {
    expect(manifestFits('- a\n'.repeat(MAX_DOCUMENT_TOKENS))).toBe(false)
    expect(manifestFits(`${config(1)}---\n[${'{},'.repeat(MAX_DOCUMENT_TOKENS / 2)}]`)).toBe(false)
  })
  it('refuses too many values in all, each object being small', () => {
    expect(manifestFits('---\n- a\n- b\n- c\n- d\n'.repeat(400_000))).toBe(false)
  })
})

describe('manifestDocuments', () => {
  it('gives the objects one after the other', () => {
    expect([...manifestDocuments(`---\n# Source: a\n${config(1)}---\n${config(2)}`)].map(d => (d.toJS() as any).metadata.name)).toEqual(['cm-1', 'cm-2'])
  })
  it('gives nothing for an empty text', () => {
    expect([...manifestDocuments('')]).toEqual([])
  })
})
