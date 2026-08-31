# Profile deduplication — implementation guide

Status: approved plan, implemented and live database repaired 2026-08-31. See [the completion report](completion.md) for actual results and restart instructions. The design below records the approved implementation baseline; current operating instructions are in `README.md` and `docs/DISCOVERY.md`.

## Objective and boundaries

Use the existing numeric profile ID as the single automatic-work identity. Prevent saved profiles and completed relationship lists from being fetched again through ordinary enqueueing, legacy jobs, retries after commit, or duplicate deliveries. Repair the existing backlog without losing unfinished work.

Keep PostgreSQL, pg-boss 12.28.1, the two existing queues, transactional handoffs, and current HTTP pacing. No new queue system, graph database, scheduler, automatic rescans, rate-control changes, or frontend redesign. The separate `docs/plans/crawl-throughput/` proposal remains untouched; finish deduplication before comparing throughput experiments.

The guarantee is one current automatic delivery per known profile ID, with durable completion checks before fetching. Network retries after an uncertain outcome or a crash before database commit remain possible; this is not an exactly-once HTTP guarantee. Unknown handle-only inputs can refer to the same person as an ID job before the handle is resolved. All live automatic jobs in the inspected snapshot had numeric IDs.

## Verified baseline

Read-only repeatable-read snapshot of local `substack` PostgreSQL at **2026-08-31 12:44:13 UTC / 14:44:13 Stockholm**. Workers were running, so repeat this audit immediately before implementation and again after stopping them.

| Measurement | Count |
|---|---:|
| Stored profiles | 9,966 |
| Duplicate stored IDs / normalized handles | 0 / 0 |
| Stored rows updated after insertion | 0 |
| Live profile jobs: created, retry, active | 337,289 |
| Jobs for already-saved profiles | 7,167 |
| Extra copies for unsaved profiles | 8,265 |
| Distinct unsaved profiles represented by live jobs | 321,857 |
| Potential redundant live jobs, without double counting | 15,432 |
| Live jobs without numeric profile ID | 0 |
| Live discovery jobs | 28,004 |
| Duplicate profile/list discovery groups | 0 |
| Live discovery jobs targeting completed list keys | 0 |
| Live profile jobs tracked under numeric / legacy job keys | 327,692 / 8,508 |
| Live profile jobs without a current crawl-work row | 1,089 |

This shows future redundant work in the queue, not 15,432 proven duplicate HTTP requests. Zero updated rows is evidence of no repeated committed profile updates at the snapshot, not a complete request history. Queue `completed` includes rate-limit deferrals and is not proof that a profile was saved or a list fetched.

## Code paths and root cause

| Existing file / symbol | Verified behavior | Planned change |
|---|---|---|
| `src/features/profile/queue.ts`: `enqueueProfile`, `profileInput` | ID jobs check `profiles`, then reserve numeric keys; handle-only jobs get random `manual:` keys | Centralize ID/handle normalization; default enqueue skips saved work; explicit refresh intent |
| `src/work.ts`: `beginWork` | Jobs without `workKey` are adopted as `job:<uuid>` | Profile adoption resolves to the canonical ID record before HTTP; never create an independently runnable legacy alias |
| `src/work.ts`: `reserveWork`, `lockWork`, `runTrackedJob`, `deferWork` | `(queue,key)` uniqueness, pending-state and current-job fencing; deferrals replace job IDs | Preserve fencing and budgets through canonicalization; propagate normalized job identity to handler, commit, failure and deferral |
| `src/features/profile/worker.ts`: `handleProfileJob`, `commitProfile` | Fetch precedes any saved-profile check; commit saves, queues children and completes atomically | Check saved identity before HTTP; prevent redundant saves after handle resolution; complete adopted work without repeating handoffs |
| `src/features/profile/enqueue.ts` | Every handle enqueue is an implicit refresh | Ordinary enqueue skips saved/pending work; `--refresh` makes repeated fetching intentional |
| `src/work.ts`: `replayWork`; discovery CLI | Any nonpending key can be replayed | Superseded aliases cannot reopen; ordinary profile replay cannot bypass completed-profile protection |
| `src/features/discovery/queue.ts` | Keys are ID + list; old combined records suppress automatic new lists | Preserve list independence, completed-list checks and legacy-combined behavior |
| `src/features/profile/index.ts`, `src/features/discovery/index.ts` | Startup applies schema and starts consumers; initialization can release legacy cooldowns | Apply additive state migration before consumers; keep bulk data repair an explicit offline command |
| `tests/profile.integration.test.ts` | Covers transactional deduplication and retry-after-commit | Extend with legacy/numeric collisions and cleanup conservation tests |

