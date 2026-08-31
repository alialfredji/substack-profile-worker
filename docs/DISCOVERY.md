# Discovery operations

Discovery is part of the existing worker process. Startup applies the additive, idempotent migrations `001-discovery.sql` and `003-profile-deduplication.sql` and creates both queues. Backfill and bulk repair of existing data are explicit commands, not startup work. There are no scheduled rescans or graph-edge tables.

## Flow and durability

```mermaid
flowchart LR
  P[Profile queue] --> S[Fetch and validate profile]
  S --> T[Transaction: save profile and reserve three list jobs / authors]
  T --> D[Discovery queue]
  T --> P
  D --> L[One worker: fetch one list per job, starts at least 1s apart]
  L --> C[Transaction: reserve unseen profiles and complete this list]
  C --> P
```

Each reservation is a `crawl_work` row with `(queue, key)` as its primary key. Numeric IDs identify profiles, including older jobs adopted when delivered; Discovery keys are `<profileId>:<list>`, where list is `subscribers`, `followers`, or `following`. Unknown handle-only seeds use `handle:<normalized-handle>` until their ID resolves. `job_id` identifies the current delivery generation, so retries after commit and obsolete deliveries cannot repeat a committed handoff. Ordinary enqueueing and delivery skip saved profiles without HTTP; intentional refresh requires `enqueue -- <handle> --refresh`, reuses the canonical work row, and coalesces while pending. Completed lists stay completed.

Profile identity changes use short transaction-scoped advisory locks, never a transaction held during HTTP. A returned ID is checked again at commit. Different unresolved handles can require HTTP before their shared identity is known; an interrupted request before database commit can also be retried. This is durable deduplication, not exactly-once HTTP execution. `profile.skipped` and queue outputs explain saved/duplicate/stale skips.

Each saved profile reserves three independent jobs in the same Discovery queue. Each requests only its named list, validates that list, and tracks completion/failure separately. A failed followers job cannot rerun completed subscribers or following work. People repeated across lists still share the existing profile-ID deduplication.

No schema change is needed for list keys. Old combined jobs (numeric key, no `list` in data) split into three list jobs atomically when delivered, without an API request; their existing retry deadlines are honored. An interrupted split rolls back and can retry safely. Old completed combined work prevents automatic recrawling, and old failed work still requires explicit replay. Replaying an old numeric key reserves any missing list jobs; it does not rerun existing completed/failed list records. Replay a specific list key to rerun that list. Stop old worker versions before using this version: old workers do not understand list-specific jobs.

Profile save, Discovery enqueue, subscription-author enqueue, and profile completion share one transaction. Discovery reserves its deduplicated child profiles and marks completion in another transaction. PostgreSQL rollback removes both reservations and queue inserts. Jobs are acknowledged only after commit. Concurrent reservations use the database uniqueness constraint, not a read-then-send check.

`crawl_work` retains `pending`, `completed`, `failed`, or `superseded` state, delivery count (`attempts`), latest sanitized `last_error`, and output. Superseded rows are nonrunnable history with their canonical key in `output.dedup`; they are not successful fetches. Renamed legacy rows retain their previous key in that metadata. It has no automatic retention cleanup. Completed IDs prevent repeated crawling after pg-boss deletes its jobs; failed IDs require explicit replay. Superseded aliases cannot be replayed, and completed profiles require explicit refresh. This is latest-error retention, not an unlimited attempt-history log. Job delivery counters include deferrals. Legacy failures never redelivered remain subject to their previous pg-boss retention policy.

## Rate limiting and failures

Each queue has its own SDK client. Profile HTTP concurrency matches `PROFILE_QUEUE_LOCAL_CONCURRENCY` (default 1); Discovery has one worker, batch size one, and one HTTP slot. Jobs within each profile batch are sequential, so increase worker concurrency rather than batch size for more simultaneous requests. `SUBSTACK_MIN_DELAY_MS` controls profile request spacing (default 0, allowed 0–10000); Discovery uses `max(1000, SUBSTACK_MIN_DELAY_MS)` between SDK request starts, including failed attempts. Profile fetching may overlap Discovery. Multiple application processes are allowed; each has its own concurrency and pacing limits, so use one process for this initial pacing experiment. Initial protected transport bootstrap/refresh may add internal requests.

