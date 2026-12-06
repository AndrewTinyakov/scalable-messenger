# Feature load driver

Use Node 24, a disposable deployment and a private Go-driver session manifest from disposable accounts. Setup refuses planned direct pairs that already have a chat; never delete a conversation to make it pass. Keep session, topology and report files outside the repository. `node tests/features-load/main.mjs --help` lists setup and run options.

Run setup once and reuse its topology as the measurement manifest. Compare runs with the same topology, driver revision, workload and reconnect settings, and check the reported starting sequences, since each run adds history. Ticket admission runs at about four requests per second, so opening 1,000 sessions takes about four minutes.
