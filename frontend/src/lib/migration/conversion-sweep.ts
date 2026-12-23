/**
 * What a conversion can leave running on the node, told by a marker it is
 * started with: nothing on these command lines names the conversion, but they
 * inherit its environment.
 * - passt, the network of the virt-v2v appliance, stays once virt-v2v has
 *   ended: about 11 MiB of RAM each, a hundred of them on a lab node after a
 *   few weeks of migrations.
 * - qemu-system, the appliance itself. Cancelled while the appliance boots,
 *   virt-v2v catches the SIGTERM and acts on it only once that boot is over:
 *   it kept running, and its /dev/nbdN attached, after the job was cancelled.
 *   Without its qemu it ends at once and removes its own temporary files.
 */
import { shellEscape } from "@/lib/ssh/exec"

const marker = (dir: string) => shellEscape(`PROXCENTER_CONVERSION=${dir}`)

/** Shell statement marking everything started after it as part of the conversion that works in `dir`. */
export function markConversionCommand(dir: string): string {
  return `export ${marker(dir)}`
}

/** Shell statement stopping the appliance and the passt processes of the conversion that worked in `dir`, and no other. */
export function conversionSweepCommand(dir: string): string {
  return `for p in $(pgrep 'passt|qemu-system'); do if grep -qzxF ${marker(dir)} "/proc/$p/environ" 2>/dev/null; then kill "$p"; fi; done`
}
