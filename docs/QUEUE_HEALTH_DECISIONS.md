# Queue Health implementation decisions

Implementation started 2026-08-31 against the existing, uncommitted working tree. The original research/plan remains a historical proposal; this log records changes discovered while implementing it. Operational behavior will be documented in `QUEUE_HEALTH.md`.

| Decision | Difference from the approved plan | Reason and trade-off |
| --- | --- | --- |
| Show job-scoped rate-limit waits per queue | Replace shared cooldown and global countdown | Current worker reschedules only the affected delivery. Use its current job's `start_after`, not obsolete `crawl_control.blocked_until` or historical errors. Other work can continue. |
| Do not assume one worker process | Remove single-instance statements | Current startup allows multiple processes and independent per-queue SDK concurrency. Counts describe the shared database, not worker/HTTP fleet utilization. |
| Treat Discovery counts as list deliveries | Refine the plan's whole-profile Discovery description | During implementation the current worker split subscribers/followers/following into separate jobs in the same queue. No monitor schema change is needed; its labels/documentation avoid equating deliveries with people. |
| Add Queue Health to the existing directory | Use hash navigation, no router dependency or new service | The frontend is now implemented. Preserve its layout and reuse the API entry point; a hash URL works with both Vite and the static Fastify build. |
| Keep inspection read-only | No retry, pause, delete, queue startup, or migrations from HTTP handlers | Application work identity is coordinated by `src/work.ts`. Generic pg-boss mutations could bypass it. |
| Count only matching current rate-limit deadlines | More exact than checking `last_error` or the output code alone | Work records retain earlier rate-limit metadata. Matching the actual delivery's `start_after` prevents ordinary retries or completed work being counted as current 429 waits. |
| Recent completions override apparent zero-active stalls | Extend the initial status rules | Live inspection showed short jobs completing between collector samples. A recent profile save or durable Discovery completion now reports “Progress observed” and resets the stall observation window. |
| Keep five-second reads and ten-second collection | Approved cadence, no WebSockets | Actual sample age is exposed. Counts, activity details, and progress are successive read snapshots, not one atomic transaction; short discrepancies are preferable to a long read transaction or a new telemetry service. |
| Allow the supervisor's sampling tick to slip | Clarify that a 10-second setting is not an exact 10-second timer | pg-boss checks elapsed time strictly, so a tick exactly at ten seconds can collect at fifteen seconds instead. A final test exposed an overly tight two-round startup expectation; it now allows 30 seconds for startup and two rounds. The UI still uses actual timestamps and the approved 30-second stale threshold. |
| Retain bounded queue history; no extra indexes | The plan made migrations conditional on benchmarks | At 100k jobs/100k work/10k profiles, collection took 87.4 ms and a full uncached monitor read took 61.1 ms in the isolated local fixture. Existing indexes are adequate at this scale. This is not a production throughput guarantee. |
| Support restricted credentials without silently replacing them | Dedicated SELECT-only role is opt-in setup, not automatic provisioning | `API_DATABASE_URL` and an explicit grants recipe support the planned permission boundary. Compatibility fallback retains the existing database login with read-only transactions; if it is an owner/superuser it remains privileged. Tests verify reads and denied writes with a restricted role. No user database roles/passwords were silently changed. |
| Pin SQL compatibility to schema version 38 | Make the version check explicit | Queries are verified against pg-boss 12.28.1/schema 38. A future schema upgrade may require updating this guard and queries. Failing visibly is safer than silently showing incorrect numbers. |
| Reset view state on navigation | Small UX trade-off from using separate mounted views | Returning to Profiles resets filters/page. Leaving Queue Health cancels polling; returning gets a fresh sample. No routing or global state dependency was added. |
| Keep the official dashboard optional and uninstalled | The optional dashboard smoke trial was not performed | The approved primary deliverable is the custom live page. Adding another package/server does not verify this implementation and its generic actions do not coordinate durable work. The earlier source-based auto-refresh finding remains unverified in a browser. |

## Intentionally deferred

No worker heartbeat, fleet/process view, p95 latency, exact attempt/lifetime counters,
alerting, ETA, or mutation controls were added. The API reports observed progress
and possible stalls, not definitive process liveness. Warning persistence is
enabled with seven-day retention, but a warning-history UI remains outside the
minimal first page. Empty history is shown until workers collect samples.

## Verification

Baseline typecheck and non-database tests passed. Local PostgreSQL 16 has pg-boss
schema version 38; initial estimates were about 68,000 retained jobs and 49,000
durable work rows. Initial read-only probes took 0.8–17.5 ms. Writes for tests and
benchmarks use isolated schemas/roles; existing crawl records were not altered by
monitor queries or tests. The API was run locally for browser verification.

Final verification:

- `rtk npm run check` and `rtk npm run build`: passed (worker, API, frontend).
- `rtk npm test`: 32 passed, five database tests skipped because the environment variable was absent.
- `PROFILE_TEST_DATABASE_URL=... npm test`: **47 passed, zero failed, zero skipped**. This includes the real startup collector, complete existing feature tests, and nine monitor tests.
- Three 100k-delivery fixture runs measured collection at 78.8–87.4 ms and full uncached reads at 61.1–70.5 ms. No monitor query claimed jobs. Tests cleaned up their schemas/roles. Full crawling throughput under production load was not benchmarked.
- Browser: the built app showed live values changing without reload; the existing Profiles view remained accessible. Desktop and 390px viewport were checked; wide tables scroll inside their panels without page overflow.
- API restart: the open page retained its last sample, displayed the stale/error banner and 30-second retry message, then recovered without reloading. The temporary viewport override was reset.
- `git diff --check`: passed. No new dependencies, application schema migrations, role/password changes, or generic queue-management actions were introduced.

The built local API is left running for review. Worker collection changes take
effect when worker processes load the updated `src/database.ts`; restart older
processes if the page shows stale samples or missing history. A stale sample is
not hidden merely because the API remains reachable.
