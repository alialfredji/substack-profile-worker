# Profile browser

Implemented as a local read-only application. `api/` contains Fastify and SQL;
`frontend/` contains React, native CSS and Vite. The existing worker stays in `src/`.
One root npm package/lockfile manages all dependencies; this is not yet a monorepo.
No worker or queue code is imported at API startup. The API connection sets PostgreSQL
`default_transaction_read_only=on`. Keyword search requires the explicit, additive
`npm run migrate:search` migration before use; the API never performs schema writes.

## Profile actions

Cards include **Message** and, when a usable authored publication is stored,
**Subscribe**, alongside the existing **View profile** link. No Follow button is included.
All destination links open new tabs with `rel="noopener noreferrer"`.

- **Message** uses `https://open.substack.com/chat/dm/user/<id>-<name-slug>`.
  IDs stay as strings; the slug is derived from the display name. If the ID is
  invalid or the name cannot produce a usable slug, the link opens the profile
  instead, with a tooltip explaining the fallback.
- **Subscribe** opens the publication URL's origin plus `/subscribe`. Multiple
  usable publications open a native expandable chooser of publication links;
  no publication is chosen automatically. With none, Subscribe is hidden.

These are navigation links, not completed actions. The reader signs in, writes and
sends messages, or completes signup on Substack. Recipient settings can restrict
messages; a subscription page may offer plans or a pledge to an existing subscriber.
Opening Message can initialize an empty conversation. The tool does not store
credentials, call authenticated write APIs, or track message/subscription state.
Action controls sit above the card's stretched profile link and remain independently
keyboard accessible. Backend contracts and database behavior are unchanged.

See the dated [profile action research](PROFILE_ACTIONS_RESEARCH.md) for route
evidence and limits, including unverified mobile, signed-out and custom-domain flows.

## API

`GET /api/profiles?q=AI&page=1&pageSize=20&order=relevance&minSubscribers=100&maxSubscribers=500`

| Parameter | Behavior |
| --- | --- |
| `page` | Integer from 1 to 1,000,000; default 1. |
| `pageSize` | One of 10, 20, 30, 40, or 50; default 10. |
| `order` | `asc` or `desc` by numeric subscribers, or `relevance` for best match. API default `desc`; UI selects `relevance` when starting a search. With no search, `relevance` falls back to `desc`. |
| `q` | Optional search text, at most 200 characters. Whitespace-only is unfiltered; punctuation-only matches nothing. |
| `minSubscribers` | Optional inclusive nonnegative safe integer. |
| `maxSubscribers` | Optional inclusive nonnegative safe integer; must be >= minimum. |

Invalid/unknown parameters return 400. Database failures return a generic 503,
without exposing connection strings or SQL to the browser. Unrecognized routes
return 404. Responses have `Cache-Control: no-store`.

The response contains `profiles`, `page`, `pageSize`, `total`, and `totalPages`.
Each profile exposes `id`, `username`, `name`, `description`, `subscriberCount`, `subscriberCountVisibility`,
`followerCount`, `publications`, `avatarUrl`, `profileUrl`, and ISO `updatedAt`. IDs and counts are decimal
strings to preserve PostgreSQL BIGINT precision; unknown counts are `null`.
Missing names fall back to the username; blank descriptions become `null`.

`followerCount` reads the numeric, nonnegative integer `payload.followerCount` without
rounding through JavaScript numbers. Missing, string, negative or fractional values
are unknown (`null`), not zero. Following counts are not inferred from relationship
list length: no `followingCount` was present in the inspected local collection.

`publications` comes only from `payload.publicationUsers[].publication`, not subscriptions.
Each entry contains `name`, `url`, `imageUrl`, and `heroText`. Multiple destinations
are retained, duplicate URLs removed, and unusable destinations omitted. A valid custom
domain is preferred over `https://<subdomain>.substack.com/`; image URLs must be HTTPS
without credentials. Missing logos use an initial and missing descriptions are labeled.
Only these fields are projected, never entire publication objects or raw profile payloads.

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
The limited result page is materialized before JSON projection, so PostgreSQL only
unpacks payloads for displayed profiles, even when a broad search matches many rows.

## Search design and migration

Run `npm run migrate:search` using the writer `DATABASE_URL`, not `API_DATABASE_URL`.
`migrations/002-profile-search.sql` installs `pg_trgm` in `public`, adds the generated
`search_document` column and three GIN indexes. The vector combines username/name
(weight A), bio (B), and all publication names/hero texts (C). Existing rows are
backfilled; inserts and updates recompute it automatically, including from older workers.
The migration is transactional and rerunnable. Initial column creation rewrites/locks
the table; use a maintenance window at larger scale. Lock waits are capped at five
seconds and the statement timeout at five minutes. Failures roll back; retry after
resolving contention. The helper function belongs to the profiles schema. Changing
its expression later requires a new migration/backfill, not merely replacing the function.

Search uses PostgreSQL's `simple` dictionary to retain short keywords and non-English
names. Every alphanumeric query token must match a word prefix somewhere in the
indexed fields. For a single token of three or more characters, indexed lowercase
name/handle substring and trigram similarity matches are also included (the standard
`pg_trgm` similarity threshold is 0.3). Leading `@` is ignored. SQL parameters and
alphanumeric-only tsquery construction prevent input from becoming SQL, wildcards,
or full-text operators. Case is ignored; accents are not stripped. This is lexical
search, not semantic search, and multiword queries do not receive typo correction.

Best match orders exact names/handles first, keyword matches next, then name-only
partial/fuzzy matches. Weighted full-text rank and name similarity break ties before
subscriber count and profile ID. Explicit subscriber sorting overrides relevance.
Exact result totals still process every matching index entry; extremely broad queries
and deep OFFSET pages can get slower as the collection grows.

On 1,192 local profiles (2026-08-31), a ten-run query sample measured approximately
12 ms median for `AI` (430 matches), 13 ms for `alialfreji` (one typo match), and
5 ms for `software workflows`. These are local warm-run observations, not a scale SLA.
The `AI` query initially took about 322 ms because JSON projection happened before
pagination; limiting/materializing the page removed that cost. Tests separately
verify index eligibility on a 10,000-row synthetic fixture, not production throughput.

Sources: [PostgreSQL GIN text search](https://www.postgresql.org/docs/16/textsearch-indexes.html),
[stored search vectors](https://www.postgresql.org/docs/16/textsearch-tables.html),
and [trigram indexes and similarity](https://www.postgresql.org/docs/17/pgtrgm.html).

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
Search tests additionally cover migration backfill/reruns, automatic refresh,
weighted ranking, substring/typo/prefix/Unicode queries, short terms, punctuation,
multiple publications, invalid payload shapes, count precision, and index eligibility.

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
Search debounces by 250 ms, resets to page 1, and preserves subscriber bounds/page size.
Existing cards stay visible but dimmed while results refresh; obsolete requests are
aborted. Clear search preserves subscriber filters; Clear filters resets search and
bounds, retaining page size. Clearing a relevance search restores highest subscribers.
Publication tags are independent links above a stretched profile link (no nested anchors).
Hover/focus opens a viewport-bounded preview; the adjacent preview button supports
touch and keyboard activation. Escape, outside press, scrolling the page, or leaving
the preview dismisses it. Images load only when a preview opens. The existing light,
monochrome design is preserved rather than introducing a new theme or component library.
Initial loading skeletons match the selected page size. Avatars use native lazy loading and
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
