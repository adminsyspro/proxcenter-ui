#!/bin/sh
# purge removes the configuration and the files of the web interface. The
# database is never dropped: it may hold the only copy of the settings. So
# proxcenter.env stays too: its APP_SECRET decrypts the secrets stored in the
# database and its password opens the role, which a reinstall reuses.
set -e
@SERVICE_FUNCTIONS@
if [ "$1" = "purge" ]; then
  rm -f /etc/proxcenter/frontend.env
  rm -rf /var/lib/proxcenter/frontend /var/cache/proxcenter/frontend /var/cache/proxcenter/frontend-tmp
fi
service_removed "$1" proxcenter-frontend.service
exit 0
