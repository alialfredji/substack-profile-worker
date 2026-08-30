# Substack profile worker

TypeScript worker using PostgreSQL 16, pg-boss, and `@alialf/substack-api@0.2.2`.
Each queued username is fetched anonymously, validated, and inserted/updated in
`profiles`. The SDK's `profiles.getByHandle()` backs the API's
`GET /profiles/{handle}` route; no separate API server is needed.

## Start

```sh
rtk docker compose up --build -d
rtk proxy docker compose logs -f app
```

Run commands from this project directory. Requires Docker Compose; use Node 24+
for local development. `rtk` is the local command wrapper; omit it on machines
where it isn't installed.

Startup creates the `profiles` table, initializes pg-boss, creates/updates the
`profile` queue, and starts one worker. Nothing is enqueued automatically.

In another terminal, enqueue a profile:

```sh
rtk docker compose exec app npm run enqueue -- alialfredji
```

The command prints a job UUID. It also accepts `@alialfredji` or
`https://substack.com/@alialfredji`. New jobs contain `{ "username": "alialfredji" }`;
the worker also accepts pending legacy `{ "profileUrl": "..." }` items.
Previously completed placeholder jobs do not replay; enqueue them again.

On success, logs contain `profile.saved`, the job ID, username, and profile ID.
The job becomes `completed` only after the database write succeeds.

## Inspect the saved profile and jobs

Display the profile's mapped fields:

```sh
rtk docker compose exec postgres psql -U profile -d profiles -x -c "SELECT profile_id, username, full_name, subscriber_count, description, created_at, updated_at FROM profiles WHERE username = 'alialfredji';"
```

Display the full fetched response, including subscriptions and additional fields:

```sh
rtk docker compose exec postgres psql -U profile -d profiles -c "SELECT jsonb_pretty(payload) FROM profiles WHERE username = 'alialfredji';"
```

Inspect the latest jobs (replace the WHERE condition with `id = 'JOB_UUID'` to
inspect one job):

```sh
rtk docker compose exec postgres psql -U profile -d profiles -x -c "SELECT id, state, data, retry_count, retry_limit, created_on, completed_on, output FROM pgboss.job WHERE name = 'profile' ORDER BY created_on DESC LIMIT 10;"
```

Show only failures and jobs awaiting retry:

```sh
rtk docker compose exec postgres psql -U profile -d profiles -x -c "SELECT id, state, retry_count, start_after, jsonb_pretty(output) AS error FROM pgboss.job WHERE name = 'profile' AND state IN ('failed', 'retry') ORDER BY created_on DESC LIMIT 10;"
```

After fixing a problem, run the enqueue command with that username again. This
creates a new job ID and preserves the old failure until retention cleanup.
Re-enqueuing an existing profile updates the same row by `profile_id` and preserves
`created_at`; `updated_at` changes. Username conflicts with a different profile ID
fail visibly instead of overwriting another profile.

## Errors, retries, and retention

No extra error table is needed for current job status. pg-boss stores structured
failures in `pgboss.job.output`; the worker also emits JSON console events.
Error output includes `jobId`, `username`, `attempt`, `stage`, `code`, `message`,
`httpStatus`, `retryable`, `willRetry`, `action`, and `failedAt`. Schema failures
also include `issues`. `retryable` means another attempt could help; `willRetry`
means pg-boss has an automatic retry remaining. Consult `state` for current status.
Transient fetch failures are returned as failed jobs so pg-boss can retry the whole
profile job, including the fetch. Permanent failures are returned as terminal
deadletters.

| Failure | Behavior |
| --- | --- |
| Invalid input, HTTP 404, 401/403, invalid JSON/schema | Terminal failure; inspect `action` before re-enqueuing |
| HTTP 408/425/429/5xx, network errors, request timeout | SDK retries up to 3 times (4 requests total), then pg-boss retries the job up to 2 more times with queue backoff; terminal after the queue retry limit |
| Temporary database connection failures, deadlocks, serialization failures, query timeout | pg-boss retries up to 2 times, using backoff starting at 30 seconds, capped at 300 seconds |
| Database constraint/schema/permission error | Terminal failure with database error code and suggested action |
| Interrupted worker/job | Eligible for pg-boss retry; shutdown/crash recovery may use pg-boss's own error output |

