#!/usr/bin/env bash
# ============================================
# ProxCenter support bundle
# ============================================
#
# Collects what ProxCenter support needs to diagnose an installation, on the
# host that runs it, and encrypts it for ProxCenter support:
#
#   - container state, restart counts, health checks, image versions
#   - container logs over a time range (--since)
#   - host facts: OS, Docker, CPU, memory, disks, listening ports, OOM kills
#   - the Compose files and the .env, values masked (see below)
#   - database version, size and the migration history
#   - the orchestrator's own status report (scheduled tasks, pool)
#
# What never leaves the host:
#   - the value of any environment variable of a container: names only
#   - the values of the .env, except a fixed list of settings that hold no
#     secret (version, ports, URLs, proxy...)
#   - any other file of the installation directory (TLS keys, Patroni
#     configuration...)
#   - any secret value found anywhere above is also replaced, character for
#     character, in every collected file, and the usual credential shapes
#     (URL passwords, bearer tokens, PVE API tokens, private keys...) are
#     masked in the logs.
#
# --anonymize also replaces IP addresses, host names, the names of the
# Proxmox connections and nodes, and e-mail addresses with stable aliases
# (host-1, ip-1...). The table of aliases stays on this host, next to the
# bundle: support can then ask about "host-3" and you know which one it is.
#
# The archive is encrypted with the ProxCenter support certificate (CMS,
# AES-256-GCM, or AES-256-CBC with OpenSSL 1.1): only ProxCenter support can
# open it. Send the .p7m file to your support contact. To open a bundle
# (support side):
#
#   openssl cms -decrypt -binary -inform DER -inkey support.key -in FILE.p7m | tar xz
#
# Usage: sudo ./proxcenter-support-bundle.sh [options]   (see --help)

set -euo pipefail
umask 077

readonly BUNDLE_FORMAT=1
INSTALL_DIR="/opt/proxcenter"
SINCE="72h"
OUTPUT_DIR=""
ANONYMIZE=0
KEEP_PLAINTEXT=0
RECIPIENT=""
MAX_LOG_MB=20
EXEC_TIMEOUT=30

# Certificate of ProxCenter support (public part only): bundles are
# encrypted for the private key that goes with it, which only support holds.
SUPPORT_CERT="-----BEGIN CERTIFICATE-----
MIIFRTCCAy2gAwIBAgIUSD5cXd7PjHh8m9csJS323hyBgLQwDQYJKoZIhvcNAQEL
BQAwMjETMBEGA1UECgwKUHJveENlbnRlcjEbMBkGA1UEAwwSUHJveENlbnRlciBT
dXBwb3J0MB4XDTI2MTIwMTA3MzAzNFoXDTQ2MTEyNjA3MzAzNFowMjETMBEGA1UE
CgwKUHJveENlbnRlcjEbMBkGA1UEAwwSUHJveENlbnRlciBTdXBwb3J0MIICIjAN
BgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAp4Zh/5ppCTgQ0RPmEfBv9ZGYrF4g
UPKihGGpzR9fSp7d69/8EBDcBSdOUTUFHwMcVju/KKYjIRlRkEKNhD3HTkzYWYa8
RfZDdmUpkHvn+i3mhB21eGTkf8GsN0t+IHXpf5ryL3fijpSEoYB0DCZZf7QQnYEk
85fs98rrQhOB0jVAlF/b9KG462HnvyEDzAKqs4IrYqfRWIXnFkZx71FQXqU9pQPU
wtREcWhV9OBWONtGwhMiqppFHFKPNo4q8EIVw9zWHQf/Vxjdy1SO0baxBxHYv1mF
0AL65sBnXkeuALuuAcs7A8J4QhnsM/4gCXhQT8wU4WmkhURCAOAbVuoZYaNLpeGo
lQxne5pTa2wYE12H6SjQZ6ONR3HUx53gjKXUwmdOp9g37SlatN5oStpJlGELgBp6
hif3aM0y+0CzAzIlYJqLsTTdEcLCkdLTz478Qo3qBM5MErAHEntEg2lW6CyoYIzw
5iFCsL9THkwz4FyR+1A2WUA3MdyPUewJliHxhyjaB0YjWDsLt9OOg0dCJaEq8MFj
30DPcK3xetYIsYmtu2yLV52bJ4N+gm1Zbg22R8gniJiDkIAkGLnTtu40z/k20NrR
5CaMprZZwx8wl5JHs8m8cMofbrzWNkr7iZ82wq2Re5zL+CpSiUi4OHI8CN0bK3jF
kqxJRdmXPSOncokCAwEAAaNTMFEwHQYDVR0OBBYEFBXkNbqzn7o3aFol3Ape+G/v
zirVMB8GA1UdIwQYMBaAFBXkNbqzn7o3aFol3Ape+G/vzirVMA8GA1UdEwEB/wQF
MAMBAf8wDQYJKoZIhvcNAQELBQADggIBAJ52oY4siddzxCatk9li4b2a++Aq4ZIQ
Fwh9NcF/k1Ul+/0omhjRf5i+a9rjNSVYzSxsndnv9+D3CUZFfEwa5vk/bSN6YYHJ
iqI21yWHYSGMtR5xMFNDIY97kM5lhnQ2rWRCY7SJhr5FlGuWc+ofZ8XF0XvZs0m/
jiHNo0o4Vm2QZiw2Rkqs0NyzeSlBQ17Omdhl8+/9Yo8v282K5qXHTOwWnlWt4fX4
Z9ts0iVmneCMeI0NGpu/T/5oowgVHDh5nEVmU2Lpbfz/v7ndz0R2STpFBxVTQ9E3
yuG1G36x7QThRfi00MEsdPC3bYkgQvdG7vZlJ/j6QbPJb2/8dSFAFVV9mfiVQNj3
4feHDwHyFtyF5B+J4vJBuOYqWmHXp+eZ4YPPa3jzr1rGKMJFeEkCj7ZYdatDDc2N
aMMgYnrLJjuURRGTkJaxcdECEBua2HjvLDBD4c7X2E2REQ4Dk5mDWYptGDig5mXT
EQEYtcZRervbtE78wV7Zkda3etk/dkHPE/DCE/8nDus7Alne5UBaNSzK3pE88XcZ
AfQUlkMbwt3uDV1JdL94zmB06B/ypuZhtmbHGlJiFRqv1iVKpdbLObY02WvCdLVQ
WR6BgKsXCD0DhLzldeBALnfwlKkFUW3RgzrJcFCqAGITY4E6zK2yE96oBeoxL1Xw
jQDuBFQqrt8W
-----END CERTIFICATE-----"

