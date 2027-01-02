// How a finished PVE task ended, read from its exitstatus.
//
// PVE counts "WARNINGS: n" as a success: the task did its job and logged a
// remark, as it does for every container running a recent systemd without
// nesting. Anything else than that and "OK" is a failure.

export type TaskExit = 'ok' | 'warnings' | 'failed'

export function taskExit(exitstatus: string | null | undefined): TaskExit {
  if (exitstatus === 'OK') return 'ok'

  return exitstatus?.startsWith('WARNINGS') ? 'warnings' : 'failed'
}
