CREATE TABLE replica_heartbeats (
    id smallint PRIMARY KEY CHECK (id = 1),
    beat_at timestamptz NOT NULL
);
INSERT INTO replica_heartbeats (id, beat_at) VALUES (1, now());