# .env settings whose VALUE is copied: none of them holds a secret. Every other
# key is listed with its name and "<set>" or "<empty>".
ENV_ALLOWLIST=" VERSION REGISTRY HTTP_BIND HTTPS_BIND TLS_PORT TLS_ENABLED TZ NEXTAUTH_URL APP_URL \
PROXCENTER_OFFLINE PROXCENTER_INSTANCE_ID SESSION_IDLE_TIMEOUT SESSION_ABSOLUTE_TIMEOUT \
TEMPLATE_CATALOG_URL TEMPLATE_CATALOG_AUTO_UPDATE PVE_TIMEOUT_MS PVE_SLOW_READ_TIMEOUT_MS \
V2V_ROOT_CHOICE_TIMEOUT_MS POSTGRES_USER POSTGRES_DB POSTGRES_IMAGE CVE_FEED_URL CVE_DEBIAN_MIRROR \
PROXCENTER_HOST_IPS PROXCENTER_LOGFWD_EXTRA_SOURCES HTTP_PROXY HTTPS_PROXY NO_PROXY NODE_NAME NODE_IP \
VIP VIP_INTERFACE VIP_PREFIX VRRP_PRIORITY HA_SECURITY_LEVEL HA_REDIRECT_DISABLED HA_REDIRECT_EXEMPT_HOSTS \
PG_POOL_MAX APP_DB_USER REPLICATION_USER ORCHESTRATOR_URL LOG_LEVEL COMPOSE_PROJECT_NAME COMPOSE_FILE "

# Names of environment variables whose value is a secret: their values are
# collected (never written to the bundle) so they can be scrubbed everywhere.
readonly SECRET_NAME_RE='(PASS|SECRET|TOKEN|KEY|DSN|DATABASE_URL|CREDENTIAL|PRIVATE|COOKIE|AUTH)'

# Whether the value of a .env setting may be copied: on the allowlist (which
# wins: NEXTAUTH_URL says AUTH but is a URL), or an address, port or
# interface setting (PEER1_IP, VIP_INTERFACE...) whose name does not say
# secret.
safe_env_name() {
    case "$ENV_ALLOWLIST" in *" $1 "*) return 0 ;; esac
    printf '%s' "$1" | grep -qE "$SECRET_NAME_RE" && return 1
    printf '%s' "$1" | grep -qE '_(IP|IPS|PORT|BIND|INTERFACE|PREFIX|PRIORITY)$'
}

# ============================================
# Output helpers
# ============================================

if [ -t 1 ]; then
    RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'; BOLD=$'\033[1m'; NC=$'\033[0m'
else
    RED=""; GREEN=""; YELLOW=""; BOLD=""; NC=""
fi

log_info() { printf '%s\n' "  $*"; }
log_success() { printf '%s\n' "  ${GREEN}✓${NC} $*"; }
log_warning() { printf '%s\n' "  ${YELLOW}!${NC} $*" >&2; }
die() { printf '%s\n' "${RED}Error:${NC} $*" >&2; exit 1; }

show_usage() {
    cat <<'USAGE'
Usage: sudo ./proxcenter-support-bundle.sh [options]

Collects the logs and state of this ProxCenter installation into an archive
encrypted for ProxCenter support. Secrets are never collected.

Options:
  --since DURATION     Logs to collect: 24h, 72h (default), 7d, or any number
                       followed by m, h or d.
  --anonymize          Replace IP addresses, host names, connection and node
                       names and e-mail addresses with aliases. The table of
                       aliases is written next to the bundle and stays here.
  --dir PATH           Installation directory (default: /opt/proxcenter).
  --output PATH        Where to write the bundle (default: <dir>/support).
  --max-log-mb N       Keep at most the last N MB of logs per container
                       (default: 20).
  --keep-plaintext     Also keep the unencrypted archive, to review what is
                       sent. Delete it once the bundle is sent.
  --recipient FILE     Encrypt for this certificate (PEM) instead of the
                       ProxCenter support one, e.g. your partner's.
  -h, --help           Show this help.

Run it on each node of a high-availability installation.
USAGE
}

# ============================================
# Arguments
# ============================================

parse_args() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --since) [ $# -ge 2 ] || die "--since needs a value"; SINCE="$2"; shift 2 ;;
            --since=*) SINCE="${1#*=}"; shift ;;
            --anonymize) ANONYMIZE=1; shift ;;
            --dir) [ $# -ge 2 ] || die "--dir needs a value"; INSTALL_DIR="$2"; shift 2 ;;
            --dir=*) INSTALL_DIR="${1#*=}"; shift ;;
            --output) [ $# -ge 2 ] || die "--output needs a value"; OUTPUT_DIR="$2"; shift 2 ;;
            --output=*) OUTPUT_DIR="${1#*=}"; shift ;;
            --max-log-mb) [ $# -ge 2 ] || die "--max-log-mb needs a value"; MAX_LOG_MB="$2"; shift 2 ;;
            --max-log-mb=*) MAX_LOG_MB="${1#*=}"; shift ;;
            --keep-plaintext) KEEP_PLAINTEXT=1; shift ;;
            --recipient) [ $# -ge 2 ] || die "--recipient needs a value"; RECIPIENT="$2"; shift 2 ;;
            --recipient=*) RECIPIENT="${1#*=}"; shift ;;
            -h|--help) show_usage; exit 0 ;;
            *) show_usage >&2; die "unknown option: $1" ;;
        esac
    done

    # Docker takes Go durations, which have no "d".
    case "$SINCE" in
        *[!0-9mhd]*|""|[mhd]*) die "--since takes a number followed by m, h or d (e.g. 72h, 7d), not '$SINCE'" ;;
    esac
    local num="${SINCE%[mhd]}" unit="${SINCE##*[0-9]}"
    case "$num" in ""|*[!0-9]*) die "--since takes a number followed by m, h or d (e.g. 72h, 7d), not '$SINCE'" ;; esac
    case "$unit" in
        d) DOCKER_SINCE="$((10#$num * 24))h" ;;
        m|h) DOCKER_SINCE="$((10#$num))$unit" ;;
        *) die "--since takes a number followed by m, h or d (e.g. 72h, 7d), not '$SINCE'" ;;
    esac

    case "$MAX_LOG_MB" in ""|*[!0-9]*) die "--max-log-mb takes a whole number of megabytes" ;; esac
    [ "$MAX_LOG_MB" -ge 1 ] || die "--max-log-mb must be at least 1"

    [ -z "$OUTPUT_DIR" ] && OUTPUT_DIR="$INSTALL_DIR/support"
    return 0
}