SDK requests have a 15-second timeout, minimum 250 ms pacing, and retry waits
capped at 60 seconds (including `Retry-After`, per SDK behavior). Jobs expire after
300 seconds. Database connects time out after 10 seconds and queries after 15.
Database retries fetch the profile again; the upsert makes repeated saves safe.

Completed and failed **new jobs** are retained for 30 days after completion.
Pending jobs retain pg-boss's default 14-day retention. Existing jobs keep their
original per-job settings; startup updates defaults for newly enqueued jobs.
`output` contains the latest outcome, not an append-only history: a successful
retry replaces an earlier error. Add a separate attempt-history table if durable
history across retries/cleanup becomes a requirement.

Raw SDK error bodies, cookies, raw SQL errors, and response payloads are excluded
from job error output. Public profile data is intentionally retained in
`profiles.payload`. Database/queue infrastructure errors outside job processing
remain console logs; PostgreSQL cannot record failures while it is unreachable.

## Where to edit

| File under `src/features/profile/` | Purpose |
| --- | --- |
| `db.ts` | Profile type and SQL table definition |
| `queue.ts` | Queue name, job payload, queue setup, and enqueue function |
| `worker.ts` | Fetches, validates, maps, upserts, and classifies job outcomes |
| `index.ts` | Starts the whole profile feature |
| `enqueue.ts` | Small CLI for sending a job |

`src/main.ts` starts the application. `src/database.ts` owns the shared database
and queue connections. There is no API server, ORM, or migration framework.
`CREATE TABLE IF NOT EXISTS` only creates a missing table; later schema edits
need SQL migrations (or recreation of a disposable development database).

## Edit locally with automatic restart

Requires Node >=24 and npm. Stop the Docker worker to avoid competing consumers:

```sh
rtk docker compose stop app
rtk docker compose up -d postgres
rtk npm ci
rtk npm run dev
```

The local database URL is built in; `.env.example` shows the optional override.
Use `rtk npm run build` before running `rtk npm start` or
`rtk npm run enqueue -- alialfredji` locally.

## Verification

```sh
rtk npm run check
rtk npm test
rtk npm run build
```

Offline tests inject HTTP responses and verify input validation, mapping, retry
ceilings, anonymous requests, cancellation, and error sanitization. The database
test is skipped unless explicitly enabled; it creates/drops its own isolated
schema and tests upserts, stored error output, retry recovery, and retention:

```sh
PROFILE_TEST_DATABASE_URL=postgres://profile:profile@localhost:55432/profiles rtk npm test
```

Verified locally on 2026-08-30: type-check, build, Docker build, and all 12 tests
passed with the database test enabled. Live queue job
`88f7251b-39e8-4e0a-b5a3-6fea569a6f24` fetched `alialfredji` (profile ID `86433889`).
Repeating it with a profile URL updated the same row. Missing-profile job
`3c68cedc-0df1-41d0-8178-c726ede79c87` failed once with `HTTP_404` and an actionable
JSON error. These jobs are available to inspect in the local database until
retention cleanup; the Docker worker was left running.

## Dependency warning

At installation, `npm audit` reported three findings (one high, two moderate)
through the SDK's `@fastify/swagger-ui` / `@fastify/static` dependencies, with no
automatic fix available. This worker imports only the client and does not run
the gateway or Swagger UI, but those packages remain installed transitively.
Review upstream releases before exposing any SDK gateway/server functionality.

## Database and stopping

Postgres is available at `localhost:55432`, database `profiles`, user/password
`profile`/`profile`. These credentials are for local development only. Both the
`profiles` table and pg-boss's separate `pgboss` schema use the same database.

```sh
rtk docker compose exec postgres psql -U profile -d profiles
rtk docker compose down
```

`down` retains data in a Docker volume. The `postgres:16` image is pulled on startup
to receive the latest available 16.x patch. npm dependencies are locked in
`package-lock.json`; new releases are not installed automatically.

References: [Substack API](https://github.com/alialfredji/substack-api),
[pg-boss](https://github.com/timgit/pg-boss),
[official Postgres image](https://hub.docker.com/_/postgres).
