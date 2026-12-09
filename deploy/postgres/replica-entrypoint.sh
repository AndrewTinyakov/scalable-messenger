#!/bin/sh
set -eu
: "${REPLICA_SLOT:?Set REPLICA_SLOT}"
: "${POSTGRES_REPLICATION_PASSWORD:?Run scripts/dev-up.sh}"
export PGPASSWORD="$POSTGRES_REPLICATION_PASSWORD"

primary() {
  psql -X -q -A -t -v ON_ERROR_STOP=1 -h "$PRIMARY_HOST" -U messenger_replicator -d postgres "$@"
}

until pg_isready -q -h "$PRIMARY_HOST" -d postgres; do sleep 1; done
if [ -s "$PGDATA/PG_VERSION" ]; then
  status=$(primary -c "SELECT wal_status FROM pg_replication_slots WHERE slot_name = '$REPLICA_SLOT'")
  if [ -z "$status" ] || [ "$status" = lost ]; then
    echo "Replication slot $REPLICA_SLOT is ${status:-missing}; rebuilding the standby" >&2
    find "$PGDATA" -mindepth 1 -delete
  fi
fi
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  install -d -o postgres -g postgres -m 0700 "$PGDATA"
  primary -c "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '$REPLICA_SLOT'" >/dev/null
  primary -c "SELECT pg_create_physical_replication_slot('$REPLICA_SLOT', true)" >/dev/null
  gosu postgres pg_basebackup \
    --host="$PRIMARY_HOST" --username=messenger_replicator --pgdata="$PGDATA" \
    --slot="$REPLICA_SLOT" --write-recovery-conf --wal-method=stream --checkpoint=fast
fi
unset PGPASSWORD
exec gosu postgres postgres -c hot_standby=on -c hot_standby_feedback=on -c max_standby_streaming_delay=1s "$@"
