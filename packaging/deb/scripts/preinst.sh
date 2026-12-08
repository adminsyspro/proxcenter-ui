#!/bin/sh
# Shared by every ProxCenter package. Refuses a downgrade: the database
# schema of the installed version may hold migrations an older version does
# not know, and frontend, orchestrator and reporting only work at the same
# version. Every published package carries this guard, so a downgrade to any
# of them is refused as a whole instead of leaving half the set unpacked.
# "install" with a version is a package removed but not purged: its database
# is still the one of that version.
set -e
NEW="@VERSION@"
PKG="${DPKG_MAINTSCRIPT_PACKAGE:-proxcenter}"
case "$1" in
  install|upgrade)
    if [ -n "$2" ] && dpkg --compare-versions "$2" gt "$NEW"; then
      echo "proxcenter: refusing to downgrade $PKG from $2 to $NEW (database migrations are not reversible)." >&2
      exit 1
    fi
    ;;
esac
exit 0
