// The MCP endpoint speaks JSON-RPC 2.0; its messages are specified by the
// protocol (modelcontextprotocol.io), not here.
export const MCP_REQUEST_SCHEMAS: Record<string, Record<string, unknown>> = {
  McpRequest: {
    type: "object",
    description: "One JSON-RPC 2.0 message of the Model Context Protocol. Batches are refused.",
    required: ["jsonrpc", "method"],
    properties: {
      jsonrpc: { type: "string", enum: ["2.0"] },
      id: { type: ["string", "integer"] },
      method: { type: "string", description: "initialize, tools/list, tools/call..." },
      params: { type: "object" },
    },
  },
}

export const MCP_RESPONSE_SCHEMAS: Record<string, Record<string, unknown>> = {
  McpResponse: {
    type: "object",
    description: "The JSON-RPC 2.0 answer. A client that accepts text/event-stream may receive it as one event.",
    properties: {
      jsonrpc: { type: "string", enum: ["2.0"] },
      id: { type: ["string", "integer"] },
      result: { type: "object" },
      error: { type: "object", properties: { code: { type: "integer" }, message: { type: "string" } } },
    },
  },
}
