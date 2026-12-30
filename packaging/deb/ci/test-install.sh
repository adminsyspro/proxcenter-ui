#!/bin/bash
# Installs one edition from the built packages on a blank Debian booted with
# systemd, checks that its services answer and what they expose, that a
# reinstall and a remove keep the choices of the administrator, then that
# the services stop cleanly and purge.
# Usage: test-install.sh <community|enterprise> <deb-dir>
#
# The host carries no build tools and no HTTP client: a dependency the
# packages forget shows up here, and the checks use the Node the frontend
# package embeds.
set -euo pipefail

EDITION="$1"; DEBS="$2"
export DEBIAN_FRONTEND=noninteractive
NODE=/usr/lib/proxcenter/node/bin/node

case "$EDITION" in
  community)
    debs=("$DEBS"/proxcenter-frontend_*.deb "$DEBS"/proxcenter_*_all.deb "$DEBS"/proxcenter-archive-keyring_*_all.deb)
    pkgs="proxcenter proxcenter-frontend"
    units="proxcenter-frontend" ;;
  enterprise)
    debs=("$DEBS"/proxcenter-frontend_*.deb "$DEBS"/proxcenter-orchestrator_*.deb
          "$DEBS"/proxcenter-reporting_*.deb "$DEBS"/proxcenter-enterprise_*_all.deb
          "$DEBS"/proxcenter-archive-keyring_*_all.deb)
    pkgs="proxcenter-enterprise proxcenter-reporting proxcenter-orchestrator proxcenter-frontend"
    units="proxcenter-frontend proxcenter-orchestrator proxcenter-reporting" ;;
  *) echo "edition must be community or enterprise" >&2; exit 2 ;;
esac

dump() {
  echo "::group::journal"
  journalctl --no-pager -n 300 -u 'proxcenter-*' -u postgresql\* || true
  echo "::endgroup::"
}
trap 'dump' ERR

# Prints the body of a GET, or fails after the timeout.
get() {
  "$NODE" -e '
    const [url, secs] = process.argv.slice(1)
    const end = Date.now() + Number(secs) * 1000
    const once = () => fetch(url, { redirect: "manual" }).then(async r => {
      if (!r.ok) throw new Error("HTTP " + r.status)
      process.stdout.write(await r.text() + "\n")
    })
    const loop = () => once().catch(e => {
      if (Date.now() > end) { console.error(url + ": " + e.message); process.exit(1) }
      setTimeout(loop, 2000)
    })
    loop()
  ' "$1" "${2:-5}"
}

echo "== install $EDITION on $(. /etc/os-release && echo "$PRETTY_NAME")"
apt-get update -q
apt-get install -y -q --no-install-recommends "${debs[@]}"

# Health of every service of the edition. The blank host has ports 80 and
# 443 free, so the interface starts in HTTPS with its self-signed certificate.
healthy() {
  NODE_TLS_REJECT_UNAUTHORIZED=0 NODE_NO_WARNINGS=1 get https://127.0.0.1/api/health 240 | grep -q '"db":"reachable"'
  echo "frontend: healthy over HTTPS, database reachable"
  if [ "$EDITION" = enterprise ]; then
    get http://127.0.0.1:980/api/v1/health 120 >/dev/null
    echo "orchestrator: healthy"
    get http://127.0.0.1:981/health 60 | grep -q '"ok"'
    echo "reporting: healthy"
  fi
  failed="$(systemctl list-units --failed --no-legend --plain 'proxcenter-*')"
  if [ -n "$failed" ]; then echo "failed units: $failed" >&2; exit 1; fi
}

