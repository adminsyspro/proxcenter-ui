#!/bin/sh
set -e
if [ "$1" = "remove" ]; then
  systemctl disable --now proxcenter-orchestrator.service >/dev/null 2>&1 || true
  # Back to the Community edition: the web interface stops asking for an
  # orchestrator that is going away.
  rm -f /etc/proxcenter/enterprise.env
  systemctl restart proxcenter-frontend.service >/dev/null 2>&1 || true
fi
exit 0
