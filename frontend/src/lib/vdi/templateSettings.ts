/**
 * The name, the processor and the memory in the Proxmox config of a template
 * (roadmap#285): what they are, and what to write to change them. No call is made here.
 */
import { mergeMemoryProperty, parseMemoryProperty } from "@/lib/proxmox/memoryProperty"

import type { VmConfig } from "./templateBuildCopy"

export type Settings = { name: string; cores: number; memoryMb: number }

/** As Proxmox counts them: one core, and 512 MB, for a VM that says nothing; `vcpus` where a VM starts with fewer than it has. */
export const settingsOf = (config: VmConfig): Settings => ({
  name: String(config.name ?? ""),
  cores: Number(config.vcpus) || (Number(config.cores) || 1) * (Number(config.sockets) || 1),
  memoryMb: parseMemoryProperty(config.memory).current ?? 512,
})

/** What to write, nothing when the VM is already so. */
export function configChange(config: VmConfig, wanted: { [K in keyof Settings]?: Settings[K] | null }): Record<string, string> {
  const now = settingsOf(config)
  const { name, cores, memoryMb } = wanted
  const change: Record<string, string> = {}
  if (name != null && name !== now.name) change.name = name
  if (cores != null && cores !== now.cores) {
    Object.assign(change, { cores: `${cores}`, sockets: "1" })
    // The desktops start with what was asked for, not with a part of it.
    if (config.vcpus !== undefined) change.delete = "vcpus"
  }
  if (memoryMb != null && memoryMb !== now.memoryMb) {
    change.memory = mergeMemoryProperty(config.memory, memoryMb) ?? `${memoryMb}`
    // Proxmox refuses a minimum above the maximum.
    if (Number(config.balloon) > memoryMb) change.balloon = `${memoryMb}`
  }
  return change
}

/** What the VM is once `change` is written. */
export const settingsAfter = (config: VmConfig, change: Record<string, string>): Settings => {
  const { delete: dropped, ...set } = change
  return settingsOf({ ...config, ...set, ...(dropped && { [dropped]: undefined }) })
}

/** Two changes of one config as one. */
export function together(a: Record<string, string>, b: Record<string, string>): Record<string, string> {
  const dropped = [a.delete, b.delete].filter(Boolean).join(",")
  return { ...a, ...b, ...(dropped && { delete: dropped }) }
}

/** Processors and memory shared out by hand between NUMA nodes: Proxmox starts no VM whose shares do not add up to its memory. */
export const hasNumaLayout = (config: VmConfig) => Object.keys(config).some(k => /^numa\d+$/.test(k))

/** The name of a version in Proxmox, which takes 63 characters. The first one has that of its template. */
export function versionName(name: string, version: number): string {
  if (version === 1) return name
  const end = `-v${version}`
  return name.slice(0, 63 - end.length).replace(/[.-]+$/, "") + end
}
