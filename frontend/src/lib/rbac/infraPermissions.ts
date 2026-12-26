/**
 * The permissions that open the infrastructure tree: connections, nodes,
 * guests, storages, backup servers. The tree is drawn from the grants that
 * carry one of these: a role given everywhere for something else, Kubernetes
 * or alerts, says nothing about where its holder may look.
 */
export const INFRA_VIEW_PERMISSIONS: readonly string[] = ['vm.view', 'node.view', 'connection.view', 'storage.view', 'backup.view']
