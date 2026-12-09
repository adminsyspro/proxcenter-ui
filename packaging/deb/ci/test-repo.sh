#!/bin/bash
# What apt sees in the signed repositories: run on the tree before it is
# published, then on each supported Debian release.
# Usage: test-repo.sh <repos-dir> <keyring.gpg> <version> <suite of this run>
# <repos-dir> holds community/ and enterprise/. Runs as root in a throwaway
# Debian container: it empties /var/lib/apt/lists.
set -euo pipefail

REPOS="$(realpath "$1")"; KEYRING="$(realpath "$2")"; VERSION="$3"; SUITE="$4"
work="$(mktemp -d)"
trap 'rm -rf "$work" /var/lib/apt/lists/*' EXIT
# This source alone, not the Debian mirrors of the container.
opts=(-o Dir::Etc::SourceList="$work/sources.list" -o Dir::Etc::SourceParts=-)

# apt-cache policy prints no Candidate line for a package the suite does not
# carry.
candidate() {
  local c
  c="$(apt-cache "${opts[@]}" policy "$1" 2>/dev/null | awk '/Candidate:/ {print $2}')"
  echo "${c:-(none)}"
}

for edition in community enterprise; do
  for suite in stable rc; do
    # Each pass starts from empty lists: a suite is judged on its own
    # indexes, never on those of the previous pass.
    rm -rf /var/lib/apt/lists/*
    echo "deb [signed-by=$KEYRING] file:$REPOS/$edition $suite main" > "$work/sources.list"
    apt-get "${opts[@]}" update -q -o APT::Update::Error-Mode=any >/dev/null
    meta=proxcenter; [ "$edition" = enterprise ] && meta=proxcenter-enterprise
    if [ "$edition" = community ]; then
      for pkg in proxcenter-orchestrator proxcenter-reporting proxcenter-enterprise; do
        if [ "$(candidate "$pkg")" != "(none)" ]; then
          echo "::error::the Community repository carries $pkg"
          exit 1
        fi
      done
    fi
    # The suite must offer this version, among the older ones the repository
    # keeps; a release candidate stays out of stable.
    versions="$(apt-cache "${opts[@]}" madison "$meta" 2>/dev/null | awk '{print $3}')"
    if [ "$suite" = stable ] && grep -q '~' <<<"$versions"; then
      echo "::error::$edition stable carries a release candidate"
      exit 1
    fi
    offered=no; if grep -qxF "$VERSION" <<<"$versions"; then offered=yes; fi
    expected=yes; if [ "$suite" = stable ] && [ "$SUITE" = rc ]; then expected=no; fi
    echo "$edition $suite: $meta candidate $(candidate "$meta"), $VERSION offered: $offered"
    if [ "$offered" != "$expected" ]; then
      echo "::error::$edition $suite: $meta $VERSION offered=$offered, expected=$expected"
      exit 1
    fi
  done
done
