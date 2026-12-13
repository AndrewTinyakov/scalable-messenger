set -euo pipefail

sql=(ysqlsh -X -v ON_ERROR_STOP=1 -h "${PGHOST:-ysql}" -U "${PGUSER:-yugabyte}")
migrations="${MIGRATIONS_DIR:-/migrations}"
revision=$(find "$migrations" -name 'V*.sql' | sort -V | tail -1)
revision=${revision##*/V}
revision=${revision%%__*}
[[ "$revision" =~ ^[0-9]+$ ]]
if [[ "$("${sql[@]}" -d yugabyte -Atc "SELECT count(*) FROM pg_database WHERE datname='messenger'")" == 1 ]]; then
    [[ "$("${sql[@]}" -d messenger -Atc "SELECT revision FROM messenger_schema_ready")" == "$revision" ]]
    exit
fi
"${sql[@]}" -d yugabyte -c 'CREATE DATABASE messenger'
for migration in $(find "$migrations" -name 'V*.sql' | sort -V); do
    if [[ "$migration" == "$migrations/V1__messenger.sql" ]]; then
        sed '/CREATE TABLE messages (/,/^);/ {
            s/id varchar(26) PRIMARY KEY,/id varchar(26) UNIQUE NOT NULL,/
            s/UNIQUE (chat_id,sequence)/PRIMARY KEY (chat_id HASH, sequence ASC)/
        }' "$migration" | "${sql[@]}" -d messenger
    else
        "${sql[@]}" -d messenger -f "$migration"
    fi
done
"${sql[@]}" -d messenger -v revision="$revision" <<'SQL'
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indrelid = 'messages'::regclass AND indisprimary
          AND pg_get_indexdef(indexrelid) LIKE '%(chat_id HASH, sequence ASC)'
    ) THEN
        RAISE EXCEPTION 'Expected messages to be hashed by chat and ordered by sequence';
    END IF;
END $$;
CREATE ROLE messenger_runtime LOGIN;
GRANT USAGE ON SCHEMA public, extensions TO messenger_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO messenger_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO messenger_runtime;
CREATE TABLE messenger_schema_ready (revision integer PRIMARY KEY);
INSERT INTO messenger_schema_ready VALUES (:revision);
SQL
