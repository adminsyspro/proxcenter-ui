#!/bin/bash
set -e

# ============================================
# ProxCenter Community Installation Script
# ============================================
# Usage: curl -fsSL https://proxcenter.io/install/community | sudo bash
# ============================================

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
DIM='\033[2m'
NC='\033[0m'

# Configuration
INSTALL_DIR="/opt/proxcenter"
COMPOSE_URL="https://raw.githubusercontent.com/adminsyspro/proxcenter-ui/main/docker-compose.community.yml"
FRONTEND_IMAGE="ghcr.io/adminsyspro/proxcenter-frontend:latest"

TOTAL_STEPS=4
START_TIME=$(date +%s)

# ============================================
# Helper Functions
# ============================================

step() {
    local step_num=$1
    local msg=$2
    echo ""
    echo -e "${BOLD}${BLUE}[$step_num/$TOTAL_STEPS]${NC} ${BOLD}$msg${NC}"
}

log_info() {
    echo -e "    ${DIM}$1${NC}"
}

log_success() {
    echo -e "    ${GREEN}✓${NC} $1"
}

log_warning() {
    echo -e "    ${YELLOW}!${NC} $1"
}

log_error() {
    echo -e "\n    ${RED}✗ $1${NC}"
    exit 1
}

spinner() {
    local pid=$1
    local msg=${2:-"Please wait"}
    local chars="⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
    local i=0
    tput civis 2>/dev/null || true
    while kill -0 "$pid" 2>/dev/null; do
        printf "\r    ${DIM}%s %s${NC}" "${chars:i++%${#chars}:1}" "$msg"
        sleep 0.1
    done
    printf "\r\033[K"
    tput cnorm 2>/dev/null || true
}

format_duration() {
    local secs=$1
    if [ "$secs" -lt 60 ]; then
        echo "${secs}s"
    else
        echo "$((secs / 60))m $((secs % 60))s"
    fi
}

cleanup_on_error() {
    echo ""
    echo -e "${RED}${BOLD}Installation failed.${NC}"
    echo -e "${DIM}    Logs may help diagnose the issue:${NC}"
    echo -e "${DIM}    - Check Docker: docker compose -f $INSTALL_DIR/docker-compose.yml logs${NC}"
    echo -e "${DIM}    - Re-run this script to retry${NC}"
    echo ""
    tput cnorm 2>/dev/null || true
    exit 1
}

trap cleanup_on_error ERR

print_banner() {
    echo ""
    echo -e "${CYAN}${BOLD}"
    cat << 'EOF'
    ____                 ____           _
   |  _ \ _ __ _____  __/ ___|___ _ __ | |_ ___ _ __
   | |_) | '__/ _ \ \/ / |   / _ \ '_ \| __/ _ \ '__|
   |  __/| | | (_) >  <| |__|  __/ | | | ||  __/ |
   |_|   |_|  \___/_/\_\\____\___|_| |_|\__\___|_|
EOF
    echo -e "${NC}"
    echo -e "    ${GREEN}${BOLD}Community Edition${NC}  ${DIM}— Free & Open Source${NC}"
    echo ""
}

# ============================================
# Pre-flight Checks
# ============================================

preflight_checks() {
    if [ "$EUID" -ne 0 ]; then
        log_error "This script must be run as root. Use: sudo bash install-community.sh"
    fi

    if [ -f /etc/os-release ]; then
        . /etc/os-release
        OS=$ID
        VERSION_ID=$VERSION_ID
    elif [ -f /etc/debian_version ]; then
        OS="debian"
    elif [ -f /etc/redhat-release ]; then
        OS="rhel"
    else
        log_error "Unsupported operating system"
    fi

    case $OS in
        ubuntu|debian)
            PKG_MANAGER="apt-get"
            PKG_UPDATE="apt-get update"
            PKG_INSTALL="apt-get install -y"
            ;;
        centos|rhel|rocky|almalinux|fedora)
            PKG_MANAGER="dnf"
            PKG_UPDATE="dnf check-update || true"
            PKG_INSTALL="dnf install -y"
            ;;
        *)
            log_error "Unsupported OS: $OS"
            ;;
    esac

    log_info "OS: $OS $VERSION_ID"
}