# ============================================
# Preflight
# ============================================

preflight() {
    for cmd in docker openssl tar gzip awk sed timeout; do
        command -v "$cmd" >/dev/null 2>&1 || die "'$cmd' is required and was not found on this host"
    done
    if ! docker info >/dev/null 2>&1; then
        if [ "$(id -u)" -ne 0 ]; then
            die "cannot reach Docker: run this script with sudo"
        fi
        die "cannot reach the Docker daemon"
    fi

    if [ -n "$RECIPIENT" ]; then
        [ -r "$RECIPIENT" ] || die "cannot read the certificate $RECIPIENT"
        openssl x509 -in "$RECIPIENT" -noout 2>/dev/null || die "$RECIPIENT is not a PEM certificate"
    elif [ -z "$SUPPORT_CERT" ]; then
        die "this copy of the script carries no support certificate: download it again, or pass --recipient"
    fi
}

# ============================================
# Collection
# ============================================

# Runs a command with a time limit; its failure is noted in the output, never
# fatal: a bundle is most needed when something does not work.
try() {
    local out
    if out=$(timeout "$EXEC_TIMEOUT" "$@" 2>&1); then
        printf '%s\n' "$out"
    else
        printf '%s\n' "$out"
        printf '[command failed or timed out: %s]\n' "$1 ${2:-}"
    fi
}

section() { printf '\n===== %s =====\n' "$1"; }

# Containers of this installation: those Compose started from its directory,
# then, for a stack started another way, the "proxcenter" Compose project.
list_containers() {
    local names
    names=$(docker ps -a --filter "label=com.docker.compose.project.working_dir=$INSTALL_DIR" --format '{{.Names}}' 2>/dev/null || true)
    if [ -z "$names" ]; then
        names=$(docker ps -a --filter "label=com.docker.compose.project=proxcenter" --format '{{.Names}}' 2>/dev/null || true)
    fi
    printf '%s\n' "$names" | sed '/^$/d' | sort
}

# Container of a Compose service, if this installation runs one.
service_container() {
    local svc="$1" c
    for c in $CONTAINERS; do
        if [ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$c" 2>/dev/null)" = "$svc" ]; then
            printf '%s\n' "$c"
            return 0
        fi
    done
    return 1
}

readonly TAB=$'\t'

# The settings of a .env, one "NAME=value" per line. The further lines of a
# quoted value that runs over several lines follow it, each led by a tab, so
# that none of them is ever taken for a setting of its own.
env_records() {
    awk '
        { sub(/\r$/, "") }
        open != "" { print "\t" $0; if (index($0, open) > 0) open = ""; next }
        {
            line = $0
            sub(/^[ \t]*(export[ \t]+)?/, "", line)
            if (line !~ /^[A-Za-z_][A-Za-z0-9_]*=/) next
            print line
            value = line
            sub(/^[^=]*=/, "", value)
            quote = substr(value, 1, 1)
            if ((quote == "\"" || quote == "\047") && index(substr(value, 2), quote) == 0) open = quote
        }
    ' "$1"
}

# Credentials a value carries in the userinfo of a URL, with or without a
# scheme: the password of user:password@host, or the token of token@host.
embedded_credentials() {
    printf '%s\n' "$1" | sed -nE \
        -e 's#^([A-Za-z][A-Za-z0-9+.-]*://)?[^/@:[:space:]]*:([^/@[:space:]]+)@.*#\2#p' \
        -e 's#^[A-Za-z][A-Za-z0-9+.-]*://([^/@:[:space:]]+)@.*#\1#p'
}

# Values to scrub: every secret-named variable of every container, every .env
# value outside the allowlist, and the credentials inside any value (a proxy
# URL is on the allowlist, its password is not). Written only to the private
# work dir.
collect_secrets() {
    local c line name value secret=0
    {
        for c in $CONTAINERS; do
            # A value of several lines: its further lines carry no NAME=.
            docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$c" 2>/dev/null \
                | awk '/^[A-Za-z_][A-Za-z0-9_]*=/ { print; next } { print "\t" $0 }' || true
        done
        if [ -r "$INSTALL_DIR/.env" ]; then
            env_records "$INSTALL_DIR/.env" || true
        fi
    } | while IFS= read -r line; do
        case "$line" in
            "$TAB"*)
                # Further line of the previous value: secret if that one is.
                if [ "$secret" = 1 ]; then printf '%s\n' "${line#"$TAB"}"; fi
                continue ;;
        esac
        name="${line%%=*}"
        value="${line#*=}"
        value="${value%\"}"; value="${value#\"}"; value="${value%\'}"; value="${value#\'}"
        secret=0
        embedded_credentials "$value"
        safe_env_name "$name" && continue
        if ! printf '%s' "$name" | grep -qE "$SECRET_NAME_RE"; then
            # A container variable with a harmless name stays; a .env value
            # outside the allowlist is treated as a secret all the same.
            grep -qE "^[[:space:]]*(export[[:space:]]+)?${name}=" "$INSTALL_DIR/.env" 2>/dev/null || continue
        fi
        secret=1
        printf '%s\n' "$value"
    done | awk 'length($0) >= 6' | sort -u | awk '{ print length($0) "\t" $0 }' | sort -rn | cut -f2- > "$WORK/secrets"
}

# What is printed of a setting whose value is not a secret: the value, short
# of what a URL can still carry, its userinfo and its query string.
public_value() {
    printf '%s' "$1" | sed -E \
        -e 's#^(["'"'"']?([A-Za-z][A-Za-z0-9+.-]*://)?)[^/@[:space:]]*@#\1[REDACTED]@#' \
        -e 's#\?.*$#?[REDACTED]#'
}

