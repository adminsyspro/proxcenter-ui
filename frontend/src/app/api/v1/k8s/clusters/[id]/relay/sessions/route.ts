export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { listRelaySessions } from '@/lib/k8s/relay/sessions'
import { pageOf, requireRelayAdmin } from '../access'

type Ctx = { params: Promise<{ id: string }> }

/**
 * The sessions of the cluster's kubectl relay, for its administrators:
 * ?state=active (default) for the tokens in use with the calls they hold
 * open on any orchestrator, ?state=past for those expired or taken back.
 */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireRelayAdmin(id)
  if (!gate.ok) return gate.response
  const url = new URL(req.url)
  const state = url.searchParams.get('state') === 'past' ? 'past' : 'active'
  const { page, pageSize } = pageOf(url)
  const r = await listRelaySessions(id, state, page, pageSize)
  return NextResponse.json({
    enabled: gate.cluster.relayEnabled, retentionDays: gate.cluster.relayRetentionDays, state, page, ...r,
  }, { headers: { 'Cache-Control': 'no-store' } })
}