# ============================================
# Step 1: Install Docker
# ============================================

install_docker() {
    step 1 "Installing Docker"

    if command -v docker &> /dev/null; then
        local docker_version
        docker_version=$(docker --version | grep -oP '\d+\.\d+\.\d+' | head -1)
        log_success "Docker $docker_version already installed"
        return
    fi

    log_info "Installing dependencies..."
    $PKG_INSTALL openssl curl ca-certificates > /dev/null 2>&1

    case $OS in
        ubuntu|debian)
            apt-get remove -y docker docker-engine docker.io containerd runc > /dev/null 2>&1 || true
            $PKG_INSTALL gnupg lsb-release > /dev/null 2>&1
            install -m 0755 -d /etc/apt/keyrings
            curl -fsSL https://download.docker.com/linux/$OS/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg 2>/dev/null
            chmod a+r /etc/apt/keyrings/docker.gpg
            echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$OS $(lsb_release -cs) stable" | tee /etc/apt/sources.list.d/docker.list > /dev/null
            apt-get update > /dev/null 2>&1
            $PKG_INSTALL docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin > /dev/null 2>&1
            ;;
        centos|rhel|rocky|almalinux|fedora)
            dnf remove -y docker docker-client docker-client-latest docker-common docker-latest docker-latest-logrotate docker-logrotate docker-engine > /dev/null 2>&1 || true
            $PKG_INSTALL dnf-plugins-core > /dev/null 2>&1
            dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo > /dev/null 2>&1
            $PKG_INSTALL docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin > /dev/null 2>&1
            ;;
    esac

    systemctl start docker
    systemctl enable docker > /dev/null 2>&1

    log_success "Docker installed"
}

# ============================================
# Host addresses (micro-segmentation preflight)
# ============================================
# Behind Docker's bridge network the orchestrator only sees its container
# address, while the Proxmox nodes see ProxCenter coming from this host's.
# The installer writes the host's addresses to PROXCENTER_HOST_IPS so the
# preflight checks the right ones.

# docker_bridge_ips: the addresses of the container interfaces of this host,
# which Proxmox never sees ProxCenter come from (Docker bridges and veth
# pairs, CNI, flannel, calico), one per line. Without `ip`, the default
# docker0 gateway. Any other address is kept: the preflight then asks the
# rules to accept it too, which can only be stricter (Tailscale, a libvirt
# NAT or an overlay may be how this host reaches Proxmox).
docker_bridge_ips() {
    if ! command -v ip > /dev/null 2>&1; then
        echo "172.17.0.1"
        return 0
    fi
    ip -o addr show 2>/dev/null \
        | awk '$2 ~ /^(docker[0-9]*|docker_gwbridge|br-[0-9a-f]+|veth[^ ]*|cni[^ ]*|flannel[^ ]*|cali[^ ]*)(@.*)?:?$/ { split($4, a, "/"); print a[1] }'
}

# filter_host_ips CANDIDATES EXCLUDED: the CANDIDATES (space separated, as
# `hostname -I` prints them) without loopback, link-local, the EXCLUDED ones
# (space or newline separated) and duplicates, comma separated.
filter_host_ips() {
    local candidates="$1" excluded out="" ip
    excluded=" $(echo "$2" | tr '\n' ' ') "
    for ip in $candidates; do
        case "$ip" in
            127.*|::1|169.254.*|[fF][eE]80:*) continue ;;
        esac
        case "$excluded" in *" $ip "*) continue ;; esac
        case ",$out," in *",$ip,"*) continue ;; esac
        out="${out:+$out,}$ip"
    done
    echo "$out"
}

# host_ips: this host's addresses for PROXCENTER_HOST_IPS.
host_ips() {
    filter_host_ips "$(hostname -I 2>/dev/null)" "$(docker_bridge_ips)"
}

# ============================================
# Step 2: Configure ProxCenter
# ============================================

