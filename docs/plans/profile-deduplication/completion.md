# Profile deduplication — completed

Implemented and live database repaired on **31 August 2026**. The processor remains stopped.

## Result

| Change | Result |
|---|---:|
| Jobs targeting saved profiles retired | 7,412 |
| Extra copies of unfinished profiles retired | 8,038 |
| Unattempted copies of earlier terminal failures retired | 4 |
| Total retired queue jobs | **15,454** |
| Missing author jobs recovered from 539 saved payloads | **660** |
| Distinct unfinished profiles now queued | **329,764** |
| Duplicate automatic jobs / jobs for saved profiles | **0 / 0** |
| Saved profiles preserved unchanged | **10,248** |

Existing discovery records/jobs, retry deadlines and retry budgets were preserved. Nothing was fetched from Substack during repair. Canceled deliveries and superseded work retain history.

## Code and verification

New and legacy jobs now share numeric profile identity. Saved profiles are skipped before HTTP, stale deliveries cannot replace current work, and ordinary enqueueing no longer refreshes saved profiles. Use `--refresh` only intentionally.

Migration 003, the repair CLI, regression tests and operating docs are in place. Type checks, production build and **all 59 tests passed**, including PostgreSQL integration tests and mutual-subscription concurrency. A full database backup was restored and the repair rehearsed on it; rollback, preservation and second-apply no-op checks passed. Live verification reports `clean: true` with no blockers.

**Data decision:** four earlier nonretryable validation failures remain failed. Their unused copies were queued before the failures, so retrying them would bypass the approved failure policy. Explicit recovery remains available. The offline repair has a longer query timeout than the worker; crawler pacing and concurrency are unchanged.

Backup: `downloads/profile-deduplication/2026-08-31-1314/before.dump` (restore-tested). The same ignored directory contains the live apply/verification logs. Do not blindly restore it after new crawling has resumed, because that would discard new data.

## Restart

**No further migration or cleanup is required.** From the repository, run:

```sh
rtk npm run dev
```

For Docker instead, rebuild the worker: `rtk docker compose up --build -d app`. Choose one mode; do not start the old worker image alongside it. Queue-health cached counts refresh after supervision resumes. Live crawl throughput has not been measured because the processor was deliberately left stopped.

## Live verification after restart — 31 August, 20:00 Stockholm

Read-only checks against the running database show the deduplication is working.

| Check | Result |
|---|---:|
| Saved profiles at 18:00:49 UTC | **23,476** — **13,228 new** since repair |
| Queued profile / relationship-list jobs at that snapshot | 561,845 / 65,751 |
| Duplicate stored IDs or normalized handles | **0** |
| Duplicate live profile or relationship-list jobs | **0** |
| Saved profiles or completed lists queued again | **0** |
| Profiles updated again since repair | **0** |
| Repeated successful profile saves / list completions since repair | **0 / 0** |
| Missing deliveries, stale generations, or missing historical handoff evidence | **0** |

Counts continue changing while crawling runs. Follow-up checks include retained superseded history when verifying historical handoffs. The broad offline audit reached its time limit; focused read-only queries completed successfully instead. No data or worker settings were changed. **Keep the queue running; no additional cleanup is indicated by these checks.**
