/**
 * The name a migrated VM gets on Proxmox VE.
 *
 * PVE checks a QEMU VM name against its `dns-name` format: labels of letters,
 * digits and inner hyphens, joined by dots, with no length limit. A source name
 * that already fits keeps its spelling, dots included, so `server01.example.local`
 * stays `server01.example.local` (ui#1601). Anything else is folded to fit:
 * each run of other characters becomes one hyphen, every label loses its edge
 * hyphens, and empty labels go, so no `..`, no edge dot and no `-.` reaches PVE.
 * The result is capped at 63 characters and cleaned again after the cut.
 */

const MAX_LENGTH = 63

function trimHyphens(label: string): string {
  let start = 0
  let end = label.length
  while (start < end && label[start] === "-") start++
  while (end > start && label[end - 1] === "-") end--
  return label.slice(start, end)
}

function fold(raw: string): string {
  return raw
    .replaceAll(/[^a-zA-Z0-9.-]+/g, "-")
    .split(".")
    .map(trimHyphens)
    .filter(label => label !== "")
    .join(".")
}

export function toPveVmName(raw: string, fallback = "vm"): string {
  return fold(fold(raw).substring(0, MAX_LENGTH)) || fallback
}
