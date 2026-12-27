# ProxCenter v1.6.1

**kubectl through ProxCenter, encryption keys that rotate, and security fixes.**

This version also brings the fixes of a security audit of ProxCenter, mostly for installations shared by several tenants. We recommend this update to everyone. Read **Upgrading** first: the database needs a backup before this update.

## New

- **kubectl through ProxCenter**: a personal kubeconfig, valid 1 to 24 hours, issued after signing in again. Each call runs in the cluster as that user, sessions are listed and can be ended, and writes are audited. Off by default on each cluster.
- **Deploy an application on Kubernetes from a form**, with a preview of what it creates, and a Port-forward action on pods and Services.
- **Kubernetes admission policies with Kyverno**: eight rules, each off, reported or enforced, and the list of violations.
- **Network isolation of a Kubernetes project**, and a Network tab that shows who can reach whom.
- **A lost k3s or RKE2 cluster rebuilt on new nodes** from its S3 snapshot.
- **Encryption keys that rotate**, with a recovery key, and a key-encrypting key kept in a key file or, in Enterprise, in an external KMS (Vault or OpenBao Transit, OVHcloud KMS, Scaleway Key Manager).
- **Secure notes on a guest**, encrypted in the browser with a passphrase of the tenant that ProxCenter never receives.
- **API token rights picked one by one**, with narrower scopes for storage, tenants, vDCs, roles, users and identity.
- **Tags added to and removed from several guests at once.**
- **Container images pulled from an OCI registry** as CT templates, on Proxmox VE 9.1 and later.
- **Offline VMware migrations without converting the guest**: the disks are imported as they are.
- **Measured CPU and memory power in Green IT**, on nodes that expose RAPL.
- **A dedicated PostgreSQL server with the Debian packages**, without a local one.
- **Traditional Chinese (zh-TW).**

## Improvements

- **A restricted SSH account runs every node operation**, and migrations say up front when they need more.
- **A vDC tenant sees the usage of each of its storages**, primary storage included.
- **Large clusters are read more gently**: guest configurations only when they may have changed, the storage list once per analysis, GPU details only on nodes that hold a GPU.
- **A connection returns to its primary node after three good probes in a row**, and a write is never sent twice to two nodes.
- **Rolling updates wait for a proven reboot** before the next node, and stop when the cluster cannot spare one.
- **Warm migrations check the free space of the node** before the source is shut down.
- **HA clusters record the address of the client** instead of 127.0.0.1.
- **The provider can set up and test a connection owned by an MSP tenant.**
- **The AI assistant works with current OpenAI and Claude models.**
- **Guest menus grey the actions the user has no right to run**, and the side menu stays reachable below 1200 px.

## Fixes

- **Community: SSH to the nodes works again.**
- **Kubernetes deployments work on an install upgraded to 1.6.0**, where OpenTofu did not find its configuration.
- **A tag change applies to the tags the guest has now**, not to the list shown on screen.
- **The Ceph pages read a node that runs a monitor.**
- **IPAM reserves the static address of a deployment.**
- **Offline vCenter migrations handle disks that hold more than 2 TiB of data**: they are decoded while they download, and the time limits of the copies follow the size of the disks.
- **A migrated VM keeps the dots of its name**, and its number of vCPUs when it has several sockets.
- **The create dialogs offer only the storages the target node can use.**
- **The enterprise installer checks the registry token correctly.**

## Security and isolation

- **Accounts limited to some guests, nodes or clusters see only what their role covers** in storage content, Resources, template deployments, vDC moves and external hypervisors.
- **Tenant isolation reinforced** on sessions, reports, guest file restore, backups, ISO libraries, incidents, alerts and the orchestrator API.
- **vDC limits hold on every path**: creation, clone, restore, rollback and configuration change count the same way, and a guest of a tenant takes no device of the host.
- **An interface without a VLAN tag on a shared bridge stays on the native VLAN of that bridge.** A bridge that is not VLAN-aware cannot be limited this way, and the vDC editor says so.
- **Accounts and roles**: giving or removing a role needs the right to manage roles, and an account that joins the provider tenant starts with new credentials.
- **Requests**: changes are accepted from ProxCenter's own pages only, stored descriptions are cleaned the same way everywhere, and CSV exports keep text as text.
- **Proxmox VE and PBS connections verify the server certificate**, confirmed once by its fingerprint. Existing connections are unchanged and marked with an open lock.
- **Consoles close within a minute** when the rights that opened them are withdrawn.
- **An account locks for 15 minutes after 5 wrong passwords.**
- **Images are verified**: the certificate of the server, and the vendor's checksum for the catalogue.
- **SSH commands are checked against a catalogue**, and SSH to Proxmox VE 9 uses a post-quantum key exchange.
- **Installers no longer write secrets in `orchestrator.yaml`**, and other accounts of the host can no longer read those of the orchestrator.

