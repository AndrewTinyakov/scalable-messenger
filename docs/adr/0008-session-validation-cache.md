# Redis cache for session validation

Status: accepted.

The HTTP interceptor and the gateway's single and batch validation RPCs share an expiring Redis cache. The PostgreSQL primary supplies entries and handles cache misses and Redis read failures. The HTTP interceptor still renews a session when due. PostgreSQL checks the last-use threshold and keeps the later expiry. A successful renewal attempts to evict the old entry.

A cache miss records the Redis primary's process and replication IDs before reading PostgreSQL with `FOR KEY SHARE NOWAIT`. The fill deadline starts before the SQL read and ends within three seconds and at least 250 milliseconds before the session's expiry. Redis rejects a fill at or beyond that deadline. The API also checks the deadline and session expiry on every hit.

An explicit session deletion takes a conflicting PostgreSQL row lock. Before commit, a Redis script sets a revocation fence and deletes the cached entry atomically. Both keys use the session ID as their Redis hash tag. Redis checks for the fence on every lookup and fill. A validation that encounters the row lock can still read from the primary without filling the cache. Expired-session cleanup counts deleted rows and leaves Redis to expire entries by their deadlines.

If Redis cannot confirm every fence, the deletion and its outbox events roll back. The API returns a dependency-unavailable error. A fence left by a rolled-back transaction causes a cache miss, so PostgreSQL can still authorize the session. The session outbox delivers committed revocations to live sockets. Normal revocations wait only for the bounded Redis operation. Writers fence deletions even with a cache TTL of zero because other instances may have caching enabled.

A cache lookup after the deletion commits cannot authorize the deleted session. Earlier validations that already read the session may finish after commit. The fence blocks fills that raced the deletion until their deadlines pass, and the row lock prevents new cacheable reads while the deletion is uncommitted. The primary's process and replication IDs scope cache entries and fills. A promoted replica rejects entries and pending fills from the previous primary even if it missed the fence write.

The guarantee assumes one authoritative Redis primary per slot, `noeviction`, and exclusive application control of these keys. A primary must retain its acknowledged fences, or change its process or replication ID before serving restored cache state. Lookups and fills need permission to read these IDs through `INFO`.

Redis must retain a fence through all preceding fill deadlines and keep those deadlines in the past once the fence expires. Set the fence lifetime with `MESSENGER_SESSION_CACHE_REVOCATION_FENCE_TTL`. It defaults to `60s` and has a minimum of `3.5s`. The minimum covers the longest fill window, a fill start time up to 250 milliseconds ahead of Redis's time at the fence write, and a backward Redis clock step of up to 250 milliseconds after the fence expires.

Redis must be within 250 milliseconds of UTC for a cache entry to expire by the stored `expires_at`. When cleanup deletes an expired session, Redis must have reached the session's last possible fill deadline, `expires_at - 250ms`, and stay past it. Keeping each API and Redis clock within 125 milliseconds of UTC satisfies these bounds, including across a small backward clock step.

Redis operations default to a 250-millisecond budget via `MESSENGER_SESSION_CACHE_REDIS_TIMEOUT`. The budget includes starting a Redis connection on the first request.

Deploy with `MESSENGER_SESSION_CACHE_TTL=0s` across all API instances. If caching was enabled, let the old fills and entries expire. Upgrade every session writer and reader before enabling fills in the `v2` key namespace. Set the cache TTL to a value up to `3s` after the upgrade. Before maintenance that deletes live sessions directly, turn off cache reads and fills across the fleet and let in-flight validations and cache entries expire. Use the same sequence before rolling back to a writer that predates fences.
