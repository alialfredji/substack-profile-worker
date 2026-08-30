# Discovery — minimum plan

Implemented, then revised to use separate, paced relationship-list jobs. Discovery recursively visits each profile once, with explicit manual replay rather than scheduled rescanning. See [Discovery operations](DISCOVERY.md) for runtime behavior and commands.

## API verified

The installed `@alialf/substack-api@0.2.2` supports:

`profiles.getSubscriberLists(profileId, ['subscribers', 'followers', 'following'])`

This fetches all three grouped lists in **one upstream request** using the saved numeric ID. Lists are unpaginated; following is capped at 200. We can discover only what Substack exposes, not promise complete coverage. The older installed skill's warning that following is unsupported is outdated. [SDK documentation](https://github.com/alialfredji/substack-api#client-api)

Implementation adjustment: Discovery uses the SDK's `http.requestRaw` against that same endpoint and validates list structure/IDs locally. It now requests only one list per job (`lists=subscribers`, `lists=followers`, or `lists=following`), instead of the combined call above. The SDK's list schema requires handles, which would otherwise reject ID-only people. Requests still use its browser-compatible transport.

## Flow

1. **Profile saved → Discovery queued.** Use the `discovery` pg-boss queue in the existing application. Save the profile and enqueue three `{ profileId, list }` jobs in one PostgreSQL transaction. Use durable Discovery records keyed by `<profileId>:<list>` so profile retries/refreshes do not restart completed lists. Legacy combined jobs split atomically on delivery; legacy completed work stays completed.
2. **Discovery fetches one list per job.** One worker handles the list jobs sequentially, with at least one second between request starts. Validate the requested list, flatten groups, deduplicate by numeric ID, and exclude the source profile. Missing requested lists must be visible as incomplete, not silently interpreted as empty.
3. **Found profiles → Profile queue.** Skip already-saved profiles. Reserve unseen IDs in a small persistent work registry and enqueue them transactionally. This prevents duplicates across lists, concurrent jobs, and queue-retention cleanup. Resolve ID-only records in the profile worker; retain failures instead of silently dropping people without handles.
4. **Commit before completion.** Enqueue children and mark Discovery complete in one transaction. A crash before commit retries safely; a crash after commit sees completion and does nothing. pg-boss supports transaction-bound sends through its `db` option. [Transaction documentation](https://pgboss.io/api/adapters)

Keep existing subscription-author discovery, routing its candidates through the same deduplication helper. Keep failed reservations visible and explicitly replayable; never treat “already reserved” as proof of successful processing.

## Errors and rate limits

| Situation | Minimum behavior |
| --- | --- |
| **429** | Reschedule only the affected job; other jobs continue. Honor the full `Retry-After`, or retry after 30–31 seconds without escalation. Preserve unfinished work across restarts. |
| **5xx, 408, 425, timeouts/network failures** | Bounded exponential retries with jitter; reuse the current queue retry budget initially. Avoid multiplying large SDK and queue retry budgets. |
| **404** | Record terminal “not found”; keep the saved profile. Deleted profiles and upstream changes remain possible. |
| **401/403** | Record blocked access; stop automatic retries and surface for inspection. |
| **Malformed JSON/schema or incomplete lists** | Record the specific failure; never mark an empty successful discovery. |
| **Database/enqueue failure or crash** | Roll back the handoff; retry transient failures. Permanent database errors remain visible. |
| **Retries exhausted** | Persist sanitized error, stage, profile/job IDs, attempt count and time in the work record; offer manual replay. pg-boss currently deletes retained jobs after 30 days, so it cannot be the only failure record. |

**Rate-limit prerequisite resolved:** a version-checked npm postinstall patch exposes transport hooks, including protected session bootstrap and final 429 responses. SDK retries are disabled; the application persists the job's deadline and schedules a replacement atomically. Per the revised throughput requirement, global cooldowns, increasing fallback waits, pre-request database checks, and the single-process lock are removed. Each queue has a separate SDK client; profile HTTP concurrency matches `PROFILE_QUEUE_LOCAL_CONCURRENCY`, Discovery uses one slot. `SUBSTACK_MIN_DELAY_MS` defaults to zero for profiles; Discovery enforces the greater of this value and 1000ms. Limits apply per process. None of these settings is a verified safe Substack limit.

## Scope and verification

No UI, graph-edge storage, pagination engine, or periodic rescans. Include a Discovery pause switch and queued-count visibility because recursive discovery can grow rapidly. Backfill existing saved profiles only when explicitly requested through the deduplicated CLI command; do not block startup on backfill.

Unit and PostgreSQL integration tests cover per-list requests and pacing, cross-list deduplication, A→B→A cycles, ID-only records, missing lists, rollback and duplicate delivery at both handoffs, per-list 429 isolation, legacy job splitting, job-scoped long/final 429 deadlines across client recreation, concurrent profile requests, safe legacy-wait release, multiple worker processes, and visible/replayable exhausted jobs. Network responses are fixtures rather than an unbounded live crawl.
