/**
 * How to wait for the task that writes a guest (clone, restore, rollback)
 * before correcting its configuration. A task that ends in warnings has written
 * it all the same (PVE warns on every container running a recent systemd), and
 * a large disk takes far longer than the default wait.
 */
export const GUEST_TASK_WAIT = { acceptWarnings: true, timeoutMs: 24 * 60 * 60_000 } as const
