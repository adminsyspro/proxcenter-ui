#!/bin/sh
set -e
@SERVICE_FUNCTIONS@
if [ "$1" = "remove" ]; then
  service_stop proxcenter-reporting.service
fi
exit 0
