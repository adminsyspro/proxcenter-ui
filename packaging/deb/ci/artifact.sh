#!/bin/bash
# Seals a directory into one encrypted file, or opens it again, so that the
# packages can travel between the jobs of a run without being readable from
# the artifacts of this public repository: the Enterprise packages are only
# distributed to customers.
# Usage: artifact.sh seal <dir> <file> | artifact.sh open <file> <dir>
# ARTIFACT_KEY holds the passphrase (secret APT_ARTIFACT_KEY).
set -euo pipefail

: "${ARTIFACT_KEY:?ARTIFACT_KEY is required}"
mode="$1"; src="$2"; dst="$3"

key="$(mktemp)"
home="$(mktemp -d)"
trap 'rm -rf "$key" "$home"' EXIT
chmod 0600 "$key"
printf '%s' "$ARTIFACT_KEY" > "$key"
gpg=(gpg --homedir "$home" --batch --quiet --pinentry-mode loopback --passphrase-file "$key")

case "$mode" in
  seal)
    tar -C "$src" -cf - . | "${gpg[@]}" --symmetric --cipher-algo AES256 -o "$dst" ;;
  open)
    mkdir -p "$dst"
    "${gpg[@]}" --decrypt "$src" | tar -C "$dst" -xf - ;;
  *) echo "mode must be seal or open" >&2; exit 2 ;;
esac
