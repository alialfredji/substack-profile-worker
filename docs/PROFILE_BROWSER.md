# Profile browser

Implemented as a local read-only application. `api/` contains Fastify and SQL;
`frontend/` contains React, native CSS and Vite. The existing worker stays in `src/`.
One root npm package/lockfile manages all dependencies; this is not yet a monorepo.
No worker or queue code is imported at API startup. No database writes or migrations
are needed. The API connection sets PostgreSQL `default_transaction_read_only=on`.

## API

`GET /api/profiles?page=1&pageSize=20&order=desc&minSubscribers=100&maxSubscribers=500`

| Parameter | Behavior |
| --- | --- |
| `page` | Integer from 1 to 1,000,000; default 1. |
| `pageSize` | One of 10, 20, 30, 40, or 50; default 10. |
| `order` | `asc` or `desc`; default `desc`, sorting by numeric subscriber count. |
| `minSubscribers` | Optional inclusive nonnegative safe integer. |
| `maxSubscribers` | Optional inclusive nonnegative safe integer; must be >= minimum. |

Invalid/unknown parameters return 400. Database failures return a generic 503,
without exposing connection strings or SQL to the browser. Unrecognized routes
return 404. Responses have `Cache-Control: no-store`.

The response contains `profiles`, `page`, `pageSize`, `total`, and `totalPages`.
Each profile exposes `id`, `username`, `name`, `description`, `subscriberCount`, `subscriberCountVisibility`,
`avatarUrl`, `profileUrl`, and ISO `updatedAt`. IDs and subscriber counts are decimal
strings to preserve PostgreSQL BIGINT precision; unknown counts are `null`.
Missing names fall back to the username; blank descriptions become `null`.

Subscriber visibility is `public` when raw `payload.subscriberCount` is numeric,
`hidden` when it is explicitly null and `subscriberCountString` is “See subscribers”,
and `unknown` otherwise. For zero counts only, cards append `(hidden)`, `(not hidden)`,
or `(visibility unknown)`. “Hidden” describes a count not exposed in this payload;
it is not proof of an author privacy choice. The unrelated `hasHiddenPublicationUsers`
flag is not used. Stored counts, ordering, and filtering remain unchanged.

The API extracts the avatar and derives visibility from JSONB; the raw payload is
not returned. Avatars require an HTTPS URL without embedded credentials; the
browser loads them directly, with no referrer, and uses initials if loading fails.
Substack destinations are constructed from encoded stored usernames.

SQL binds range values, page size, and offset as parameters and allowlists the sort direction.
NULL counts sort last in either direction. Range comparisons exclude NULL counts.
The profile ID is the deterministic tie-breaker. A single statement returns the
count and page from one PostgreSQL snapshot, including totals for empty pages.
No request returns more than 50 profiles. Pagination uses LIMIT/OFFSET, so concurrent
worker updates can shift records between requests; this is not a frozen snapshot.
Counts/sorting scan matching rows; indexing/cursor pagination can be considered if
collection growth makes this noticeably slow. No speculative index was added.

## Running and verifying

See [README](../README.md#browse-profiles) for startup commands. `npm run check`
checks worker, API and frontend TypeScript; `npm run build` builds all three.
`npm run build:worker` preserves the original worker-only Docker build.
`npm run build:web` writes `dist/api/` and `dist/frontend/`. `npm run start:web`
serves both on port 3001. Dev uses a same-origin Vite proxy; no broad CORS is enabled.
This has no auth and must not be exposed publicly without adding access controls.

`npm test` includes Fastify injection tests for validation and errors. Set
`PROFILE_TEST_DATABASE_URL` to run PostgreSQL tests in isolated schemas. API database
tests cover empty tables, both sort orders, duplicate counts, BIGINT precision,
NULL/zero counts, inclusive ranges, all five page sizes, page boundaries without
overlap or skipped records, and the narrow response shape.
The API skips these database tests when the environment variable is absent.

## Queue Health navigation

The header also links to the read-only [Queue Health view](QUEUE_HEALTH.md).
Both views use hash navigation and the same API server. Returning to Profiles
remounts the directory with its default filters/page; health polling stops while
the directory is open. `API_DATABASE_URL` optionally supplies a restricted login
for both read-only routes, falling back to the original `DATABASE_URL`.

## Design and package sources

The UI borrows restrained borders, monochrome surfaces, and Geist typography from
[Vercel](https://vercel.com/); it is not an official Vercel component implementation.
Native form controls keep this small page keyboard accessible. Fonts are bundled
locally, and Phosphor supplies icons. Loading, empty, broken-image, validation and
API-failure states are implemented; stale network requests are aborted on changes.
The results toolbar shows “Showing X to Y of Z” on the left, with the page-size
dropdown and pagination aligned on the right. It replaces the collection heading
and count badge. On narrow screens the controls wrap below the summary. Right-aligned
pagination below the cards shares the same page state and moves focus
and scroll position to the refreshed results. Changing page size resets to page 1
while preserving filters and order; changing or clearing filters preserves page size.
Loading skeletons match the selected page size. Avatars use native lazy loading and
asynchronous decoding, with a fixed-size initials placeholder that pulses until
load or failure. Loaded photos fade in; failed photos retain initials. Reduced-motion
preferences disable the pulse and fade.
The page has no eyebrow, collection tagline, filter tagline, local-collection badge,
or footer copy; the main Profiles heading and functional controls remain.

New dependencies were installed with npm's `latest` tag on 2026-08-30: Fastify
5.12.1, React/React DOM 19.2.8, Vite 8.2.2, and the compatible current plugins.
The lockfile records exact resolutions. References:
[Fastify validation](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/),
[Vite guide](https://vite.dev/guide/), [React versions](https://react.dev/versions).

`npm audit` currently reports three findings (one high, two moderate) through the
existing Substack SDK's Swagger UI dependency and its nested `@fastify/static`.
That older static dependency was already present before the browser was added.
The browser API uses its own patched `@fastify/static` 10.1.3; it does not import
the SDK. Resolving the SDK dependency findings is a separate upstream task.
