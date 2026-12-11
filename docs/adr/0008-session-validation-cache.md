# Redis cache for session validation

Status: accepted.

The HTTP interceptor and the gateway's single and batch validation RPCs share an expiring Redis cache. The PostgreSQL primary supplies entries and handles cache misses and Redis read failures. The HTTP interceptor still renews a session when due. PostgreSQL checks the last-use threshold and keeps the later expiry. A successful renewal attempts to evict the old entry.

A cache miss records the Redis primary's process and replication IDs before reading PostgreSQL with `FOR KEY SHARE NOWAIT`. The fill deadline starts before the SQL read and ends within the cache TTL and at least 250 milliseconds before the session's expiry. Each fill shortens its TTL by a random fraction up to `MESSENGER_SESSION_CACHE_TTL_JITTER` (default `0.2`), so entries filled together expire at different times. Jitter never extends an entry. Redis rejects a fill at or beyond that deadline. The API also checks the deadline and session expiry on every hit.

An explicit session deletion takes a conflicting PostgreSQL row lock. Before commit, a Redis script sets a revocation fence and deletes the cached entry atomically. Both keys use the session ID as their Redis hash tag. Redis checks for the fence on every lookup and fill. A validation that encounters the row lock can still read from the primary without filling the cache. Expired-session cleanup counts deleted rows and leaves Redis to expire entries by their deadlines.

If Redis cannot confirm every fence, the deletion and its outbox events roll back. The API returns a dependency-unavailable error. A fence left by a rolled-back transaction causes a cache miss, so PostgreSQL can still authorize the session. The session outbox delivers committed revocations to live sockets. Normal revocations wait only for the bounded Redis operation. Writers fence deletions even with a cache TTL of zero because other instances may have caching enabled.

A cache lookup after the deletion commits cannot authorize the deleted session. Earlier validations that already read the session may finish after commit. The fence blocks fills that raced the deletion until their deadlines pass, and the row lock prevents new cacheable reads while the deletion is uncommitted. The primary's process and replication IDs scope cache entries and fills. A promoted replica rejects entries and pending fills from the previous primary even if it missed the fence write.

Concurrent validations of one session on one API instance share a single PostgreSQL read and fill. A validation joins an in-flight read only after its own Redis lookup returned an unfenced miss, so a validation that starts after a revocation commits still sees the fence and reads PostgreSQL itself. Waiters hold no database connection, and a failed read fails every waiter.

The guarantee assumes one authoritative Redis primary per slot, `noeviction`, and exclusive application control of these keys. A primary must retain its acknowledged fences, or change its process or replication ID before serving restored cache state. Lookups and fills need permission to read these IDs through `INFO`.

Redis must retain a fence through all preceding fill deadlines and keep those deadlines in the past once the fence expires. Set the fence lifetime with `MESSENGER_SESSION_CACHE_REVOCATION_FENCE_TTL`. It defaults to `60s` and must be at least the cache TTL plus 500 milliseconds; across a fleet, size it for the largest TTL any instance uses. The minimum covers the longest fill window, a fill start time up to 250 milliseconds ahead of Redis's time at the fence write, and a backward Redis clock step of up to 250 milliseconds after the fence expires.

Redis must be within 250 milliseconds of UTC for a cache entry to expire by the stored `expires_at`. When cleanup deletes an expired session, Redis must have reached the session's last possible fill deadline, `expires_at - 250ms`, and stay past it. Keeping each API and Redis clock within 125 milliseconds of UTC satisfies these bounds, including across a small backward clock step.

Redis operations default to a 250-millisecond budget via `MESSENGER_SESSION_CACHE_REDIS_TIMEOUT`. The budget includes starting a Redis connection on the first request.

After `MESSENGER_SESSION_CACHE_BREAKER_FAILURE_THRESHOLD` consecutive lookup, fill or eviction failures (default `5`), each API instance skips Redis for `MESSENGER_SESSION_CACHE_BREAKER_COOL_DOWN` (default `5s`) and validates against PostgreSQL. One validation then probes Redis; success closes the breaker and failure reopens it. Revocation fences never consult the breaker, so a deletion still fails closed when Redis cannot confirm its fence.

Caching is on by default with `MESSENGER_SESSION_CACHE_TTL=30s`, the maximum. `0s` turns off reads and fills; writers still fence deletions. The rollout from a version without fences has a one-time gap: while old and new instances run together, a session revoked by an old instance can stay cached on a new instance for up to one TTL. Every later version fences, so later rollouts and rollbacks to fencing versions need no sequence. Before maintenance that deletes live sessions directly, set the TTL to `0s` across the fleet and let in-flight validations and cache entries expire. Do the same before rolling back to a writer that predates fences.
