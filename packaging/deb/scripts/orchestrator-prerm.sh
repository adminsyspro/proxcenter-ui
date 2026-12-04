#!/bin/sh
set -e
@SERVICE_FUNCTIONS@
if [ "$1" = "remove" ]; then
  service_stop proxcenter-orchestrator.service
  # Back to the Community edition: the web interface stops asking for an
  # orchestrator that is going away.
  rm -f /etc/proxcenter/enterprise.env
  if [ -d /run/systemd/system ]; then
    deb-systemd-invoke try-restart proxcenter-frontend.service >/dev/null 2>&1 || true
  fi
fi
exit 0
