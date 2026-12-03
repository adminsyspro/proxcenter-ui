#!/bin/sh
set -e
if [ "$1" = "configure" ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable proxcenter-reporting.service >/dev/null 2>&1 || true
  systemctl restart proxcenter-reporting.service || true
fi
exit 0
