# Distributed mode (COMP6705001 Distributed Systems)

The assistant normally runs as one server. In distributed mode it runs as **3 replicas behind a load balancer**, sharing
state through **Redis**, with a **distributed lock** so two replicas can never book the same staff time.

```
                 customers / staff / owner (browser)
                               |
                         nginx :8080            load balancer (least connections, failover)
                  /            |            \
             app1:3000     app2:3000     app3:3000      identical, stateless replicas (Node)
                  \            |            /
                   +-----------+-----------+
                   |                       |
                Redis                ServiceM8 (or demo files)
   conversations, schedule (demo),     the business's jobs, staff, schedule
   distributed locks, leader lease
                   |
         SQLite on a shared volume: customers, learned answers, staff inbox, owner settings
```

## What each part does, and which distributed-systems idea it shows

| Mechanism | Where | Concept |
|---|---|---|
| 3 replicas behind nginx, `least_conn` | `docker-compose.yml`, `deploy/nginx.conf` | Load balancing, horizontal scaling |
| Conversations saved to Redis after every message; any replica loads it | `src/server/store.ts`, `Session.snapshot()/restore()` | Stateless servers, shared state |
| Per-conversation lock (lease + heartbeat) | `RedisStore.lock`, `src/server/redis-lock.ts` | Mutual exclusion: a customer message and a staff answer never run at once, even on different replicas |
| Per-staff booking lock around check-and-write | `src/connectors/locked.ts` (ServiceM8), `src/connectors/redis-schedule.ts` (demo) | Distributed lock (single-instance Redlock), fixes the check-then-act race |
| Locks taken in sorted order | same files | Deadlock prevention (global lock ordering) |
| Lock lease (TTL) + token-checked release (Lua) | `redis-lock.ts` | Fault tolerance: a crashed holder can't block others; a late holder can't release someone else's lock |
| Background timer runs on one replica per tick | `RedisStore.leader` | Lease-based leader election |
| Job ids reserved in blocks with `INCRBY` | `redis-schedule.ts` | Unique ids without coordination per write |
| nginx `max_fails` + `proxy_next_upstream`, client resends once | `nginx.conf`, `web/index.html` | Failure detection and failover |
| nginx re-resolves replica names every 5 s (`resolver`, `resolve`) | `nginx.conf` | Recovery: a restarted replica (new IP address) rejoins automatically |
| Redis append-only file, `restart: unless-stopped` | `docker-compose.yml` | Durability, self-healing containers |

### The double-booking problem (the core algorithm)
ServiceM8's booking is *check the slot is free* followed by 3-4 separate API calls. ServiceM8 has no transactions.
With several replicas, two can both see the slot free and both book it. The fix:

```
acquire  SET lock:staff:<id> <random token> NX PX 30000     (exactly one replica succeeds; others back off and retry)
         heartbeat extends the lease every 10 s while the write is running
check    is the slot still free?   (read live from ServiceM8, never from cache)
write    create client, job, contact, booking
release  delete the key only if it still holds my token     (Lua script, atomic)
```

Only bookings for the **same staff member** wait for each other, so different staff are booked fully in parallel.

## Run it (Mac or Windows, needs Docker Desktop)

```
npm install                      # once, for the test scripts
npm run cluster                  # 3 replicas + nginx + Redis, using your .env (Groq/OpenRouter, ServiceM8)
```
Open http://localhost:8080 (staff: /staff, owner: /owner). Each response has an `X-Served-By` header showing
which replica answered (browser DevTools > Network).

With a fake AI model instead of your key (free, for tests and the benchmark; never touches ServiceM8):
```
npm run cluster:mock
```
Stop everything: `npm run cluster:down`. To also wipe the saved data: `npm run cluster:down -- -v`.

Single-server mode is unchanged: `npm run demo` still works without Docker or Redis.

## How to test it

Run these in a second terminal while `npm run cluster:mock` is running.

**1. Double booking, lock off vs on**
```
npm run test:race -- --lock off      # 3 replicas x 10 customers grab one slot at once
npm run test:race -- --lock on
```

**2. Kill a replica during live traffic**
```
npm run test:failover
```
It kills `app2` at 8 s and restarts it at 18 s, then prints which replicas answered over time.

**3. Scalability: 1 replica vs 3**
```
docker compose stop app2 app3
npm run bench -- --customers 100 --seconds 20 --label "1 replica"
docker compose start app2 app3
npm run bench -- --customers 100 --seconds 20 --label "3 replicas"
```
Results are added to `bench-results.jsonl`.

**4. Automated tests for the lock** (needs the cluster's Redis running)
```
REDIS_URL=redis://localhost:6379 npm run test:distributed
```

## Results
Measured on a MacBook Pro (Docker Desktop) with `npm run cluster:mock`: 3 replicas, nginx, Redis, and the mock model
at 300 ms per reply.

**Consistency: 30 simultaneous bookings for one slot (3 replicas x 10)**

| | Lock off | Lock on |
|---|---|---|
| Customers told "booked" | 30 | 1 |
| Visits in the slot | 30 (double-booked) | 1 |
| Median booking time | 139 ms | 2028 ms |

The lock makes same-slot bookings wait their turn; that is the price of correctness, and it only affects bookings for
the same staff member.

**Fault tolerance: app2 killed at 8 s, restarted at 18 s, 5 customers for 30 s**

| Messages | Answered | Resent | Conversations that lost messages |
|---|---|---|---|
| 130 | 130 (100%) | 0 | 0 of 5 |

app1 and app3 took over while app2 was down; app2 got traffic again about 2 s after restarting.

**Scalability: 100 concurrent customers for 20 s**

| | 1 replica | 3 replicas | Change |
|---|---|---|---|
| Throughput | 57.4 replies/s | 93 replies/s | 1.62x |
| Latency p50 | 1607 ms | 961 ms | -40% |
| Latency p95 | 2407 ms | 1610 ms | -33% |
| Latency p99 | 2795 ms | 1874 ms | -33% |
| Errors | 0 | 0 | |
| Replies per replica | app1: 1225 | ~660 each | evenly balanced |

Throughput grows 1.62x rather than 3x because all replicas share one laptop's CPU, one Redis and one model server.

## Known limits
- **Redis is a single point of failure.** Production would use Redis Sentinel or Cluster (replication + automatic
  failover), or Redlock across 5 independent Redis nodes.
- **SQLite on a shared volume** only works when all replicas are on one machine. Across machines it would move to
  Postgres or into Redis.
- **Rate limits and the daily spend cap are counted per replica**, not cluster-wide (could move to Redis `INCR`).
- **Exactly-once messages:** if a replica dies after writing a booking but before saving the conversation, the
  client's resend is rejected by the lock + recheck (no double booking), but the customer is told the slot was lost.
  An idempotency key per message would fix this.
- Read caching: each replica caches ServiceM8 reads for 30 s, so it may *offer* a slot that was just taken. The write
  always rechecks under the lock, so it never *books* one.
- A message queue (e.g. BullMQ) for model calls was left out; it would add back-pressure and retries for slow AI calls.
