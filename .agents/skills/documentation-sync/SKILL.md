---
name: documentation-sync
description: Keep documentation aligned with code. Use for every task that adds, changes, renames, removes, or refactors code, tests, configuration, schemas, APIs, commands, or runtime behavior—even when the user does not mention documentation.
compatibility: Any coding agent with repository read/write access.
---

# Documentation sync

Apply this workflow to every change that touches code.

1. Before editing, find the project's documentation source of truth and read the sections related to the code you will change. Check the README, documentation directory, API or schema references, runbooks, and changelog as applicable.
2. Make the smallest code and test changes that solve the request.
3. Update documentation in the same change:
   - Update the relevant guide, reference, example, runbook, or schema description when behavior, interfaces, configuration, operations, or workflows change.
   - Update or remove stale examples and references when code is renamed or removed.
   - For an internal change with no existing documentation section to revise, add one concise entry to the project's changelog. If the project has no changelog, create one in its established documentation location.
4. Keep documentation accurate and concise. Do not invent behavior, duplicate an existing source of truth, or use code comments as a substitute unless the project explicitly treats them as documentation.
5. Verify the result: search for stale names or old behavior, run the available tests or documentation checks, and review the diff to confirm that code and documentation describe the same behavior.

Do not report a code change as complete until the corresponding documentation update is included or a concrete documentation blocker is reported.
