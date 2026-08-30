# Queue health: findings and recommendation

> Historical planning snapshot. See [implemented behavior](QUEUE_HEALTH.md) and
> [decision log](QUEUE_HEALTH_DECISIONS.md): rate limits are now job-scoped,
> Discovery has per-list deliveries, and multiple worker processes are supported.

Research date: 2026-08-30. This is a proposal, not implemented behavior. No live database was queried and no dashboard was installed against the queue.

**Recommendation: build one small, read-only Queue Health page using the Fastify/React work already in this repository. Keep the official pg-boss dashboard as an optional diagnostic companion.** The main reason to write a small amount of custom code is the requested continuously updating display and this project's distinction between queue activity and useful crawl progress.

The implementation plan is in [plans/queue-health/plan.mdx](plans/queue-health/plan.mdx).

## What pg-boss provides

There is an official **`@pg-boss/dashboard`**, maintained in the pg-boss repository. It covers queue inspection, job payload/output inspection, job actions, warnings, and queue-depth history. It is a separate web application; it does not need to become a Git submodule or be rewritten inside our application. It supports Basic authentication and multiple database/schema connections. The documented minimum is pg-boss 12.21; history and ready-count sparklines need 12.24. [Official dashboard documentation](https://pgboss.io/dashboard), [dashboard package README](https://github.com/timgit/pg-boss/blob/dashboard-1.6.6/packages/dashboard/README.md).

Registry metadata verified on the research date:

| Package | Latest release | Published | This project |
| --- | --- | --- | --- |
| pg-boss | 12.28.1 | 2026-08-28 | Lockfile already resolves 12.28.1 |
| @pg-boss/dashboard | 1.6.6 | 2026-08-28 | Not installed; declares pg-boss `^12.28.0` |

Both upstream packages require Node >=22.12. This project declares Node >=24 and Compose uses PostgreSQL 16. **No pg-boss upgrade appears necessary**, but the actual database schema version still needs checking before integration. [pg-boss registry](https://registry.npmjs.org/pg-boss), [dashboard registry](https://registry.npmjs.org/@pg-boss%2Fdashboard).

### The live-refresh limitation

I examined the 60 application TS/TSX files in the dashboard 1.6.6 tag and found no `setInterval`, `useRevalidator`, `refreshInterval`, `autoRefresh`, or `pollingInterval`. The queue screen uses route-loader data. This is source evidence that we should **not promise an unattended, automatically updating dashboard** from that release. It has not been tested in a browser here; a disposable smoke test should confirm actual behavior before treating the limitation as definitive. [Pinned dashboard source](https://github.com/timgit/pg-boss/tree/dashboard-1.6.6/packages/dashboard/app), [queue route](https://github.com/timgit/pg-boss/blob/dashboard-1.6.6/packages/dashboard/app/routes/queues._index.tsx).

There are also two different clocks: the browser fetching data and pg-boss collecting it. Refreshing a page every five seconds does not make cached queue counts five seconds old.

The dashboard troubleshooting page mentions `monitorStateIntervalSeconds`, default 30 seconds. **That conflicts with pinned pg-boss 12.28.1:** its constructor/source uses `monitorIntervalSeconds`, default 60, and `superviseIntervalSeconds`, also default 60. Monitoring runs through supervision, so changing only the first setting does not ensure a fast collection cadence. Use versioned source for implementation. [Pinned constructor documentation](https://github.com/timgit/pg-boss/blob/12.28.1/docs/api/constructor.md), [configuration defaults](https://github.com/timgit/pg-boss/blob/12.28.1/src/attorney.ts), [monitor scheduler](https://github.com/timgit/pg-boss/blob/12.28.1/src/boss.ts).

### Useful built-in monitoring primitives

- Cached queue counts distinguish **ready**, **deferred**, **queued**, **active**, **failed**, and **total**. Ready is runnable backlog; queued includes future work. Cached snapshots have a collection timestamp.
- `persistQueueStats: true` stores queue-depth history. `queueStatRetentionDays` is the exact option name; its default is seven days. These snapshots are gauges, not a history of every job transition or a success-throughput counter.
- `persistWarnings: true` records warnings such as slow queries, backlog, and clock skew. Set an explicit `warningRetentionDays` limit.
- `getQueueStats()` can return cached information. A forced refresh can write cached counts and is rate-limited; it is not a read-only live-count API.
- The `wip` event describes workers in the emitting process. It is useful for later instrumentation, not proof that all workers or upstream requests are healthy.

[Queue APIs](https://github.com/timgit/pg-boss/blob/12.28.1/docs/api/queues.md), [constructor](https://github.com/timgit/pg-boss/blob/12.28.1/docs/api/constructor.md), [events](https://github.com/timgit/pg-boss/blob/12.28.1/docs/api/events.md), [cached-stat SQL](https://github.com/timgit/pg-boss/blob/12.28.1/src/plans.ts).

## What matters specifically in this project

The working tree has ongoing, uncommitted changes. These findings describe the inspected files, not a guaranteed deployed build. Re-read them before implementation.

| Local evidence | Consequence for monitoring |
| --- | --- |
| `src/database.ts` constructs pg-boss without monitoring overrides | Current source uses library collection defaults; persistent warnings/history are not explicitly enabled. |
| `src/features/profile/queue.ts` and `src/features/discovery/queue.ts` define `profile` and `discovery` | Show both queues separately. They form a recursive discovery workflow. |
| `src/work.ts` stores durable work and completes old jobs when deferring replacement jobs | pg-boss completed jobs are not equivalent to completed crawl work or profiles saved. |
| `completeWork()` sets `crawl_work.state`, `output`, and `updated_at` | Durable work can explain outcomes beyond pg-boss's job retention. It is mutable current state, not an append-only event log. |
| `reconcileWork()` also touches pending `updated_at` | A changing work timestamp alone is not proof of processing progress. |
| `src/substack.ts` shares `crawl_control.blocked_until` across queues | A cooldown can explain inactivity. Display its expiry rather than declaring the worker broken. |
| `rate_limit_count` is capped at eight and drives backoff | Do not label it “total 429s” or compute a 429 rate from it. |
| `commitDiscovery()` records `discovered: candidates.length` before enqueue deduplication is reflected in that count | This is candidate count, not new unique profiles or successfully enqueued jobs. |
| `profiles.created_at` survives upserts; `updated_at` records saves | New stored profiles and latest save are better business-progress signals. |
| Profile batches loop sequentially, and the shared SDK has `concurrency: 1` | Active jobs do not equal simultaneous HTTP requests. Increasing batch size is not a direct throughput fix. |
| `src/main.ts` uses an advisory lock to allow one worker process per schema | Do not present a fleet dashboard or assume replicas can scale this application today. |
| `api/app.ts` and `api/main.ts` already separate HTTP serving from the worker; `frontend/` is being built | Extend this boundary after reconciling the ongoing work. A second Fastify service or Git submodule adds little value. |

Queue retry policy currently allows two retries, with backoff, a five-minute job expiration, and 30-day terminal-job retention. Retained failures are useful inspection data, but old failures must not keep the health indicator red forever. Discovery can add jobs faster than they finish: a growing queue can coexist with healthy processing, and a reliable “percent complete” or end time is not available for an open-ended crawl.

## Options considered

| Option | Best use | Limitation for this request | Recommendation |
| --- | --- | --- | --- |
| Official pg-boss dashboard | Inspect queues, jobs, warnings, and depth history | Automatic refresh not established in 1.6.6; does not understand crawl outcomes/cooldowns; includes mutation controls | Optional companion, pinned version, private access |
| Small custom page using existing Fastify/React | Continuously show this crawler's progress and explain inactivity | We own a few queries, freshness rules, and a small page | **Preferred main screen** |
| Community `pg-boss-admin-dashboard` | Broader admin/debugging interface | README advertises pg-boss v10+; that alone does not establish compatibility with this v12 schema or our work tracking | Do not add another admin product without a demonstrated gap |
| Grafana plus metrics collection/exporter | Long-term history, alerts, several services | More services/configuration than this two-queue request needs; generic Postgres metrics do not define crawler success | Defer until operational needs justify it |

The community project's capabilities and compatibility statement come from its [own README](https://github.com/lpetrov/pg-boss-admin-dashboard). Grafana's Postgres quickstart includes an exporter, dashboards, and alerting/recording rules; it is useful infrastructure monitoring, but queue-specific semantics still need instrumentation. [Grafana Postgres quickstart](https://grafana.com/grafana/dashboards/14114-postgres-overview/). The ranking above is an engineering recommendation, not a performance benchmark.

## Safety and scope

The custom monitor should use SELECT-only credentials and never start pg-boss, migrate its schema, fetch jobs, or call replay/retry endpoints. The existing API's `default_transaction_read_only` setting is helpful defense in depth, but the database role should enforce permissions too.

The official dashboard has job and queue mutation features. I found no documented read-only UI switch in the inspected configuration. A SELECT-only role should be tested with its read views; mutation controls may remain visible and fail. Do not grant write access just to make those buttons work. Our `replayWork()` coordinates `crawl_work` with job identity; generic dashboard retries can bypass that coordination. [Dashboard SQL/actions](https://github.com/timgit/pg-boss/blob/dashboard-1.6.6/packages/dashboard/app/lib/queries.server.ts), [configuration](https://github.com/timgit/pg-boss/blob/dashboard-1.6.6/packages/dashboard/app/lib/config.server.ts).

No production queue-health claim, query-cost benchmark, database migration, code change, or dependency install is included in this research. The local plan viewer is only for reviewing the proposal.
