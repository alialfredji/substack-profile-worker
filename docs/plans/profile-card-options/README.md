# Profile card design review

Historical review for the production profile-card redesign. The selected and refined
C direction is now implemented in `frontend/`; the A/B comparisons remain design
alternatives only. No backend, package, or API behavior changed.

- [Interactive comparison](http://127.0.0.1:8097/): A/B/C tabs, desktop/mobile comparisons, responsive view, light/dark toggle, and eight data/state examples. The action guide below the previews lists every action and destination rule.
- [Plan source](plan.mdx): audit, constraints, action matrix, implementation boundaries, and selected direction C.
- [Canvas source](canvas.mdx): six desktop/mobile wireframes in the local Plan viewer. Wireframes are schematic; the React comparison is the visual-fidelity source of truth.

## Selected refinement: C. Publication

Audience counts sit immediately below the identity. The visibility word beside subscribers is removed without changing stored numeric values (including zero); unavailable values still say Unavailable. Profile names, handles, and publication names truncate to one line.

Bio and publication descriptions use three-line previews, with independent Read more / Read less controls only when needed. Publication text spans the panel width; its logo stays in the heading, with copy and open icons at the top-right matching the profile header. Desktop cards have a 500px minimum base, not a fixed clipping height; mobile cards use natural height. Expanding text or adding publications grows the card.

Copy profile link is beside the profile arrow. Copy publication link sits beside its own panel's open arrow, with the same 44px targets and copy feedback as the profile. Copy success is confirmed; blocked clipboard access reveals a selectable inline URL field. No info button, dialog, or information popup remains. The obsolete dialog storyboard was removed; the React review is the interactive source of truth. A/B retain their alternative layouts and share the new copy/expansion controls.

Subscribe remains in the card's action row: one publication opens its signup page; several show a named chooser, whose entries open the respective signup page; none hides Subscribe. Message and all existing destination rules are unchanged.

## Local commands

From the repository root, with existing dependencies installed:

```sh
rtk proxy node node_modules/vite/bin/vite.js build docs/plans/profile-card-options
rtk proxy node node_modules/vite/bin/vite.js preview docs/plans/profile-card-options --host 127.0.0.1 --port 8097 --strictPort
```

This serves only the historical local design review; it does not start the worker or
the production frontend server. External action links open Substack; no message or
subscription is completed by the review. The second publication in the
multiple-publication test is explicitly synthetic and has no external destination.

The optional local Plan viewer uses:

```sh
rtk proxy bash /Users/alialfredji/.agents/skills/visual-plan/scripts/local-viewer.sh serve /Users/alialfredji/dev/vibe-code/substack-profile-worker/docs/plans
```

## Data and assets

Ali Alfredji and Heather Cox Richardson are public stored examples read from the local `/api/profiles` endpoint on 2026-08-31. Counts are snapshots, not live metrics. Other test states intentionally modify these examples and are labelled as synthetic.

`assets/ali.webp` and `assets/modern-builder.webp` are 128px versions retrieved from Substack's image CDN using the stored image URLs; `assets/letters.png` is an unmodified download of its stored publication image. They are local-only review material and ignored by Git. Heather's stored portrait URL returned HTTP 403, so her example intentionally uses the initials fallback. No portraits, biographies, or audience figures were invented for the stored example.

The prototype imports the existing `messageUrl` helper and API types. It reuses installed React, Phosphor, and Geist, without adding dependencies. It uses native CSS and is not an official design-system implementation.

## Review-stage checks

These record approval-stage prototype verification, not the later production
implementation results. See the [profile-browser reference](../../PROFILE_BROWSER.md)
for current production test scope.

- All three directions checked at 320, 390, 768, and 1440px. C was rechecked against the usable viewport width (including classic scrollbar space): no horizontal page overflow. Long names truncate; long text expands without clipping.
- Missing-data, long-content, multiple-publication, zero-count, loading, error, and empty examples are available for review. No-publication profiles hide Subscribe.
- Refined copy controls were exercised with successful and rejected clipboard stubs; no real clipboard contents were changed. Expansion controls independently reveal and collapse the bio and publication text. New-tab link destinations were inspected; no external action was completed.
- The isolated TSX prototype typecheck and optimized Vite build passed. The local MDX offline check and renderer validation passed with `validation.ran: true` and `validation.valid: true`.
- Before the final icon-placement change, refined C's built responsive view scored Lighthouse performance 99 and accessibility 100. Mobile lab LCP was 1.7s, CLS 0.056, and total blocking time 0ms. These are local lab results, not production field metrics or an INP measurement. Visible copy labels also match their accessible names.

This artifact records the approved design that the production component now follows.
Completing a message or subscription on Substack, real mobile Safari, and assistive
technology behavior remain outside the isolated review's verification.
