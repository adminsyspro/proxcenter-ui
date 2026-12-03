#!/bin/sh
set -e
ETC=/etc/proxcenter

case "$1" in
  configure)
    # /var/lib/proxcenter/orchestrator is created by systemd
    # (StateDirectory= of the unit), see proxcenter-frontend's postinst.
    chown root:proxcenter "$ETC/orchestrator.yaml"

    umask 027
    if [ ! -f "$ETC/orchestrator.env" ]; then
      printf '%s\n' \
        "# Orchestrator. The license key file goes to /var/lib/proxcenter/orchestrator/data/license.key" \
        "PROXCENTER_API_API_KEY=$(openssl rand -hex 32)" \
        "TZ=$(cat /etc/timezone 2>/dev/null || echo UTC)" > "$ETC/orchestrator.env"
    fi
    # Rewritten on every configure from the key the orchestrator holds: a
    # remove (not a purge) keeps orchestrator.env but drops enterprise.env,
    # and the web interface must reach the orchestrator with that same key.
    # Its presence is what turns the interface into the Enterprise edition.
    api_key="$(sed -n 's/^PROXCENTER_API_API_KEY=//p' "$ETC/orchestrator.env")"
    printf '%s\n' \
      "ORCHESTRATOR_URL=http://127.0.0.1:8080" \
      "ORCHESTRATOR_API_KEY=$api_key" > "$ETC/enterprise.env"
    chown root:proxcenter "$ETC/orchestrator.env" "$ETC/enterprise.env"
    chmod 0640 "$ETC/orchestrator.env" "$ETC/enterprise.env"

    systemctl daemon-reload >/dev/null 2>&1 || true
    systemctl enable proxcenter-orchestrator.service >/dev/null 2>&1 || true
    systemctl restart proxcenter-frontend.service || true
    systemctl restart proxcenter-orchestrator.service || \
      echo "proxcenter: the orchestrator did not start, see: journalctl -u proxcenter-orchestrator" >&2
    ;;
esac
exit 0