setup_proxcenter() {
    step 2 "Configuring ProxCenter"

    mkdir -p "$INSTALL_DIR"
    cd "$INSTALL_DIR"

    # Download docker-compose
    curl -fsSL "$COMPOSE_URL" -o docker-compose.yml 2>/dev/null
    log_success "Downloaded compose configuration"

    # Generate secrets
    APP_SECRET=$(openssl rand -hex 32)
    NEXTAUTH_SECRET=$(openssl rand -hex 32)
    # Postgres password is required by the compose file (it uses the
    # `${VAR:?msg}` form); generate one here so docker compose up doesn't
    # bail. POSTGRES_USER/DB stay defaulted via the compose ${VAR:-default}
    # pattern, so we don't need to write them.
    POSTGRES_PASSWORD=$(openssl rand -hex 24)

    # Get server IP
    SERVER_IP=$(hostname -I | awk '{print $1}' | head -1)
    if [ -z "$SERVER_IP" ]; then
        SERVER_IP="localhost"
    fi
    HOST_IPS=$(host_ips)

    # Create .env file
    cat > "$INSTALL_DIR/.env" << EOF
# ProxCenter Community Edition
# Generated on $(date -Iseconds)

APP_SECRET=$APP_SECRET
NEXTAUTH_SECRET=$NEXTAUTH_SECRET
NEXTAUTH_URL=https://$SERVER_IP
APP_URL=https://$SERVER_IP
VERSION=latest

# Fresh install: nothing else owns 80/443 on this host, so serve the
# standard ports and start in HTTPS with a self-signed certificate. An
# upgrade never reaches this block, so an existing install keeps its
# unprivileged mapping.
HTTP_BIND=80
HTTPS_BIND=443
TLS_PORT=8443
TLS_ENABLED=true

# Postgres
POSTGRES_PASSWORD=$POSTGRES_PASSWORD

# Addresses of this host, as the Proxmox nodes see ProxCenter coming from
# (micro-segmentation preflight). Empty lets ProxCenter detect it; an
# address forced in Settings > Advanced wins over this one.
PROXCENTER_HOST_IPS=$HOST_IPS
EOF

    chmod 600 "$INSTALL_DIR/.env"
    log_success "Secrets generated and configuration saved"
}

# ============================================
# Step 3: Pull & Initialize
# ============================================

pull_and_init() {
    step 3 "Pulling image and initializing"

    cd "$INSTALL_DIR"

    docker compose pull 2>&1 | tail -3
    log_success "Image pulled"

    # Create volumes. postgres_data is declared external in the compose
    # file, so docker compose up won't auto-create it; the absence of
    # this line is what made fresh installs fail before.
    docker volume create proxcenter_data > /dev/null 2>&1 || true
    docker volume create postgres_data > /dev/null 2>&1 || true

    # Init the frontend data directory so the non-root container user
    # (uid 1001) can write into it. The Postgres volume gets initialised
    # by the postgres image itself on first boot — no prep needed here.
    docker run --rm --user root --entrypoint "" \
        -v proxcenter_data:/app/data \
        "$FRONTEND_IMAGE" \
        sh -c "mkdir -p /app/data && chown -R 1001:1001 /app/data" > /dev/null 2>&1

    log_success "Volumes initialized"
}

# ============================================
# Step 4: Start Services
# ============================================

# The port the stack actually publishes on the host. A fresh install writes
# HTTP_BIND=80 into its .env; an install made before that variable existed, or
# upgraded without it, has no such line and the compose default applies, which
# is 3000. Probing 80 in both cases made a perfectly healthy start on 3000 time
# out and report a failure it never had.
served_http_port() {
    local port=""

    if [ -f "$INSTALL_DIR/.env" ]; then
        port=$(grep -E '^HTTP_BIND=' "$INSTALL_DIR/.env" | tail -1 | cut -d= -f2- | tr -d "\"' ")
    fi

    if [ -z "$port" ]; then
        port=3000
    fi

    echo "$port"
}

