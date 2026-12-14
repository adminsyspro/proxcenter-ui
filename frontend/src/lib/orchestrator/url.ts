// Where the orchestrator answers.
//
// Without ORCHESTRATOR_URL there is no orchestrator: that is the Community
// edition, and every call must fail at once. The address used then cannot be
// localhost:8080: in a container that port is the container's own, but with
// the native packages it is the host's, where any other program may listen
// and would receive what the calls carry (SSH credentials of the nodes, LDAP
// passwords, the edition verdict). Port 4 of the loopback refuses the
// connection, and only root could open it.
//
// Not port 1: it is on fetch's list of bad ports, which fetch refuses before
// any connection, with no error code. Callers tell an orchestrator that was
// never reached from a lost answer by that code (ECONNREFUSED): executeSSH
// took the refusal for a command that might still be running and never ran
// it over its own SSH connection, so no SSH worked in Community 1.6.0
// (ui#1559). Port 4 is unassigned and not on that list.
//
// A development server keeps localhost:8080, where the orchestrator of the
// developer runs.
const NO_ORCHESTRATOR = 'http://127.0.0.1:4'

export function orchestratorUrl(): string {
  return process.env.ORCHESTRATOR_URL || (process.env.NODE_ENV === 'production' ? NO_ORCHESTRATOR : 'http://localhost:8080')
}

export const ORCHESTRATOR_URL = orchestratorUrl()

/** Whether an orchestrator is configured: Community has none. */
export function hasOrchestrator(): boolean {
  return orchestratorUrl() !== NO_ORCHESTRATOR
}
