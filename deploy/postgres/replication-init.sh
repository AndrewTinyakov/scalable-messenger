#!/bin/sh
set -eu
: "${POSTGRES_REPLICATION_PASSWORD:?Run scripts/dev-up.sh}"
exec psql --host="$PRIMARY_HOST" --username=postgres --dbname=messenger --set=ON_ERROR_STOP=1 \
  --set=replication_password="$POSTGRES_REPLICATION_PASSWORD" --file=/usr/local/share/replication-role.sql
