/**
 * Secure notes (issue #1596) on the generic guest config route: a client
 * that rewrites the description without knowing about the secure block
 * (an API token, a script) must not wipe it. The block is re-attached, and
 * a delete of the description keeps the block alone. A body that brings
 * another block is flagged, so the route can ask for vm.notes.secure.
 *
 * Mutates `body` (already normalised by normalizeConfigIdLists).
 */
import { joinSecureBlock, looksLikeSecureBlock, splitSecureBlock } from "./block"

/**
 * Why a body's description cannot be written, or null. The route forwards
 * values as their text, so a list holding a block would be written as that
 * block while every check below, which reads strings, saw nothing: only a
 * string passes. Beside the one block that parses, nothing shaped like a
 * block is accepted either.
 */
export function descriptionProblem(body: Record<string, unknown>): string | null {
  const { description } = body
  if (description === undefined || description === null) return null
  if (typeof description !== "string") return "description must be a string"
  const { content, block } = splitSecureBlock(description)
  return looksLikeSecureBlock(block ? content : description) ? "description carries a malformed secure notes block" : null
}

export function keepSecureBlock(body: Record<string, unknown>, currentDescription: string): { changesBlock: boolean } {
  const current = splitSecureBlock(currentDescription).block

  if (typeof body.description === "string") {
    const incoming = splitSecureBlock(body.description).block
    if (incoming !== null) return { changesBlock: incoming !== current }
    if (current) body.description = joinSecureBlock(body.description, current)
    return { changesBlock: false }
  }

  if (current && typeof body.delete === "string") {
    const keys = body.delete.split(",")
    if (keys.includes("description")) {
      const rest = keys.filter(k => k !== "description")
      if (rest.length) body.delete = rest.join(",")
      else delete body.delete
      body.description = current
    }
  }
  return { changesBlock: false }
}
