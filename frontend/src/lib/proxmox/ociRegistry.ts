import { pveFetch, PveApplicationError } from './client'

/**
 * Container images pulled from an OCI registry (Proxmox VE 9.1): the node
 * lists the tags of a repository and pulls one image into a storage as a
 * container template. Both are one PVE call each, made on an explicit user
 * action only.
 */

/** Raised when the node runs a Proxmox VE release without the OCI registry API. */
export class OciRegistryUnsupportedError extends Error {
  readonly statusCode = 501
}

/** Raised when the API token of the connection lacks a privilege PVE asks for. */
export class OciRegistryPermissionError extends Error {
  readonly statusCode = 403
}

/**
 * Raised when the node ran the request and it failed there (the registry
 * refused it, skopeo failed...): the gateway, not ProxCenter, is at fault.
 */
export class OciRegistryRequestError extends Error {
  readonly statusCode = 502
}

/** The `message` Proxmox put in its JSON body, else the whole error text. */
function pveReason(err: PveApplicationError): string {
  const brace = err.message.indexOf('{')
  if (brace !== -1) {
    try {
      const body = JSON.parse(err.message.slice(brace))
      if (typeof body?.message === 'string' && body.message.trim()) return body.message.trim()
    } catch {
      // Not JSON: keep the text as it is.
    }
  }
  return err.message
}

function translate(err: unknown, node: string, failed: string): unknown {
  if (!(err instanceof PveApplicationError)) return err
  if (err.statusCode === 501) {
    return new OciRegistryUnsupportedError(`Node '${node}' cannot pull from an OCI registry: this needs Proxmox VE 9.1 or later.`)
  }
  if (err.statusCode === 403) {
    return new OciRegistryPermissionError(
      `Proxmox refused the OCI registry request on node '${node}'. The API token of the connection needs Sys.AccessNetwork on /nodes/${node}` +
      ` and, to pull, Datastore.AllocateTemplate on the target storage. Original error: ${err.message}`,
    )
  }
  if (err.statusCode >= 500) return new OciRegistryRequestError(`${failed}: ${pveReason(err)}`)
  return err
}

/** The tags of `repository`, as the node reads them from the registry. */
export async function queryOciRepoTags(
  conn: Parameters<typeof pveFetch>[0],
  node: string,
  repository: string,
): Promise<string[]> {
  try {
    const tags = await pveFetch<string[]>(
      conn,
      `/nodes/${encodeURIComponent(node)}/query-oci-repo-tags?${new URLSearchParams({ reference: repository })}`,
    )
    return Array.isArray(tags) ? tags.filter(t => typeof t === 'string') : []
  } catch (err) {
    throw translate(err, node, `Node '${node}' could not list the tags of '${repository}'; type the tag to pull the image`)
  }
}

/** Starts the pull of `reference` (`repository:tag`) into `storage`; returns the task UPID. */
export async function pullOciImage(
  conn: Parameters<typeof pveFetch>[0],
  node: string,
  storage: string,
  reference: string,
  filename?: string,
): Promise<string> {
  const body = new URLSearchParams({ reference })
  if (filename) body.set('filename', filename)
  try {
    return await pveFetch<string>(
      conn,
      `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/oci-registry-pull`,
      { method: 'POST', body },
    )
  } catch (err) {
    throw translate(err, node, `Node '${node}' could not start the pull of '${reference}'`)
  }
}
