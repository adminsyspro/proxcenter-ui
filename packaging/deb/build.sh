#!/bin/bash
# Builds the ProxCenter Debian packages on a Debian amd64 host.
# Usage: build.sh <version> <ui-src> <backend-src> <out-dir>
set -euo pipefail

VERSION="$1"; UI="$2"; BE="$3"; OUT="$4"
HERE="$(cd "$(dirname "$0")" && pwd)"
TOOLS="${TOOLS:-/opt/tools}"
NODE_DIR="$TOOLS/node"
export PATH="$NODE_DIR/bin:$TOOLS/go/bin:$PATH"
STAGE="${STAGE:-/var/tmp/proxcenter-stage}"
mkdir -p "$OUT"
# The pinned Go builds the orchestrator: never one go.mod would download.
export GOTOOLCHAIN=local
# Loopback ports of the orchestrator API and of the PDF renderer. Below 1024
# on purpose: no unprivileged account of the host can listen there in their
# place, and they are not the 8080 and 5000 so many programs take.
ORCHESTRATOR_PORT=980
REPORTING_PORT=981

# PACKAGE_ONLY=1 reuses the staged build and only runs nfpm.
if [ "${PACKAGE_ONLY:-0}" != "1" ]; then
rm -rf "$STAGE"
mkdir -p "$STAGE"

echo "== frontend"
cd "$UI/frontend"
npm ci --legacy-peer-deps --ignore-scripts
npm run build:icons
npx prisma generate
NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production NEXT_PUBLIC_APP_VERSION="$VERSION" \
  PROXCENTER_SKIP_TYPECHECK="${PROXCENTER_SKIP_TYPECHECK:-0}" \
  NODE_OPTIONS=--max-old-space-size=4096 npm run build
npx esbuild prisma/seed.ts --bundle --platform=node --target=node22 --format=cjs \
  --outfile=prisma/seed.js --external:@prisma/client --external:@prisma/adapter-pg
npm prune --omit=dev --legacy-peer-deps --ignore-scripts
rm -rf node_modules/next node_modules/@next node_modules/@swc

F="$STAGE/frontend"
mkdir -p "$F/src/lib/db" "$F/scripts" "$F/.next"
cp -a node_modules "$F/"
cp -a .next/standalone/. "$F/"
cp -a .next/static "$F/.next/static"
cp -a public prisma prisma.config.ts start.js start.mts ws-proxy.mts ws-k8s-exec.mts ws-console-rights.mts k8s-relay.mts proxy-relay.mts broker-listener.mts broker-verify.mts package.json "$F/"
cp -a scripts/migrate-with-lock.mts "$F/scripts/"
cp -a src/lib/db/connectionConfig.ts "$F/src/lib/db/"
rm -rf "$F/data" "$F/.next/cache"
# A file the server entry points require but the list above forgets only
# shows when the service starts: every relative import must be packaged.
missing=0
while IFS=: read -r file mod; do
  if [ ! -e "$F/$mod" ]; then
    echo "error: $file imports $mod, which is not packaged" >&2
    missing=1
  fi
