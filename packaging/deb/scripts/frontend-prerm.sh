#!/bin/sh
set -e
@SERVICE_FUNCTIONS@
if [ "$1" = "remove" ]; then
  service_stop proxcenter-frontend.service
fi
exit 0