Saved-profile checks currently happen at enqueue time. An ID job can be reserved while a legacy job for the same person is pending; saving the legacy job does not remove that ID job. Different crawl-work keys let both survive.

## Recommended identity and state contract

1. Automatic known-ID work uses `queue='profile', key=String(profileId)`. Names and handles are attributes, not a second identity. Validate positive safe integers and reject inconsistent input rather than combining people by display name.
2. Ordinary handle-only CLI work uses `handle:<normalizedHandle>`, resolved against saved profiles first. After a successful response reveals an ID, connect it to the numeric record in the same save transaction. Once resolved, the handle record is a nonrunnable alias. Recheck returned ID and saved state before writing; a handle match alone must never override an explicit conflicting numeric ID.
3. Add `superseded` to the allowed `crawl_work.state` values through **new `migrations/003-profile-deduplication.sql`**. Keep the existing primary key and unique `job_id`; do not add another profile-identity column or change pg-boss's schema. A superseded alias retains original data, attempts, error and output, with a small `output.dedup` addition identifying `canonicalKey`, `previousState`, reason and repair version. It is neither successful work nor a failed fetch.
4. Use existing `completed` for the canonical profile when a valid saved row proves the fetch has already been committed. Record `already_saved`/`adopted_existing` in output, never emit `profile.saved` for this case. A superseded work row cannot be replayed directly; the CLI identifies its canonical key.
5. A true failed profile stays failed until explicit recovery. Replaying an unsaved failed canonical profile remains supported. Replaying a completed profile requires explicit refresh intent. Discovery replay remains an explicit per-list operation.
6. Recommended CLI change: `npm run enqueue -- handle` means enqueue only if needed; `npm run enqueue -- handle --refresh` means intentional refresh. For a known ID, refresh uses the same canonical work row and a new current job generation, with validated `refresh: true` in both durable and delivery data. Reject/coalesce requests while it is pending; do not replace in-flight work. A refresh does not reopen completed discovery lists. Existing `manual:` jobs need classification during repair; do not infer that every old handle job authorizes a refresh.
7. Historical successes/failures and obsolete pg-boss deliveries remain history, not additional runnable identities. `attempts` counts deliveries, including deferrals; never use it to infer the ordinary retry budget. Keep original counters on retained history. Canonical counters follow the selected record; cross-record totals belong in the repair report, not duplicated counters.

## Runtime guard sequence

Add focused identity/adoption helpers in proposed `src/features/profile/work.ts`, used by profile queueing and the tracked-worker boundary. Avoid a generic workflow framework.

1. Validate input. For a raw legacy ID job, atomically bind it to the numeric key. If that key already has a different pending delivery, retire/skip the legacy delivery; do not start another HTTP request. If no canonical record exists, adopt the existing work row by changing its key, or insert the canonical record for an untracked delivery.
2. Verify canonical `job_id` and pending state before invoking the handler. A mismatch, completed record, failed record or superseded alias returns a reasoned skip, without fetching or changing a newer generation. Do not substitute the newer job ID into a stale invocation.
3. For ordinary work, check `profiles` by numeric primary key immediately before HTTP. For unresolved handle input, use the normalized unique username lookup. If already saved, transactionally finish the current work as `already_saved`, with no HTTP, profile update or repeated child handoff.
4. Fetch only eligible work. Keep cancellation and the current failure classifier. On commit, lock and revalidate the current work generation, then recheck resolved profile identity/saved state. Serialize competing handle-resolution commits by creating/locking the canonical work row before saving. Do not hold an open database transaction during HTTP.
5. If genuinely new, keep the existing all-or-nothing save → discovery reservations → subscription-author reservations → complete transaction. If another job already saved it, record a skip and leave its payload and completed list work unchanged. An explicit authorized refresh may update the saved profile.
6. Preserve `deferWork`'s one-current-generation behavior. Reconciliation must ignore superseded work and never turn intentionally canceled duplicate deliveries into `JOB_UNFINISHED` failures.

Known-ID canonical uniqueness prevents ordinary duplicate jobs. Job expiration can still permit an older in-flight HTTP request to overlap a retry; generation fencing prevents an obsolete commit. A distributed request-lock service and absolute HTTP single-execution guarantee are outside this fix.

## Offline data repair

