# Deployment

The production image has independent `crawler`, `api`, and `frontend` targets.
mac13 runs them as separate services from [`deploy/mac13/compose.yml`](../deploy/mac13/compose.yml),
so updating one component does not restart the others. The API and frontend are
separate in production; Caddy sends `/api/*` to the API and all other requests to
the static frontend. The crawler joins a project-scoped egress network for Substack
requests and the internal database network; it does not join Caddy's edge network.
No application or database port is published on the host.

## Build and deploy a component

Connect from the authorized Mac with `ssh -A mac13` so the private repository uses
the forwarded GitHub key. Update the checkout with `git pull --ff-only`, record the
revision, then build and replace only the required service:

```sh
cd /Users/admin/dev/personal-server/apps/substack-discovery
export VCS_REF="$(git rev-parse HEAD)"
/Users/admin/.orbstack/bin/docker-compose -f deploy/mac13/compose.yml build frontend
/Users/admin/.orbstack/bin/docker-compose -f deploy/mac13/compose.yml up -d --no-deps frontend
```

Replace `frontend` with `api` or `crawler`. To deploy all three, omit the service
name and `--no-deps`. The image revision label records the checked-out Git commit.
Validate the Compose model before deployment with:

```sh
/Users/admin/.orbstack/bin/docker-compose -f deploy/mac13/compose.yml config --quiet
```

For the Queue Health performance migration, create a recovery point and run
`npm run migrate:dashboard` with the server-side writer `DATABASE_URL` before replacing
the API. The indexes are additive and concurrent. Roll back with `DROP INDEX CONCURRENTLY`
for the seven index names in `migrations/004-dashboard-indexes.sql`; the API query remains
compatible with an index rollback, although it will be slower.

Server credentials belong only in
`/Users/admin/dev/personal-server/secrets/apps/substack-discovery.env`. The file must
define `DATABASE_URL` and `API_DATABASE_URL` for the internal `postgres:5432`
service, plus the crawler settings. It is never copied into an image or frontend
bundle.

## Run a local crawler against mac13

PostgreSQL remains private. From the authorized Mac, open a localhost-only SSH
tunnel through Tailscale:

```sh
ssh -N -L 127.0.0.1:55432:personal-server-postgres.orb.local:5432 mac13
```

In a separate terminal, use an untracked `.env` whose `DATABASE_URL` points to
`127.0.0.1:55432`, then run `npm run start`. The local and mac13 crawlers share the
same pg-boss queues, so jobs remain transactionally claimed. Use the same repository
revision as mac13 when migrations or queue behavior change. Closing SSH removes the
database path; no mac13 listening port or public DNS record is created.

## Public route

The platform Caddy route is:

```caddyfile
http://substack-discovery.alfredji.com {
    handle /api/* {
        reverse_proxy ps-substack-discovery-api:3001
    }
    handle {
        reverse_proxy ps-substack-discovery-frontend:80
    }
}
```

Cloudflare terminates HTTPS through `mac13-tunnel`. The browser receives only the
static bundle and calls the read-only API on the same origin.
