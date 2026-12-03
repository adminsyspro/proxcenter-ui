#!/bin/bash
# Moves a ProxCenter APT repository between its R2 bucket (prefix debian/)
# and a local tree built by repo.sh.
# Usage:
#   publish.sh fetch  <bucket> <repo-dir> <keyring.gpg>   the published rc index, if any
#   publish.sh push   <bucket> <repo-dir>                 new packages, then the indexes
#   publish.sh file   <bucket> <file> <key>               one file at the bucket root
#   publish.sh verify <keyring.gpg> <InRelease> <Packages>
# R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY name an R2 token
# limited to the ProxCenter repository buckets.
#
# The fetched index becomes the base of the next signed index, so it is only
# taken when the archive key signed it: whoever can write to the bucket must
# not get an entry of their own signed by the next release.
set -euo pipefail

INDEX=main/binary-amd64/Packages

# Fails unless <InRelease> is signed by a key of <keyring> and lists the
# SHA-256 of <Packages> as its main/binary-amd64/Packages.
verify_index() {
  local keyring="$1" inrelease="$2" packages="$3" release want got
  release="$(mktemp)"
  if ! gpgv --quiet --keyring "$keyring" --output "$release" "$inrelease" 2>/dev/null; then
    rm -f "$release"
    echo "the published InRelease is not signed by the archive key" >&2
    return 1
  fi
  want="$(awk -v f="$INDEX" '/^SHA256:/ { s = 1; next } /^[^ ]/ { s = 0 } s && $3 == f { print $1 }' "$release")"
  rm -f "$release"
  got="$(sha256sum "$packages" | cut -d' ' -f1)"
  if [ -z "$want" ] || [ "$want" != "$got" ]; then
    echo "the published Packages index is not the one its InRelease signs" >&2
    return 1
  fi
}

mode="$1"
if [ "$mode" = verify ]; then
  verify_index "$2" "$3" "$4"
  exit 0
fi

bucket="$2"
: "${R2_ACCOUNT_ID:?}" "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"
export RCLONE_CONFIG_R2_TYPE=s3
export RCLONE_CONFIG_R2_PROVIDER=Cloudflare
export RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
export RCLONE_CONFIG_R2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
export RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
rclone=(rclone --checksum --retries 5 --stats-one-line --stats 0)

# Packages and by-hash indexes never change once named; the named indexes do.
FOREVER='Cache-Control: public, max-age=31536000, immutable'
SHORT='Cache-Control: public, max-age=60'

case "$mode" in
  fetch)
    repo="$3"; keyring="$4"
    src="r2:$bucket/debian/dists/rc"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    # Only "no such directory" (3) means nothing is published: any other
    # failure stops here, or the next index would forget every older version.
    status=0
    listing="$("${rclone[@]}" lsf --files-only "$src/")" || status=$?
    if [ "$status" != 0 ] && [ "$status" != 3 ]; then
      echo "$bucket: cannot list the published repository (rclone exit $status)" >&2
      exit 1
    fi
    if ! grep -qxF InRelease <<<"$listing"; then
      echo "$bucket: nothing published yet"
      exit 0
    fi
    "${rclone[@]}" copyto "$src/InRelease" "$tmp/InRelease"
    "${rclone[@]}" copyto "$src/$INDEX" "$tmp/Packages"
    verify_index "$keyring" "$tmp/InRelease" "$tmp/Packages"
    mkdir -p "$repo/dists/rc/$(dirname "$INDEX")"
    cp "$tmp/Packages" "$repo/dists/rc/$INDEX"
    echo "$bucket: published index verified and fetched ($(grep -c '^Package:' "$tmp/Packages") package versions)"
    ;;
  push)
    repo="$3"
    dest="r2:$bucket/debian"
    # Order matters: a host only ever sees an InRelease whose indexes and
    # packages are already there.
    if [ -d "$repo/pool" ]; then
      "${rclone[@]}" copy --immutable --header-upload "$FOREVER" "$repo/pool" "$dest/pool"
    fi
    "${rclone[@]}" copy --immutable --header-upload "$FOREVER" --include '**/by-hash/**' "$repo/dists" "$dest/dists"
    "${rclone[@]}" copy --header-upload "$SHORT" --include '**/Packages' --include '**/Packages.gz' --include '**/Packages.xz' "$repo/dists" "$dest/dists"
    "${rclone[@]}" copy --header-upload "$SHORT" --include '**/Release' --include '**/Release.gpg' "$repo/dists" "$dest/dists"
    "${rclone[@]}" copy --header-upload "$SHORT" --include '**/InRelease' "$repo/dists" "$dest/dists"
    echo "$bucket: published"
    ;;
  file)
    "${rclone[@]}" copyto --header-upload "$SHORT" "$3" "r2:$bucket/$4"
    echo "$bucket: $4 published"
    ;;
  *) echo "mode must be fetch, push, file or verify" >&2; exit 2 ;;
esac
