#!/bin/bash
# Adds packages to a ProxCenter APT repository tree and signs its indexes.
# Usage: repo.sh <repo-dir> <community|enterprise> <deb>...
#
# One pool holds every version. Two suites index it:
#   stable  releases only (versions without ~, such as 1.5.2)
#   rc      releases and release candidates (1.5.2~rc1 sorts before 1.5.2),
#           so a host that follows rc still moves on to the final release.
# One package set serves Debian 12 and 13: the suites name a channel, not a
# Debian release.
#
# SIGNING_KEY_ID names the signing subkey (fingerprint followed by !), and
# GNUPGHOME holds it. GPG_PASSPHRASE_FILE, if set, unlocks it.
set -euo pipefail

REPO="$1"; EDITION="$2"; shift 2
case "$EDITION" in
  community)  ALLOWED="proxcenter proxcenter-frontend proxcenter-archive-keyring"; LABEL="ProxCenter Community" ;;
  enterprise) ALLOWED="proxcenter proxcenter-frontend proxcenter-orchestrator proxcenter-reporting proxcenter-enterprise proxcenter-archive-keyring"; LABEL="ProxCenter Enterprise" ;;
  *) echo "edition must be community or enterprise" >&2; exit 2 ;;
esac
: "${SIGNING_KEY_ID:?SIGNING_KEY_ID is required}"

mkdir -p "$REPO/pool/main"
for deb in "$@"; do
  name="$(dpkg-deb -f "$deb" Package)"
  case " $ALLOWED " in
    *" $name "*) ;;
    *) echo "skip $name: not part of the $EDITION repository"; continue ;;
  esac
  dir="$REPO/pool/main/${name:0:1}/$name"
  mkdir -p "$dir"
  if [ -e "$dir/$(basename "$deb")" ] && ! cmp -s "$deb" "$dir/$(basename "$deb")"; then
    # A published version is never replaced: hosts that cached its checksum
    # would refuse it, and the same version must mean the same bytes.
    echo "$(basename "$deb") is already published with other contents" >&2
    exit 1
  fi
  cp "$deb" "$dir/"
done

cd "$REPO"
# Every file of the tree is world-readable: apt reads indexes as _apt.
umask 022
all="$(mktemp)"
trap 'rm -f "$all" "$all.release"' EXIT
apt-ftparchive packages pool > "$all"

sign_args=(--batch --yes --local-user "$SIGNING_KEY_ID" --digest-algo SHA512)
if [ -n "${GPG_PASSPHRASE_FILE:-}" ]; then
  sign_args+=(--pinentry-mode loopback --passphrase-file "$GPG_PASSPHRASE_FILE")
fi

for suite in stable rc; do
  d="dists/$suite/main/binary-amd64"
  rm -rf "dists/$suite"
  mkdir -p "$d"
  if [ "$suite" = stable ]; then
    awk 'BEGIN { RS = ""; ORS = "\n\n" } !/\nVersion: [^\n]*~/' "$all" > "$d/Packages"
  else
    cat "$all" > "$d/Packages"
  fi
  gzip -9nk "$d/Packages"
  xz -9k "$d/Packages"
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="ProxCenter" \
    -o APT::FTPArchive::Release::Label="$LABEL" \
    -o APT::FTPArchive::Release::Suite="$suite" \
    -o APT::FTPArchive::Release::Codename="$suite" \
    -o APT::FTPArchive::Release::Architectures="amd64" \
    -o APT::FTPArchive::Release::Components="main" \
    -o APT::FTPArchive::Release::Description="$LABEL packages ($suite)" \
    release "dists/$suite" > "$all.release"
  # Written outside dists/ first: apt-ftparchive would list a Release file it
  # finds there among the indexes it hashes.
  mv "$all.release" "dists/$suite/Release"
  gpg "${sign_args[@]}" --clearsign -o "dists/$suite/InRelease" "dists/$suite/Release"
  gpg "${sign_args[@]}" --armor --detach-sign -o "dists/$suite/Release.gpg" "dists/$suite/Release"
  echo "$EDITION $suite: $(grep -c '^Package:' "$d/Packages") package versions"
done
