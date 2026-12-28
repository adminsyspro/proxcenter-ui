// Response schemas maintained NEXT TO the allowlist entries: the allowlist is
// not reducible to a pattern plus scopes (spec D8), the generator builds the
// spec skeleton from these metadata. One module per domain.
import { BACKUP_REQUEST_SCHEMAS, BACKUP_RESPONSE_SCHEMAS } from "./backups"
import { FIREWALL_REQUEST_SCHEMAS, FIREWALL_RESPONSE_SCHEMAS } from "./firewall"
import { HA_REQUEST_SCHEMAS, HA_RESPONSE_SCHEMAS } from "./ha"
import { IDENTITY_REQUEST_SCHEMAS, IDENTITY_RESPONSE_SCHEMAS } from "./identity"
import { K8S_REQUEST_SCHEMAS, K8S_RESPONSE_SCHEMAS } from "./kubernetes"
import { MCP_REQUEST_SCHEMAS, MCP_RESPONSE_SCHEMAS } from "./mcp"
import { MONITORING_RESPONSE_SCHEMAS } from "./monitoring"
import { NETWORK_REQUEST_SCHEMAS, NETWORK_RESPONSE_SCHEMAS } from "./network"
import { POOLS_REQUEST_SCHEMAS, POOLS_RESPONSE_SCHEMAS } from "./pools"
import { STORAGE_REQUEST_SCHEMAS, STORAGE_RESPONSE_SCHEMAS } from "./storage"
import { TEMPLATE_REQUEST_SCHEMAS, TEMPLATE_RESPONSE_SCHEMAS } from "./templates"
import { TENANCY_RESPONSE_SCHEMAS } from "./tenancy"
import { TENANCY_WRITE_REQUEST_SCHEMAS, TENANCY_WRITE_RESPONSE_SCHEMAS } from "./tenancyWrite"
import { VM_REQUEST_SCHEMAS, VM_RESPONSE_SCHEMAS } from "./vms"

// Request body schemas, keyed by AllowlistEntry.requestSchemaRef. Naming
// convention: <PascalEntryId>Request. Each lists the fields its handler reads.
export const REQUEST_SCHEMAS: Record<string, Record<string, unknown>> = {
  ...VM_REQUEST_SCHEMAS,
  ...BACKUP_REQUEST_SCHEMAS,
  ...STORAGE_REQUEST_SCHEMAS,
  ...HA_REQUEST_SCHEMAS,
  ...POOLS_REQUEST_SCHEMAS,
  ...NETWORK_REQUEST_SCHEMAS,
  ...FIREWALL_REQUEST_SCHEMAS,
  ...TENANCY_WRITE_REQUEST_SCHEMAS,
  ...IDENTITY_REQUEST_SCHEMAS,
  ...TEMPLATE_REQUEST_SCHEMAS,
  ...K8S_REQUEST_SCHEMAS,
  ...MCP_REQUEST_SCHEMAS,
}

export const RESPONSE_SCHEMAS: Record<string, Record<string, unknown>> = {
  ...MONITORING_RESPONSE_SCHEMAS,
  ...VM_RESPONSE_SCHEMAS,
  ...BACKUP_RESPONSE_SCHEMAS,
  ...STORAGE_RESPONSE_SCHEMAS,
  ...HA_RESPONSE_SCHEMAS,
  ...POOLS_RESPONSE_SCHEMAS,
  ...NETWORK_RESPONSE_SCHEMAS,
  ...FIREWALL_RESPONSE_SCHEMAS,
  ...TENANCY_RESPONSE_SCHEMAS,
  ...TENANCY_WRITE_RESPONSE_SCHEMAS,
  ...IDENTITY_RESPONSE_SCHEMAS,
  ...TEMPLATE_RESPONSE_SCHEMAS,
  ...K8S_RESPONSE_SCHEMAS,
  ...MCP_RESPONSE_SCHEMAS,
}
