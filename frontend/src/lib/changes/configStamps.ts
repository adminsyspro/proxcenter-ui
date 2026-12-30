// The command the orchestrator's change tracker sends to one node of a
// cluster at each sweep (roadmap#310): the modification time, size and path
// of every guest config file, read from the cluster filesystem, so that only
// the configs that moved are read again through the API.
//
// The frontend never sends it; it is declared here so that the SSH command
// catalog, generated from the builders of this repository, names it. The
// orchestrator holds the same text (internal/changes/stamps.go) and checks it
// against its copy of the catalog before sending it. It needs no root: the
// directories of /etc/pve are readable by any account and find reads no file,
// so a restricted SSH account runs it as is, without a sudoers rule.
export const CONFIG_STAMPS_COMMAND =
  "find /etc/pve/nodes -mindepth 2 -maxdepth 3 -name priv -prune -o -name '*.conf' \\( -path '*/qemu-server/*' -o -path '*/lxc/*' \\) -printf '%T@ %s %p\\n'"
