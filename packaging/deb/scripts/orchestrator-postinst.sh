#!/bin/sh
set -e
ETC=/etc/proxcenter
UNIT=proxcenter-orchestrator.service

@SERVICE_FUNCTIONS@

case "$1" in
  configure)
    # /var/lib/proxcenter/orchestrator is created by systemd
    # (StateDirectory= of the unit), see proxcenter-frontend's postinst.
    if [ -f "$ETC/orchestrator.yaml" ]; then
      chown root:proxcenter "$ETC/orchestrator.yaml"
    else
      # dpkg does not put back a configuration file its administrator deleted.
      echo "proxcenter: $ETC/orchestrator.yaml is missing, the orchestrator cannot start. Restore it with: apt install --reinstall -o Dpkg::Options::=--force-confmiss proxcenter-orchestrator" >&2
    fi

    umask 027
    if [ ! -f "$ETC/orchestrator.env" ]; then
      # No TZ: the orchestrator follows the time zone of the host.
      printf '%s\n' \
        "# Orchestrator. The license key file goes to /var/lib/proxcenter/orchestrator/data/license.key" \
        "PROXCENTER_API_API_KEY=$(openssl rand -hex 32)" > "$ETC/orchestrator.env"
    fi
    # Rewritten on every configure from the key the orchestrator holds: a
    # remove (not a purge) keeps orchestrator.env but drops enterprise.env,
    # and the web interface must reach the orchestrator with that same key.
    # Its presence is what turns the interface into the Enterprise edition.
    api_key="$(sed -n 's/^PROXCENTER_API_API_KEY=//p' "$ETC/orchestrator.env")"
    printf '%s\n' \
      "ORCHESTRATOR_URL=http://127.0.0.1:@ORCHESTRATOR_PORT@" \
      "ORCHESTRATOR_API_KEY=$api_key" \
      "PROXCENTER_REPORTING_URL=http://127.0.0.1:@REPORTING_PORT@" > "$ETC/enterprise.env.new"
    chown root:proxcenter "$ETC/orchestrator.env" "$ETC/enterprise.env.new"
    chmod 0640 "$ETC/orchestrator.env" "$ETC/enterprise.env.new"
    changed=1
    if [ -f "$ETC/enterprise.env" ] && cmp -s "$ETC/enterprise.env" "$ETC/enterprise.env.new"; then changed=0; fi
    mv "$ETC/enterprise.env.new" "$ETC/enterprise.env"

    service_enable "$UNIT"
    # The web interface reads enterprise.env when it starts: it only needs a
    # restart when the file changed, not on every upgrade.
    if [ "$changed" = 1 ] && [ -d /run/systemd/system ]; then
      deb-systemd-invoke try-restart proxcenter-frontend.service >/dev/null || true
    fi
    service_start "$UNIT" "$2" || \
      echo "proxcenter: the orchestrator did not start, see: journalctl -u proxcenter-orchestrator" >&2
    ;;
esac
exit 0
