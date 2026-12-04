#!/bin/sh
set -e
@SERVICE_FUNCTIONS@
if [ "$1" = "configure" ]; then
  service_enable proxcenter-reporting.service
  service_start proxcenter-reporting.service "$2" || \
    echo "proxcenter: the PDF renderer did not start, see: journalctl -u proxcenter-reporting" >&2
fi
exit 0
