# Discovery — minimum plan

Proposal only; no implementation changes. Assumption: recursively discover each profile once, with explicit manual replay rather than scheduled rescanning.

## API verified

The installed `@alialf/substack-api@0.2.2` supports:

`profiles.getSubscriberLists(profileId, ['subscribers', 'followers', 'following'])`

This fetches all three grouped lists in **one upstream request** using the saved numeric ID. Lists are unpaginated; following is capped at 200. We can discover only what Substack exposes, not promise complete coverage. The older installed skill's warning that following is unsupported is outdated. [SDK documentation](https://github.com/alialfredji/substack-api#client-api)

## Flow

1. **Profile saved → Discovery queued.** Add a `discovery` pg-boss queue in the existing application. Save the profile and enqueue `{ profileId }` in one PostgreSQL transaction. Use a durable Discovery record keyed by profile ID so profile retries/refreshes do not restart completed discovery.
2. **Discovery fetches the three lists.** Validate the response, flatten groups, deduplicate by numeric ID, and exclude the source profile. Missing requested lists must be visible as incomplete, not silently interpreted as empty.
3. **Found profiles → Profile queue.** Skip already-saved profiles. Reserve unseen IDs in a small persistent work registry and enqueue them transactionally. This prevents duplicates across lists, concurrent jobs, and queue-retention cleanup. Resolve ID-only records in the profile worker; retain failures instead of silently dropping people without handles.
4. **Commit before completion.** Enqueue children and mark Discovery complete in one transaction. A crash before commit retries safely; a crash after commit sees completion and does nothing. pg-boss supports transaction-bound sends through its `db` option. [Transaction documentation](https://pgboss.io/api/adapters)

Keep existing subscription-author discovery, routing its candidates through the same deduplication helper. Keep failed reservations visible and explicitly replayable; never treat “already reserved” as proof of successful processing.

## Errors and rate limits

| Situation | Minimum behavior |
| --- | --- |
| **429** | Persist a shared `blocked_until`; stop new upstream calls from both queues. Honor the full `Retry-After`, or use increasing cooldowns with jitter when absent. Delay unfinished jobs without losing them. |
| **5xx, 408, 425, timeouts/network failures** | Bounded exponential retries with jitter; reuse the current queue retry budget initially. Avoid multiplying large SDK and queue retry budgets. |
| **404** | Record terminal “not found”; keep the saved profile. Deleted profiles and upstream changes remain possible. |
| **401/403** | Record blocked access; stop automatic retries and surface for inspection. |
| **Malformed JSON/schema or incomplete lists** | Record the specific failure; never mark an empty successful discovery. |
| **Database/enqueue failure or crash** | Roll back the handoff; retry transient failures. Permanent database errors remain visible. |
| **Retries exhausted** | Persist sanitized error, stage, profile/job IDs, attempt count and time in the work record; offer manual replay. pg-boss currently deletes retained jobs after 30 days, so it cannot be the only failure record. |

**Rate-limit prerequisite:** installed SDK code truncates `Retry-After` to `retryMaxDelayMs` (currently 60 seconds) and omits the header/cooldown on the final failed request. Fix/expose this in the SDK before relying on it. Persist cooldowns before retrying, including the final 429. Start with one application instance, one shared SDK client, one upstream request at a time, and a conservative configurable interval (e.g. one second; not a verified safe Substack limit).

## Scope and verification

No UI, graph-edge storage, pagination engine, or periodic rescans. Include a Discovery pause switch and queued-count visibility because recursive discovery can grow rapidly. Backfill existing saved profiles once through the same deduplicated path.

Verify combined-list deduplication, A→B→A cycles, ID-only records, missing lists, rollback/crash at both handoffs, long/final 429 cooldowns across restart, and visible/replayable exhausted jobs.
