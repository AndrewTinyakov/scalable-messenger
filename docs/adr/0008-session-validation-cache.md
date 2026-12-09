# Redis cache for session validation

Status: accepted.

The HTTP interceptor and the gateway's single and batch validation RPCs can share an expiring Redis cache. The PostgreSQL primary supplies entries and handles cache misses and Redis failures. The HTTP interceptor still renews a session when due. PostgreSQL checks the last-use threshold and keeps the later expiry. A successful renewal evicts the old entry.

A fill starts its deadline before reading PostgreSQL with `FOR KEY SHARE`. The deadline is at most three seconds after that start and ends at least 250 milliseconds before the session's expiry. Redis applies that absolute deadline atomically and refuses a fill once it has passed. The API checks the embedded deadline on every hit.

A deletion of an active session takes a conflicting row lock. After the deletion statement, the transaction allows up to 3.25 seconds for any earlier cache fill to expire before committing. A validation that encounters the lock reads the primary without filling the cache. Expired cleanup already runs after the relevant deadlines. Deletions unlink their cache keys after commit. The session outbox still delivers revocations to live sockets.

This gives a zero post-commit stale-cache window for application deletions, including when Redis loses writes during failover or when invalidation times out. API and Redis clocks must stay within 250 milliseconds of one another across the lease window. A validation that already read the session may finish after a concurrent revocation. Active-session deletion holds a PostgreSQL connection and row locks for the drain interval.

Deploy with `MESSENGER_SESSION_CACHE_TTL=0s` until every session writer runs this version. Set it to a value up to `3s` to enable fills. The drain uses the common three-second ceiling so API instances can use different configured TTLs. Redis reads and eviction default to a 40-millisecond budget via `MESSENGER_SESSION_CACHE_REDIS_TIMEOUT`. When directly deleting live session rows for maintenance, disable fills on every API and allow existing leases to expire before deleting.
