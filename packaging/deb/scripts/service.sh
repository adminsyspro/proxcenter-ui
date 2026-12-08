# Service handling shared by the maintainer scripts (inlined by build.sh),
# the way debhelper does it: a service the administrator disabled stays
# disabled through upgrades, and policy-rc.d is honoured.

# Enables the unit on a first install, and afterwards only if it still was.
service_enable() {
  deb-systemd-helper unmask "$1" >/dev/null || true
  if deb-systemd-helper --quiet was-enabled "$1"; then
    deb-systemd-helper enable "$1" >/dev/null || true
  else
    deb-systemd-helper update-state "$1" >/dev/null || true
  fi
}

# Starts the unit (first install) or restarts it (upgrade, $2 = the version
# configured before). A disabled unit is left alone.
service_start() {
  [ -d /run/systemd/system ] || return 0
  systemctl --system daemon-reload >/dev/null || true
  systemctl is-enabled --quiet "$1" 2>/dev/null || return 0
  if [ -n "$2" ]; then action=restart; else action=start; fi
  deb-systemd-invoke "$action" "$1" >/dev/null
}

service_stop() {
  [ -d /run/systemd/system ] || return 0
  deb-systemd-invoke stop "$1" >/dev/null || true
}

# postrm: $1 is the action dpkg passes.
service_removed() {
  if [ -d /run/systemd/system ]; then systemctl --system daemon-reload >/dev/null || true; fi
  [ -x /usr/bin/deb-systemd-helper ] || return 0
  case "$1" in
    remove) deb-systemd-helper mask "$2" >/dev/null || true ;;
    purge)
      deb-systemd-helper purge "$2" >/dev/null || true
      deb-systemd-helper unmask "$2" >/dev/null || true
      ;;
  esac
}
