// Where the orchestrator answers.
//
// Without ORCHESTRATOR_URL there is no orchestrator: that is the Community
// edition, and every call must fail at once. The address used then cannot be
// localhost:8080: in a container that port is the container's own, but with
// the native packages it is the host's, where any other program may listen
// and would receive what the calls carry (SSH credentials of the nodes, LDAP
// passwords, the edition verdict). Port 1 of the loopback refuses the
// connection, and only root could open it.
//
// A development server keeps localhost:8080, where the orchestrator of the
// developer runs.
const NO_ORCHESTRATOR = 'http://127.0.0.1:1'

export function orchestratorUrl(): string {
  return process.env.ORCHESTRATOR_URL || (process.env.NODE_ENV === 'production' ? NO_ORCHESTRATOR : 'http://localhost:8080')
}

export const ORCHESTRATOR_URL = orchestratorUrl()
