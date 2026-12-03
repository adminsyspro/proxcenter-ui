#!/bin/bash
# Installs one edition from the built packages on a blank Debian booted with
# systemd, checks that its services answer, stop cleanly, and purge.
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
    const once = () => fetch(url).then(async r => {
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

echo "== services"
get http://127.0.0.1:3000/api/health 240 | grep -q '"db":"reachable"'
echo "frontend: healthy, database reachable"
if [ "$EDITION" = enterprise ]; then
  get http://127.0.0.1:8080/api/v1/health 120 >/dev/null
  echo "orchestrator: healthy"
  get http://127.0.0.1:5000/health 60 | grep -q '"ok"'
  echo "reporting: healthy"
  "$NODE" -e '
    fetch("http://127.0.0.1:5000/render", { method: "POST", body: "<h1>ProxCenter</h1>" })
      .then(r => r.arrayBuffer())
      .then(b => {
        const head = Buffer.from(b).subarray(0, 5).toString()
        if (head !== "%PDF-") { console.error("render returned " + head); process.exit(1) }
        console.log("reporting: rendered a " + b.byteLength + " byte PDF")
      })
  '
  test -s /etc/proxcenter/enterprise.env
  echo "frontend: wired to the orchestrator"
fi
failed="$(systemctl list-units --failed --no-legend --plain 'proxcenter-*')"
if [ -n "$failed" ]; then echo "failed units: $failed" >&2; exit 1; fi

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