done < <(cd "$F" && grep -oE "(from |import\()'\./[^']+'" start.js ./*.mts \
  | sed -E "s/^([^:]+):(from |import\()'\.\/([^']+)'$/\1:\3/")
[ "$missing" = 0 ]

N="$STAGE/node"
mkdir -p "$N/bin"
cp "$NODE_DIR/bin/node" "$N/bin/node"
cp "$NODE_DIR/LICENSE" "$N/LICENSE"

echo "== orchestrator"
cd "$BE"
O="$STAGE/orchestrator"
mkdir -p "$O/assets"
cp -a assets/. "$O/assets/" 2>/dev/null || true
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath \
  -ldflags "-s -w -X main.Version=$VERSION" -o "$O/assets/pxc-logfwd" ./cmd/pxc-logfwd
LOGFWD_SHA256="$(sha256sum "$O/assets/pxc-logfwd" | cut -d' ' -f1)"
CGO_ENABLED=1 GOOS=linux go build -trimpath \
  -ldflags "-s -w -X main.Version=$VERSION -X main.BuildTime=$(date -u +%Y-%m-%dT%H:%M:%SZ) \
  -X github.com/proxcenter/orchestrator/internal/logfwd/deploy.BinarySHA256=$LOGFWD_SHA256" \
  -o "$O/orchestrator" ./cmd/orchestrator
cp config.yaml.example "$O/config.yaml.example"
sed -e "s#address: \":8080\"#address: \"127.0.0.1:$ORCHESTRATOR_PORT\"#" \
    -e 's#^\(  dsn: \).*#\1""#' \
    -e 's#^\(  app_secret: \).*#\1""#' \
    -e 's#/app/shared_data#/var/lib/proxcenter/frontend#' \
    -e "s#http://reporting:5000#http://127.0.0.1:$REPORTING_PORT#" \
    config.yaml.example > "$STAGE/orchestrator.yaml"
# The example file of the backend may change its wording: an address the sed
# missed would ship the API on every interface.
grep -q "address: \"127.0.0.1:$ORCHESTRATOR_PORT\"" "$STAGE/orchestrator.yaml"
grep -q "http://127.0.0.1:$REPORTING_PORT" "$STAGE/orchestrator.yaml"
if grep -n '":8080"\|reporting:5000' "$STAGE/orchestrator.yaml"; then
  echo "orchestrator.yaml still names a container address" >&2
  exit 1
fi

# OpenTofu deploys the Kubernetes clusters and talosctl upgrades Talos
# (internal/provisioning): the versions the orchestrator image of this same
# backend ships, checked against the checksums their projects publish. The
# providers of the modules are mirrored into the package, so that tofu init
# needs no access to the registry on the host; the unit of the service
# points the orchestrator and tofu at these files.
TOFU_VERSION="$(sed -n 's/^ARG TOFU_VERSION=//p' Dockerfile)"
TALOSCTL_VERSION="$(sed -n 's/^ARG TALOSCTL_VERSION=//p' Dockerfile)"
if [ -z "$TOFU_VERSION" ] || [ -z "$TALOSCTL_VERSION" ]; then
  echo "cannot read the OpenTofu and talosctl versions in $BE/Dockerfile" >&2
  exit 1
fi
DL="$STAGE/downloads"
mkdir -p "$DL/module" "$O/bin" "$O/provisioning"
fetch() { curl --proto '=https' --tlsv1.2 -fsSL -o "$DL/$1" "$2"; }
tgz="tofu_${TOFU_VERSION}_linux_amd64.tar.gz"
fetch "$tgz" "https://github.com/opentofu/opentofu/releases/download/v$TOFU_VERSION/$tgz"
fetch tofu.sums "https://github.com/opentofu/opentofu/releases/download/v$TOFU_VERSION/tofu_${TOFU_VERSION}_SHA256SUMS"
fetch talosctl-linux-amd64 "https://github.com/siderolabs/talos/releases/download/$TALOSCTL_VERSION/talosctl-linux-amd64"
fetch talos.sums "https://github.com/siderolabs/talos/releases/download/$TALOSCTL_VERSION/sha256sum.txt"
# One line each, or sha256sum -c fails: a missing entry never passes.
(cd "$DL" && grep -E "  $tgz\$" tofu.sums | sha256sum -c --quiet -)
(cd "$DL" && grep -E "  talosctl-linux-amd64\$" talos.sums | sha256sum -c --quiet -)
tar -xzf "$DL/$tgz" -C "$O/bin" --no-same-owner tofu
install -m 0755 "$DL/talosctl-linux-amd64" "$O/bin/talosctl"
# The Talos module lists every provider of the four modules; only its
# required_providers block is read (its pg backend is not initialized).
cp internal/provisioning/modules/talos/versions.tf "$DL/module/"
(cd "$DL/module" && "$O/bin/tofu" providers mirror -platform=linux_amd64 "$O/provisioning/mirror")
printf '%s\n' \
  'provider_installation {' \
  '  filesystem_mirror {' \
  '    path    = "/usr/lib/proxcenter/orchestrator/provisioning/mirror"' \
  '    include = ["registry.opentofu.org/*/*"]' \
  '  }' \
  '  direct {' \
  '    exclude = ["registry.opentofu.org/*/*"]' \
  '  }' \
  '}' > "$O/provisioning/tofurc"
rm -rf "$DL"

echo "== reporting"
# Python is embedded, like Node: one package then runs on every supported
# Debian release whatever its python3 version (3.11 on 12, 3.13 on 13).
PY_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.13.18%2B20261201-x86_64-unknown-linux-gnu-install_only.tar.gz"
PY_SHA256=74476ed07c13f985dec8d55715c71154c1b2e88c9bcd0ef3c3ed39e8e14fef0c
R=/usr/lib/proxcenter/reporting
rm -rf "$R"
mkdir -p "$R/python"
curl -fsSL "$PY_URL" -o "$STAGE/python.tar.gz"
echo "$PY_SHA256  $STAGE/python.tar.gz" | sha256sum -c --quiet -
tar xzf "$STAGE/python.tar.gz" -C "$R/python" --strip-components=1 --no-same-owner
rm "$STAGE/python.tar.gz"
"$R/python/bin/python3" -m pip install --no-cache-dir --only-binary :all: --require-hashes -r "$UI/weasyprint/requirements.txt"
"$R/python/bin/python3" -m pip uninstall -y pip
cp "$UI/weasyprint/server.py" "$R/"
mkdir -p "$STAGE/reporting"
cp -a "$R/." "$STAGE/reporting/"
rm -rf "$R"

fi

echo "== packages"
cd "$HERE"
# scripts/service.sh is not a maintainer script: it is inlined in each of
# them, a package script cannot rely on a file of another package.
for s in scripts/*.sh; do
  [ "$s" = scripts/service.sh ] && continue
  sed -e '/^@SERVICE_FUNCTIONS@$/{r scripts/service.sh' -e 'd}' \
      -e "s/@VERSION@/$VERSION/g" \
      -e "s/@ORCHESTRATOR_PORT@/$ORCHESTRATOR_PORT/g" -e "s/@REPORTING_PORT@/$REPORTING_PORT/g" \
      "$s" > "$STAGE/$(basename "$s")"
  chmod 0755 "$STAGE/$(basename "$s")"
  sh -n "$STAGE/$(basename "$s")"
  if grep -n '@[A-Z_]*@' "$STAGE/$(basename "$s")"; then
    echo "$s: a placeholder was not replaced" >&2
    exit 1
  fi
done
for u in systemd/*.service; do
  sed -e "s/@ORCHESTRATOR_PORT@/$ORCHESTRATOR_PORT/g" -e "s/@REPORTING_PORT@/$REPORTING_PORT/g" \
    "$u" > "$STAGE/$(basename "$u")"
done
for p in proxcenter-frontend proxcenter-orchestrator proxcenter-reporting proxcenter proxcenter-enterprise; do
  sed -e "s#\${STAGE}#$STAGE#g" -e "s#\${HERE}#$HERE#g" -e "s#\${VERSION}#$VERSION#g" \
    "nfpm/$p.yaml" > "$STAGE/$p.nfpm.yaml"
  "$TOOLS/nfpm" package --config "$STAGE/$p.nfpm.yaml" --packager deb --target "$OUT/"
done

echo "== keyring"
# The archive key ships in a package of its own, versioned by the date of
# the key set it carries. The build stops if the committed key is not the
# ProxCenter master key.
#
# A published version never changes, and this package is rebuilt by every
# run: its bytes must stay the same for a given KEYRING_VERSION. So:
#   - any change to the .asc (a new subkey, a later expiry), to its nfpm
#     file or to the nfpm release comes with a new KEYRING_VERSION and
#     KEYRING_MTIME, or the publication is refused as "already published
#     with other contents";
#   - a subkey that signed the published indexes stays in the .asc for the
#     release that introduces its successor: the run that publishes it
#     verifies the previous index with it.
ARCHIVE_FINGERPRINT=897BFBFF7ED69816EB1226D9900FB4A8CF396CBF
KEYRING_VERSION=2026.12.3
KEYRING_MTIME=2026-12-03T00:00:00Z
GNUPGHOME="$(mktemp -d)"; export GNUPGHOME
# Exactly one certificate, the master key: a second one appended to the file
# would be trusted by every host.
certs="$(gpg --show-keys --with-colons "$HERE/keyring/proxcenter-archive-keyring.asc" | awk -F: '$1=="pub"{n++} END{print n+0}')"
fpr="$(gpg --show-keys --with-colons "$HERE/keyring/proxcenter-archive-keyring.asc" | awk -F: '$1=="fpr"{print $10; exit}')"
if [ "$certs" != 1 ] || [ "$fpr" != "$ARCHIVE_FINGERPRINT" ]; then
  echo "keyring/proxcenter-archive-keyring.asc must hold the archive key alone (got $certs certificates, first ${fpr:-none})" >&2
  exit 1
fi
gpg --dearmor < "$HERE/keyring/proxcenter-archive-keyring.asc" > "$STAGE/proxcenter-archive-keyring.gpg"
rm -rf "$GNUPGHOME"; unset GNUPGHOME
sed -e "s#\${STAGE}#$STAGE#g" -e "s#\${KEYRING_VERSION}#$KEYRING_VERSION#g" -e "s#\${KEYRING_MTIME}#$KEYRING_MTIME#g" \
  nfpm/proxcenter-archive-keyring.yaml > "$STAGE/proxcenter-archive-keyring.nfpm.yaml"
"$TOOLS/nfpm" package --config "$STAGE/proxcenter-archive-keyring.nfpm.yaml" --packager deb --target "$OUT/"
ls -la "$OUT"
