# Substack profile worker

A background worker that collects public Substack profiles and saves them to PostgreSQL. Give it a username, and it stores the profile, queues subscription authors, and runs Discovery over its subscribers, followers, and following lists.

Built with TypeScript, [Substack API](https://github.com/alialfredji/substack-api), and [pg-boss](https://github.com/timgit/pg-boss) for the job queue. No Substack login is required. An optional Fastify API and React frontend let you browse the collected profiles.

## Get started

You need **Docker with Compose**. Run these commands from the project directory:

```sh
docker compose up --build -d
docker compose exec app npm run enqueue -- alialfredji
docker compose logs -f app
```

Look for `profile.saved` and `discovery.completed` in the logs. You can also enqueue an `@handle` or a full `https://substack.com/@handle` URL. An empty database needs a seed. To add missing Discovery work for existing saved profiles, explicitly run `npm run discovery -- backfill` (inside the Docker app when applicable); startup does not backfill.

**Discovery continues automatically:** each fetched profile can queue more people. One seed can lead to many requests. Saved profiles and previously reserved IDs are skipped, including older queue deliveries. Ordinary manual enqueueing also skips saved profiles; use `npm run enqueue -- alialfredji --refresh` for an intentional refresh without repeating completed Discovery. Subscribers, followers, and following each have their own job and request in the same Discovery queue. One Discovery worker per process handles them sequentially, with at least one second between request starts. Following is capped at 200 by Substack; no pagination is available. Initial transport setup may add a bootstrap request.

Inspect, pause, or resume Discovery (after building locally, omit `docker compose exec app`):

```sh
docker compose exec app npm run discovery -- status
docker compose exec app npm run discovery -- pause
docker compose exec app npm run discovery -- resume
```

Pause stops new relationship-list fetches; in-flight work and profile/subscription-author processing may continue. Stop the app to stop all crawling. See [Discovery operations](docs/DISCOVERY.md) for replay, durable failures, job-scoped rate-limit retries, and implementation details.

To stop the worker:

```sh
docker compose stop app
```

## Work on the project

Install **Node.js 24+ and npm**, then run the worker locally with automatic restart:

```sh
docker compose stop app
docker compose up -d postgres
npm ci
npm run dev
```

Stopping the Docker worker prevents it from taking jobs while you develop locally. No `.env` setup is required; see [.env.example](.env.example) if you need to override the database URL.

If `npm run dev` starts but no profiles appear, check status with `npm run discovery -- status` after building and inspect failure logs. `job.rate_limited` means only that job waits until the logged UTC `until`: the full upstream `Retry-After`, or 30–31 seconds if absent. Other work continues; there is no global cooldown. Each relationship list retries independently. Startup automatically releases old global waits while preserving new job-scoped deadlines. Stop older worker versions before restarting. `SUBSTACK_MIN_DELAY_MS` defaults to zero for profiles; Discovery uses the greater of this value and 1000ms. `PROFILE_QUEUE_LOCAL_CONCURRENCY` controls profile workers and HTTP concurrency (default 1); Discovery has a separate client with one slot. Stop/restart `npm run dev` after changing `.env`. No manual migration is required. Old pending combined Discovery jobs split into three list jobs when delivered, without fetching; completed old Discovery stays completed.

In another terminal, build the enqueue CLI and send a job:

```sh
npm run build
npm run enqueue -- alialfredji
```

## Repair an older profile backlog

After building, `npm run repair:profiles -- check` audits the queue without changing data or starting a worker. `verify` exits nonzero if repair is still needed. For existing databases, see [the repair runbook](docs/DISCOVERY.md#repair-an-existing-profile-backlog): stop **all** workers and enqueue/replay producers, take and restore-test a full backup, apply migration 003, then run `npm run repair:profiles -- apply --workers-stopped --backup-verified`. The flags attest that those operational steps are done; they do not stop processes or create a backup.

Repair cancels redundant deliveries, preserves one job per unfinished profile and its retry waits/budget, and retains failures and superseded history. It recovers missing historical child handoffs from stored payloads without fetching profiles. It does not restart workers. Never purge the queue or delete completed crawl-work records to perform this cleanup.

## Browse profiles

With PostgreSQL running and some profiles collected:

```sh
npm ci
npm run migrate:search
npm run migrate:dashboard
npm run dev:web
```

Open [localhost:5173](http://localhost:5173). This starts Fastify on `127.0.0.1:3001`
and the Vite frontend on `127.0.0.1:5173`; it does **not** start the worker. The browser
only talks to the read-only `/api/profiles` and `/api/queue-health` routes, never directly to PostgreSQL. Both processes bind to
loopback because this local tool has no authentication.

Vite also accepts `tunnel-5173.alfredji.com` for temporary Cloudflare Tunnel access.
Starting the tunnel exposes the profile browser and read-only queue API; it does
not add authentication. Keep the Mac awake and connected while using the tunnel.

The homepage defaults to 10 profile cards per page, with a dropdown for 10, 20, 30,
40, or 50. The results toolbar shows the visible range on the left, with the page-size
dropdown and pagination aligned on the right. Pagination also appears at the bottom
right after the cards. Search by name, username, bio, or publication name/description;
results update after a 250 ms typing pause and default to best match. Single-word
name/handle searches of at least three characters also match substrings and typos.
Each card has name, handle, bio, photo, stored subscriber and follower counts.
Counts sit below the identity; subscriber visibility labels are omitted without
changing stored values. Names and handles truncate to one line. Bio and publication
descriptions show up to three lines, with independent **Read more / Read less**
controls for longer text. Each publication has its own full-width panel. Profile
and publication headers have matching top-right copy/open icons; names also open
their respective destination. Copy success is confirmed, with a selectable inline
URL fallback if clipboard access is blocked. There are no information popups.
**Message** opens the person's Substack conversation; **Subscribe** opens a
publication's signup page, with a chooser when several publications are available.
Subscribe is hidden when no usable publication is stored. These links open new tabs;
you complete any message or subscription on Substack. No Follow button is included.
The rest of each card is selectable text, not a navigation link. Sort highest/lowest
first, or apply an inclusive minimum/maximum subscriber range; leave either bound
blank for no limit. Changing filters, order, or page size resets to page 1; changing
or clearing filters preserves page size. Unknown counts sort
last in both directions and are excluded when a numeric bound is applied. Counts
are stored snapshots and may be approximate. Photos lazy-load with asynchronous
decoding and an initials placeholder, then fade in without shifting the card layout.
Failed photos keep the initials fallback; reduced-motion preferences disable animation.

For a built version served entirely by Fastify:

```sh
npm run build:web
npm run start:web
```

Open [localhost:3001](http://localhost:3001). `DATABASE_URL` is shared with the worker;
the API uses its own read-only connection pool. `API_PORT` optionally changes the
Fastify port; the development Vite proxy expects port 3001. Run `npm run migrate:search`
once before searching an existing database. This additive migration uses `DATABASE_URL`
with write/extension privileges, installs `pg_trgm`, backfills the stored search vector,
and creates its indexes. It briefly locks the profiles table; on a large database,
schedule a maintenance window. A lock timeout rolls back safely; rerun the command.
The API remains read-only and never runs migrations. The existing Docker image
continues to run the worker only.

The project still has one npm package and lockfile, with separate `api/` and
`frontend/` folders so a future workspace split is straightforward. The Dockerfile
also exposes independent production targets for the crawler, API, and frontend; see
[Deployment](docs/DEPLOYMENT.md) for repeatable mac13 deploys and private remote
database access. See [the profile browser reference](docs/PROFILE_BROWSER.md) for
the API contract.

## Watch queue health

Select **Queue health** in the browser, or open [the live monitor](http://localhost:5173/#queue-health)
with `npm run dev:web`. The built version is at [localhost:3001/#queue-health](http://localhost:3001/#queue-health).
It refreshes every five seconds and shows actual profile growth, latest saves,
both queues' ready/deferred/active counts, job-scoped rate-limit waits, depth history,
and safe failure summaries. It cannot retry, delete, pause, or claim jobs.

Restart existing workers to enable the new 10-second queue collection and seven-day
history/warning retention. The page shows sample age and labels stale counts honestly;
refreshing the page does not refresh the pg-boss collector. Short jobs can finish
between samples, so recent saves/completions also establish progress.
Run `npm run migrate:dashboard` once with the writer `DATABASE_URL` before using this
view on a large database. It creates concurrent, additive indexes for progress,
queue activity, recent failures, and profile ordering without stopping the crawler.
Set `API_DATABASE_URL` to use a separate SELECT-only login; otherwise the existing
local database URL is reused with read-only transactions. See [Queue Health](docs/QUEUE_HEALTH.md)
for metric meanings, freshness rules, permissions, and [implementation decisions](docs/QUEUE_HEALTH_DECISIONS.md).

## Where to contribute

| File | What to change here |
| --- | --- |
| `src/features/profile/worker.ts` | Fetching, validation, saving, author discovery, and error handling |
| `src/features/profile/queue.ts` | Job inputs, enqueueing, and retry settings |
| `src/features/profile/db.ts` | Stored profile fields and table definition |
| `src/features/profile/enqueue.ts` | The enqueue command |
| `src/features/discovery/` | Relationship-list discovery, queue, backfill, pause/replay CLI |
| `src/work.ts` | Durable work reservations, transactional queue handoffs, replay and reconciliation |
| `src/substack.ts` | Per-queue SDK clients and job-scoped rate-limit handling |
| `migrations/001-discovery.sql` | Additive Discovery work/control tables |
| `scripts/patch-substack.mjs` | Version-checked SDK transport hooks, applied by npm postinstall |
| `src/database.ts` | Shared database and queue connections |
| `src/main.ts` | Application startup |
| `api/` | Read-only Fastify API, profile/queue-health queries, and browser contracts |
| `frontend/` | React profile directory, live Queue Health view, and Vite configuration |
| `tests/` | Worker and database tests |

Keep changes focused, add or update tests for behavior changes, and run:

```sh
npm run check
npm test
npm run build
```

Database integration tests are optional and use an isolated schema. With Postgres running:

```sh
PROFILE_TEST_DATABASE_URL=postgres://substack:substack@localhost:5432/substack npm test
```

Open a pull request explaining what changed, why, and how you tested it. Table definitions only create missing tables; changing an existing database schema requires a SQL migration.

## Inspect data and shut down

The local database is at `localhost:5432`, named `substack`, with username/password `substack` / `substack`. These credentials are for development only.

```sh
docker compose exec postgres psql -U substack -d substack
```

Inside `psql`:

```sql
SELECT username, full_name, updated_at FROM profiles LIMIT 10;
SELECT id, state, output FROM pgboss.job ORDER BY created_on DESC LIMIT 10;
SELECT queue, key, state, attempts, last_error FROM crawl_work WHERE state = 'failed';
```

The `profiles.payload` column holds the full fetched response. `crawl_work` preserves completion/deduplication and the latest failure beyond pg-boss's 30-day job retention. After fixing a failure, use `npm run discovery -- replay <profile|discovery> <key>` with the key from `crawl_work`. Exit `psql` with `\q`.

Stop all services with `docker compose down`. Database files stay in `./data` for the next run.