collect_host() {
    local f="$BUNDLE/host/system.txt"
    mkdir -p "$BUNDLE/host"
    {
        section "date"; date -u '+%Y-%m-%dT%H:%M:%SZ'; date
        section "hostname"; hostname 2>/dev/null || true; hostname -f 2>/dev/null || true
        section "os"; cat /etc/os-release 2>/dev/null || true; uname -a
        section "uptime"; uptime
        section "cpu"; nproc 2>/dev/null || true; grep -m1 'model name' /proc/cpuinfo 2>/dev/null || true
        section "memory"; free -m 2>/dev/null || cat /proc/meminfo
        section "disks"; df -hT -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null || df -h
        section "time sync"; try timedatectl status
        section "docker version"; try docker version
        section "docker compose version"; try docker compose version
        section "docker info"; try docker info --format 'Server {{.ServerVersion}} | storage {{.Driver}} | logging {{.LoggingDriver}} | cgroup {{.CgroupDriver}} v{{.CgroupVersion}} | cpus {{.NCPU}} | memory {{.MemTotal}} | root {{.DockerRootDir}} | containers {{.Containers}} ({{.ContainersRunning}} running, {{.ContainersStopped}} stopped) | images {{.Images}}'
        section "docker disk usage"; try docker system df
        section "listening ports"; if command -v ss >/dev/null 2>&1; then try ss -ltnup; else try netstat -ltnup; fi
    } > "$f" 2>&1

    # OOM kills and Docker errors of the kernel log, the usual cause of an
    # unexplained restart.
    {
        section "kernel: out of memory"
        if command -v journalctl >/dev/null 2>&1; then
            timeout "$EXEC_TIMEOUT" journalctl -k --since "-${DOCKER_SINCE}" --no-pager 2>/dev/null | grep -iE 'out of memory|oom|killed process' | tail -n 200 || true
        else
            dmesg 2>/dev/null | grep -iE 'out of memory|oom|killed process' | tail -n 200 || true
        fi
        section "docker daemon: errors and warnings"
        if command -v journalctl >/dev/null 2>&1; then
            timeout "$EXEC_TIMEOUT" journalctl -u docker --since "-${DOCKER_SINCE}" --no-pager 2>/dev/null | grep -iE 'level=(error|warn)' | tail -n 300 || true
        fi
    } > "$BUNDLE/host/kernel-docker.txt" 2>&1
}