Implement proposed `src/features/profile/repair.ts` and `repair-cli.ts`, exposed as **`npm run repair:profiles -- check|apply|verify`**. These commands do not exist yet. Separate analysis/classification from mutation so tests and the dry-run use exactly the same rules.

### Read-only check

- Connect directly with a read-only transaction; do not call `boss.start()`, `initializeFeatures()`, release cooldowns, reconcile, enqueue, or fetch Substack. The existing discovery status CLI initializes features and is unsuitable for a strictly read-only audit.
- Read profiles, crawl work and live pg-boss jobs from one repeatable-read snapshot. Inspect completed/failed records as evidence, but do not classify queue-level `completed` deferrals as successful crawls.
- Group by validated numeric ID. Resolve handle-only input only from saved rows or reliable existing response identity; report unresolved/mismatched IDs for review. All live jobs had IDs in the baseline, but the repair must not assume this forever.
- Report separate actions: adopt legacy; retire saved; collapse unsaved duplicates; keep unfinished; preserve terminal failure; orphan/missing delivery; explicit refresh; identity/state conflict. Produce disjoint removal counts and a distinct-ID conservation set. Never delete a unique pending identity merely because its job or work record is missing.
- Use set-based grouping, validated casts, separate indexed identity joins and temporary working sets. Avoid casting every saved ID inside a correlated OR join; one exploratory audit of that shape timed out. Measure scan/lock duration on a restored copy before setting a production maintenance window.

### Mutation rules

| Group | Queue change | Durable work change |
|---|---|---|
| Saved profile; automatic live jobs | Cancel all automatic live copies, including an unnecessary numeric job | Establish/retain numeric completed record; supersede aliases; no new HTTP or profile update |
| Unsaved ID; numeric pending record with valid current job | Keep that delivery; cancel other copies | Retain canonical key/job; supersede aliases |
| Unsaved ID; only legacy/untracked live jobs | Keep the oldest valid delivery, ordered by `created_on`, then UUID | Rename the selected legacy work key to numeric, or insert if untracked; rewrite keeper `data.workKey`; supersede other aliases |
| Unsaved ID; exactly one valid pending job | Leave runnable, normalize identity only if needed | Preserve current state, payload, deadline and retry budget |
| Terminal failed canonical work without authorized later replay | No automatic restart | Preserve failure and its evidence; conflicting live copies require a reported resolution before apply |
| Pending work with missing/terminal delivery; contradictory completed state without saved evidence | No guessed completion, deletion or retry | Report as recovery exception; block apply until an explicit disposition is established |
| Completed subscribers/followers/following | No changes | Preserve state and output; never reset them to pending |

If a saved ID lacks canonical work, prefer renaming a matching completed legacy record. If none exists, insert a completed evidence record with a fresh UUID and `adopted_existing`; no pg-boss job is needed for that marker. For a saved ID with numeric pending work, complete that record and cancel its delivery. Never overwrite a protected pending refresh.

Respect unique `job_id`: rename a selected legacy row when adopting its own delivery; do not copy its job ID into another work row while the legacy row still owns it. Prefer the valid numeric delivery when a numeric row already exists. Any remaining reassignment must be transactional and tested, not implemented with a temporary duplicate UUID.

For unfinished duplicate groups, retain the keeper's job ID, priority, retry count, expiration settings and history. Set its next eligibility to **at least the latest valid future deadline** among current copies, including retained job-scoped 429 deadlines. Preserve the smallest remaining ordinary retry allowance among current valid copies using `retry_limit - retry_count`, never a fresh retry budget. Do not let an unattempted duplicate bypass another copy's wait or exhausted retries. Superseded generations are historical evidence; do not let an old obsolete deadline indefinitely delay valid current work. Conflicting terminal outcomes are exceptions, not a reason to silently replenish attempts.

### Atomic apply and rollback