echo "== services"
grep -qx 'TLS_ENABLED=true' /etc/proxcenter/frontend.env
grep -q '^APP_URL=https://' /etc/proxcenter/frontend.env
healthy
if [ "$EDITION" = enterprise ]; then
  "$NODE" -e '
    fetch("http://127.0.0.1:981/render", { method: "POST", body: "<h1>ProxCenter</h1>" })
      .then(r => r.arrayBuffer())
      .then(b => {
        const head = Buffer.from(b).subarray(0, 5).toString()
        if (head !== "%PDF-") { console.error("render returned " + head); process.exit(1) }
        console.log("reporting: rendered a " + b.byteLength + " byte PDF")
      })
  '
  grep -qx 'ORCHESTRATOR_URL=http://127.0.0.1:980' /etc/proxcenter/enterprise.env
  echo "frontend: wired to the orchestrator"
  # Kubernetes cluster deployment, with the settings of the unit: talosctl
  # runs, and tofu init takes every provider of the mirror, which the
  # configuration of the package forbids to fetch from the registry.
  unit_env() { systemctl show -p Environment --value proxcenter-orchestrator | tr ' ' '\n' | sed -n "s/^$1=//p"; }
  tofurc="$(unit_env TF_CLI_CONFIG_FILE)"
  tofu="$(unit_env PROXCENTER_PROVISIONING_TOFU_BIN)"
  talosctl="$(unit_env PROXCENTER_PROVISIONING_TALOSCTL_BIN)"
  test -d "$(unit_env PROXCENTER_PROVISIONING_DATA_DIR)"
  "$talosctl" version --client >/dev/null
  mirror=/usr/lib/proxcenter/orchestrator/provisioning/mirror/registry.opentofu.org
  module="$(mktemp -d)"
  {
    echo 'terraform {'
    echo '  required_providers {'
    for p in "$mirror"/*/*; do
      echo "    $(basename "$p") = { source = \"$(basename "$(dirname "$p")")/$(basename "$p")\" }"
    done
    echo '  }'
    echo '}'
  } > "$module/main.tf"
  chown -R proxcenter "$module"
  runuser -u proxcenter -- env TF_CLI_CONFIG_FILE="$tofurc" "$tofu" -chdir="$module" init -backend=false -input=false -no-color \
    | grep -c 'Installed ' | grep -qx "$(find "$mirror" -mindepth 2 -maxdepth 2 -type d | wc -l)"
  rm -rf "$module"
  echo "provisioning: talosctl runs, tofu installs the $(find "$mirror" -mindepth 2 -maxdepth 2 -type d | wc -l) mirrored providers"
else
  # Community has no orchestrator: nothing may be asked of the host ports a
  # container install would use.
  test ! -e /etc/proxcenter/enterprise.env
fi

echo "== exposure"
# The interface and the two sFlow collectors are the only listeners on every
# address; the API of the orchestrator and the renderer stay on the loopback.
listening="$(ss -Hltnp | awk '/node|orchestrator|gunicorn/ {print $4}' | sort -u | tr '\n' ' ')"
echo "listening: $listening"
for socket in $listening; do
  case "$socket" in
    0.0.0.0:80|0.0.0.0:443|'*:80'|'*:443'|'[::]:80'|'[::]:443') ;;
    0.0.0.0:6344|'*:6344'|'[::]:6344') [ "$EDITION" = enterprise ] ;;
    127.0.0.1:980|127.0.0.1:981) [ "$EDITION" = enterprise ] ;;
    *) echo "unexpected listener $socket" >&2; exit 1 ;;
  esac
done
if [ "$EDITION" = enterprise ]; then
  # The renderer runs under an account of its own and sees no secret.
  pid="$(systemctl show -p MainPID --value proxcenter-reporting)"
  uid="$(stat -c %u "/proc/$pid")"
  if [ "$uid" = 0 ] || [ "$uid" = "$(id -u proxcenter)" ]; then echo "the renderer runs as uid $uid" >&2; exit 1; fi
  # Seen from the service itself: its own files, but none of ProxCenter's.
  inside() { nsenter -t "$pid" -m -- setpriv --reuid "$uid" --clear-groups "$@" >/dev/null 2>&1; }
  inside cat /usr/lib/proxcenter/reporting/server.py
  for path in /etc/proxcenter/proxcenter.env /etc/proxcenter /var/lib/proxcenter; do
    if inside ls "$path"; then echo "the renderer can read $path" >&2; exit 1; fi
  done
  echo "reporting: runs as uid $uid, without access to /etc/proxcenter and /var/lib/proxcenter"
fi
# No file of the packages is writable by all, and none is setuid.
loose="$(find /usr/lib/proxcenter /etc/proxcenter \( -perm -0002 ! -type l \) -o -perm /6000 2>/dev/null | head -5)"
if [ -n "$loose" ]; then echo "world-writable or setuid: $loose" >&2; exit 1; fi

echo "== reinstall keeps the choices of the administrator"
# A value sh would trip on, a service turned off: both survive a reinstall.
echo 'SMTP_FROM=ProxCenter Alerts (prod) & co' >> /etc/proxcenter/proxcenter.env
off=""
if [ "$EDITION" = enterprise ]; then
  off=proxcenter-reporting
  systemctl disable --now "$off"
fi
before="$(cat /etc/proxcenter/frontend.env)"
apt-get install -y -q --no-install-recommends --reinstall "${debs[@]}"
[ "$(cat /etc/proxcenter/frontend.env)" = "$before" ]
if [ -n "$off" ]; then
  if systemctl is-enabled -q "$off" || systemctl is-active -q "$off"; then
    echo "$off was turned back on by the reinstall" >&2; exit 1
  fi
  echo "$off: still off"
  systemctl enable --now "$off"
fi
healthy

echo "== remove, then install again"
# shellcheck disable=SC2086
apt-get remove -y -q $pkgs
test ! -e /etc/proxcenter/enterprise.env
apt-get install -y -q --no-install-recommends "${debs[@]}"
[ "$(cat /etc/proxcenter/frontend.env)" = "$before" ]
healthy
for u in $units; do systemctl is-enabled -q "$u"; done
echo "services back, enabled"

echo "== the local PostgreSQL can be replaced by the client alone"
# A server that uses a dedicated PostgreSQL installs postgresql-client and
# removes the local server: apt must not take ProxCenter with it.
mapfile -t local_pg < <(dpkg-query -W -f '${Package}-\n' postgresql 'postgresql-[0-9]*')
if apt-get -s install postgresql-client "${local_pg[@]}" | grep '^Remv proxcenter'; then
  echo "removing the local PostgreSQL removes ProxCenter" >&2; exit 1
fi
echo "local PostgreSQL replaceable by postgresql-client"

echo "== the local database is reached through its Unix socket"
grep -q '^DATABASE_URL=.*[?&]host=/var/run/postgresql' /etc/proxcenter/proxcenter.env
grep -q '^PROXCENTER_DATABASE_DSN=.*[?&]host=/var/run/postgresql' /etc/proxcenter/proxcenter.env
echo "socket in both connection strings"

echo "== an account squatting the database port gets nothing"
# The local PostgreSQL is down and another account listens on its TCP port:
# the services must not connect to it, and the guard refuses a TCP string
# that names it.
# shellcheck disable=SC2086
systemctl stop $units
systemctl stop postgresql 'postgresql@*'
hits=/tmp/squat-hits
: > "$hits"
chmod 0666 "$hits"
runuser -u nobody -- "$NODE" -e '
  const fs = require("fs")
  require("net").createServer(s => { fs.appendFileSync(process.argv[1], "x"); s.destroy() }).listen(5432, "127.0.0.1")
' "$hits" &
squatter=$!
for _ in $(seq 1 30); do
  [ -n "$(ss -Hltn 'sport = :5432')" ] && break
  sleep 1
done
if systemctl start proxcenter-frontend; then
  echo "proxcenter-frontend started without its database" >&2; exit 1
fi
if [ "$EDITION" = enterprise ]; then
  # Type=simple: it starts, then fails to reach the database.
  systemctl start proxcenter-orchestrator || true
  sleep 10
fi
# shellcheck disable=SC2086
systemctl stop $units
# shellcheck disable=SC2086
systemctl reset-failed $units
if [ -s "$hits" ]; then
  echo "a service connected to the account squatting 5432" >&2; exit 1
fi
if runuser -u proxcenter -- env DATABASE_URL='postgresql://proxcenter:x@127.0.0.1:5432/proxcenter' \
    /usr/lib/proxcenter/frontend/bin/database-guard DATABASE_URL 2> /tmp/guard.err; then
  echo "database-guard let a TCP string reach the account squatting 5432" >&2; exit 1
fi
grep -q 'not by PostgreSQL' /tmp/guard.err
echo "squatter: no connection, guard: refused"
kill "$squatter"
wait "$squatter" || true
systemctl start postgresql
runuser -u proxcenter -- env DATABASE_URL='postgresql://proxcenter:x@127.0.0.1:5432/proxcenter' \
  /usr/lib/proxcenter/frontend/bin/database-guard DATABASE_URL
echo "guard: PostgreSQL accepted"
# shellcheck disable=SC2086
systemctl start $units
healthy

echo "== clean stop"
# shellcheck disable=SC2086
systemctl stop $units
for u in $units; do
  result="$(systemctl show -p Result --value "$u")"
  if [ "$result" != success ]; then echo "$u stopped with result $result" >&2; exit 1; fi
  echo "$u: stopped, result $result"
done

echo "== purge"
# shellcheck disable=SC2086
apt-get purge -y -q $pkgs
# dpkg -l exits 1 once no package matches, which is the expected outcome.
# The archive keyring stays, like debian-archive-keyring: it is not removed
# with the editions that pulled it in.
left="$( (dpkg -l 'proxcenter*' 2>/dev/null || true) | awk '$1 ~ /^[a-z][a-z]$/ && $1 !~ /^[pu]n$/ && $2 != "proxcenter-archive-keyring" {print $1, $2}')"
if [ -n "$left" ]; then echo "still known to dpkg: $left" >&2; exit 1; fi
# The database stays, and with it proxcenter.env: its APP_SECRET decrypts the
# secrets the database holds and its password opens the role. Every other
# configuration file goes.
leftover="$(find /etc/proxcenter -name '*.env' ! -name proxcenter.env 2>/dev/null || true)"
if [ -n "$leftover" ]; then echo "left after purge: $leftover" >&2; exit 1; fi
test -s /etc/proxcenter/proxcenter.env
test -s /usr/share/keyrings/proxcenter-archive-keyring.gpg
echo "purged, database credentials kept in /etc/proxcenter/proxcenter.env, archive keyring kept"
echo "== $EDITION OK"
