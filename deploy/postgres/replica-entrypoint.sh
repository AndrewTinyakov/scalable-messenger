#!/bin/sh
set -eu
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  : "${POSTGRES_REPLICATION_PASSWORD:?Run scripts/dev-up.sh}"
  install -d -o postgres -g postgres -m 0700 "$PGDATA"
  until pg_isready -q -h "$PRIMARY_HOST" -d messenger; do sleep 1; done
  PGPASSWORD="$POSTGRES_REPLICATION_PASSWORD" gosu postgres pg_basebackup \
    --host="$PRIMARY_HOST" --username=messenger_replicator --pgdata="$PGDATA" \
    --write-recovery-conf --wal-method=stream --checkpoint=fast
fi
exec gosu postgres postgres -c hot_standby=on -c hot_standby_feedback=on -c max_standby_streaming_delay=1s "$@"
