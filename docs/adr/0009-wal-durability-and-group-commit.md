# WAL durability without group commit

Status: accepted.

The primary keeps `fsync` and `synchronous_commit` on. Sends are acknowledged only after their transaction commits, so an acknowledged message must survive a crash.

At 8,000 users, about 15 of 20 active backends waited on `LWLock:WALWrite`, read routes included, and more waited on `IO:WalSync`. A single 8 kB `fdatasync` on the Compose volume took about 1.1 ms, which caps ungrouped commits near 900 per second.

We tried group commit and rejected it. With `commit_delay` of 500 µs, about half a flush, and `commit_siblings` of 5, one backend flushes the commits queued behind it after a short delay. In the stress-peak profile at 8,000 users, the delayed flushes caused send queues to collapse. Compared with `commit_delay` of 0:

| Measure | `commit_delay` 500 µs | `commit_delay` 0 |
|---|---|---|
| Send queue delay p99 | 27 s | 0.77 s |
| Own-message acknowledgement p99 | 24.4 s | 2.1 s |
| Send batch transaction p99 | 185 ms | 129 ms |
| Duplicate sends | 9,075 | 2 |

The delay lengthened send batch transactions, and send queues backed up behind them. PostgreSQL still groups commits that queue behind an in-progress flush without a configured delay.

The primary keeps these memory and WAL settings:

- `wal_buffers` of 64 MB stops backends from writing WAL themselves when the buffer fills.
- `shared_buffers` of 1 GB holds the hot chat and outbox pages.
- `max_wal_size` of 4 GB stops WAL volume from forcing checkpoints and the full-page writes that follow them.

Replicas share the memory settings. Turning off `synchronous_commit` would remove the flush wait but could lose acknowledged messages on a crash, so a primary limited by WAL flushes needs faster storage or less WAL per message. [Compose settings test](../../scripts/deployment.test.mjs)
