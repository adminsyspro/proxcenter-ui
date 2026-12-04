#!/bin/bash
# Adds packages to a ProxCenter APT repository and signs its indexes.
# Usage: repo.sh <repo-dir> <community|enterprise> <deb>...
#
# One pool holds every version. Two suites index it:
#   stable  releases only (versions without ~, such as 1.5.2)
#   rc      releases and release candidates (1.5.2~rc1 sorts before 1.5.2),
#           so a host that follows rc still moves on to the final release.
# One package set serves Debian 12 and 13: the suites name a channel, not a
# Debian release.
#
# <repo-dir> holds the published rc index (dists/rc/main/binary-amd64/Packages,
# which lists every version) when there is one, and no pool: only the new
# packages land in pool/, and their entries are merged into that index. A
# version already published is skipped when its bytes are the same and
# refused when they differ: hosts that cached its checksum would reject it.
# The indexes are also written under by-hash/SHA256 (Acquire-By-Hash), the
# only digest Release lists, since apt follows the strongest one listed: a
# host reading the previous InRelease while a new one is uploaded still
# finds the indexes it names.
#
# SIGNING_KEY_ID names the signing subkey (fingerprint followed by !), and
# GNUPGHOME holds it. GPG_PASSPHRASE_FILE, if set, unlocks it.
#
# REPO_TARGET is production or staging. One key signs both, so a staging
# repository says so in its Label: apt refuses a source whose Label changed,
# and publish.sh refuses to build a repository on the index of the other.
set -euo pipefail

REPO="$1"; EDITION="$2"; shift 2
case "$EDITION" in
  community)  ALLOWED="proxcenter proxcenter-frontend proxcenter-archive-keyring"; LABEL="ProxCenter Community" ;;
  enterprise) ALLOWED="proxcenter proxcenter-frontend proxcenter-orchestrator proxcenter-reporting proxcenter-enterprise proxcenter-archive-keyring"; LABEL="ProxCenter Enterprise" ;;
  *) echo "edition must be community or enterprise" >&2; exit 2 ;;
esac
case "${REPO_TARGET:?REPO_TARGET is required}" in
  production) ;;
  staging) LABEL="$LABEL staging" ;;
  *) echo "REPO_TARGET must be production or staging" >&2; exit 2 ;;
esac
: "${SIGNING_KEY_ID:?SIGNING_KEY_ID is required}"

# The packages are read after the cd below: make their paths absolute.
debs=()
for deb in "$@"; do debs+=("$(realpath "$deb")"); done

mkdir -p "$REPO"
cd "$REPO"
# Every file of the tree is world-readable: apt reads indexes as _apt.
umask 022
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Filename and SHA256 of each entry of an index, tab-separated.
entries() {
  awk 'BEGIN { RS = ""; FS = "\n" } {
    f = ""; h = ""
    for (i = 1; i <= NF; i++) {
      if ($i ~ /^Filename: /) f = substr($i, 11)
      if ($i ~ /^SHA256: /) h = substr($i, 9)
    }
    print f "\t" h
  }' "$1"
}

published=dists/rc/main/binary-amd64/Packages
declare -A known=()
if [ -s "$published" ]; then
  cp "$published" "$work/published"
  # Through a file: a failure of entries stops the script here, where a
  # process substitution would leave the list of published files short.
  entries "$work/published" > "$work/entries"
  while IFS=$'\t' read -r f h; do known["$f"]="$h"; done < "$work/entries"
else
  : > "$work/published"
fi

rm -rf pool
for deb in "${debs[@]}"; do
  name="$(dpkg-deb -f "$deb" Package)"
  case " $ALLOWED " in
    *" $name "*) ;;
    *) echo "skip $name: not part of the $EDITION repository"; continue ;;
  esac
  rel="pool/main/${name:0:1}/$name/$(basename "$deb")"
  sum="$(sha256sum "$deb" | cut -d' ' -f1)"
  if [ -n "${known[$rel]:-}" ]; then
    if [ "${known[$rel]}" != "$sum" ]; then
      echo "$rel is already published with other contents" >&2
      exit 1
    fi
    echo "already published: $rel"
    continue
  fi
  mkdir -p "$(dirname "$rel")"
  cp "$deb" "$rel"
done

: > "$work/new"
if [ -d pool ]; then apt-ftparchive packages pool > "$work/new"; fi
# Published entries then new ones, one blank line between entries.
all="$work/all"
awk 'BEGIN { RS = ""; ORS = "\n\n" } 1' "$work/published" "$work/new" > "$all"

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
    cp "$all" "$d/Packages"
    chmod 0644 "$d/Packages"
  fi
  gzip -9nk "$d/Packages"
  xz -9k "$d/Packages"
  mkdir -p "$d/by-hash/SHA256"
  for f in "$d"/Packages "$d"/Packages.gz "$d"/Packages.xz; do
    cp "$f" "$d/by-hash/SHA256/$(sha256sum "$f" | cut -d' ' -f1)"
  done
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="ProxCenter" \
    -o APT::FTPArchive::Release::Label="$LABEL" \
    -o APT::FTPArchive::Release::Suite="$suite" \
    -o APT::FTPArchive::Release::Codename="$suite" \
    -o APT::FTPArchive::Release::Architectures="amd64" \
    -o APT::FTPArchive::Release::Components="main" \
    -o APT::FTPArchive::Release::Description="$LABEL packages ($suite)" \
    -o APT::FTPArchive::Release::Acquire-By-Hash="yes" \
    -o APT::FTPArchive::MD5=false -o APT::FTPArchive::SHA1=false -o APT::FTPArchive::SHA512=false \
    release "dists/$suite" > "$work/Release"
  # Written outside dists/ first: apt-ftparchive would list a Release file it
  # finds there among the indexes it hashes.
  mv "$work/Release" "dists/$suite/Release"
  gpg "${sign_args[@]}" --clearsign -o "dists/$suite/InRelease" "dists/$suite/Release"
  gpg "${sign_args[@]}" --armor --detach-sign -o "dists/$suite/Release.gpg" "dists/$suite/Release"
  echo "$EDITION $suite: $(grep -c '^Package:' "$d/Packages") package versions"
done
