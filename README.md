# Substack profile worker

A background worker that collects public Substack profiles and saves them to PostgreSQL. Give it a username, and it fetches the profile, stores its details and full response, and queues authors found in that profile's subscriptions.

Built with TypeScript, [Substack API](https://github.com/alialfredji/substack-api), and [pg-boss](https://github.com/timgit/pg-boss) for the job queue. No Substack login or API server is required.

## Get started

You need **Docker with Compose**. Run these commands from the project directory:

```sh
docker compose up --build -d
docker compose exec app npm run enqueue -- alialfredji
docker compose logs -f app
```

Look for `profile.saved` in the logs. You can also enqueue an `@handle` or a full `https://substack.com/@handle` URL. Nothing is fetched until you enqueue a profile.

**Discovery continues automatically:** each fetched profile can queue more subscription authors. One starting profile can lead to many requests. Already-stored authors and duplicate discovery jobs are skipped; manually enqueueing a profile again refreshes it.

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

In another terminal, build the enqueue CLI and send a job:

```sh
npm run build
npm run enqueue -- alialfredji
```

## Where to contribute

| File | What to change here |
| --- | --- |
| `src/features/profile/worker.ts` | Fetching, validation, saving, author discovery, and error handling |
| `src/features/profile/queue.ts` | Job inputs, enqueueing, and retry settings |
| `src/features/profile/db.ts` | Stored profile fields and table definition |
| `src/features/profile/enqueue.ts` | The enqueue command |
| `src/database.ts` | Shared database and queue connections |
| `src/main.ts` | Application startup |
| `tests/` | Worker and database tests |

Keep changes focused, add or update tests for behavior changes, and run:

```sh
npm run check
npm test
npm run build
```

Database integration tests are optional and use an isolated schema. With Postgres running:

```sh
PROFILE_TEST_DATABASE_URL=postgres://profile:profile@localhost:55432/profiles npm test
```

Open a pull request explaining what changed, why, and how you tested it. Table definitions only create missing tables; changing an existing database schema requires a SQL migration.

## Inspect data and shut down

The local database is at `localhost:55432`, named `profiles`, with username/password `profile` / `profile`. These credentials are for development only.

```sh
docker compose exec postgres psql -U profile -d profiles
```

Inside `psql`:

```sql
SELECT username, full_name, updated_at FROM profiles LIMIT 10;
SELECT id, state, output FROM pgboss.job ORDER BY created_on DESC LIMIT 10;
```

The `profiles.payload` column holds the full fetched response. Failed jobs include error details in `output`; after fixing the cause, enqueue the username again. Exit `psql` with `\q`.

Stop all services with `docker compose down`. Database files stay in `./data` for the next run.