## Dependencies

Next.js 16.5.3, Material UI 9, React Flow 13, Kubernetes client 2.0.3, OpenTofu 1.13.12, talosctl 1.14.8, etcd 3.5.37 for HA clusters, Alpine 3.25.1, GitHub Actions updates.

## Upgrading

**Back up the database before you update**, and keep `APP_SECRET` with the backup. ProxCenter encrypts its stored secrets again, in a format that 1.6.0 cannot read. Once that is done, going back to 1.6.0 means restoring the backup.

- **On a single server**, this happens a minute or two after the first start.
- **On a high availability cluster**, it happens 24 hours after the first node is updated. Update every node before then: a node still on 1.6.0 could no longer reach Proxmox. Settings > HTTPS / Certificates shows the date.

By default the new keys still depend on `APP_SECRET`, so a copy of the whole server still opens the stored secrets. Protection against such a copy needs a key-encrypting key kept elsewhere, such as an external KMS.

Then pull the images. Eleven schema migrations ship with this release, applied by the frontend entrypoint at first boot. No new port is required.

After the update:

- **Update the sudoers file** of a restricted SSH account from Settings > SSH Commands.
- **Existing connections are not verified yet**: click the open lock next to a connection to confirm its certificate.
- **If you share a bridge with your tenants**, open Settings > Virtual Datacenters and click the shield button next to **Create vDC**, **Interfaces open to every VLAN**. The list shows the interfaces that existed before the update and are not limited to a VLAN. Limit those that should be: the change takes effect at once, running guests included. Clear the ones that must carry several VLANs, such as a firewall.
- **If you use micro-segmentation on a cluster shared with tenants**, check the zone tags of their guests: a tag set before the update stays as it is.

What changes for users and integrations:

- **Giving or removing a role needs `admin.rbac`**, also when a user is created or edited. From an API token, it needs `rbac:assign` or `rbac:revoke` (`rbac:write` holds both).
- **An API token needs `tenants:members`** (or `tenants:write`) to choose the tenants of a user, at creation too.
- **A vDC tenant can no longer attach a USB, PCI or serial device of the host**, nor bring one back by a clone, a restore or a rollback. GPUs stay under their contingent.
- **A quota counts a running guest at its current size**: lowering it frees the quota once the change is applied.
- **A quota counts a disk until it is really gone**: one whose removal waits for the next start still counts, and so does the full size of the image a guest is deployed from. A deployment whose image cannot be measured is refused when its storage has a limit.
- **A tenant's interface without a VLAN tag** receives the native VLAN of the shared bridge when it is created, changed, cloned or restored. A tenant that needs several VLANs on one interface asks the provider.
- **Terraform provider 0.2.0** then shows a change on every plan for such an interface when it is declared without a VLAN. The next version of the provider, published after this release, reads it correctly.
- **A linked clone counts in the quota at its full size from its creation**, as it already did once created. A tenant close to its limit can be refused one.
- **A container volume needs a size** when a vDC tenant creates it.
- **The micro-segmentation tags of a guest belong to the provider** on a shared cluster. A rollback or a restore keeps the zone the guest has now, and a guest restored under a new number has no zone until the provider sets one.
- **kubectl access ends with the tenant**: when a tenant is disabled or a user leaves it, the relay stops at the next call, and a personal kubeconfig that reaches the cluster directly is taken back within a few minutes.
- **A vDC tenant no longer sees the capacity of the provider's storages and backup servers**, on screen, in the API or in the metrics.
- **From an API token, a role change that takes a right away needs `rbac:revoke`** as well as `rbac:assign`.
- **A token that expires creates or renews only tokens that expire no later than it does**: give them an `expiresInDays`.
- **Removing a user from a tenant signs them out** when they worked in it or signed in through its identity provider.
- **A role on the whole installation widens the inventory only if it gives access to guests, nodes, connections, storages or backups.** A Kubernetes or alerts role next to a role on one guest no longer shows the other nodes.
- **An account limited to some guests** no longer follows the state of their host live, only when the page is reloaded.
- **`/api/v1/public/metrics`, `health` and `backups` opened from a browser session** need a right on the whole infrastructure. API tokens are not concerned.
- **A cross-cluster migration that puts HA or replication back needs `node.manage`** on the cluster it writes to.
- **The kubectl console no longer accepts the `go-template` and `template` outputs.** `jsonpath` and `custom-columns` still work, within a size limit.
- **A command of the kubectl console may use up to 512 MiB of memory, a Helm operation up to 1 GiB.** One that needs more is stopped, with a message that says so. A Helm operation may also use up to two minutes of processor time; the time it waits for the cluster does not count.
- **The problems and the event history of a Kubernetes cluster are read within 512 MiB of memory.** A cluster that needs more is shown as not read, with the reason. The message of an event is kept up to 4 KiB.
- **At most 200,000 events are kept per Kubernetes cluster**, whatever the retention. The oldest go first.
- **An answer of a Kubernetes cluster is read up to 64 MiB**, everywhere. A larger one shows an error.
- **The Kubernetes pages may use up to half of the memory Node.js gives the web interface, a quarter for one cluster.** Past that, a page shows the cluster as unreachable for a few seconds, and the log of the web interface says why. The lists are read by pages and take turns, so a cluster of 10,000 pods opens normally. For larger ones, or many people at once, give the frontend more memory with `NODE_OPTIONS=--max-old-space-size`.
- **A Helm release with more than 200,000 values is not opened**, and a manifest whose objects are out of proportion is not shown. No ordinary chart comes near.
- **The hourly limit on notifications now applies to each tenant**, not to the whole installation, backups and replications included. The backup of a customer's guest counts for that customer. The provider's own backups and its event rules each have a limit apart from its other alerts.
- **"Backup now" to a storage that takes no backups is refused at once**, instead of starting a task that fails.
- **A guest that was deleted is no longer restored by its tenant** from a vzdump backup: the provider does it.
- **A saved secret is asked again** when the address of its server changes.
- **Colours in guest notes** are no longer shown.
- **Accounts lock by default**, also on an installation that had no limit. Set the threshold to 0 in Users to turn it off.
- **Downloads from a server with a self-signed certificate** need the box that allows it. Existing custom images keep their behaviour.
- **Scripts that call the API from another website's page are refused.** API tokens and command-line clients are not concerned. Over plain HTTP behind a reverse proxy, set `APP_URL` to the address users type.
- **Rolling updates no longer accept free-form commands** before and after a node.
- **Showback**: the price set for a storage now also applies when it is the primary storage of a vDC. The amounts of such a vDC change.
- **Kubernetes project members** need the kubectl relay on to apply YAML. New projects are isolated by default, existing ones are not changed.

Depending on your installation:

- **Docker Compose 2.24 or later** is needed by the new compose files. An install updated with `docker compose pull` keeps its previous file and works; take the new one to use a key file or an external KMS.
- **Installations built by hand, without Docker**: Node.js 24.7 or later is now required. On an older version the server says so and does not start. The Docker images and the Debian packages bring their own.
- **Your own nginx**: take the new files of the `nginx` folder to use the kubectl relay.
- **HA clusters**: Settings > High Availability offers the etcd and HAProxy update, and the update of the compose file.
- **Offline vCenter migrations of a VM with a disk of about 2 TiB or more** keep its disks uncompressed on the temporary storage: plan for up to their full size there.
- **VMware migrations over SSHFS**: consolidate the snapshots of the VM first, a disk with snapshots is refused.
- **Hyper-V migrations** accept VHDX and VHD disks inside the share. Each migration mounts the share for itself with the account of the connection: a share you mounted by hand at `/mnt/hyperv` is no longer used in its place.