1. Build and test the code; rehearse the exact repair on a disposable restore. Stop **all** profile and discovery workers, watch processes, old binaries, enqueue/replay/backfill producers and supervisors using this database. Discovery pause alone does not stop profile work. Verify process shutdown; absence of active rows alone does not prove a worker is stopped. Do not kill unrelated Node processes.
2. After the stop, take a full custom-format PostgreSQL backup, including profiles, crawl work, control data and the configured pg-boss schema/partitions. Store outside tracked files, e.g. ignored `downloads/profile-deduplication/<timestamp>/`, with restricted permissions. Check dump exit status and restore to a disposable database; a filename or `pg_restore --list` alone is insufficient validation. Never print credentials.
3. Apply the additive state constraint migration with a bounded lock timeout. It contains no bulk cleanup and is safe to rerun. Do not edit migration 001 as a substitute. New startup applies this migration before consuming work; repair apply checks the expected schema version/constraint.
4. Run a fresh check under the stopped workload. Resolve unsupported refreshes, malformed identities, conflicting states, residual active jobs and missing deliveries before apply. A live job stranded in `active` is not safe to cancel just because its process appears gone; establish shutdown and its retry/recovery disposition first.
5. Execute the repair in **one maintenance transaction**, with bounded lock/statement timeouts. Acquire write-blocking locks in fixed order on `profiles`, `crawl_work` and the configured pg-boss job table including partitions; read-only browsing can continue. Refuse active jobs. Locking prevents concurrent mutation during the transaction; it does not authorize old workers to resume afterward.
6. Build temporary before/after identity sets, normalize only affected records, update retained delivery payloads, retire duplicate jobs and supersede aliases. Use narrow, parameterized, schema-quoted SQL for this migration. For cancellations reproduce the inspected pg-boss transition (`state='cancelled'`, `completed_on=now()`), restricted to selected queue IDs and `created`/`retry`. Preserve retry fields and terminal job history. Assert actual changed-row counts. No queue truncation, bulk purge, or schema-internal edits beyond selected job rows. Do not start pg-boss supervision inside the repair tool.
7. Before commit, assert the conservation and deduplication criteria below. Any mismatch rolls back all data changes. No network calls occur in this transaction. The expected affected set is tens of thousands, not the whole backlog; use set-based updates, not a transaction with hundreds of thousands of per-row round trips. Rehearsal must meet the configured timeouts; if it cannot, stop and revise the rollout before live apply rather than silently switching to partially committed batches.
8. Commit, write the aggregate outcome and a local repair audit, then run read-only verify. Rerunning apply against the same repaired state must change zero rows. Keep canceled jobs under normal pg-boss retention; durable completion/supersession records remain after retention.
9. Restart only the new worker build. Before restart, failed apply means leave workers stopped and diagnose; rolled-back data needs no restore. After a successful commit, prefer a forward fix. If full rollback is needed before restart, restore the verified backup. After workers have resumed, a blind restore would discard newly collected profiles: stop them and plan a recovery that preserves subsequent writes.

