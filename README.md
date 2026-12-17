# Substack profile worker

A background worker that collects public Substack profiles and saves them to PostgreSQL.

- Give it a Substack username. It saves the profile and queues the people around it.
- Discovery then walks each profile's subscribers, followers and following lists.
- No Substack login is needed.
- An optional web page lets you search and browse the profiles you collected.

Built with TypeScript, [Substack API](https://github.com/alialfredji/substack-api) and [pg-boss](https://github.com/timgit/pg-boss) for the job queue.

## Quick start

You need Docker with Compose. From the project folder:

```sh
docker compose up --build -d
docker compose exec app npm run enqueue -- alialfredji
docker compose logs -f app
```

Look for `profile.saved` and `discovery.completed` in the logs.
You can also enqueue an `@handle` or a full `https://substack.com/@handle` URL.

One seed can lead to many requests, because each profile can queue more people.
Saved profiles are skipped.

Stop the worker with `docker compose stop app`.
Stop everything with `docker compose down`. Data stays in `./data`.

## Usage

Control Discovery:

```sh
docker compose exec app npm run discovery -- status
docker compose exec app npm run discovery -- pause
docker compose exec app npm run discovery -- resume
```

Refresh a profile you already saved:

```sh
docker compose exec app npm run enqueue -- alialfredji --refresh
```

Browse the profiles in your browser (needs Node.js 24+ and PostgreSQL running):

```sh
npm ci
npm run migrate:search
npm run migrate:dashboard
npm run dev:web
```

Open [localhost:5173](http://localhost:5173).
It has a searchable profile list and a read-only **Queue health** view.
It has no login, so it only listens on your own machine.

## Develop

Run the worker locally with auto restart (needs Node.js 24+ and npm):

```sh
docker compose stop app
docker compose up -d postgres
npm ci
npm run dev
```

Before opening a pull request:

```sh
npm run check
npm test
npm run build
```

Database tests are optional. With Postgres running:

```sh
PROFILE_TEST_DATABASE_URL=postgres://substack:substack@localhost:5432/substack npm test
```

## How it works

- The worker fetches a profile, saves it to PostgreSQL and queues its subscription authors.
- Separate Discovery jobs fetch subscribers, followers and following, at least one second apart.
- Rate limits pause only the job that hit them. Other work keeps going.
- A `crawl_work` table remembers what is done, so nothing is fetched twice.

## Docs

- [Full guide](docs/GUIDE.md): all setup, troubleshooting, repair and data inspection notes.
- [Discovery](docs/DISCOVERY.md): replay, failures, rate limits, backlog repair.
- [Profile browser](docs/PROFILE_BROWSER.md): API contract and UI behaviour.
- [Queue health](docs/QUEUE_HEALTH.md): what the monitor shows.
- [Deployment](docs/DEPLOYMENT.md): running it on a server.
