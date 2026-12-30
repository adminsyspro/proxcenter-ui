#!/bin/sh
set -e
ETC=/etc/proxcenter
UNIT=proxcenter-frontend.service

@SERVICE_FUNCTIONS@

write_env() {
  file="$1"; shift
  umask 027
  printf '%s\n' "$@" > "$file.new"
  chown root:proxcenter "$file.new"
  chmod 0640 "$file.new"
  mv "$file.new" "$file"
}

# The value of one key of an environment file. The file follows the syntax
# of systemd, not of sh: sourcing it would run a value that holds a space, a
# parenthesis or an ampersand.
env_value() {
  sed -n "s/^$2=//p" "$1" | tail -n 1
}

# Whether nothing listens on a TCP port of this host.
port_free() {
  command -v ss >/dev/null 2>&1 || return 1
  [ -z "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]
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

    new_secrets=0
    if [ ! -f "$ETC/proxcenter.env" ]; then
      new_secrets=1
      db_pass="$(openssl rand -hex 24)"
      write_env "$ETC/proxcenter.env" \
        "# Shared by every ProxCenter service. Generated at install time." \
        "# The database is named three times: POSTGRES_* (used at install to" \
        "# create the role and the database), DATABASE_URL (web interface) and" \
        "# PROXCENTER_DATABASE_DSN (orchestrator). Change the three together." \
        "# The local database is reached through its Unix socket, a directory" \
        "# only PostgreSQL can write to: another account cannot stand in for it." \
        "APP_SECRET=$(openssl rand -hex 32)" \
        "POSTGRES_HOST=127.0.0.1" \
        "POSTGRES_PORT=5432" \
        "POSTGRES_DB=proxcenter" \
        "POSTGRES_USER=proxcenter" \
        "POSTGRES_PASSWORD=$db_pass" \
        "DATABASE_URL=postgresql://proxcenter:$db_pass@localhost/proxcenter?host=/var/run/postgresql&schema=public" \
        "PROXCENTER_DATABASE_DSN=postgres://proxcenter:$db_pass@localhost/proxcenter?host=/var/run/postgresql&sslmode=disable"
    fi

    address=""
    if [ ! -f "$ETC/frontend.env" ]; then
      host_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
      host_ip="${host_ip:-localhost}"
      # Like the Docker installer: HTTPS on the standard ports, with a
      # self-signed certificate, when they are free; otherwise plain HTTP on
      # port 3000, and HTTPS is turned on in Settings afterwards.
      if port_free 80 && port_free 443; then
        address="https://$host_ip"
        ports="PORT=80
TLS_PORT=443
TLS_ENABLED=true"
      else
        address="http://$host_ip:3000"
        ports="TLS_ENABLED=false"
      fi
      write_env "$ETC/frontend.env" \
        "# Web interface. Adjust NEXTAUTH_URL and APP_URL to the address users type." \
        "# TLS_ENABLED is only read at the very first start: HTTPS is then set in" \
        "# Settings > HTTPS. PORT and TLS_PORT are the HTTP and HTTPS ports." \
        "NEXTAUTH_SECRET=$(openssl rand -hex 32)" \
        "NEXTAUTH_URL=$address" \
        "APP_URL=$address" \
        "PROXCENTER_INSTANCE_ID=$(hostname)" \
        "$ports"
    fi

    # Creates the role and the database on the local PostgreSQL. Skipped
    # when POSTGRES_HOST points elsewhere: an external server is prepared
    # by its own administrator.
    pg_host="$(env_value "$ETC/proxcenter.env" POSTGRES_HOST)"
    pg_port="$(env_value "$ETC/proxcenter.env" POSTGRES_PORT)"
    pg_db="$(env_value "$ETC/proxcenter.env" POSTGRES_DB)"
    pg_user="$(env_value "$ETC/proxcenter.env" POSTGRES_USER)"
    pg_pass="$(env_value "$ETC/proxcenter.env" POSTGRES_PASSWORD)"
    sql() {
      (cd / && runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -tAq -p "${pg_port:-5432}" "$@")
    }
    case "$pg_host" in
      127.0.0.1|localhost|::1)
        name='^[a-z_][a-z0-9_]*$'
        if ! printf '%s' "$pg_user" | grep -Eq "$name" || ! printf '%s' "$pg_db" | grep -Eq "$name"; then
          echo "proxcenter: POSTGRES_USER and POSTGRES_DB of $ETC/proxcenter.env must be plain names (lowercase letters, digits, _): the database is not prepared." >&2
        else
          # A cluster just installed, or stopped by its administrator, may not
          # answer yet: start it and give it 30 s.
          pg_up=0
          for i in $(seq 1 30); do
            if sql -c "SELECT 1" >/dev/null 2>&1; then pg_up=1; break; fi
            if [ "$i" = 1 ]; then deb-systemd-invoke start postgresql.service >/dev/null 2>&1 || true; fi
            sleep 1
          done
          if [ "$pg_up" != 1 ]; then
            echo "proxcenter: the local PostgreSQL does not answer on port ${pg_port:-5432}, start it then run: dpkg-reconfigure proxcenter-frontend" >&2
          else
            if [ "$(sql -c "SELECT 1 FROM pg_roles WHERE rolname = '$pg_user'")" != "1" ]; then
              # Through stdin, never in the arguments of a process.
              printf 'CREATE ROLE "%s" LOGIN PASSWORD %s;\n' "$pg_user" "'$(printf '%s' "$pg_pass" | sed "s/'/''/g")'" | sql
            elif [ "$new_secrets" = 1 ]; then
              echo "proxcenter: the PostgreSQL role $pg_user already exists, but $ETC/proxcenter.env was just generated with a new password and a new APP_SECRET. Put back the proxcenter.env this database was used with: without its APP_SECRET the secrets stored in the database cannot be read." >&2
            fi
            if [ "$(sql -c "SELECT 1 FROM pg_database WHERE datname = '$pg_db'")" != "1" ]; then
              sql -c "CREATE DATABASE \"$pg_db\" OWNER \"$pg_user\" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0"
            fi
          fi
        fi
        ;;
    esac

    # Installations made before the Unix socket keep their TCP strings: the
    # file is never rewritten. Say how to move them to the socket.
    case "$(env_value "$ETC/proxcenter.env" DATABASE_URL)" in
      *@127.0.0.1[:/]* | *@localhost[:/]*)
        case "$(env_value "$ETC/proxcenter.env" DATABASE_URL)" in
          *host=/*) ;;
          *)
            echo "proxcenter: $ETC/proxcenter.env reaches the local database over TCP. Through its Unix socket, no other account of this host can stand in for PostgreSQL while it restarts: add host=/var/run/postgresql to the query of DATABASE_URL and PROXCENTER_DATABASE_DSN (after ? or &), then restart the services."
            ;;
        esac
        ;;
    esac

    service_enable "$UNIT"
    service_start "$UNIT" "$2" || \
      echo "proxcenter: the web interface did not start, see: journalctl -u proxcenter-frontend" >&2
    if [ -n "$address" ]; then
      echo "proxcenter: the web interface answers on $address"
    fi
    ;;
esac
exit 0
