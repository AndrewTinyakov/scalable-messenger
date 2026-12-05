# Feature load driver

Use Node 24 and a disposable deployment. Start with a private Go-driver session manifest from disposable accounts. It supplies the accounts for a separate feature topology. Setup refuses any planned direct pair that already has a chat. Keep session, topology and report files outside the repository.

Run `node tests/features-load/main.mjs --help` for setup and measurement requirements.

## Repeatable measurements

Run setup once, then use its saved topology as the measurement manifest. If setup is interrupted, it can leave newly created chats behind. Use fresh accounts or a seed whose planned direct pairs are still unused. Never remove an existing conversation to make a benchmark setup pass.

Reuse the same topology, driver revision, workload and reconnect settings when comparing deployments. Use a new report path each time and compare the reported starting sequences and database sizes. Measurement adds history and read progress. For controlled history-size comparisons, provision history separately and collect server query-plan evidence. At the ticket queue's four requests per second, opening 1,000 sessions takes roughly four minutes before socket and preparation overhead.

## Measurement limits

- A reconnect burst describes the sockets that disconnected together. Ticket pacing stretches their actual reconnects. A 100-socket burst needs roughly 25 seconds before HTTP and socket overhead. Check completed reconnects beside initiated reconnects.
- Check operation counts before comparing mutation tails. An edit and a delete run in alternation across chats, so a short run can leave later chats untouched. A single-group topology supplies one edit and one delete for that group's iteration target.
- Compare offered, dispatched and saved rates, along with scheduling lag. Live notification latency includes server queues, persistence and fanout. Recovered observations are counted separately. HTTP latency includes failed requests, drain and final verification, while ticket admission totals include setup.
- Foreground reading, presence and reconnect are synthetic. Use the same topology and network placement for comparisons, and collect browser and server measurements separately when attributing a latency change. This workload produces different traffic from the send-heavy Go benchmark.