collect_install_dir() {
    mkdir -p "$BUNDLE/install"
    local f
    # Compose files only: the directory also holds TLS keys and the Patroni
    # configuration, which are never collected.
    for f in "$INSTALL_DIR"/docker-compose*.yml "$INSTALL_DIR"/docker-compose*.yaml "$INSTALL_DIR"/ha-convert-status.json; do
        [ -f "$f" ] || continue
        cp "$f" "$BUNDLE/install/$(basename "$f")"
    done
    for f in "$INSTALL_DIR"/*.log; do
        [ -f "$f" ] || continue
        tail -n 2000 "$f" > "$BUNDLE/install/$(basename "$f")"
    done

    {
        printf '# .env of %s: values only for settings that hold no secret\n' "$INSTALL_DIR"
        if [ -r "$INSTALL_DIR/.env" ]; then
            local line name value
            while IFS= read -r line; do
                # The further lines of a multi-line value are never printed.
                case "$line" in "$TAB"*) continue ;; esac
                name="${line%%=*}"
                value="${line#*=}"
                if safe_env_name "$name"; then
                    printf '%s=%s\n' "$name" "$(public_value "$value")"
                elif [ -n "$value" ] && [ "$value" != '""' ] && [ "$value" != "''" ]; then
                    printf '%s=<set>\n' "$name"
                else
                    printf '%s=<empty>\n' "$name"
                fi
            done < <(env_records "$INSTALL_DIR/.env")
        else
            printf '# no readable .env\n'
        fi
        printf '\n# files of %s (names and sizes only)\n' "$INSTALL_DIR"
        ls -la "$INSTALL_DIR" 2>/dev/null || true
    } > "$BUNDLE/install/env.txt"
}

# The state of a container without the values of its environment.
readonly INSPECT_FORMAT='name: {{.Name}}
service: {{index .Config.Labels "com.docker.compose.service"}}
image: {{.Config.Image}}
image id: {{.Image}}
created: {{.Created}}
status: {{.State.Status}} | running {{.State.Running}} | restarting {{.State.Restarting}} | paused {{.State.Paused}} | OOM killed {{.State.OOMKilled}} | exit code {{.State.ExitCode}}
error: {{.State.Error}}
started: {{.State.StartedAt}} | finished: {{.State.FinishedAt}}
restart count: {{.RestartCount}} | policy: {{.HostConfig.RestartPolicy.Name}}
health: {{with index .State "Health"}}{{.Status}} | failing streak {{.FailingStreak}}{{else}}none{{end}}
limits: memory {{.HostConfig.Memory}} | nano cpus {{.HostConfig.NanoCpus}}
log driver: {{.HostConfig.LogConfig.Type}} {{json .HostConfig.LogConfig.Config}}
compose: project {{index .Config.Labels "com.docker.compose.project"}} | version {{index .Config.Labels "com.docker.compose.version"}} | config hash {{index .Config.Labels "com.docker.compose.config-hash"}}
environment (names only): {{range .Config.Env}}{{index (split . "=") 0}} {{end}}
mounts: {{range .Mounts}}{{.Type}} {{if eq .Type "volume"}}{{index . "Name"}}{{else}}{{.Source}}{{end}} -> {{.Destination}} ({{if .RW}}rw{{else}}ro{{end}}); {{end}}
networks: {{range $name, $net := .NetworkSettings.Networks}}{{$name}} {{$net.IPAddress}}; {{end}}
ports: {{json .NetworkSettings.Ports}}
{{with index .State "Health"}}last health checks:
{{range .Log}}  {{.Start}} exit {{.ExitCode}}: {{.Output}}
{{end}}{{end}}'

collect_containers() {
    local c dir image max_bytes size
    max_bytes=$((MAX_LOG_MB * 1024 * 1024))
    mkdir -p "$BUNDLE/containers"
    {
        section "docker ps"
        try docker ps -a --filter "label=com.docker.compose.project=proxcenter" --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.RunningFor}}'
        section "resource usage"
        if [ -n "$CONTAINERS" ]; then
            # shellcheck disable=SC2086
            try docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}\t{{.PIDs}}' $CONTAINERS
        fi
    } > "$BUNDLE/containers/overview.txt" 2>&1

    for c in $CONTAINERS; do
        dir="$BUNDLE/containers/$c"
        mkdir -p "$dir"
        {
            docker inspect --format "$INSPECT_FORMAT" "$c" 2>&1 || true
            image=$(docker inspect --format '{{.Image}}' "$c" 2>/dev/null || true)
            if [ -n "$image" ]; then
                section "image"
                docker image inspect --format 'digests: {{json .RepoDigests}}
created: {{.Created}}
version label: {{index .Config.Labels "org.opencontainers.image.version"}}
revision label: {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image" 2>&1 || true
            fi
        } > "$dir/state.txt"

        # Only the tail is ever written: a week of Patroni logs can run to
        # hundreds of megabytes.
        { timeout $((EXEC_TIMEOUT * 4)) docker logs --timestamps --since "$DOCKER_SINCE" "$c" 2>&1 || true; } | tail -c "$((max_bytes + 1))" > "$dir/logs.raw"
        size=$(wc -c < "$dir/logs.raw")
        if [ "$size" -gt "$max_bytes" ]; then
            {
                printf '[truncated: kept the last %s MB of the logs since %s]\n' "$MAX_LOG_MB" "$SINCE"
                sed '1d' "$dir/logs.raw"
            } > "$dir/logs.txt"
        else
            mv "$dir/logs.raw" "$dir/logs.txt"
        fi
        rm -f "$dir/logs.raw"
    done
}

# Read-only queries, through the database container's own client.
readonly DB_QUERIES="
\\echo '----- version'
SELECT version();
\\echo '----- size'
SELECT pg_size_pretty(pg_database_size(current_database()));
\\echo '----- connections by state'
SELECT coalesce(state, '-'), count(*) FROM pg_stat_activity GROUP BY 1 ORDER BY 2 DESC;
\\echo '----- largest tables'
SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) FROM pg_catalog.pg_statio_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 15;
\\echo '----- migrations applied, last applied'
SELECT count(*), max(finished_at) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
\\echo '----- last 10 migrations'
SELECT migration_name, started_at, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY started_at DESC LIMIT 10;
\\echo '----- unfinished or rolled back migrations'
SELECT migration_name, started_at, rolled_back_at, left(logs, 2000) FROM _prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL;
"

collect_database() {
    local db
    mkdir -p "$BUNDLE/database"
    db=$(service_container postgres || service_container patroni || true)
    {
        if [ -z "$db" ]; then
            printf 'no database container in this installation\n'
        else
            printf 'container: %s\n' "$db"
            # The client runs inside the container, as its own user: no
            # password goes through this host's command line.
            printf '%s\n' "$DB_QUERIES" | try docker exec -i "$db" sh -c 'psql -X -A -F " | " -P footer=off -v ON_ERROR_STOP=0 -U "${PGUSER:-${POSTGRES_USER:-postgres}}" -d "${POSTGRES_DB:-proxcenter}"'
            if [ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$db" 2>/dev/null)" = "patroni" ]; then
                section "patroni cluster"
                try docker exec "$db" patronictl -c /etc/patroni/patroni.yml list
            fi
        fi
    } > "$BUNDLE/database/database.txt" 2>&1
}

collect_application() {
    local fe orch
    mkdir -p "$BUNDLE/application"
    fe=$(service_container frontend || true)
    orch=$(service_container orchestrator || true)
    {
        section "frontend health"
        if [ -n "$fe" ]; then try docker exec "$fe" wget -qO- -T 10 http://127.0.0.1:3000/api/health; else printf 'no frontend container\n'; fi
    } > "$BUNDLE/application/frontend-health.txt" 2>&1
    {
        # The orchestrator's status report, what Settings > Platform status
        # shows. The API key is expanded inside the container by printf, a
        # shell builtin, and sent over nc's standard input: it is on no
        # command line, neither here nor in the container, whose processes
        # the host's process list shows too.
        if [ -n "$orch" ]; then
            # shellcheck disable=SC2016
            try docker exec "$orch" sh -c 'command -v nc >/dev/null 2>&1 || { echo "nc is not available in this container: status not collected"; exit 0; }; printf "GET /api/v1/system/status HTTP/1.0\r\nHost: 127.0.0.1\r\nX-API-Key: %s\r\n\r\n" "${PROXCENTER_API_API_KEY:-}" | nc -w 10 127.0.0.1 8080 | sed "1,/^\r\{0,1\}$/d"'
        else
            printf 'no orchestrator container\n'
        fi
    } > "$BUNDLE/application/orchestrator-status.json" 2>&1
}

# Host names of the Proxmox connections and nodes, for --anonymize. Only read
# when asked, and kept in the work dir.
collect_known_names() {
    local db
    : > "$WORK/names"
    ANON_NOTES=""
    db=$(service_container postgres || service_container patroni || true)
    # The names of the connections and nodes only exist in the database: when
    # it cannot be read, say so rather than call the bundle anonymized.
    if [ -n "$db" ] && printf '%s\n' "SELECT name FROM \"Connection\"; SELECT \"baseUrl\" FROM \"Connection\"; SELECT \"locationLabel\" FROM \"Connection\"; SELECT node FROM \"ManagedHost\"; SELECT \"displayName\" FROM \"ManagedHost\"; SELECT \"sshAddress\" FROM \"ManagedHost\";" \
        | timeout "$EXEC_TIMEOUT" docker exec -i "$db" sh -c 'psql -X -A -t -q -v ON_ERROR_STOP=1 -U "${PGUSER:-${POSTGRES_USER:-postgres}}" -d "${POSTGRES_DB:-proxcenter}"' > "$WORK/names.db" 2>/dev/null; then
        sed -E 's#^[A-Za-z][A-Za-z0-9+.-]*://##; s#[/:].*$##' "$WORK/names.db" | grep -vE '^[0-9.]+$' >> "$WORK/names" || true
    else
        ANON_NOTES="the names of the Proxmox connections and nodes could not be read from the database: they are replaced only where they are part of a URL or of a known domain"
    fi
    rm -f "$WORK/names.db"
    { hostname 2>/dev/null || true; hostname -f 2>/dev/null || true; } >> "$WORK/names"
    # The host of every URL the bundle holds (NEXTAUTH_URL, a proxy, a
    # Proxmox node in a log line...), short of the Compose service names
    # (no dot) and of public services, which tell nothing about the site.
    grep -rhoE '[A-Za-z][A-Za-z0-9+.-]*://[A-Za-z0-9.-]+' "$BUNDLE" 2>/dev/null \
        | sed -E 's#^[^:]*://##' \
        | grep -F '.' \
        | grep -vE '^[0-9.]+$' \
        | grep -viE '(^|\.)(github\.com|githubusercontent\.com|ghcr\.io|docker\.io|docker\.com|proxcenter\.io|debian\.org|ubuntu\.com|alpinelinux\.org|letsencrypt\.org|example\.(com|org|net|invalid))$' \
        | sort -u >> "$WORK/names" || true
    # Search domains: every name under them is replaced, not only the known ones.
    : > "$WORK/domains"
    awk '$1 == "search" || $1 == "domain" { for (i = 2; i <= NF; i++) print $i }' /etc/resolv.conf 2>/dev/null >> "$WORK/domains" || true
    awk -F. 'NF >= 3 { d = $2; for (i = 3; i <= NF; i++) d = d "." $i; print d }' "$WORK/names" >> "$WORK/domains"
    # Lower case variants too. A name of 3 characters or less ("pve", the
    # default node name) cannot be told from an ordinary word: it is left as
    # is, and the operator is told which.
    awk 'length($0) > 3 { print; print tolower($0) }' "$WORK/names" | sort -u | awk '{ print length($0) "\t" $0 }' | sort -rn | cut -f2- > "$WORK/names.sorted"
    ANON_SHORT=$(awk 'length($0) > 0 && length($0) <= 3' "$WORK/names" | sort -u | tr '\n' ' ' | sed 's/ $//')
    awk 'length($0) > 3 && index($0, ".") > 0 { print tolower($0) }' "$WORK/domains" | sed 's/\.$//' | sort -u | awk '{ print length($0) "\t" $0 }' | sort -rn | cut -f2- > "$WORK/domains.sorted"
}

# ============================================
# Scrubbing
# ============================================

# Shapes of credentials, in any collected text. GNU sed (every supported host).
scrub_patterns() {
    # Terminal colours first (the orchestrator's console format), then the
    # credentials. Two things are set aside before the rules run and put back
    # after them, as \x01name\x02: a Compose placeholder such as
    # ${POSTGRES_PASSWORD:-}, kept for what it says, and the <set> / <empty>
    # this script writes for a .env value. Everything else that follows a
    # secret-sounding name goes, "$2b$10$..." included.
    local names='(pass(word|wd|phrase)|pwd|secret|token|credentials?|api[_-]?key|apikey|access[_-]?key|cookie|private[_-]?key)[A-Za-z0-9_-]*|session[_-]?id'
    sed -E \
        -e 's#\x1b\[[0-9;]*[A-Za-z]##g' \
        -e 's#\$\{([A-Za-z_][A-Za-z0-9_]*)#\x01\1\x02#g' \
        -e 's#=<(set|empty)>$#=\x01\1\x02#' \
        -e 's#([A-Za-z][A-Za-z0-9+.-]*://[^/:@[:space:]"'"'"'\x01]*):[^@[:space:]"'"'"'/\x01]+@#\1:[REDACTED]@#g' \
        -e 's#([A-Za-z][A-Za-z0-9+.-]*://)[^/:@[:space:]"'"'"'\x01]+@#\1[REDACTED]@#g' \
        -e 's#(PVEAPIToken=[^=[:space:]"]+=)[^[:space:]",;]+#\1[REDACTED]#g' \
        -e 's#(PVEAuthCookie=)[^[:space:]";]+#\1[REDACTED]#g' \
        -e 's#(CSRFPreventionToken[":[:space:]=]+)[^[:space:]",;]+#\1[REDACTED]#gI' \
        -e 's#(authorization"?[[:space:]]*[:=][[:space:]]*"?)[^"]*#\1[REDACTED]#gI' \
        -e 's#(Bearer[[:space:]]+)[A-Za-z0-9._~+/=-]+#\1[REDACTED]#gI' \
        -e 's#(Basic[[:space:]]+)[A-Za-z0-9+/=]{8,}#\1[REDACTED]#g' \
        -e 's#(pxc_)[A-Za-z0-9_-]{8,}#\1[REDACTED]#g' \
        -e 's#eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*#[REDACTED-JWT]#g' \
        -e 's#([?&](key|sig|signature|auth|code)=)[^&[:space:]"'"'"']+#\1[REDACTED]#gI' \
        -e 's#^([[:space:]]*(-[[:space:]]+)?[A-Za-z0-9_.-]*('"$names"')"?[[:space:]]*[:=][[:space:]]*)[^\x01["[:space:]].*$#\1[REDACTED]#I' \
        -e 's#(('"$names"')"?[[:space:]]*[:=][[:space:]]*)"[^"\x01][^"]*"#\1"[REDACTED]"#gI' \
        -e 's#(('"$names"')"?[[:space:]]*[:=][[:space:]]*)[^\x01["[:space:],;&}][^"[:space:],;&}]*#\1[REDACTED]#gI' \
        -e 's#=\x01(set|empty)\x02$#=<\1>#' \
        -e 's#\x01([A-Za-z_][A-Za-z0-9_]*)\x02#${\1#g'
}

# The exact values of the secrets, and private key blocks. Portable awk
# (mawk on Debian, gawk elsewhere): literal matching, no regex on the values.
scrub_values() {
    awk '
        FILENAME == ARGV[1] { if (length($0) >= 6) s[++n] = $0; next }
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/ { print "[REDACTED PRIVATE KEY]"; skip = 1; next }
        skip { if ($0 ~ /-----END [A-Z ]*PRIVATE KEY-----/) skip = 0; next }
        {
            line = $0
            for (i = 1; i <= n; i++) {
                out = ""
                while ((p = index(line, s[i])) > 0) {
                    out = out substr(line, 1, p - 1) "[REDACTED]"
                    line = substr(line, p + length(s[i]))
                }
                line = out line
            }
            print line
        }
    ' "$WORK/secrets" -
}

scrub_bundle() {
    local f
    while IFS= read -r f; do
        # The known values first, whole: a pattern that stopped at a comma or
        # a space inside one would otherwise leave its tail behind.
        scrub_values < "$f" | scrub_patterns > "$f.scrubbed"
        mv "$f.scrubbed" "$f"
    done < <(find "$BUNDLE" -type f)
}

# Stable aliases for addresses and names, across every file of the bundle.
anonymize_bundle() {
    local files
    files=$(find "$BUNDLE" -type f | sort)
    # shellcheck disable=SC2086
    awk -v mapfile="$MAPPING" '
        function isword(ch) { return ch ~ /[A-Za-z0-9_-]/ }
        function alias(orig, kind,    k) {
            k = kind SUBSEP orig
            if (!(k in seen)) { seen[k] = kind "-" (++count[kind]); order[++norder] = k }
            return seen[k]
        }
        # Replaces every occurrence of a literal name that is not part of a
        # longer word.
        function replace_name(line, name, kind,    out, p, before, after, low, lname) {
            out = ""
            low = tolower(line); lname = tolower(name)
            while ((p = index(low, lname)) > 0) {
                before = (p > 1) ? substr(line, p - 1, 1) : ""
                after = substr(line, p + length(name), 1)
                if (isword(before) || isword(after) || before == ".") {
                    out = out substr(line, 1, p + length(name) - 1)
                } else {
                    out = out substr(line, 1, p - 1) alias(tolower(substr(line, p, length(name))), kind)
                }
                line = substr(line, p + length(name)); low = substr(low, p + length(name))
            }
            return out line
        }
        # Every host name under a domain, and the domain itself.
        function replace_domain(line, dom,    out, p, s, e, low, host, after) {
            out = ""
            low = tolower(line)
            while ((p = index(low, dom)) > 0) {
                e = p + length(dom)
                after = substr(line, e, 1)
                if (isword(after)) { out = out substr(line, 1, e - 1); line = substr(line, e); low = substr(low, e); continue }
                s = p
                while (s > 1 && substr(line, s - 1, 1) ~ /[A-Za-z0-9.-]/) s--
                host = tolower(substr(line, s, e - s))
                sub(/^[.-]+/, "", host)
                out = out substr(line, 1, s - 1) (host == dom ? alias(dom, "domain") ".invalid" : alias(host, "host"))
                line = substr(line, e); low = substr(low, e)
            }
            return out line
        }
        function valid_ipv4(ip,    parts, n, i) {
            n = split(ip, parts, ".")
            if (n != 4) return 0
            for (i = 1; i <= 4; i++) if (parts[i] + 0 > 255 || length(parts[i]) > 3) return 0
            if (ip ~ /^127\./ || ip == "0.0.0.0" || ip ~ /^255\./) return 0
            return 1
        }
        function replace_regex(line, re, kind,    out, tok, before, after, skip) {
            out = ""
            while (match(line, re)) {
                tok = substr(line, RSTART, RLENGTH)
                # The character before the match, across what was already consumed.
                before = (RSTART > 1) ? substr(line, RSTART - 1, 1) : substr(out, length(out), 1)
                after = substr(line, RSTART + RLENGTH, 1)
                skip = 0
                if (kind == "ip" && (!valid_ipv4(tok) || before ~ /[0-9.]/ || after ~ /[0-9]/)) {
                    skip = RLENGTH
                } else if (kind == "ip6" && before ~ /[0-9A-Za-z]/) {
                    # Glued to a word, as in "server:2001:db8::5": the match
                    # took the colon after the word. Try again one character on.
                    skip = 1
                } else if (kind == "ip6" && (tok == "::" || tok == "::1" || (index(tok, "::") == 0 && gsub(/:/, ":", tok) < 5) || after ~ /[0-9A-Za-z]/)) {
                    skip = RLENGTH
                }
                if (skip > 0) {
                    out = out substr(line, 1, RSTART + skip - 1)
                    line = substr(line, RSTART + skip)
                    continue
                }
                out = out substr(line, 1, RSTART - 1) (kind == "email" ? alias(tolower(tok), "user") "@example.invalid" : alias(tok, kind))
                line = substr(line, RSTART + RLENGTH)
            }
            return out line
        }
        FILENAME == ARGV[1] { if (length($0) > 0) names[++nn] = $0; next }
        FILENAME == ARGV[2] { if (length($0) > 0) doms[++nd] = $0; next }
        FNR == 1 { if (current != "") close(current ".anon"); current = FILENAME }
        {
            line = $0
            line = replace_regex(line, "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z][A-Za-z]+", "email")
            for (i = 1; i <= nd; i++) line = replace_domain(line, doms[i])
            for (i = 1; i <= nn; i++) line = replace_name(line, names[i], "host")
            line = replace_regex(line, "[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+", "ip")
            line = replace_regex(line, "[0-9A-Fa-f]*:[0-9A-Fa-f:]*:[0-9A-Fa-f]+", "ip6")
            print line > (current ".anon")
        }
        END {
            if (current != "") close(current ".anon")
            print "# Aliases of this bundle. Keep this file: it is NOT part of the bundle." > mapfile
            for (i = 1; i <= norder; i++) { split(order[i], kv, SUBSEP); print seen[order[i]] "\t" kv[2] > mapfile }
        }
    ' "$WORK/names.sorted" "$WORK/domains.sorted" $files
    local f
    for f in $files; do
        if [ -f "$f.anon" ]; then mv "$f.anon" "$f"; else : > "$f"; fi
    done
}

# ============================================
# Packaging
# ============================================

write_manifest() {
    {
        printf 'ProxCenter support bundle\n'
        printf 'format: %s\n' "$BUNDLE_FORMAT"
        printf 'created: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
        printf 'logs since: %s\n' "$SINCE"
        printf 'max log per container: %s MB\n' "$MAX_LOG_MB"
        if [ "$ANONYMIZE" != 1 ]; then
            printf 'anonymized: no\n'
        elif [ -n "${ANON_NOTES:-}" ] || [ -n "${ANON_SHORT:-}" ]; then
            printf 'anonymized: partly\n'
            [ -z "${ANON_NOTES:-}" ] || printf '  %s\n' "$ANON_NOTES"
            [ -z "${ANON_SHORT:-}" ] || printf '  %s name(s) of 3 characters or less left as they are\n' "$(printf '%s\n' "$ANON_SHORT" | wc -w | tr -d ' ')"
        else
            printf 'anonymized: yes\n'
        fi
        printf 'installation directory: %s\n' "$INSTALL_DIR"
        printf 'containers: %s\n' "$(printf '%s' "$CONTAINERS" | tr '\n' ' ')"
        printf '\nNot collected: values of container environment variables, .env values\n'
        printf 'outside the settings that hold no secret, any other file of the\n'
        printf 'installation directory. Secret values are masked in every file.\n'
        printf '\nfiles:\n'
        (cd "$BUNDLE" && find . -type f ! -name MANIFEST.txt -exec wc -c {} \; | sort -k2)
    } > "$BUNDLE/MANIFEST.txt"
}

encrypt() {
    local cert="$1" in="$2" out="$3"
    # AES-256-GCM needs OpenSSL 3; OpenSSL 1.1 (Ubuntu 20.04) falls back to CBC.
    if openssl cms -encrypt -binary -aes-256-gcm -recip "$cert" -keyopt rsa_padding_mode:oaep -outform DER -in "$in" -out "$out" 2>/dev/null && [ -s "$out" ]; then
        return 0
    fi
    rm -f "$out"
    openssl cms -encrypt -binary -aes256 -recip "$cert" -keyopt rsa_padding_mode:oaep -outform DER -in "$in" -out "$out" 2>/dev/null && [ -s "$out" ] \
        || die "encryption failed (openssl cms)"
}

human_size() {
    awk -v b="$1" 'BEGIN { split("B KB MB GB", u, " "); i = 1; while (b >= 1024 && i < 4) { b /= 1024; i++ } fmt = (i == 1) ? "%d %s" : "%.1f %s"; printf fmt, b, u[i] }'
}

# ============================================
# Main
# ============================================

main() {
    parse_args "$@"
    preflight

    printf '\n%sProxCenter support bundle%s\n\n' "$BOLD" "$NC"

    mkdir -p "$OUTPUT_DIR"
    chmod 700 "$OUTPUT_DIR" 2>/dev/null || true
    # On disk next to the bundle, root only: /tmp is often a small tmpfs.
    WORK=$(mktemp -d "$OUTPUT_DIR/.work.XXXXXX")
    trap 'rm -rf "$WORK"' EXIT
    STAMP=$(date -u '+%Y%m%dT%H%M%SZ')
    local label
    if [ "$ANONYMIZE" = 1 ]; then
        label="$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
    else
        label="$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo host)"
        label=$(printf '%s' "$label" | tr -c 'A-Za-z0-9-' '-' | sed 's/-*$//')
    fi
    NAME="proxcenter-support-${label}-${STAMP}"
    BUNDLE="$WORK/$NAME"
    mkdir -p "$BUNDLE"
    MAPPING="$OUTPUT_DIR/$NAME-aliases.txt"

    CONTAINERS=$(list_containers)
    if [ -z "$CONTAINERS" ]; then
        log_warning "no ProxCenter container found for $INSTALL_DIR: collecting the host only"
    else
        log_info "Containers: $(printf '%s' "$CONTAINERS" | tr '\n' ' ')"
    fi

    collect_secrets
    collect_host;          log_success "Host"
    collect_install_dir;   log_success "Installation files (secrets masked)"
    collect_containers;    log_success "Containers and logs since $SINCE"
    collect_database;      log_success "Database"
    collect_application;   log_success "Application status"

    scrub_bundle;          log_success "Secrets masked"
    if [ "$ANONYMIZE" = 1 ]; then
        collect_known_names
        anonymize_bundle;  log_success "Addresses and names replaced by aliases"
        if [ -n "$ANON_NOTES" ]; then
            log_warning "Anonymization is partial: $ANON_NOTES."
        fi
        if [ -n "$ANON_SHORT" ]; then
            log_warning "Left as they are, too short to tell from ordinary words: $ANON_SHORT"
        fi
    fi
    write_manifest

    local plain="$WORK/$NAME.tar.gz" out="$OUTPUT_DIR/$NAME.p7m" cert
    tar -C "$WORK" -czf "$plain" "$NAME"
    if [ -n "$RECIPIENT" ]; then
        cert="$RECIPIENT"
    else
        cert="$WORK/support.pem"
        printf '%s\n' "$SUPPORT_CERT" > "$cert"
    fi
    encrypt "$cert" "$plain" "$out"
    chmod 600 "$out"
    if [ "$KEEP_PLAINTEXT" = 1 ]; then
        cp "$plain" "$OUTPUT_DIR/$NAME.tar.gz"
        chmod 600 "$OUTPUT_DIR/$NAME.tar.gz"
    fi

    printf '\n%sBundle ready%s\n' "$BOLD" "$NC"
    log_info "$out ($(human_size "$(wc -c < "$out")"))"
    log_info "SHA-256 $(sha256sum "$out" | cut -d' ' -f1)"
    log_info "Encrypted for: $(openssl x509 -in "$cert" -noout -subject -nameopt RFC2253 2>/dev/null | sed 's/^subject= *//')"
    printf '\n'
    if [ -n "$RECIPIENT" ]; then
        log_info "Send this file to the holder of that certificate. Only they can open it."
    else
        log_info "Send this file to ProxCenter support (support@proxcenter.io). Only support can open it."
    fi
    if [ "$ANONYMIZE" = 1 ]; then
        log_info "Aliases: $MAPPING"
        log_info "Keep that file here, do not send it: it tells you which host is host-1, ip-1..."
    fi
    if [ "$KEEP_PLAINTEXT" = 1 ]; then
        log_warning "Unencrypted copy: $OUTPUT_DIR/$NAME.tar.gz. Review it, then delete it."
    fi
}

main "$@"
