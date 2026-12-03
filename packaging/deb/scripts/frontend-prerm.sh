#!/bin/sh
set -e
if [ "$1" = "remove" ]; then
  systemctl disable --now proxcenter-frontend.service >/dev/null 2>&1 || true
fi
exit 0
