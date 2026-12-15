// Read-only Open vSwitch probes of the Network Flows agents, built here so the
// SSH catalog (lib/ssh/catalog/specs) generates its shapes from the very
// commands the probe sends (roadmap#107).

import { asRoot } from '@/lib/ssh/sudo'

export const OVS_LIST_BRIDGES = `${asRoot('ovs-vsctl list-br')} 2>/dev/null || true`
export const OVS_WHICH_AND_LIST = `which ovs-vsctl 2>/dev/null && ${asRoot('ovs-vsctl list-br')}`
export const OVS_VERSION = `${asRoot('ovs-vsctl --version')} 2>/dev/null | head -1 || true`
export const OVS_SFLOW_SETTINGS = `${asRoot('ovs-vsctl list sflow')} 2>/dev/null | grep -E 'targets|agent|sampling|polling' || true`
export const IP_LINK_LIST = 'ip -o link 2>/dev/null'