On **every 429**, including protected transport bootstrap and the final response, only the affected job is rescheduled. Honor the full `Retry-After`; missing/invalid headers use 30–31 seconds without escalation. Other jobs and the other queue continue. Long waits become durable scheduled jobs, not sleeps inside the five-minute job timeout. Deferral atomically replaces the delivery and preserves its remaining ordinary retry budget. A job keeps retrying 429s until it succeeds or encounters another error; ordinary failures still have bounded retries. Its deadline survives restart, and its last 429 remains inspectable in the work record.

The worker logs `job.rate_limited` with the queue, job ID, UTC `until`, and `delaySource` (`retry-after` or `fallback`). There is no global cooldown or escalating counter. A profile-delivery database check prevents fetching saved identities; there is no per-HTTP-call cooldown check. Substack may still rate-limit every request; continuing other jobs cannot guarantee successful throughput during an upstream restriction.

Startup/CLI initialization automatically releases pending deliveries marked by the previous global-cooldown implementation, logging `work.legacy_cooldown_released`. It resets the old `crawl_control.blocked_until` and `rate_limit_count` fields, retained for database compatibility. New job-scoped 429 deadlines, ordinary retry schedules, active jobs, and the Discovery pause switch are preserved. Do not run an older worker alongside this version: the old process can still enforce/write the obsolete cooldown.

Transient HTTP 408/425/5xx, network/timeouts, and transient database failures use pg-boss's two retries with exponential backoff/jitter (30-second base, 300-second cap). SDK retries are disabled to avoid multiplying requests. HTTP 404 and 401/403, malformed JSON, invalid/incomplete lists, and permanent database errors fail visibly. A failed Discovery never deletes the previously saved profile. Missing handles are resolved by ID; identity mismatches fail instead of saving another person.

Startup and a 30-second maintenance loop reconcile up to 100 pending work records per pass, rotating through the backlog. Jobs that exhausted crash/expiration retries, disappeared, or ended without a committed handoff become durable `JOB_UNFINISHED` failures for inspection/replay. Database unavailability leaves queue retry/expiration recovery in control until reconciliation can run again.

The pinned SDK needs the checked-in transport-hook patch (`npm run postinstall`, normally run by `npm ci`). It observes native and browser-compatible requests without replacing the SDK transport. Do not install with scripts disabled and then run the worker. Upgrading the SDK requires reviewing the patch; unknown versions fail installation. Runtime also checks that the hooks are present.

## Commands

Build first with `npm run build`. For Docker, prefix each command with `docker compose exec app`.

```sh
npm run discovery -- status
npm run discovery -- pause
npm run discovery -- resume
npm run discovery -- backfill
npm run discovery -- reconcile
npm run discovery -- replay discovery 86433889:followers
npm run discovery -- replay profile 86433889
```

`status` prints control state (including obsolete cooldown fields), counts by queue/state, and the latest 20 failures. Use the exact `queue` and `key` from those failures for replay. Pending work cannot be replayed until it finishes or reconciliation marks it failed. Replay preserves the last failure for context and creates a new delivery. Successful replay updates the same work record.

Pause prevents new Discovery fetches, not profile processing or subscription-author discovery. In-flight Discovery may finish. Paused deliveries are delayed by one minute; resume takes effect on their next wakeup. Legacy jobs may split while paused, but their list jobs cannot fetch until resumed. To stop all crawling, stop the application. Explicit `backfill` may enqueue many jobs; it is deduplicated and safe to repeat. Its `queued` count is the number of new list jobs (up to three per profile). `status` counts work records, including completed legacy split records, rather than unique profiles.

## Repair an existing profile backlog

Build first. `npm run repair:profiles -- check` and `verify` use a repeatable-read, read-only transaction, no Substack requests and no pg-boss startup. Unlike the discovery CLI's `status` initialization, these commands do not migrate, release waits or reconcile work. `verify` exits nonzero if work remains to repair. They inspect the configured `DATABASE_URL` and `QUEUE_SCHEMA`; application tables follow the connection search path.

Before `apply`, stop every worker/watch process and enqueue/replay/backfill producer using that database. Discovery pause is insufficient. Verify shutdown and zero active jobs, then take a full backup including `profiles`, `crawl_work`, control data and all pg-boss tables/partitions. Store it outside tracked files and restore-test it in a disposable database. Apply migration `003-profile-deduplication.sql` to the stopped database with a bounded lock timeout before cleanup. Rehearse this sequence on the restored copy first.

