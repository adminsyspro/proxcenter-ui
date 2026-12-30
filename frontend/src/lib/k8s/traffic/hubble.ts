// Hubble's flows, read from Hubble Relay's gRPC API (observer.Observer/
// GetFlows): the request asks for the latest flows, optionally around one
// namespace, and each answer is decoded into the few fields the traffic view
// shows. Field numbers are those of cilium/api/v1/flow/flow.proto and
// observer/observer.proto; fields not listed are skipped. Pure: no I/O.

import { Message, Writer } from './protobuf'

export const GET_FLOWS_PATH = '/observer.Observer/GetFlows'

export type Verdict = 'forwarded' | 'dropped' | 'error' | 'audit' | 'redirected' | 'traced' | 'translated' | 'unknown'
const VERDICTS: Verdict[] = ['unknown', 'forwarded', 'dropped', 'error', 'audit', 'redirected', 'traced', 'translated']

export interface FlowEndpoint {
  namespace: string
  pod: string
  /** The owning workload (Deployment, StatefulSet, DaemonSet...), when Cilium knows it. */
  workload?: { name: string; kind: string }
  /** Cilium's reserved identity (world, host, remote-node, kube-apiserver, health, ingress...), for what is no pod. */
  reserved?: string
  ip: string
  /** DNS names Hubble saw resolved to this address. */
  names: string[]
  /** The Service the traffic was addressed to, when it went through one. */
  service?: string
  /** The pod's labels as Cilium knows them ("k8s:app=cart"), to tell which policies select it. */
  labels: string[]
}

export interface Flow {
  /** Unix milliseconds. */
  time: number
  verdict: Verdict
  dropReason?: string
  /** True for the reply direction of a connection, false for the request, undefined when Hubble cannot tell. */
  isReply?: boolean
  protocol: string
  port?: number
  source: FlowEndpoint
  destination: FlowEndpoint
  /** Network policies that denied the flow (namespace/name). */
  deniedBy: string[]
  http?: { code: number; method: string; latencyMs?: number }
  node: string
}

/** GetFlowsRequest: the last `number` flows, or only those touching `namespace` (as source or destination). */
export function getFlowsRequest(number: number, namespace?: string): Uint8Array {
  const w = new Writer().varint(1, number)
  if (namespace) {
    // Two whitelist filters are OR-ed: flows from the namespace, or to it.
    w.message(6, new Writer().string(2, `${namespace}/`))
    w.message(6, new Writer().string(4, `${namespace}/`))
  }
  const mask = new Writer()
  for (const path of FIELD_MASK) mask.string(1, path)
  w.message(10, mask)
  return w.finish()
}

/** Only the fields decodeFlow reads travel: about a third of a full flow. */
export const FIELD_MASK = [
  'time', 'verdict', 'drop_reason', 'drop_reason_desc', 'IP', 'l4', 'source', 'destination', 'node_name',
  'source_names', 'destination_names', 'l7', 'is_reply', 'source_service', 'destination_service',
  'egress_denied_by', 'ingress_denied_by',
]

