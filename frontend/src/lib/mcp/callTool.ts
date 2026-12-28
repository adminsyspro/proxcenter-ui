// Runs one catalog tool for an MCP client (roadmap#284): the rights of the
// token, its budget, the tool, and one audit row. Never throws: whatever
// happens is an answer the assistant can read.
import { creatorStillHolds } from "@/lib/api-tokens/creatorCheck"
import { isCreatorCheckedScope } from "@/lib/api-tokens/scopes"
import { audit } from "@/lib/audit"
import type { Principal } from "@/lib/auth/principal"
import { cephAllowedForCaller } from "@/lib/ceph/tenantGuard"
import { buildToolContext, READ_ONLY_TOOLS } from "@/lib/tools/catalog"
import { invokeTool } from "@/lib/tools/invoke"
import { collectInventorySnapshot } from "@/lib/tools/snapshot"
import type { CatalogTool } from "@/lib/tools/types"

import { auditsRefusal, toolBudget, toolCallWait } from "./budget"
import { TOOL_SCOPES } from "./toolScopes"

/** The tools MCP offers, in catalog order. */
export const MCP_TOOLS: readonly CatalogTool[] = READ_ONLY_TOOLS.filter(tool => Object.hasOwn(TOOL_SCOPES, tool.name))

/** Past it the answer is cut: an assistant narrows its question better than it reads 100 kB. */
export const MAX_RESULT_CHARS = 60_000
const MAX_AUDITED_ARGUMENT_CHARS = 200
const MAX_AUDITED_ARGUMENTS = 10

export type ToolAnswer = { text: string; isError: boolean }

/**
 * Whether the token may use the tool now: it carries every scope of the tool,
 * and whoever answers for it still holds them (the service account for each
 * scope, the creator for the ones checked against him), as on the REST routes.
 */
export async function mayUseTool(principal: Principal, tool: CatalogTool): Promise<boolean> {
  const scopes = TOOL_SCOPES[tool.name]
  if (!scopes || !principal.tokenId || !scopes.every(scope => principal.scopes?.includes(scope))) return false
  const token = {
    tokenId: principal.tokenId,
    tenantId: principal.tenantId,
    creatorUserId: principal.creatorUserId ?? null,
    serviceAccountId: principal.serviceAccountId ?? null,
    connectionIds: principal.connectionIds,
  }
  for (const scope of scopes) {
    if (!principal.serviceAccountId && !isCreatorCheckedScope(scope)) continue
    if (!(await creatorStillHolds(token, scope))) return false
  }
  return true
}

/** The tools the token may use now, in catalog order. */
export async function usableTools(principal: Principal): Promise<CatalogTool[]> {
  const verdicts = await Promise.all(MCP_TOOLS.map(tool => mayUseTool(principal, tool)))
  return MCP_TOOLS.filter((_tool, i) => verdicts[i])
}

/** The public address of this ProxCenter, as the installer sets it. */
function publicOrigin(): string | null {
  try {
    return new URL(process.env.APP_URL || process.env.NEXTAUTH_URL || "").origin
  } catch {
    return null
  }
}

function serialise(value: unknown): string {
  const origin = publicOrigin()
  // The tools give paths of the interface, for the in-app chat: a path is a
  // dead link anywhere else, so it takes the address of ProxCenter or goes.
  const text = JSON.stringify(value ?? null, (key, v) => {
    if (key !== "cockpitLink" || typeof v !== "string" || !v.startsWith("/")) return v
    return origin ? origin + v : undefined
  })
  if (text.length <= MAX_RESULT_CHARS) return text
  return `${text.slice(0, MAX_RESULT_CHARS)}\n[cut: ${text.length - MAX_RESULT_CHARS} more characters. Ask again with a smaller limit, or name a cluster.]`
}

function auditedArguments(args: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(args).slice(0, MAX_AUDITED_ARGUMENTS).map(([key, value]) => [
      key.slice(0, MAX_AUDITED_ARGUMENT_CHARS),
      (typeof value === "string" ? value : JSON.stringify(value) ?? "").slice(0, MAX_AUDITED_ARGUMENT_CHARS),
    ]),
  )
}

type Outcome = ToolAnswer & { outcome: string }

const refusal = (outcome: string, text: string): Outcome => ({ outcome, text, isError: true })

async function run(principal: Principal, name: string, args: Record<string, unknown>): Promise<Outcome> {
  const tool = MCP_TOOLS.find(t => t.name === name)
  if (!tool) return refusal("unknown-tool", "Unknown tool. Call tools/list for the tools of this token.")
  if (!(await mayUseTool(principal, tool))) {
    return refusal("not-allowed", `This token may not use ${tool.name}. It needs the scopes: ${TOOL_SCOPES[tool.name].join(", ")}, held by its account.`)
  }

  const wait = toolCallWait(principal.tokenId as string)
  if (wait > 0) return refusal("budget", `This token calls tools too often. Try again in ${wait} s.`)

  const budget = toolBudget(principal.tokenId as string)
  const snapshot = await collectInventorySnapshot()
  const result = await invokeTool(tool, args, {
    ...buildToolContext(snapshot, principal.tenantId, "en"),
    cephVisible: await cephAllowedForCaller(),
    pveBudget: budget,
    external: true,
  })
  // First: a tool that lost a read to the budget may still have answered, with a hole in it.
  if (budget.refusal) return refusal("budget", budget.refusal.message)
  if (result.ok) return { outcome: "ok", text: serialise(result.value), isError: false }
  // A failure may quote Proxmox or the database: invokeTool logged it, the client gets no detail.
  if (result.error === "failed") return refusal("failed", `${tool.name} could not answer. The ProxCenter log has the details.`)
  return refusal(result.error, result.message)
}

export async function callTool(principal: Principal, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const startedAt = Date.now()
  let result: Outcome
  try {
    result = await run(principal, name, args)
  } catch (e) {
    console.error("[mcp] tool call failed:", e)
    result = refusal("failed", "The call failed. The ProxCenter log has the details.")
  }
  // A looping agent collects these by the hundred: one row a minute says as much.
  if (result.outcome === "budget" && !auditsRefusal(principal.tokenId as string)) return { text: result.text, isError: true }
  try {
    await audit({
      action: "apitoken.mcp_call",
      category: "api_tokens",
      resourceType: "api_token",
      resourceId: principal.tokenId,
      apiTokenId: principal.tokenId,
      tenantId: principal.tenantId,
      status: result.isError ? "failure" : "success",
      details: {
        tool: name.slice(0, MAX_AUDITED_ARGUMENT_CHARS),
        outcome: result.outcome,
        durationMs: Date.now() - startedAt,
        arguments: auditedArguments(args),
      },
    })
  } catch (e) {
    console.error("[mcp] audit failed:", (e as Error)?.message ?? e)
  }
  return { text: result.text, isError: result.isError }
}
