// The objects of a release's manifest, read one after the other. A few KiB of
// a release secret can hold a manifest of millions of values, and each costs
// some 200 to 450 bytes once read: they are counted first, which costs nothing
// to keep. A block of text is one value, so a manifest full of dashboards or
// certificates counts for little.

import { Composer, CST, Lexer, Parser, type Document } from 'yaml'

/** The parts of one object: a 1 MiB CustomResourceDefinition has about 200,000. */
export const MAX_DOCUMENT_TOKENS = 500_000
/** Of the whole manifest: some 10 MiB of ordinary objects. */
const MAX_MANIFEST_TOKENS = 4_000_000

/** Whether a manifest can be read without weighing on the process. */
export function manifestFits(manifest: string): boolean {
  let all = 0
  let own = 0
  for (const token of new Lexer().lex(manifest)) {
    if (token === CST.DOCUMENT) own = 0
    if (++own > MAX_DOCUMENT_TOKENS || ++all > MAX_MANIFEST_TOKENS) return false
  }
  return true
}

/** The objects of a manifest that fits. Keep none: only one is meant to be held at a time. */
export function manifestDocuments(manifest: string): Generator<Document.Parsed> {
  return new Composer().compose(new Parser().parse(manifest))
}