const DROP_REASONS: Record<number, string> = {
  0: 'DROP_REASON_UNKNOWN',
  130: 'INVALID_SOURCE_MAC',
  131: 'INVALID_DESTINATION_MAC',
  132: 'INVALID_SOURCE_IP',
  133: 'POLICY_DENIED',
  134: 'INVALID_PACKET_DROPPED',
  135: 'CT_TRUNCATED_OR_INVALID_HEADER',
  136: 'CT_MISSING_TCP_ACK_FLAG',
  137: 'CT_UNKNOWN_L4_PROTOCOL',
  138: 'CT_CANNOT_CREATE_ENTRY_FROM_PACKET',
  139: 'UNSUPPORTED_L3_PROTOCOL',
  140: 'MISSED_TAIL_CALL',
  141: 'ERROR_WRITING_TO_PACKET',
  142: 'UNKNOWN_L4_PROTOCOL',
  143: 'UNKNOWN_ICMPV4_CODE',
  144: 'UNKNOWN_ICMPV4_TYPE',
  145: 'UNKNOWN_ICMPV6_CODE',
  146: 'UNKNOWN_ICMPV6_TYPE',
  147: 'ERROR_RETRIEVING_TUNNEL_KEY',
  148: 'ERROR_RETRIEVING_TUNNEL_OPTIONS',
  149: 'INVALID_GENEVE_OPTION',
  150: 'UNKNOWN_L3_TARGET_ADDRESS',
  151: 'STALE_OR_UNROUTABLE_IP',
  152: 'NO_MATCHING_LOCAL_CONTAINER_FOUND',
  153: 'ERROR_WHILE_CORRECTING_L3_CHECKSUM',
  154: 'ERROR_WHILE_CORRECTING_L4_CHECKSUM',
  155: 'CT_MAP_INSERTION_FAILED',
  156: 'INVALID_IPV6_EXTENSION_HEADER',
  157: 'IP_FRAGMENTATION_NOT_SUPPORTED',
  158: 'SERVICE_BACKEND_NOT_FOUND',
  160: 'NO_TUNNEL_OR_ENCAPSULATION_ENDPOINT',
  161: 'FAILED_TO_INSERT_INTO_PROXYMAP',
  162: 'REACHED_EDT_RATE_LIMITING_DROP_HORIZON',
  163: 'UNKNOWN_CONNECTION_TRACKING_STATE',
  164: 'LOCAL_HOST_IS_UNREACHABLE',
  165: 'NO_CONFIGURATION_AVAILABLE_TO_PERFORM_POLICY_DECISION',
  166: 'UNSUPPORTED_L2_PROTOCOL',
  167: 'NO_MAPPING_FOR_NAT_MASQUERADE',
  168: 'UNSUPPORTED_PROTOCOL_FOR_NAT_MASQUERADE',
  169: 'FIB_LOOKUP_FAILED',
  170: 'ENCAPSULATION_TRAFFIC_IS_PROHIBITED',
  171: 'INVALID_IDENTITY',
  172: 'UNKNOWN_SENDER',
  173: 'NAT_NOT_NEEDED',
  174: 'IS_A_CLUSTERIP',
  175: 'FIRST_LOGICAL_DATAGRAM_FRAGMENT_NOT_FOUND',
  176: 'FORBIDDEN_ICMPV6_MESSAGE',
  177: 'DENIED_BY_LB_SRC_RANGE_CHECK',
  178: 'SOCKET_LOOKUP_FAILED',
  179: 'SOCKET_ASSIGN_FAILED',
  180: 'PROXY_REDIRECTION_NOT_SUPPORTED_FOR_PROTOCOL',
  181: 'POLICY_DENY',
  182: 'VLAN_FILTERED',
  183: 'INVALID_VNI',
  184: 'INVALID_TC_BUFFER',
  185: 'NO_SID',
  186: 'MISSING_SRV6_STATE',
  187: 'NAT46',
  188: 'NAT64',
  189: 'AUTH_REQUIRED',
  190: 'CT_NO_MAP_FOUND',
  191: 'SNAT_NO_MAP_FOUND',
  192: 'INVALID_CLUSTER_ID',
  193: 'UNSUPPORTED_PROTOCOL_FOR_DSR_ENCAP',
  194: 'NO_EGRESS_GATEWAY',
  195: 'UNENCRYPTED_TRAFFIC',
  196: 'TTL_EXCEEDED',
  197: 'NO_NODE_ID',
  198: 'DROP_RATE_LIMITED',
  199: 'IGMP_HANDLED',
  200: 'IGMP_SUBSCRIBED',
  201: 'MULTICAST_HANDLED',
  202: 'DROP_HOST_NOT_READY',
  203: 'DROP_EP_NOT_READY',
  204: 'DROP_NO_EGRESS_IP',
  205: 'DROP_PUNT_PROXY',
  207: 'DROP_FRAG_NOT_FOUND_WORLD'
}

