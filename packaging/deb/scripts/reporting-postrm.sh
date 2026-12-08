#!/bin/sh
set -e
@SERVICE_FUNCTIONS@
service_removed "$1" proxcenter-reporting.service
exit 0
