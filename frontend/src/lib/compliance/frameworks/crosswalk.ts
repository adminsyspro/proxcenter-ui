import { CHECK_REFERENCES } from '@/lib/k8s/audit/references'
import { FRAMEWORK_IDS, K8S_FRAMEWORK_ID, type Crosswalk, type FrameworkId, type FrameworkRef } from './types'

// First-pass ISO 27001:2022 and CIS Controls v8.1 crosswalk mappings — conservative, pending GRC review.
// Deliberate gaps: access_login_banner has no ISO Annex A nor CIS v8.1 equivalent
// (nothing like NIST AC-8); vm_no_usb_passthrough has no CIS v8.1 safeguard
// (3.9 is encryption, 10.3 autorun, none restricts removable media).
interface Entry { c80053: string[]; c800171r2: string[]; c800171r3: string[]; c27001: string[]; cCIS: string[]; rationale: string }

// Single source of truth. 800-53 uses base control ids present in the Moderate
// baseline. Two 800-171 columns: c800171r3 (03.xx.yy) scores the NIST SP 800-171
// card; c800171r2 (3.x.x) only feeds CMMC L2, which the DoD still pins to Rev 2.
// A Rev 3 id follows the 800-53 control of the same row (each Rev 3 requirement
// names its 800-53 source), and never names a requirement Rev 3 withdrew: 3.13.5
// and 3.13.16 folded into 03.13.01 and 03.13.08, default authenticators moved
// to 03.05.12, privileged accounts split out of least privilege into 03.01.06.
// Backup confidentiality (03.08.09, and 3.8.9 for CMMC) is scored only by
// backup_encryption: a backup job existing proves nothing about it. Password
// lifetime is 03.05.12.e in Rev 3; Rev 2 has no lifetime requirement at all.
// prettier-ignore
const CHECK_CROSSWALK: Record<string, Entry> = {
  cluster_fw_enabled:       { c80053: ['SC-7'],                  c800171r2: ['3.13.1', '3.13.5'],  c800171r3: ['03.13.01'],                         c27001: ['A.8.20', 'A.8.22'], cCIS: ['4.4', '13.4'],       rationale: 'Cluster firewall enforces boundary protection.' },
  cluster_policy_in:        { c80053: ['SC-7'],                  c800171r2: ['3.13.6'],            c800171r3: ['03.13.06'],                         c27001: ['A.8.20'],           cCIS: ['4.4'],               rationale: 'Default-deny inbound policy (deny by default).' },
  cluster_policy_out:       { c80053: ['SC-7'],                  c800171r2: ['3.13.6'],            c800171r3: ['03.13.06'],                         c27001: ['A.8.20'],           cCIS: ['4.4'],               rationale: 'Default-deny outbound policy (deny by default).' },
  pve_version:              { c80053: ['SI-2'],                  c800171r2: ['3.14.1'],            c800171r3: ['03.14.01'],                         c27001: ['A.8.8'],            cCIS: ['7.3'],               rationale: 'Up-to-date platform supports flaw remediation.' },
  node_subscriptions:       { c80053: ['SI-2'],                  c800171r2: ['3.14.1'],            c800171r3: ['03.14.01'],                         c27001: ['A.8.8'],            cCIS: ['7.3'],               rationale: 'Subscription enables timely security updates.' },
  apt_repo_consistency:     { c80053: ['SI-2'],                  c800171r2: ['3.14.1'],            c800171r3: ['03.14.01'],                         c27001: ['A.8.8'],            cCIS: ['7.3'],               rationale: 'Consistent patch sources for flaw remediation.' },
  tls_certificates:         { c80053: ['SC-8', 'SC-13'],         c800171r2: ['3.13.8'],            c800171r3: ['03.13.08', '03.13.11'],             c27001: ['A.8.24', 'A.5.14'], cCIS: ['3.10', '12.6'],      rationale: 'Valid TLS protects management traffic in transit.' },
  node_firewalls:           { c80053: ['SC-7'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.4'],               rationale: 'Per-node boundary protection.' },
  root_tfa:                 { c80053: ['IA-2'],                  c800171r2: ['3.5.3'],             c800171r3: ['03.05.03'],                         c27001: ['A.8.5', 'A.8.2'],   cCIS: ['6.5'],               rationale: 'Multi-factor authentication for the privileged account.' },
  admins_tfa:               { c80053: ['IA-2'],                  c800171r2: ['3.5.3'],             c800171r3: ['03.05.03'],                         c27001: ['A.8.5'],            cCIS: ['6.5'],               rationale: 'Multi-factor authentication for administrative accounts.' },
  no_default_tokens:        { c80053: ['IA-5'],                  c800171r2: ['3.5.2'],             c800171r3: ['03.05.12'],                         c27001: ['A.5.17'],           cCIS: ['4.7'],               rationale: 'No default/guessable authenticator names.' },
  vm_firewalls:             { c80053: ['SC-7'],                  c800171r2: ['3.13.1', '3.13.5'],  c800171r3: ['03.13.01'],                         c27001: ['A.8.20', 'A.8.22'], cCIS: ['4.4', '13.4'],       rationale: 'Per-VM boundary protection.' },
  vm_security_groups:       { c80053: ['SC-7'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.4', '13.4'],       rationale: 'VM firewall rule sets enforce communication policy.' },
  backup_schedule:          { c80053: ['CP-9'],                  c800171r2: [],                    c800171r3: [],                                   c27001: ['A.8.13'],           cCIS: ['11.2'],              rationale: 'Scheduled backup of CUI.' },
  backup_encryption:        { c80053: ['CP-9', 'SC-28'],         c800171r2: ['3.8.9'],             c800171r3: ['03.08.09'],                         c27001: ['A.8.13', 'A.8.24'], cCIS: ['11.3'],              rationale: 'Backups written to an encrypted PBS storage protect backup confidentiality at rest.' },
  storage_replication:      { c80053: ['CP-9'],                  c800171r2: [],                    c800171r3: [],                                   c27001: ['A.8.13'],           cCIS: ['11.4'],              rationale: 'Replication provides data redundancy.' },
  pool_isolation:           { c80053: ['AC-4'],                  c800171r2: ['3.1.3'],             c800171r3: ['03.01.03'],                         c27001: ['A.5.15', 'A.8.22'], cCIS: ['3.12', '6.8'],       rationale: 'Resource pools separate workloads / control flow.' },
  vm_vlan_isolation:        { c80053: ['SC-7', 'AC-4'],          c800171r2: ['3.13.1', '3.1.3'],   c800171r3: ['03.13.01', '03.01.03'],             c27001: ['A.8.22'],           cCIS: ['12.2', '13.4'],      rationale: 'VLAN tags segment VM traffic.' },
  vm_no_usb_passthrough:    { c80053: ['MP-7'],                  c800171r2: ['3.8.7'],             c800171r3: ['03.08.07'],                         c27001: ['A.7.10'],           cCIS: [],                    rationale: 'Restrict removable media / device passthrough.' },
  vm_ip_filter:             { c80053: ['SC-7'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.4'],               rationale: 'IP filter prevents address spoofing at the VM boundary.' },
  least_privilege_users:    { c80053: ['AC-6'],                  c800171r2: ['3.1.5'],             c800171r3: ['03.01.05'],                         c27001: ['A.5.15', 'A.8.2'],  cCIS: ['5.4', '6.8'],        rationale: 'Least-privilege access model.' },
  node_firewall_logging:    { c80053: ['AU-2', 'AU-12'],         c800171r2: ['3.3.1'],             c800171r3: ['03.03.01', '03.03.03'],             c27001: ['A.8.15', 'A.8.16'], cCIS: ['8.2', '13.6'],       rationale: 'Firewall logging feeds audit records.' },
  os_kernel_modules:        { c80053: ['CM-7'],                  c800171r2: ['3.4.6'],             c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['4.1', '4.8'],        rationale: 'Disable unneeded kernel modules (least functionality).' },
  os_coredumps_disabled:    { c80053: ['CM-7'],                  c800171r2: ['3.4.6'],             c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['4.1'],               rationale: 'Disable core dumps (least functionality).' },
  os_mount_options:         { c80053: ['CM-7'],                  c800171r2: ['3.4.6'],             c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['4.1'],               rationale: 'Restrictive mount options on shared filesystems.' },
  os_auto_updates:          { c80053: ['SI-2'],                  c800171r2: ['3.14.1'],            c800171r3: ['03.14.01'],                         c27001: ['A.8.8'],            cCIS: ['7.3'],               rationale: 'Automatic security updates.' },
  os_cpu_microcode:         { c80053: ['SI-2'],                  c800171r2: ['3.14.1'],            c800171r3: ['03.14.01'],                         c27001: ['A.8.8'],            cCIS: ['7.3'],               rationale: 'CPU microcode updates remediate hardware flaws.' },
  os_disk_encryption:       { c80053: ['SC-28'],                 c800171r2: ['3.13.16'],           c800171r3: ['03.13.08'],                         c27001: ['A.8.24'],           cCIS: ['3.11'],              rationale: 'Protect CUI at rest.' },
  os_sysctl_hardening:      { c80053: ['CM-6'],                  c800171r2: ['3.4.2'],             c800171r3: ['03.04.02'],                         c27001: ['A.8.9'],            cCIS: ['4.1'],               rationale: 'Enforced kernel security configuration settings.' },
  access_pam_faillock:      { c80053: ['AC-7'],                  c800171r2: ['3.1.8'],             c800171r3: ['03.01.08'],                         c27001: ['A.8.5'],            cCIS: ['4.1'],               rationale: 'Lock accounts after unsuccessful logon attempts.' },
  access_password_aging:    { c80053: ['IA-5'],                  c800171r2: [],                    c800171r3: ['03.05.12'],                         c27001: ['A.5.17'],           cCIS: ['5.2'],               rationale: 'Password lifetime policy.' },
  access_pw_quality:        { c80053: ['IA-5'],                  c800171r2: ['3.5.7'],             c800171r3: ['03.05.07'],                         c27001: ['A.5.17'],           cCIS: ['5.2'],               rationale: 'Password complexity enforcement.' },
  access_shell_timeout:     { c80053: ['AC-12'],                 c800171r2: ['3.1.11'],            c800171r3: ['03.01.11'],                         c27001: ['A.8.5'],            cCIS: ['4.3'],               rationale: 'Terminate idle local sessions.' },
  access_login_banner:      { c80053: ['AC-8'],                  c800171r2: ['3.1.9'],             c800171r3: ['03.01.09'],                         c27001: [],                   cCIS: [],                    rationale: 'System-use notification banner.' },
  ssh_strong_ciphers:       { c80053: ['SC-8', 'SC-13'],         c800171r2: ['3.13.8', '3.13.11'], c800171r3: ['03.13.08', '03.13.11'],             c27001: ['A.8.24'],           cCIS: ['3.10', '12.6'],      rationale: 'Strong transport ciphers.' },
  ssh_strong_kex:           { c80053: ['SC-8', 'SC-13'],         c800171r2: ['3.13.8', '3.13.11'], c800171r3: ['03.13.08', '03.13.11'],             c27001: ['A.8.24'],           cCIS: ['3.10', '12.6'],      rationale: 'Strong key-exchange algorithms.' },
  ssh_strong_macs:          { c80053: ['SC-8', 'SC-13'],         c800171r2: ['3.13.8', '3.13.11'], c800171r3: ['03.13.08', '03.13.11'],             c27001: ['A.8.24'],           cCIS: ['3.10', '12.6'],      rationale: 'Strong message authentication codes.' },
  ssh_root_login:           { c80053: ['AC-3', 'AC-6'],          c800171r2: ['3.1.1', '3.1.5'],    c800171r3: ['03.01.02', '03.01.06'],             c27001: ['A.8.2', 'A.5.15'],  cCIS: ['5.4'],               rationale: 'Restrict privileged remote login.' },
  ssh_max_auth_tries:       { c80053: ['AC-7'],                  c800171r2: ['3.1.8'],             c800171r3: ['03.01.08'],                         c27001: ['A.8.5'],            cCIS: ['4.1'],               rationale: 'Limit unsuccessful authentication attempts.' },
  ssh_empty_passwords:      { c80053: ['IA-5'],                  c800171r2: ['3.5.7'],             c800171r3: ['03.05.07'],                         c27001: ['A.5.17'],           cCIS: ['5.2'],               rationale: 'Reject empty passwords.' },
  ssh_idle_timeout:         { c80053: ['AC-12'],                 c800171r2: ['3.1.11'],            c800171r3: ['03.01.11'],                         c27001: ['A.8.5'],            cCIS: ['4.3'],               rationale: 'Terminate idle SSH sessions.' },
  ssh_file_perms:           { c80053: ['AC-3'],                  c800171r2: ['3.1.1'],             c800171r3: ['03.01.02'],                         c27001: ['A.8.3'],            cCIS: ['3.3'],               rationale: 'Restrict access to SSH key/config files.' },
  net_ip_forward:           { c80053: ['SC-7'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.1'],               rationale: 'Disable IP forwarding at the boundary.' },
  net_icmp_redirects:       { c80053: ['SC-7'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.1'],               rationale: 'Reject ICMP redirects.' },
  net_source_routing:       { c80053: ['SC-7'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.1'],               rationale: 'Disable source routing.' },
  net_syn_cookies:          { c80053: ['SC-5'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.1'],               rationale: 'SYN cookies mitigate denial of service.' },
  net_rp_filter:            { c80053: ['SC-7'],                  c800171r2: ['3.13.1'],            c800171r3: ['03.13.01'],                         c27001: ['A.8.20'],           cCIS: ['4.1'],               rationale: 'Reverse-path filtering prevents spoofing.' },
  svc_unnecessary_disabled: { c80053: ['CM-7'],                  c800171r2: ['3.4.6', '3.4.7'],    c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['4.8'],               rationale: 'Disable unnecessary services (least functionality).' },
  svc_apparmor:             { c80053: ['CM-7'],                  c800171r2: ['3.4.6'],             c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['10.5'],              rationale: 'Mandatory access control confinement.' },
  svc_auditd:               { c80053: ['AU-2', 'AU-3', 'AU-12'], c800171r2: ['3.3.1', '3.3.2'],    c800171r3: ['03.03.01', '03.03.02', '03.03.03'], c27001: ['A.8.15', 'A.8.16'], cCIS: ['8.2', '8.5', '8.8'], rationale: 'Audit daemon records security events.' },
  svc_ntp_sync:             { c80053: ['AU-8'],                  c800171r2: ['3.3.7'],             c800171r3: ['03.03.07'],                         c27001: ['A.8.17'],           cCIS: ['8.4'],               rationale: 'Time synchronization for audit timestamps.' },
  svc_fail2ban:             { c80053: ['SI-4', 'AC-7'],          c800171r2: ['3.14.6'],            c800171r3: ['03.14.06'],                         c27001: ['A.8.7', 'A.8.16'],  cCIS: ['13.7'],              rationale: 'Detect and block brute-force attempts.' },
  fs_permissions:           { c80053: ['AC-3'],                  c800171r2: ['3.1.1'],             c800171r3: ['03.01.02'],                         c27001: ['A.8.3'],            cCIS: ['3.3'],               rationale: 'Access enforcement on critical system files.' },
  fs_suid_audit:            { c80053: ['CM-7'],                  c800171r2: ['3.4.6'],             c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['4.1'],               rationale: 'Audit SUID/SGID binaries (least functionality).' },
  fs_world_writable:        { c80053: ['AC-3'],                  c800171r2: ['3.1.1'],             c800171r3: ['03.01.02'],                         c27001: ['A.8.3'],            cCIS: ['3.3'],               rationale: 'No world-writable files.' },
  fs_integrity:             { c80053: ['SI-7'],                  c800171r2: ['3.14.6'],            c800171r3: ['03.14.06'],                         c27001: ['A.8.7', 'A.8.16'],  cCIS: ['13.2'],              rationale: 'File integrity monitoring.' },
  log_journald_persistent:  { c80053: ['AU-4', 'AU-11'],         c800171r2: ['3.3.1'],             c800171r3: ['03.03.03'],                         c27001: ['A.8.15'],           cCIS: ['8.3', '8.10'],       rationale: 'Persistent audit-log storage and retention.' },
  log_syslog_forwarding:    { c80053: ['AU-6', 'AU-9'],          c800171r2: ['3.3.1', '3.3.8'],    c800171r3: ['03.03.03', '03.03.08'],             c27001: ['A.8.15', 'A.8.16'], cCIS: ['8.9'],               rationale: 'Centralized logging and protection.' },
  log_file_permissions:     { c80053: ['AU-9'],                  c800171r2: ['3.3.8'],             c800171r3: ['03.03.08'],                         c27001: ['A.8.15'],           cCIS: ['3.3'],               rationale: 'Protect audit information from unauthorized access.' },
}

const CMMC_DOMAIN: Record<string, string> = {
  '3.1': 'AC', '3.2': 'AT', '3.3': 'AU', '3.4': 'CM', '3.5': 'IA', '3.6': 'IR', '3.7': 'MA',
  '3.8': 'MP', '3.9': 'PS', '3.10': 'PE', '3.11': 'RA', '3.12': 'CA', '3.13': 'SC', '3.14': 'SI',
}
const toCmmc = (id: string) => {
  const domain = CMMC_DOMAIN[id.split('.').slice(0, 2).join('.')]
  if (domain === undefined) throw new Error('toCmmc: unknown 800-171 family prefix for ' + id)
  return `${domain}.L2-${id}`
}

// Ordered to match FRAMEWORK_IDS. A typed map instead of an if/else chain: an
// id added to FrameworkId without a corresponding entry here is a compile
// error, not a runtime throw discovered only when someone requests it.
// The Kubernetes audit's checks (lib/k8s/audit), same columns. Kept apart from
// the Proxmox checks: a cluster's assessment never mixes the two.
// prettier-ignore
const K8S_CHECK_CROSSWALK: Record<string, Entry> = {
  k8s_privileged_containers:   { c80053: ['AC-6', 'CM-7'],          c800171r2: ['3.1.5', '3.4.6'],           c800171r3: ['03.01.05', '03.04.06'],             c27001: ['A.8.2', 'A.8.9'],   cCIS: ['4.1', '5.4'],   rationale: 'Privileged containers hold every host privilege (least privilege, least functionality).' },
  k8s_host_namespaces:         { c80053: ['AC-6', 'CM-7'],          c800171r2: ['3.1.5', '3.4.6'],           c800171r3: ['03.01.05', '03.04.06'],             c27001: ['A.8.9', 'A.8.22'],  cCIS: ['4.1'],          rationale: 'Sharing the host network, process or IPC namespace breaks the isolation of the workload.' },
  k8s_host_path_volumes:       { c80053: ['AC-3', 'AC-6'],          c800171r2: ['3.1.5'],                    c800171r3: ['03.01.05'],                         c27001: ['A.8.2', 'A.8.9'],   cCIS: ['4.1', '3.3'],   rationale: 'A hostPath volume gives the container access to the node filesystem.' },
  k8s_dangerous_capabilities:  { c80053: ['AC-6', 'CM-7'],          c800171r2: ['3.1.5', '3.4.6'],           c800171r3: ['03.01.05', '03.04.06'],             c27001: ['A.8.2', 'A.8.9'],   cCIS: ['4.1', '5.4'],   rationale: 'Added Linux capabilities widen what a container may do on the node.' },
  k8s_privilege_escalation:    { c80053: ['AC-6'],                  c800171r2: ['3.1.5'],                    c800171r3: ['03.01.05'],                         c27001: ['A.8.2'],            cCIS: ['5.4'],          rationale: 'A process allowed to gain privileges defeats least privilege.' },
  k8s_run_as_root:             { c80053: ['AC-6'],                  c800171r2: ['3.1.5', '3.1.6'],           c800171r3: ['03.01.05', '03.01.06'],             c27001: ['A.8.2'],            cCIS: ['5.4'],          rationale: 'Containers running as root use a privileged account for non-privileged work.' },
  k8s_writable_root_filesystem:{ c80053: ['CM-7', 'SI-7'],          c800171r2: ['3.4.6'],                    c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['4.1'],          rationale: 'An immutable root filesystem keeps the container as built.' },
  k8s_resource_limits:         { c80053: ['CM-6'],                  c800171r2: ['3.4.2'],                    c800171r3: ['03.04.02'],                         c27001: ['A.8.6'],            cCIS: ['4.1'],          rationale: 'CPU and memory limits keep one workload from starving the others.' },
  k8s_image_tags:              { c80053: ['CM-2'],                  c800171r2: ['3.4.1'],                    c800171r3: ['03.04.01'],                         c27001: ['A.8.9'],            cCIS: ['4.1'],          rationale: 'A pinned image is a known baseline; latest changes under the workload.' },
  k8s_seccomp_profile:         { c80053: ['CM-7', 'SC-39'],         c800171r2: ['3.4.6'],                    c800171r3: ['03.04.06'],                         c27001: ['A.8.9'],            cCIS: ['4.1'],          rationale: 'A seccomp profile restricts the system calls a container may make.' },
  k8s_service_account_token:   { c80053: ['AC-6', 'IA-5'],          c800171r2: ['3.1.5'],                    c800171r3: ['03.01.05'],                         c27001: ['A.5.15'],           cCIS: ['6.8'],          rationale: 'A token mounted without need is a credential to the API for whoever takes the pod.' },
  k8s_default_namespace:       { c80053: ['AC-4'],                  c800171r2: ['3.1.3'],                    c800171r3: ['03.01.03'],                         c27001: ['A.8.22'],           cCIS: ['3.12'],         rationale: 'Namespaces separate workloads; the default namespace mixes them.' },
  k8s_health_probes:           { c80053: [],                        c800171r2: [],                           c800171r3: [],                                   c27001: ['A.8.16'],           cCIS: [],               rationale: 'Probes let Kubernetes see and replace a failed container.' },
  k8s_secrets_in_env:          { c80053: ['SC-28', 'IA-5'],         c800171r2: ['3.13.16'],                  c800171r3: ['03.13.08'],                         c27001: ['A.8.12'],           cCIS: ['3.11'],         rationale: 'Secrets in environment variables leak through logs, dumps and child processes.' },
  k8s_cluster_admin_bindings:  { c80053: ['AC-6', 'AC-3'],          c800171r2: ['3.1.5', '3.1.6'],           c800171r3: ['03.01.05', '03.01.06'],             c27001: ['A.8.2', 'A.5.15'],  cCIS: ['5.4', '6.8'],   rationale: 'cluster-admin grants every right on the cluster.' },
  k8s_rbac_wildcards:          { c80053: ['AC-6', 'AC-3'],          c800171r2: ['3.1.5'],                    c800171r3: ['03.01.05'],                         c27001: ['A.5.15', 'A.8.2'],  cCIS: ['6.8'],          rationale: 'Wildcard verbs or resources grant more than the role needs, including what is added later.' },
  k8s_network_policies:        { c80053: ['SC-7', 'AC-4'],          c800171r2: ['3.13.1', '3.13.6', '3.1.3'], c800171r3: ['03.13.01', '03.13.06', '03.01.03'], c27001: ['A.8.20', 'A.8.22'], cCIS: ['12.2', '13.4'], rationale: 'Without a NetworkPolicy every pod may reach every other.' },
  k8s_node_restriction:        { c80053: ['AC-6', 'AC-3'],          c800171r2: ['3.1.5', '3.1.6'],           c800171r3: ['03.01.05', '03.01.06'],             c27001: ['A.8.2', 'A.5.15'],  cCIS: ['5.4', '6.8'],   rationale: 'Without NodeRestriction a kubelet credential may modify other nodes and read any secret.' },
  k8s_pod_security_admission:  { c80053: ['CM-6', 'CM-7'],          c800171r2: ['3.4.2', '3.4.6'],           c800171r3: ['03.04.02', '03.04.06'],             c27001: ['A.8.9'],            cCIS: ['4.1'],          rationale: 'Pod Security Admission enforces a security baseline on every new pod.' },
}

const COLUMN: Record<FrameworkId, (e: Entry) => string[]> = {
  'nist-800-53-r5':    e => e.c80053,
  'nist-800-171-r3':   e => e.c800171r3,
  'cmmc-l2':           e => e.c800171r2.map(toCmmc),
  'iso-27001-2022':    e => e.c27001,
  'cis-controls-v8-1': e => e.cCIS,
}

export function getCrosswalk(id: FrameworkId): Crosswalk {
  const column = COLUMN[id]
  if (!column) throw new Error(`getCrosswalk: unknown framework: ${id} (expected one of ${FRAMEWORK_IDS.join(', ')})`)

  const out: Crosswalk = {}
  for (const [checkId, e] of Object.entries(CHECK_CROSSWALK)) {
    out[checkId] = { controlIds: column(e), rationale: e.rationale }
  }
  return out
}

/** '5.2.3-5.2.5' -> ['5.2.3', '5.2.4', '5.2.5']: a check's CIS Kubernetes reference as recommendation ids. */
export function expandCisSection(section: string | undefined): string[] {
  if (!section) return []
  const [from, to] = section.split('-')
  if (!to) return [from]
  const prefix = from.slice(0, from.lastIndexOf('.') + 1)
  const first = Number(from.slice(prefix.length))
  const last = Number(to.slice(prefix.length))
  return Array.from({ length: last - first + 1 }, (_, i) => `${prefix}${first + i}`)
}

/** The crosswalk of the Kubernetes audit's checks for one framework, the CIS Kubernetes Benchmark included. */
export function getK8sCrosswalk(id: FrameworkRef): Crosswalk {
  if (id === K8S_FRAMEWORK_ID) {
    return Object.fromEntries(Object.entries(K8S_CHECK_CROSSWALK).map(([checkId, e]) => [checkId, { controlIds: expandCisSection(CHECK_REFERENCES[checkId]?.cis), rationale: e.rationale }]))
  }
  const column = COLUMN[id]
  if (!column) throw new Error(`getK8sCrosswalk: unknown framework: ${id}`)
  const out: Crosswalk = {}
  for (const [checkId, e] of Object.entries(K8S_CHECK_CROSSWALK)) {
    out[checkId] = { controlIds: column(e), rationale: e.rationale }
  }
  return out
}
