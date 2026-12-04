"""Decompass reliability benchmark (reproducible). Usage: python3 reliability.py http://127.0.0.1:5057
Needs a Decompass with connections prod-1..6, slow-cluster (healthy) and dead-cluster (unreachable URI),
and a shop.users collection on the healthy ones. See benchmarks/README.md.

Reliability benchmark: do healthy clusters stay responsive while one cluster is
unreachable and another runs a long query? Talks to a local Decompass over HTTP."""
import json, statistics, sys, threading, time, urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5097"
H = {"X-Decompass": "1", "Content-Type": "application/json"}


def call(method, path, body=None, timeout=120):
    req = urllib.request.Request(BASE + path, method=method, headers=H,
                                 data=json.dumps(body).encode() if body is not None else None)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as e:
        data = json.loads(e.read() or b"{}")
    return (time.perf_counter() - t0) * 1000, data


def result(method, path, body=None):
    """Call and, if deferred to a background job, poll until done. Returns total ms."""
    t0 = time.perf_counter()
    _, d = call(method, path, body)
    job = (d.get("data") or {}) if isinstance(d.get("data"), dict) else {}
    jid = job.get("job_id")
    while jid and job.get("status") in ("running", "queued", "pending"):
        time.sleep(0.05)
        _, d = call("GET", f"/api/jobs/{jid}")
        job = d.get("data") or {}
    return (time.perf_counter() - t0) * 1000, d


def browse(conn):
    """What a user does on a cluster: list DBs, list collections, stats, find 50 docs."""
    out = {}
    out["databases"], _ = result("GET", f"/api/{conn}/databases")
    out["collections"], _ = result("GET", f"/api/{conn}/shop/collections")
    out["stats"], _ = result("GET", f"/api/{conn}/shop/users/stats")
    out["find"], d = result("POST", f"/api/{conn}/shop/users/find", {"filter": "{ city: 'Lisbon' }", "limit": 50})
    assert d.get("ok"), d
    out["total"] = sum(out.values())
    return out


def summarize(label, runs):
    tot = [r["total"] for r in runs]
    print(f"  {label:<44} n={len(tot):<3} median {statistics.median(tot):7.1f} ms   max {max(tot):7.1f} ms")
    return statistics.median(tot), max(tot)


print("Phase 0 — calm: cold browse on prod-1..3, then warm (cached) browse")
calm_cold = [browse(c) for c in ("prod-1", "prod-2", "prod-3")]
calm_warm = [browse(c) for c in ("prod-1", "prod-2", "prod-3") for _ in range(3)]
summarize("calm, cold (first visit)", calm_cold)
summarize("calm, warm (metadata cached)", calm_warm)

print("\nPhase 1 — chaos: dead cluster + 15 s query on slow-cluster, browsing others concurrently")
chaos = {}

def hit_dead(i):
    t, d = call("GET", "/api/dead-cluster/databases")
    chaos.setdefault("dead", []).append((t, d.get("error") or d))

def heavy():
    stages = [{"$match": {"$expr": {"$function": {"body": "function(){ sleep(1000); return true; }", "args": [], "lang": "js"}}}}, {"$limit": 15}]
    t, d = result("POST", "/api/slow-cluster/shop/users/aggregate",
                  {"stages": stages, "pipeline": json.dumps(stages), "timeout_ms": 55000, "limit": 15})
    chaos["heavy"] = (t, d)

threads = [threading.Thread(target=hit_dead, args=(i,)) for i in range(4)] + [threading.Thread(target=heavy)]
for th in threads: th.start()
time.sleep(0.5)  # make sure both troublemakers are in flight
t_start = time.perf_counter()
chaos_cold = [browse(c) for c in ("prod-4", "prod-5", "prod-6")]  # never touched before
chaos_warm = []
while time.perf_counter() - t_start < 4.0:
    chaos_warm.extend(browse(c) for c in ("prod-1", "prod-2", "prod-3"))
# the busy cluster itself: browse slow-cluster while its own 15 s query runs
same_cluster = [browse("slow-cluster") for _ in range(5)]
# concurrent: 6 clusters at once
par = []
def p(c): par.append(browse(c))
ps = [threading.Thread(target=p, args=(c,)) for c in ("prod-1", "prod-2", "prod-3", "prod-4", "prod-5", "prod-6")]
for th in ps: th.start()
for th in ps: th.join()
heavy_running_during = threads[-1].is_alive()
for th in threads: th.join()

summarize("chaos, cold (fresh clusters)", chaos_cold)
summarize("chaos, warm (cached)", chaos_warm)
summarize("chaos, 6 clusters browsed in parallel", par)
summarize("same cluster as the 15 s query", same_cluster)
dead_t = [t for t, _ in chaos["dead"]]
print(f"  dead cluster: {len(dead_t)} requests failed cleanly after {min(dead_t)/1000:.1f}–{max(dead_t)/1000:.1f} s; error: {str(chaos['dead'][0][1])[:110]}")
ht, hd = chaos["heavy"]
print(f"  heavy query on slow-cluster: still running during browsing = {heavy_running_during}; finished in {ht/1000:.1f} s; ok={hd.get('ok')} status={(hd.get('data') or {}).get('status')}")
print("\nper-step medians under chaos (warm):", {k: round(statistics.median(r[k] for r in chaos_warm), 1) for k in ("databases", "collections", "stats", "find")})
print("per-step medians under chaos (cold):", {k: round(statistics.median(r[k] for r in chaos_cold), 1) for k in ("databases", "collections", "stats", "find")})
