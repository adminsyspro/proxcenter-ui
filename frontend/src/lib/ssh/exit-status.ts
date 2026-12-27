/**
 * Why a remote command failed, from the arguments of ssh2's "close" event.
 * Only code 0 is a success: ssh2 gives a null code when a signal killed the
 * command (node shutting down, OOM killer), which then did not finish whatever
 * it already printed.
 */
export function exitFailureText(code: number | null | undefined, signal?: string): string {
  return code === null ? `Killed by signal ${signal ?? "unknown"}` : `Exit code ${code}`
}
