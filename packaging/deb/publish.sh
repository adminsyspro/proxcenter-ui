#!/bin/bash
# Moves a ProxCenter APT repository between its R2 bucket (prefix debian/)
# and a local tree built by repo.sh.
# Usage:
#   publish.sh fetch  <bucket> <repo-dir> <keyring.gpg> <label>   the published rc index
#   publish.sh push   <bucket> <repo-dir>                         new packages, then the indexes
#   publish.sh file   <bucket> <file> <key>                       one file at the bucket root
#   publish.sh verify <keyring.gpg> <InRelease> <label>           prints the SHA-256 of its Packages
# R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY name an R2 token
# limited to the ProxCenter repository buckets.
#
# The fetched index becomes the base of the next signed index, so it is only
# taken when the archive key signed it as the rc suite of this very
# repository (<label>, see repo.sh): whoever can write to the bucket must
# not get an entry of their own, the index of another repository or the
# staging one signed by the next release.
#
# An empty bucket is refused unless APT_BOOTSTRAP=true: the first publication
# of a repository is said, never guessed from a listing, or an index removed
# from the bucket would restart the repository without its older versions.
set -euo pipefail

INDEX=main/binary-amd64/Packages

# Prints the SHA-256 that <InRelease> gives for the Packages index. Fails
# unless every signature on it is good and from a key of <keyring> that is
# neither expired nor revoked, and unless it is the rc suite of <label>.
verified_index_hash() {
  local keyring inrelease="$2" label="$3" release status want
  # gpgv looks for a bare file name in its home directory.
  keyring="$(realpath "$1")"
  release="$(mktemp)"; status="$(mktemp)"
  # gpgv exits 0 on a signature from an expired or a revoked subkey: only
  # the status lines tell.
  if ! gpgv --quiet --status-fd 3 --keyring "$keyring" --output "$release" "$inrelease" 3>"$status" 2>/dev/null \
    || ! grep -q '^\[GNUPG:\] GOODSIG ' "$status" \
    || grep -qE '^\[GNUPG:\] (EXPKEYSIG|REVKEYSIG|EXPSIG|BADSIG|ERRSIG) ' "$status"; then
    rm -f "$release" "$status"
    echo "the published InRelease is not signed by a valid archive key" >&2
    return 1
  fi
  rm -f "$status"
  if ! grep -qxF 'Suite: rc' "$release" || ! grep -qxF 'Codename: rc' "$release" || ! grep -qxF "Label: $label" "$release"; then
    rm -f "$release"
    echo "the published InRelease is not the rc suite of \"$label\"" >&2
    return 1
  fi
  want="$(awk -v f="$INDEX" '/^SHA256:/ { s = 1; next } /^[^ ]/ { s = 0 } s && $3 == f { print $1 }' "$release")"
  rm -f "$release"
  if ! [[ "$want" =~ ^[0-9a-f]{64}$ ]]; then
    echo "the published InRelease does not list one $INDEX" >&2
    return 1
  fi
  echo "$want"
}

mode="$1"
if [ "$mode" = verify ]; then
  verified_index_hash "$2" "$3" "$4"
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
# The Enterprise objects are only served by the Worker that authenticates
# the customer: no shared cache may keep them.
scope=public
case "$bucket" in *-enterprise|*-enterprise-staging) scope=private ;; esac
FOREVER="Cache-Control: $scope, max-age=31536000, immutable"
SHORT="Cache-Control: $scope, max-age=60"

case "$mode" in
  fetch)
    repo="$3"; keyring="$4"; label="$5"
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
      if [ "${APT_BOOTSTRAP:-false}" != true ]; then
        echo "$bucket: no published index. A first publication is run with the bootstrap input; otherwise the bucket lost its index and must be repaired first." >&2
        exit 1
      fi
      echo "$bucket: nothing published yet, first publication"
      exit 0
    fi
    if [ "${APT_BOOTSTRAP:-false}" = true ]; then
      echo "$bucket: already holds a repository, run without the bootstrap input" >&2
      exit 1
    fi
    "${rclone[@]}" copyto "$src/InRelease" "$tmp/InRelease"
    want="$(verified_index_hash "$keyring" "$tmp/InRelease" "$label")"
    # By its hash, not by its name: that copy never changes, so a push cut
    # between the named Packages and its InRelease does not block the next run.
    "${rclone[@]}" copyto "$src/$(dirname "$INDEX")/by-hash/SHA256/$want" "$tmp/Packages"
    if [ "$(sha256sum "$tmp/Packages" | cut -d' ' -f1)" != "$want" ]; then
      echo "$bucket: the published Packages index is not the one its InRelease signs" >&2
      exit 1
    fi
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
    # Read back: a filter that matched nothing would leave the old index in
    # place and still exit 0.
    for inrelease in "$repo"/dists/*/InRelease; do
      suite="$(basename "$(dirname "$inrelease")")"
      if ! "${rclone[@]}" cat "$dest/dists/$suite/InRelease" | cmp -s - "$inrelease"; then
        echo "$bucket: the published $suite InRelease is not the one just signed" >&2
        exit 1
      fi
    done
    echo "$bucket: published"
    ;;
  file)
    "${rclone[@]}" copyto --header-upload "Cache-Control: public, max-age=60" "$3" "r2:$bucket/$4"
    echo "$bucket: $4 published"
    ;;
  *) echo "mode must be fetch, push, file or verify" >&2; exit 2 ;;
esac
