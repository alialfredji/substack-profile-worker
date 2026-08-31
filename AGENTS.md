# Working in this project

Keep these instructions short and practical. Add guidance as real needs appear.

## Project map

- `README.md`: setup, development, and operational commands; read first.
- `src/main.ts`: startup; `src/database.ts`: shared database and queue connections.
- `api/`: read-only Fastify profile/queue-health API; `frontend/`: React/Vite directory and live queue monitor. They share the root npm package and lockfile.
- `src/features/profile/`: fetching and discovery (`worker.ts`), jobs and retries (`queue.ts`), canonical identity (`work.ts`), storage (`db.ts`), enqueue CLI (`enqueue.ts`), and offline repair (`repair.ts`, `repair-cli.ts`).
- `src/features/discovery/`: relationship-list discovery, backfill, pause/replay CLI; `src/work.ts`: durable work state; `src/substack.ts`: per-queue clients and job-scoped 429 retries.
- `migrations/`: explicit additive schema changes; `scripts/patch-substack.mjs`: pinned SDK transport hooks.
- `tests/`: unit tests and PostgreSQL integration tests.
- `docs/`: all new documentation, plans, and technical notes. Keep the existing root README and this file current.
- `downloads/`: downloaded payloads and external references; use descriptive subfolders. Write analysis and notes in `docs/`.
- `compose.yaml`, `Dockerfile`, `.env.example`: runtime setup and configuration.

## Approach

- Before editing, trace the affected feature, read its tests and docs, and define success. Give a brief plan for multi-step work and state material assumptions.
- Think in features: keep related behavior in `src/features/<feature>/`. Share code only when there is a concrete need; follow existing patterns.
- Choose the simplest solution that meets the request. Prefer clear functions over new layers, dependencies, configuration, or speculative flexibility.
- Keep changes small and focused. Preserve unrelated work; avoid drive-by refactors and formatting changes.
- Validate external inputs and handle realistic failures. Keep errors useful without logging secrets or unnecessary personal data.
- Consider retries and duplicate jobs when changing workers. Existing database schema changes need an explicit migration; table creation alone is insufficient.

## Testing and review

- Consider tests for every code change. Add or update unit tests for behavior; use integration tests for database, queue, or boundary interactions. Include regression tests for bug fixes when practical.
- Test observable behavior, meaningful edge cases, and failure paths. Avoid tests that merely repeat the implementation; documentation-only edits need review, not new tests.
- For code changes, run `rtk npm run check`, `rtk npm test`, and `rtk npm run build`.
- For database or queue changes, also run PostgreSQL integration tests with `PROFILE_TEST_DATABASE_URL` as described in `README.md`. Report skipped tests explicitly.
- Before handing back, review your changes and results for correctness, scope, simplicity, failure handling, tests, and documentation. State what was verified and what remains uncertain.

## Documentation and housekeeping

- Whenever code is added, changed, renamed, or removed, follow [the documentation-sync skill](.agents/skills/documentation-sync/SKILL.md) and include a documentation update in the same change.
- Update existing docs before creating new ones. Keep new docs in the repository's `docs/` folder, link them where useful, and distinguish plans from implemented behavior. Keep this project map accurate.
- Keep downloads, scratch files, logs, and generated output out of the repository root. Use `downloads/` for fetched material and a temporary directory for disposable work; remove your own leftovers.
- Do not commit credentials, local environment files, bulky downloads, or generated output by default. Add ignore rules for new local-only artifacts; retain only intentional fixtures.

## Communication

- Be short, clear, and informative. Explain the outcome, relevant decisions, verification, and limitations without narrating every command.
- Surface material risks or ambiguity early. Make routine, reversible decisions independently; ask when missing information would materially change the result.