Backup behavior is grounded in [PostgreSQL 16 pg_dump documentation](https://www.postgresql.org/docs/16/app-pgdump.html). Job cancellation semantics were checked in installed `node_modules/pg-boss/dist/plans.js` and `manager.js` (12.28.1); the [official job API](https://github.com/timgit/pg-boss/blob/master/docs/api/jobs.md) also supports caller-owned database transactions. The offline repair deliberately avoids library startup and its initialization side effects.

## Subscription authors and discovery preservation

Subscriptions are embedded in the saved profile payload; subscribers, followers and following are separate discovery list jobs. Do not treat them as interchangeable.

A duplicate profile skip must not re-extract and enqueue subscription authors. For profiles committed through the current `commitProfile`, the author reservations and discovery handoff were in the same transaction, so successful durable completion proves the handoff occurred.

Audit saved profiles without that proof, particularly pre-tracking rows. If a stored payload is sufficient but handoff evidence is missing, plan a one-time **local payload handoff** in the repair: call the existing validated `subscriptionAuthors` logic, reserve only authors absent from profiles/canonical work, and reserve only genuinely missing discovery work through `enqueueDiscovery`. Perform this before marking that canonical record's handoff repaired, in the same transaction. No Substack fetch is needed. Preserve existing failed/pending/completed list work and legacy combined records. Malformed payloads are reported exceptions; do not silently mark their handoffs repaired.

Report these newly recovered author/list reservations separately from retained backlog. The no-loss comparison still requires every previously valid unsaved ID to remain; additional uniquely discovered IDs are allowed only with this explicit handoff provenance. Repeated repair is a no-op because handoff evidence is recorded and reservations are idempotent. Do not run an unrestricted discovery backfill or reset any list to obtain a smaller queue.

## Delivery slices and verification

1. **Regression fixtures and read-only audit.** Add `tests/profile-repair.test.ts` for classification and isolated `tests/profile-repair.integration.test.ts` for real pg-boss rows. Include the actual legacy/numeric pairing, saved-profile jobs, and untracked deliveries. `check` must produce correct disjoint counts and perform zero writes/network calls.
2. **Canonical runtime and schema.** Add migration 003, profile identity helpers, prefetch guard, handle-resolution commit path, explicit refresh and replay protection. Extend existing profile/discovery tests. Keep generic durable-work functions focused; document how effective identity is passed through failure/deferral/commit.
3. **Repair implementation.** Implement keeper selection, row retirement, deadline/budget preservation, handoff recovery and atomic assertions. Test a failure injected after cancellation but before work update: both must roll back. Rerun and verify zero changes. Test quoted nondefault queue schema and schema-isolated tables.
4. **Documentation and rehearsal.** Update `README.md` enqueue examples and repair commands; update `docs/DISCOVERY.md` identity, supersession, replay, retention and recovery behavior. Update `docs/QUEUE_HEALTH.md` to explain canceled/duplicate work is not useful throughput. Follow the documentation-sync skill in the code change; update AGENTS project map if the CLI/helper layout warrants it.
5. **Offline rollout and observation.** Execute the stopped-worker backup/check/apply/verify sequence, then restart the fixed version. Compare actual distinct profiles saved per minute and duplicate-skip reasons, with unchanged concurrency/pacing. Record the measurement window and 429s; do not promise a fixed speedup or confuse queue shrinkage with successful scraping.

Required behavior tests:

- Duplicate legacy + numeric deliveries for one unsaved ID yield one effective pending job and one successful profile fetch in the normal path, including concurrent reservations.
- A saved profile with a queued automatic job makes zero profile HTTP calls, does not update `profiles.updated_at`, and repeats no child handoff.
- Old delivery after commit/deferral/replay cannot fetch again when fenced, cannot replace the current job ID, and cannot overwrite a later save.
- Handle-only duplicates normalize consistently; resolution to an already saved ID skips the write; mismatched explicit ID/handle is not merged by name. Document the unavoidable pre-resolution HTTP case.
- Ordinary enqueue skips completed/pending work; explicit refresh works without reopening completed lists; pending refresh coalesces, and an obsolete manual alias cannot bypass this policy.
- Completed subscribers remain completed when followers retries or following is unfinished. Old combined `split:true` completion is not mistaken for proof all three lists completed; existing split/list semantics remain intact.
- Rate-limit replacement jobs and bounded ordinary retries retain deadlines and remaining budgets through repair, including a group whose newer unattempted copy is otherwise immediately eligible.
- Unique unfinished jobs remain represented. Orphans, terminal/pending conflicts, malformed data and residual active jobs block mutation with a useful report.
- Missing historical handoff can be recovered from a stored payload once, without HTTP or repeats of existing author/list work.
- Superseded work stays nonrunnable through replay attempts, reconciliation, restart and pg-boss job retention. Failure history remains inspectable.
- Full transaction rollback, second-apply no-op, backup restore, and read-only check are exercised against PostgreSQL in disposable schemas/databases.

Run `rtk npm run check`, `rtk npm test`, `rtk npm run build`, plus `rtk env PROFILE_TEST_DATABASE_URL=<disposable-test-url> npm test`. Use the isolation pattern already in `tests/profile.integration.test.ts`; report skips explicitly. Never point destructive repair tests at production tables. Stub Substack HTTP in fixtures.

## Acceptance gates

- Zero duplicate live **automatic** profile IDs, and zero automatic live jobs for saved IDs.
- Exactly one current pending numeric work record and delivery for every retained unsaved identity; stale/terminal job history is excluded from the live set.
- Every valid unsaved identity in the pre-repair set exists in the post-repair set. Explain any additions as recovered handoff reservations; every exclusion must have explicit saved/terminal/approved-recovery evidence.
- No pending superseded work, no live job attached to a superseded/completed automatic record, and no accidental `JOB_UNFINISHED` from intentional cancellations.
- Same saved profile count and byte-equivalent profile payloads/timestamps across the offline repair.
- Existing completed discovery work and already-reserved authors remain untouched; failed list records are not reopened.
- Future retry eligibility is not moved earlier and ordinary retry allowances are not increased by merging duplicates.
- Dry-run is read-only; rerun is a no-op; injected failure rolls back; stopped workers and a restore-tested backup are prerequisites to live apply.
- After restart, ordinary duplicate requests generate a reasoned skip, and saved-profile/list HTTP calls occur only for intentional refresh/replay or documented incomplete attempts.

## Handoff decision

The user approved implementation and live cleanup after stopping the processor. Both are complete; no further approval or database migration is needed to restart. The completion report records the four preserved terminal failures and the separate offline query-timeout budget. The processor remains stopped for the user to restart.
