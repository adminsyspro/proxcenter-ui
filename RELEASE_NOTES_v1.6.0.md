# ProxCenter v1.6.0

**Kubernetes on Proxmox, native Debian packages.**

## New

- **Kubernetes clusters deployed onto Proxmox** with k3s, RKE2, kubeadm or Talos: VMs placed over several hosts, a control-plane VIP for every distribution, workers added, removed and sized on their own, Kubernetes version upgrades, and a failed deployment that says why.
- **Existing Kubernetes clusters imported** from their kubeconfig, then operated from the same cockpit: nodes, workloads, events with a stored history, logs, YAML import and edit, and a kubectl console run in the orchestrator.
- **Helm charts installed from Artifact Hub**, with upgrade, rollback and uninstall of a release, and its values, notes and manifest masked for read-only roles.
- **etcd snapshots, restore and Velero backups** of deployed clusters, with S3 backup targets.
- **Projects** that group namespaces for a team, held to the baseline or restricted Pod Security level, with project owner, member and viewer roles.
- **Image registries** (Harbor, GitLab, generic) with their repositories, tags and pull secrets.
- **A fleet sweep** of every cluster with its problems and alerts.
- **Kubernetes is an Enterprise add-on licensed per Kubernetes node**; without it, the Kubernetes section shows the offer.
- **Native Debian packages and signed APT repositories** for Debian 12 and 13, Community and Enterprise, as an alternative to Docker Compose.
- **LXC containers replicated in Site Recovery**: failover, test, emergency start and failback, and an Emergency DR tab regrouped.
- **LXC containers migrated across clusters**, the source deleted without SSH.
- **SDN zones, VNets and subnets** managed from the cluster tab, with per-node state and apply progress.
- **Micro-segmentation assignment rules and dynamic groups**, with alerts for membership changes made without a click.
- **vDC showback**: priced usage per vDC, FOCUS 1.4 and CSV exports, readable by API token.
- **Consoles in windows inside the page**, kept across navigation and reload, minimized to the task bar.
- **A support bundle**: a diagnostic archive collected, masked and encrypted for support.
- **Themes with their own palette** in dark and light, and self-hosted fonts.
- **Backups deleted** from the guest tab and the PBS storage panel; a vDC guest restored straight into its pool.
- **Blueprints with a custom cloud-init file** placed by an administrator.

## Improvements

- **DRS honors the Proxmox VE 9 HA rules**, follows HA migrations to the end, shows its load spread on the cluster card and says why nothing moves.
- **Migrations prepare nodes without direct Internet access**, through the Proxmox HTTP proxy or local copies, and a cancelled migration stops virt-v2v, nbdkit and the cold pipeline's copies.
- **My vDC in tabs with per-VM tables**; a vDC covers its whole cluster.
- **Compliance reads kernel parameters as an account other than root** and reports settings found nowhere.
- **Each syslog destination sets the hostname it sends.**
- **A running task stays in the task bar and the Task Center**, however many newer ones come.

## Fixes

- **A cluster that cannot be read no longer undoes a clone**, resolves its alerts or fails a vDC move it is running.
- **Service desk accounts land in a customer tenant.**
- **vDC tenants no longer switch the firewall of a NIC or a VNet.**
- **Tag affinity groups stay inside their vDC.**
- **A late answer no longer replaces the target node's storages** in the migrate dialog, and closing the Create VM dialog cancels its loads.
- **A cancelled guest file restore** no longer throws or passes for a completed job.

## Security and isolation

- **Kubernetes hardened after a penetration test**: project namespaces held to a Pod Security level, secrets masked in the audit log, in custom resources and in Helm releases, tenant requests kept off the provider's infrastructure, object names that cannot walk the API tree, registry and backup secrets re-entered when their host changes, and the kubectl console shared fairly between tenants.
- **A tenant reads only its own licence status.**
- **OIDC sends PKCE (S256)** on every connection.
- **Secrets at rest**: vDC PBS token secrets and the SMTP password encrypted, leftover cloud-init passwords dropped.
- **Images**: every Alpine package upgraded in the frontend and orchestrator runtime images, OpenTofu 1.13.11, HAProxy 3.4.9 for HA clusters.

## Dependencies

DOMPurify 3.5.1, undici, next-intl, es-toolkit, css-what 8.1.0, exceljs moved to unzipper 0.12, Python 3.15 for the report renderer, Alpine 3.25 for the HA images, GitHub Actions updates.

## Upgrading

Pull the images. Sixteen schema migrations ship with this release, applied by the frontend entrypoint at first boot. No new environment variable or port is required.

- **Kubernetes needs the Kubernetes add-on** on the licence, with a node quantity.
- **Kubernetes permissions** (`k8s.view`, `k8s.manage`, `k8s.provision`, `k8s.exec`, `k8s.namespaces`) come with five new roles: Kubernetes Viewer, Operator, Project Owner, Project Member and Project Viewer. Viewer and Operator also get `k8s.view`, VM Admin gets `k8s.view` and `k8s.manage`. A Tenant Admin or a custom role needs one of the Kubernetes roles assigned.
- **HA clusters converted before this release** keep their rendered files: the HAProxy 3.4.9 image reaches them from the HA tab.
- **Debian packages** install from `download.proxcenter.io` (Community) and `enterprise.proxcenter.io` (Enterprise). Moving from Docker Compose goes through Settings > Configuration backup: export on the old install, import on the new one.