start_and_wait() {
    step 4 "Starting ProxCenter"

    cd "$INSTALL_DIR"
    docker compose up -d 2>&1 | grep -v "^$"
    log_success "Container started"

    # Wait for frontend with spinner
    log_info "Waiting for service to be ready..."
    local http_port
    http_port=$(served_http_port)
    (
        local attempt=1
        while [ $attempt -le 60 ]; do
            # The published HTTP port, whichever this install serves.
            # /api/health stays reachable in plain HTTP even with
            # TLS_ENABLED=true: it is exempt from the HTTPS redirect.
            if curl -s -f "http://localhost:${http_port}/api/health" > /dev/null 2>&1; then
                exit 0
            fi
            sleep 2
            attempt=$((attempt + 1))
        done
        exit 1
    ) &
    local wait_pid=$!
    spinner $wait_pid "Starting frontend..."
    wait $wait_pid || log_error "Frontend failed to start within 2 minutes. Check: docker compose logs"

    log_success "Service healthy"
}

# ============================================
# Final Summary
# ============================================

print_summary() {
    local end_time=$(date +%s)
    local duration=$((end_time - START_TIME))

    SERVER_IP=$(hostname -I | awk '{print $1}' | head -1)

    echo ""
    echo -e "${GREEN}${BOLD}  ┌─────────────────────────────────────────────┐${NC}"
    echo -e "${GREEN}${BOLD}  │      ProxCenter Community is ready!         │${NC}"
    echo -e "${GREEN}${BOLD}  └─────────────────────────────────────────────┘${NC}"
    echo ""
    echo -e "    ${BOLD}URL${NC}         ${CYAN}https://$SERVER_IP/${NC}"
    echo -e "    ${BOLD}Install${NC}     $INSTALL_DIR"
    echo -e "    ${BOLD}Duration${NC}    $(format_duration $duration)"
    echo ""
    echo -e "    ${YELLOW}!${NC} ${DIM}The certificate is self-signed: your browser will warn until you${NC}"
    echo -e "      ${DIM}install an ACME or imported certificate from Settings > HTTPS.${NC}"
    echo ""
    echo -e "    ${DIM}Features: Dashboard, Inventory, VM/CT Management, Backups, Storage${NC}"
    echo ""
    echo -e "    ${YELLOW}${BOLD}Upgrade to Enterprise for:${NC}"
    echo -e "    ${DIM}DRS, RBAC & LDAP, Advanced Monitoring, AI Insights, and more${NC}"
    echo -e "    ${CYAN}https://proxcenter.io/pricing${NC}"
    echo ""
    echo -e "    ${DIM}Manage:${NC}"
    echo -e "      ${DIM}docker compose -f $INSTALL_DIR/docker-compose.yml logs -f${NC}     ${DIM}# Logs${NC}"
    echo -e "      ${DIM}docker compose -f $INSTALL_DIR/docker-compose.yml down${NC}        ${DIM}# Stop${NC}"
    echo -e "      ${DIM}docker compose -f $INSTALL_DIR/docker-compose.yml pull && \\${NC}"
    echo -e "      ${DIM}docker compose -f $INSTALL_DIR/docker-compose.yml up -d${NC}       ${DIM}# Update${NC}"
    echo ""
}

# ============================================
# Main
# ============================================

# Docker Compose 2.24 or later: the compose file reads the optional kek.env
# (roadmap#311) through env_file with required: false, which an older Compose
# refuses to parse. Checked before any compose file is fetched or written.
require_compose_2_24() {
    local version
    version=$(docker compose version --short 2>/dev/null | sed 's/^v//')
    if [ -z "$version" ]; then
        log_error "The Docker Compose plugin (docker compose) is missing: install docker-compose-plugin, then run this again."
        exit 1
    fi
    if [ "$(printf '%s\n%s\n' 2.24.0 "${version%%-*}" | sort -V | head -1)" != "2.24.0" ]; then
        log_error "Docker Compose $version is too old: ProxCenter needs 2.24 or later. Update docker-compose-plugin, then run this again."
        exit 1
    fi
}

main() {
    print_banner
    preflight_checks

    $PKG_UPDATE > /dev/null 2>&1 || true
    install_docker
    require_compose_2_24
    setup_proxcenter
    pull_and_init
    start_and_wait

    print_summary
}

main "$@"
