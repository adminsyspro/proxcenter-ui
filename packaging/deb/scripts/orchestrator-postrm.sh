#!/bin/sh
set -e
if [ "$1" = "purge" ]; then
  rm -f /etc/proxcenter/orchestrator.env /etc/proxcenter/enterprise.env
  rm -rf /var/lib/proxcenter/orchestrator
fi
systemctl daemon-reload >/dev/null 2>&1 || true
exit 0
