#!/bin/sh
# purge removes the configuration and the files of the web interface. The
# database is never dropped: it may hold the only copy of the settings. So
# proxcenter.env stays too: its APP_SECRET decrypts the secrets stored in the
# database and its password opens the role, which a reinstall reuses.
set -e
if [ "$1" = "purge" ]; then
  rm -f /etc/proxcenter/frontend.env
  rm -rf /var/lib/proxcenter/frontend /var/cache/proxcenter/frontend
fi
systemctl daemon-reload >/dev/null 2>&1 || true
exit 0
