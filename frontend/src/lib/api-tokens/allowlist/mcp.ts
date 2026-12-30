// PURE data modules: imported by BOTH the proxy (D7) and
// principal.ts (D8). NO DB access, ever.
import type { AllowlistEntry } from "./types"

// The MCP endpoint for external AI assistants (roadmap#284). mcp:use only
// opens the door: each tool asks for the read scopes of what it shows
// (lib/mcp/toolScopes).
export const MCP_ENTRIES: AllowlistEntry[] = [
  {
    id: "mcp",
    method: "POST",
    readOnly: true,
    tag: "MCP",
    pattern: "/api/v1/mcp",
    requiredScopes: ["mcp:use"],
    // The tools answer from the inventory the token sees: no request names a raw connection id.
    perimeter: "handler",
    routeFile: "src/app/api/v1/mcp/route.ts",
    summary: "Model Context Protocol endpoint for AI assistants",
    description:
      "Streamable HTTP endpoint of the Model Context Protocol (JSON-RPC 2.0), without a session. Read only: tools/list answers the tools the token may use, tools/call runs one. A tool needs the read scopes of what it shows, on top of mcp:use. Not available to a vDC tenant (404). Meant for an MCP client, not for direct calls.",
    requestSchemaRef: "McpRequest",
    responseSchemaRef: "McpResponse",
  },
]
