import { describe, expect, it } from 'vitest'

import { ALL_SCOPE_IDS, expandScopes, READ_SCOPE_IDS } from '@/lib/api-tokens/scopes'
import { TOOL_CATALOG } from '@/lib/tools/catalog'

import { MCP_TOOLS } from './callTool'
import { opensATool, TOOL_SCOPES, TOOLS_NOT_OFFERED } from './toolScopes'

describe('scopes of the MCP tools', () => {
  it('decides on every tool of the catalog: a new one is offered with its scopes, or left out with a reason', () => {
    const decided = [...Object.keys(TOOL_SCOPES), ...Object.keys(TOOLS_NOT_OFFERED)].sort()
    expect(decided).toEqual(TOOL_CATALOG.map(t => t.name).sort())
  })

  it('offers 24 tools, all read-only, 23 of them within reach of the read scopes', () => {
    expect(MCP_TOOLS).toHaveLength(24)
    expect(MCP_TOOLS.every(t => t.readOnly)).toBe(true)
    const beyondRead = MCP_TOOLS.filter(t => !TOOL_SCOPES[t.name].every(s => READ_SCOPE_IDS.includes(s)))
    expect(beyondRead.map(t => t.name)).toEqual(['list_migrations'])
  })

  it('asks vms:read of every tool that counts guests, and nodes:read of every one that reports on hosts', () => {
    // Without them these tools answer "0 unprotected", "no failed task"... for what the token cannot see.
    for (const tool of ['get_backup_coverage', 'get_capacity', 'get_ha_status', 'list_tasks', 'list_changes', 'list_alerts', 'get_drs_status', 'get_site_recovery_status']) {
      expect(TOOL_SCOPES[tool], tool).toContain('vms:read')
    }
    for (const tool of ['list_alerts', 'list_tasks', 'get_drs_status', 'rank_storage', 'get_capacity']) expect(TOOL_SCOPES[tool], tool).toContain('nodes:read')
  })

  it('tells the scopes that open a tool from those that open none', () => {
    for (const scopes of [[], ['mcp:use'], ['mcp:use', 'backups:read', 'alerts:read', 'storage:read', 'users:read']]) expect(opensATool(scopes)).toBe(false)
    for (const scope of ['vms:read', 'nodes:read']) expect(opensATool(['mcp:use', scope])).toBe(true)
  })

  it('never opens a tool on mcp:use alone', () => {
    for (const [tool, scopes] of Object.entries(TOOL_SCOPES)) {
      expect(scopes.length, tool).toBeGreaterThan(0)
      for (const scope of scopes) {
        expect(ALL_SCOPE_IDS, tool).toContain(scope)
        expect(expandScopes([scope]).size, `${tool}: ${scope}`).toBeGreaterThan(0)
      }
    }
  })
})
