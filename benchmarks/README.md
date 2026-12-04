# Decompass reliability benchmark

`reliability.py` measures whether healthy clusters stay responsive while one cluster is unreachable and another is running a long query. It talks only to Decompass's local HTTP API (stdlib Python, no deps).

Setup used for `results-2026-12-05.txt`:
- Decompass from https://github.com/akso7077/decompass (main, 2026-12-05), `python app.py`, MacBook, Python 3.9 venv
- Local `mongod` seeded with `seed.js` (5,000 users / 20,000 orders, fictional)
- 8 connections: `prod-1`..`prod-6` and `slow-cluster` → `mongodb://127.0.0.1:27999/?appName=<n>` (separate clients/pools), `dead-cluster` → `mongodb://10.255.255.1:27017/` (unreachable)
- "browse" = GET databases + GET collections + GET stats + POST find (50 docs), end-to-end incl. job polling
- Stress = 4 requests to dead-cluster + a 15 s `$function`-sleep aggregation on slow-cluster, while browsing the others

Caveats: single machine, no network latency; Compass was not tested.
