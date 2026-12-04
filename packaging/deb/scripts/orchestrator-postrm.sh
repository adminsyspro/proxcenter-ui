#!/bin/sh
set -e
@SERVICE_FUNCTIONS@
if [ "$1" = "purge" ]; then
  rm -f /etc/proxcenter/orchestrator.env /etc/proxcenter/enterprise.env
  rm -rf /var/lib/proxcenter/orchestrator
fi
service_removed "$1" proxcenter-orchestrator.service
exit 0