/** POLICY_DENIED becomes "Policy denied": Cilium's own wording, made readable. */
export function dropReasonName(code: number): string {
  const name = DROP_REASONS[code]
  if (!name) return `Drop reason ${code}`
  const words = name.toLowerCase().replaceAll('_', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function endpoint(ep: Message | null, ip: string, names: string[], service: Message | null): FlowEndpoint {
  const labels = ep?.strings(4) ?? []
  const reserved = labels.find(l => l.startsWith('reserved:'))?.slice('reserved:'.length)
  const wl = ep?.messages(6)[0]
  const out: FlowEndpoint = { namespace: ep?.string(3) ?? '', pod: ep?.string(5) ?? '', ip, names, labels }
  if (wl?.string(1)) out.workload = { name: wl.string(1), kind: wl.string(2) }
  if (reserved && !out.pod) out.reserved = reserved
  const svc = service?.string(1)
  if (svc) out.service = service?.string(2) ? `${service.string(2)}/${svc}` : svc
  return out
}

const L4: Record<number, string> = { 1: 'TCP', 2: 'UDP', 3: 'ICMPv4', 4: 'ICMPv6', 5: 'SCTP', 6: 'VRRP', 7: 'IGMP' }

function layer4(l4: Message | null): { protocol: string; port?: number } {
  if (!l4) return { protocol: '' }
  for (const no of [1, 2, 5, 3, 4, 6, 7]) {
    const m = l4.message(no)
    if (!m) continue
    // TCP, UDP and SCTP carry ports (destination = field 2); ICMP a type.
    return no <= 2 || no === 5 ? { protocol: L4[no], port: m.int(2) || undefined } : { protocol: L4[no] }
  }
  return { protocol: '' }
}

function policyNames(list: Message[]): string[] {
  return list.map(p => (p.string(2) ? `${p.string(2)}/${p.string(1)}` : p.string(1))).filter(Boolean)
}

/** A Flow message. */
export function decodeFlow(buf: Uint8Array): Flow {
  const f = new Message(buf)
  const ts = f.message(1)
  const ip = f.message(5)
  const { protocol, port } = layer4(f.message(6))
  const verdict = VERDICTS[f.int(2)] ?? 'unknown'
  const out: Flow = {
    time: ts ? ts.int(1) * 1000 + Math.floor(ts.int(2) / 1e6) : 0,
    verdict,
    protocol,
    source: endpoint(f.message(8), ip?.string(1) ?? '', f.strings(13), f.message(20)),
    destination: endpoint(f.message(9), ip?.string(2) ?? '', f.strings(14), f.message(21)),
    deniedBy: [...policyNames(f.messages(21004)), ...policyNames(f.messages(21005))],
    node: f.string(11),
  }
  if (port) out.port = port
  if (verdict === 'dropped') {
    const code = f.int(25) || f.int(3)
    out.dropReason = dropReasonName(code)
  }
  const reply = f.message(26)
  if (reply) out.isReply = reply.bool(1)
  const l7 = f.message(15)
  const http = l7?.message(101)
  if (http) {
    out.http = { code: http.int(1), method: http.string(2) }
    const ns = l7?.int(2)
    if (ns) out.http.latencyMs = Math.round(ns / 1e4) / 100
  }
  return out
}

/** A GetFlowsResponse: its flow, or null for the node status and lost-events messages. */
export function decodeResponse(buf: Uint8Array): { flow: Flow | null; lost: number } {
  const r = new Message(buf)
  const flow = r.bytes(1)
  if (flow) return { flow: decodeFlow(flow), lost: 0 }
  const lost = r.message(3)
  return { flow: null, lost: lost ? lost.int(2) : 0 }
}
