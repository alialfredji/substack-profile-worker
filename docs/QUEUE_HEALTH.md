# Queue Health

Queue Health is a read-only view in the existing profile browser. Run `npm run dev:web`
and open [Queue Health](http://localhost:5173/#queue-health), or run
`npm run build:web` and `npm run start:web` for [the built app](http://localhost:3001/#queue-health).
The web app does not start a worker. Both HTTP listeners stay on loopback; there is no authentication.

The **Profiles** and **Queue health** navigation links use URL hashes, so deep links
work in both builds without a router dependency. Switching views remounts them:
profile filters/page reset when returning to Profiles, and health polling stops
when leaving Queue Health. The directory's existing filter/pagination behavior is otherwise unchanged.

## Read the numbers

| Metric | Meaning |
| --- | --- |
| New profiles, last five minutes | Rows first inserted during a five-minute database-clock window. Re-saving a profile does not increment this. The per-minute number is this count divided by five. |
| Last successful save | Latest `profiles.updated_at`, including updates to existing profiles. |
| Profiles stored | Exact row count sampled separately, at most once per minute while requested. |
| Ready / deferred / active / failed retained | Shared pg-boss counts, cached by its worker-side collector. Deferred includes scheduled starts and retries. Active jobs are not a count of HTTP requests or worker processes. |
| Rate-limit waits and next retry | Current unfinished deliveries with a future start matching their job-scoped `RATE_LIMITED` deadline. Completed deliveries, obsolete global waits, and ordinary retries with old rate-limit metadata are excluded. |
| Last durable completion | Latest currently completed Discovery work record. It may be a list job or a legacy job split. This is an activity signal, not a profile count or a lifetime event counter. |
| Oldest active start / overdue active | Current job rows. Overdue means start + that job's expiration + 30 seconds has passed. Batch occupancy and request serialization can explain long active times. |
| Recent ready backlog | Up to 120 samples per queue from the last 15 minutes, read at most once per minute. Lines break across collection gaps longer than 30 seconds. No samples is not a zero backlog. |
| Latest durable failures | Up to ten failed work records, ordered by update time. Queue, job ID, safe code/stage, attempts, and time only; no raw payload, username, error message, or connection string. |

Both the **profile** and **discovery** queue are shown. Discovery now uses separate
subscribers/followers/following jobs within the same queue; its counts are deliveries,
not people. Rate limits delay individual deliveries, not the whole crawler.
The Discovery pause switch is displayed but cannot be changed here.

A completed pg-boss job can mean “deferred to a replacement delivery” or “split
legacy work,” so queue completions must not be used as profiles-saved throughput.
Likewise, candidate counts are not unique new profiles. There is no completion
percentage or ETA for the open-ended recursive crawl.

Profile deduplication also produces skipped completions and canceled deliveries;
neither counts as a new profile. `crawl_work.state='superseded'` retains duplicate
history without representing a successful fetch or a failure. Offline repair
does not refresh pg-boss's cached totals; they remain stale until the new worker's
collector resumes. Use `npm run repair:profiles -- verify` for direct post-repair
checks. Repair does not change saved profiles or their timestamps.

## Freshness and status

The browser requests `GET /api/queue-health` every five seconds **after the prior
request finishes**, with one request in flight and a 15-second timeout. Hidden
tabs stop polling; returning refreshes immediately unless a request is still in
flight. Leaving/unmounting cancels that request. Failures preserve the last sample,
show an error banner, and retry every 30 seconds. Recovery clears the banner.

The API coalesces concurrent requests into a shared five-second snapshot. Totals
and history have a separate 60-second cache. These caches are per API process.
No background API sampler runs when the page is not requested. Failed reads are
not cached. Query cost is therefore independent of the number of tabs on one API
process during each cache interval.

Production-sized databases require `npm run migrate:dashboard` once with the writer
connection. Migration 004 creates its indexes concurrently and is safe to rerun.
The rate-limit read materializes only future pg-boss jobs before looking up their
durable work, while active jobs use a partial pg-boss child-table index; neither
metric scans the full live queue.

`observedAt` is the database time at the start of the light read; `slowObservedAt`
dates totals/history. Each queue's `capturedAt` comes from pg-boss `monitor_on`.
These queries are successive read snapshots, not one atomic transaction, so values
can differ briefly as workers progress. Relative times are rendered against the
browser clock; keep the machine clock synchronized. The query windows and retry
classification themselves use PostgreSQL time.

Worker startup now enables 10-second monitoring driven by 5-second supervision,
with `persistQueueStats`, `queueStatRetentionDays: 7`, `persistWarnings`, and
`warningRetentionDays: 7`. **Restart already-running workers to apply these settings.**
CLI instances use the same pg-boss settings while running. Monitoring coordination
is provided by pg-boss across instances. Collection is best-effort, not a real-time
guarantee: a strict elapsed-time check can move a ten-second collection to the
next five-second supervisor tick. The API only reads cached counts; it never
forces a pg-boss refresh.

| Status | Interpretation |
| --- | --- |
| Unavailable | Queue row/schema/data is missing or unreadable. Never treat this as zero jobs. |
| Stale sample | No collection time, a sample older than 30 seconds, or significant forward clock skew. Repeated page responses do not make it fresh. |
| Discovery paused | The pause flag is set; existing requests and profile work can continue. |
| Processing | The fresh queue sample has active jobs. |
| Progress observed | Ready work remains and a save/durable completion occurred within 30 seconds. Short jobs can run entirely between count samples. |
| Waiting for a worker | Runnable backlog, zero sampled active jobs, and no recent completion. A single observation does not establish a stall. |
| Possibly stalled | The waiting condition persisted across fresh observations for two minutes. New progress, pause, active work, stale data, or an observation gap over 30 seconds resets the observation window. |
| Waiting for scheduled work / Idle | No ready/active work; deferred jobs remain / no deferred jobs remain. |

Old failures remain inspectable without forcing a red “health” badge forever.
No status is a definitive process heartbeat. A dead worker, blocked worker, and
some sampling gaps cannot be distinguished without further instrumentation.

## API and database boundary

`GET /api/queue-health` takes no query parameters. Unknown parameters return 400;
write methods have no route. Successful responses contain `observedAt`,
`slowObservedAt`, `staleAfterSeconds`, `progress`, `discoveryPaused`, `queues`, and
`failures`; see `api/contracts.ts` for fields. All responses use `Cache-Control: no-store`.
Query/permission/schema failures return a generic 503 without driver details.
Missing individual queue rows produce an unavailable queue in an otherwise valid response.

The implementation verifies **schema version 38**, used by pinned pg-boss 12.28.1,
on the first successful read. A version mismatch requires reviewing the queries
and restarting the API after an upgrade; it never auto-migrates pg-boss.
`QUEUE_SCHEMA` defaults to `pgboss` and accepts a quoted, validated ASCII identifier
of 1–63 characters. Application tables use the connection's search path.

The API pool has five connections, a 10-second statement timeout and a 12-second
client query timeout, with `default_transaction_read_only=on`. Set **`API_DATABASE_URL`**
to use a dedicated restricted login without changing the worker's `DATABASE_URL`.
For backward-compatible local startup, the API falls back to `DATABASE_URL` and
then the development URL. With that fallback, a database-owner login remains
privileged even though this API only issues reads. The transaction setting is
defense in depth; use grants to enforce least privilege.

For the default database/schema, an owner can provision a reader in `psql`:

```sql
CREATE ROLE substack_monitor LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
\password substack_monitor
GRANT CONNECT ON DATABASE substack TO substack_monitor;
GRANT USAGE ON SCHEMA public, pgboss TO substack_monitor;
GRANT SELECT ON public.profiles, public.crawl_work, public.crawl_control,
  pgboss.version, pgboss.queue, pgboss.job, pgboss.queue_stats TO substack_monitor;
ALTER ROLE substack_monitor SET default_transaction_read_only = on;
```

Use a new password entered interactively; do not commit it. Put the resulting
connection URL in local `.env` as `API_DATABASE_URL`. Adapt schema/database names
when customized. Existing roles should be inspected rather than blindly recreated.
Parent-table SELECT grants cover queries through pg-boss's partitioned parents;
the API does not query partition tables directly. No automatic credential/role
changes are performed on the user's database by this feature.

The official pg-boss dashboard is not installed. It remains an optional future
inspection tool; generic retry/delete actions bypass `crawl_work` coordination.
Use the existing Discovery CLI for replay. No monitoring indexes or application
migrations were needed at the measured workload.

## Verification and decisions

Run `rtk npm run check`, `rtk npm test`, and `rtk npm run build`. With local PostgreSQL,
set `PROFILE_TEST_DATABASE_URL` as in the README to include database tests.
The health integration test creates/drops its own schema and a NOLOGIN reader role;
its test connection therefore needs CREATE SCHEMA/CREATE ROLE permission.

Tests cover actual pg-boss states, correct new-profile counts, rate-limit metadata
versus current retry deadlines, unavailable/stale data, safe failures, permission
denials, caching, polling visibility, cancellation, and recovery. The startup test
checks that the real worker repeatedly persists both queues' samples within 30 seconds of startup
without any upstream requests.

See [implementation decisions](QUEUE_HEALTH_DECISIONS.md) for plan changes,
benchmark results, and remaining limitations. The [original plan](plans/queue-health/plan.mdx)
and [research](QUEUE_HEALTH_RESEARCH.md) describe the earlier planning snapshot.
