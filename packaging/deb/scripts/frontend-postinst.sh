#!/bin/sh
set -e
ETC=/etc/proxcenter

write_env() {
  file="$1"; shift
  umask 027
  printf '%s\n' "$@" > "$file.new"
  chown root:proxcenter "$file.new"
  chmod 0640 "$file.new"
  mv "$file.new" "$file"
}

sql() {
  (cd / && runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -tAq "$@")
}

case "$1" in
  configure)
    getent group proxcenter >/dev/null || addgroup --system --quiet proxcenter
    getent passwd proxcenter >/dev/null || adduser --system --quiet --ingroup proxcenter \
      --home /var/lib/proxcenter --no-create-home --shell /usr/sbin/nologin proxcenter
    install -d -o root -g proxcenter -m 0750 "$ETC"
    # /var/lib/proxcenter and /var/cache/proxcenter are left to systemd
    # (StateDirectory=, CacheDirectory= of the units): it creates them with
    # root-owned parents. A root script re-applying owner and mode to paths
    # the service user can swap would follow a symlink planted there.

    if [ ! -f "$ETC/proxcenter.env" ]; then
      db_pass="$(openssl rand -hex 24)"
      write_env "$ETC/proxcenter.env" \
        "# Shared by every ProxCenter service. Generated at install time." \
        "APP_SECRET=$(openssl rand -hex 32)" \
        "POSTGRES_HOST=127.0.0.1" \
        "POSTGRES_PORT=5432" \
        "POSTGRES_DB=proxcenter" \
        "POSTGRES_USER=proxcenter" \
        "POSTGRES_PASSWORD=$db_pass" \
        "DATABASE_URL=postgresql://proxcenter:$db_pass@127.0.0.1:5432/proxcenter?schema=public" \
        "PROXCENTER_DATABASE_DSN=postgres://proxcenter:$db_pass@127.0.0.1:5432/proxcenter?sslmode=disable"
    fi

    if [ ! -f "$ETC/frontend.env" ]; then
      host_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
      write_env "$ETC/frontend.env" \
        "# Web interface. Adjust NEXTAUTH_URL and APP_URL to the address users type." \
        "NEXTAUTH_SECRET=$(openssl rand -hex 32)" \
        "NEXTAUTH_URL=http://${host_ip:-localhost}:3000" \
        "APP_URL=http://${host_ip:-localhost}:3000" \
        "PROXCENTER_INSTANCE_ID=$(hostname)" \
        "TLS_ENABLED=false"
    fi

    # Creates the role and the database on the local PostgreSQL. Skipped
    # when POSTGRES_HOST points elsewhere: an external server is prepared
    # by its own administrator.
    . "$ETC/proxcenter.env"
    case "$POSTGRES_HOST" in
      127.0.0.1|localhost|::1)
        # A cluster just installed, or stopped by its administrator, may not
        # answer yet: start it and give it 30 s.
        pg_up=0
        for i in $(seq 1 30); do
          if sql -c "SELECT 1" >/dev/null 2>&1; then pg_up=1; break; fi
          if [ "$i" = 1 ]; then systemctl start postgresql.service >/dev/null 2>&1 || true; fi
          sleep 1
        done
        if [ "$pg_up" != 1 ]; then
          echo "proxcenter: the local PostgreSQL does not answer, start it then run: dpkg-reconfigure proxcenter-frontend" >&2
        else
          if [ "$(sql -c "SELECT 1 FROM pg_roles WHERE rolname = '$POSTGRES_USER'")" != "1" ]; then
            printf 'CREATE ROLE "%s" LOGIN PASSWORD %s;\n' "$POSTGRES_USER" "'$POSTGRES_PASSWORD'" | sql
          fi
          if [ "$(sql -c "SELECT 1 FROM pg_database WHERE datname = '$POSTGRES_DB'")" != "1" ]; then
            sql -c "CREATE DATABASE \"$POSTGRES_DB\" OWNER \"$POSTGRES_USER\" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0"
          fi
        fi
        ;;
    esac

    systemctl daemon-reload >/dev/null 2>&1 || true
    systemctl enable proxcenter-frontend.service >/dev/null 2>&1 || true
    systemctl restart proxcenter-frontend.service || \
      echo "proxcenter: the web interface did not start, see: journalctl -u proxcenter-frontend" >&2
    ;;
esac
exit 0