```sh
npm run repair:profiles -- check
npm run repair:profiles -- apply --workers-stopped --backup-verified
npm run repair:profiles -- verify
```

The apply flags confirm operational prerequisites; they are not process detection or backup automation. Apply acquires bounded write-blocking table locks, updates both durable work and queue deliveries in one transaction, then checks conservation before commit. A failed transaction rolls back; a second successful apply is a no-op. Do not run an old worker after repair.

Saved automatic deliveries are canceled. Unsaved duplicates retain their numeric delivery where available, otherwise their oldest valid delivery, with the latest current retry deadline and smallest remaining ordinary retry budget. Keeper retention is extended if its start is delayed. All remaining automatic work uses numeric keys. Historical errors and superseded rows remain inspectable; canceled queue rows age out normally. Identity conflicts, active jobs, orphaned work, live refreshes and unresolved handle-only jobs block apply.

A narrow terminal-failure rule preserves a recorded nonretryable failure when every live copy was queued before that failure and has never been attempted. Those copies are canceled and the canonical row remains failed. Later or attempted copies require explicit recovery review rather than automatic suppression. No retry budget is replenished.

For saved profiles without a recorded successful child handoff, repair reads stored subscription payloads once, reserves only missing authors and missing discovery work, and records `handoffRepaired`. It preserves existing completed, failed and pending lists, including old combined-list guards. This can add useful new jobs while removing duplicates. Invalid stored subscription structure aborts the entire transaction. Saved profile rows and existing discovery rows/jobs are checksummed before and after repair; every retained unsaved identity must still have a current job.

Successful repair leaves the processor stopped. Restart the new build only after `verify` passes. Queue-health cached counts refresh after worker supervision resumes. If recovery is needed after new profiles have been collected, stop workers and preserve those new writes; blindly restoring the earlier backup would lose them.

## Performance decisions revised

The initial Discovery implementation introduced restrictions without making their throughput impact clear. These have been revised:

| Original decision | Effect | Current behavior |
| --- | --- | --- |
| Persistent global 429 cooldown with increasing fallback | One 429 stopped both queues; repeated events extended waits across restarts | Only that job waits; fixed 30–31-second fallback or upstream `Retry-After` |
| One shared HTTP slot | Discovery and profile requests competed, regardless of configured profile workers | Separate clients; profile HTTP slots match worker concurrency |
| Global-cooldown database check before every HTTP call | Added latency even when requests succeeded | Removed; profile deliveries separately check saved identity to prevent duplicates |
| Default 1-second spacing for all requests | Reduced profile request frequency | Profiles retain default zero; separate list jobs now enforce at least 1 second for Discovery |
| Automatic backfill before starting workers | Delayed startup and introduced extra work | Explicit `backfill` command |
| Single-process advisory lock | Prevented running additional worker processes | Removed |
| Disabled SDK retries | Transient errors move to the queue's existing 30-second retry policy instead of shorter inline SDK retries | Retained to free worker slots and avoid multiplying attempts |

Transactional handoffs, durable error records, and ID deduplication remain: they add database work but prevent lost or repeatedly discovered profiles. Discovery now adds three relationship-list requests per newly saved profile instead of one combined request and may greatly expand the backlog; `pause` controls that workload. Splitting improves retry isolation but does not guarantee higher throughput. Compare 429s and saved profiles per minute during the trial. Each `discovery.completed`/`discovery.failed` event includes the list; `discovery.split` reports conversion of old combined work.

Subscriber/follower/following lists are unpaginated. Following is capped at 200 upstream. These are public exposed lists, not a guarantee of complete social-network coverage. Initial protected transport setup may add a bootstrap request.

## Verification

```sh
npm run check
npm test
npm run build
PROFILE_TEST_DATABASE_URL=postgres://substack:substack@localhost:5432/substack npm test
```

Integration tests create/drop an isolated schema and use fixture HTTP responses. They test actual pg-boss enqueue, retry, completion, and terminal-failure behavior without initiating a live recursive Substack crawl, including atomic three-job handoff, per-list 429 isolation, cross-list deduplication, and legacy conversion. A transport test verifies sequential protected list requests start at least one second apart (with a 10ms timer tolerance).

A clean Docker build verifies npm postinstall applies the transport patch. A network-disabled container smoke check loads the migration and initializes/closes the native protected transport. The dependency audit still reports three existing findings (one high, two moderate); this Discovery change does not resolve those upstream dependencies.
