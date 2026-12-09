SELECT format('CREATE ROLE messenger_replicator WITH REPLICATION LOGIN PASSWORD %L', :'replication_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'messenger_replicator') \gexec
ALTER ROLE messenger_replicator WITH REPLICATION LOGIN PASSWORD :'replication_password';
