# Substack profile action buttons: research

Investigated on **31 August 2026**. The observations below record the original research.
That investigation changed documentation only.

**Implementation status:** Message and Subscribe are now implemented; Follow was
deliberately excluded. See [Profile actions](PROFILE_BROWSER.md#profile-actions) for
the current behavior, fallback rules and publication chooser. The original proposal
and browser observations below are retained as historical context.

## Original recommendation

Add **Message** and **Subscribe** as external navigation links styled as buttons.
An optional third button, **Follow on Substack**, should open the person's profile
and explain that following requires another click there. Do not label navigation
as a completed follow, subscription, or message.

| Button | Destination | What happens | Confidence |
| --- | --- | --- | --- |
| Message | `https://open.substack.com/chat/dm/user/<profile-id>-<name-slug>` | Opens the selected person's DM conversation/composer. The user writes and sends on Substack. | Verified for two recipients in a signed-in desktop browser; the URL format is observed in Substack's client, not a documented third-party API contract. |
| Subscribe | The selected publication's origin plus `/subscribe` | Opens the subscription flow. The reader completes signup or chooses a plan on Substack. | Officially documented; verified on two publications. |
| Follow on Substack | Existing `profile.profileUrl` | Opens the profile. On the inspected creator profiles, use **Profile actions → Follow**. | Official instructions and live menu verified; no reusable link that performs Follow was found. |

The existing card already opens the profile, so the two-button version avoids a
third button with the same destination. The three-button version makes the follow
workflow easier to discover, but it does not provide a one-click follow.

These links use the Substack account signed into the destination browser. Our
tool does not need a Substack login, session cookies, or authenticated write API.
Opening Message can initialize an empty conversation before anything is sent.

## Message: exact route and evidence

Substack's public client constructs a recipient link using the **open.substack.com**
host, `/chat/dm/user/`, and a slug containing the user's numeric ID and display name.
The link redirects to a route shaped like
`https://substack.com/chat/new?user=<id>-<name-slug>` and then to a conversation URL.
The final `/chat/<conversation-uuid>` is not the reusable per-profile link.

Working examples from the local profile API:

| Profile | Stored ID | Tested link |
| --- | --- | --- |
| Tom Spark, `@tomspark` | `353378041` | `https://open.substack.com/chat/dm/user/353378041-tom-spark` |
| Simon Späti, `@sspaeti` | `27855874` | `https://open.substack.com/chat/dm/user/27855874-simon-spati` |

Both opened the correct recipient with a **Write a message...** field and a
disabled send button while empty. Simon's destination explicitly showed a new
conversation. No text was entered and no message was sent.

Two important failures were tested:

- `https://substack.com/chat/dm/user/353378041-tom-spark` displayed a generic
  discovery page. Preserve the **open.** hostname for this route.
- `https://substack.com/chat/new?user=27855874` opened **New chat** with a recipient
  search field. A bare ID was insufficient in this test; retain the name suffix.

The name suffix is based on the **display name**, not the handle. In the inspected
client, normalization removes combining accents, lowercases, trims, turns
whitespace into hyphens, replaces `&` with `-and-`, removes other non-word
characters, and collapses/strips hyphens. It limits long slugs at a hyphen after
32 characters and at 48 characters maximum. Names with no remaining slug use a
short generated suffix. These edge cases need explicit handling before integration;
do not add a dependency or random suffix generation merely on this research's basis.
For a name that cannot produce a tested slug, a labeled profile fallback is safer.

Public client evidence, fetched without account cookies:

- [Recipient link builder, module 15567](https://substackcdn.com/bundle/static/js/83904.bf494271.js)
  builds `/chat/dm/user/` using the shared user slug helper.
- [Shared URL helpers, module 49807](https://substackcdn.com/bundle/static/js/reader2ReactRouter.1f249130.js)
  join the ID and name slug.
- [Host helper, module 92636](https://substackcdn.com/bundle/static/js/48995.e4a1af8b.js)
  supplies the `open.` host.
- [Slug helper, module 58278](https://substackcdn.com/bundle/static/js/22841.334fb196.js)
  defines the normalization and length rules above.

These hashed asset URLs identify the inspected build; they may disappear after a
Substack deployment. Reverify the behavior before implementation and keep the
route construction in one small helper so it is easy to adjust.

Substack's [DM help article](https://support.substack.com/hc/en-us/articles/10551066288404-Can-I-direct-message-another-reader-or-creator-on-Substack),
updated 10 August 2026, confirms profile-to-DM navigation and the native article
editor's message button. Recipient settings can restrict requests to subscriber
tiers or disable them; blocking also matters. A successful link cannot override
those rules or guarantee delivery. Do not infer messaging eligibility from the
public profile data.

## Subscribe: use the publication, not the person's handle

Substack explicitly documents `https://<publication>.substack.com/subscribe` as a
subscription-plans destination in its
[platform migration guide](https://support.substack.com/hc/en-us/articles/34558456517396-How-do-I-move-from-my-current-platform-to-Substack).
This is suitable for a link that takes the reader to signup.

Observed signed-in behavior:

- `https://tomspark.substack.com/subscribe` opened **Producer Studio**, an email
  signup field, and a Subscribe button. No form was submitted.
- `https://tomspaeti.substack.com/subscribe` opened **Pledge your support for Tom
  Späti**. The account was already subscribed. No pledge was submitted.

The destination varies with the reader's subscription and the publication's
settings; it is not always a free signup page. Substack documents these changing
states in [its subscription button guide](https://support.substack.com/hc/en-us/articles/21785120910356-What-do-readers-see-when-I-insert-a-Subscribe-now-button-into-a-post-on-Substack).

Proposed mapping:

- One usable publication: open its `/subscribe` page.
- Multiple publications: **Subscribe…** opens a small publication chooser. Do not
  silently choose the first or subscribe to all.
- No stored publication: hide Subscribe or explain that no publication is known.
  Preserve View profile because the stored data can be incomplete or stale.
- Custom domains: derive `/subscribe` from the stored publication URL, using URL
  parsing rather than concatenating paths. The API already prefers valid custom
  domains; this research did not verify a custom-domain subscription page.

The inspected profile `@jieliudesign` showed multiple publications, reinforcing the
need for a chooser. Subscriptions that a person reads are not publications they
write; only use the API's authored-publication projection.

Do not use email, token, or `autoSubmit` parameters. The profile/Notes Subscribe
control itself can subscribe immediately, according to
[Substack's Notes help](https://support.substack.com/hc/en-us/articles/14743651942036-What-does-subscribe-on-Substack-Notes-mean).
Those controls were deliberately not clicked during this investigation.

## Follow: navigation is supported; a direct action link is unverified

Substack's [following guide](https://support.substack.com/hc/en-us/articles/18163273015700-What-is-following-on-Substack),
updated 19 July 2026, distinguishes following a profile from subscribing to a
publication. Following adds activity to the feed without subscribing to email;
subscribing also follows the creator. On web, creator profiles expose Follow in
their three-dot menu.

Live observations matched that guidance:

- Tom Spark: **Profile actions → Follow**.
- Tom Späti: **Profile actions → Unfollow**, reflecting the existing relationship.
- Neither inspected menu item had an `href`; these are interactive controls.

No documented or verified URL that directly follows a specified profile was found.
This is a research limit, not proof that no internal route exists. Do not invent
`?follow=true`, `action=follow`, or a write endpoint.

For the requested scope, use `profile.profileUrl` with a label such as **Follow on
Substack** and help text **Opens profile; choose Follow in the three-dot menu**.
The local tool cannot report Following based on a link click. It does not know the
viewer's current Substack relationship.

Completing Follow inside this tool would be a separate authenticated integration
or browser-extension/automation project. Ordinary page JavaScript cannot open a
different origin and freely manipulate its controls; see the
[same-origin policy](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy).
No such integration is necessary for navigation buttons, and none is proposed here.

## Fit with this repository

The data required for the proposed links is already returned by
`api/contracts.ts:10`: `id`, `name`, `username`, `profileUrl`, and
`publications[].url/name`. Keep IDs as strings; do not round them through Number.
`api/profiles.ts:32` validates and deduplicates publication destinations.
`docs/PROFILE_BROWSER.md` documents their source as
`payload.publicationUsers[].publication`.

The original implementation proposal was:

1. A link-construction helper and the action row in `frontend/src/App.tsx`.
2. Styles in `frontend/src/styles.css`, plus a publication chooser only when needed.
3. Behavior-focused tests for route construction, publication selection, and
   missing/invalid data, and updates to the implemented browser documentation.

There is no apparent need for an API contract change, schema migration, worker
change, dependency, or Substack credentials.

One concrete UI trap: `.profile-link::after` currently covers the whole card
(`frontend/src/styles.css:108`). Action links must sit above that overlay, as the
publication tags already do. Use separate anchors, not anchors nested inside the
profile link. Keep keyboard focus, accessible per-person labels, and the existing
new-tab behavior with `rel="noopener noreferrer"`. Preserve the ordinary View
profile destination as a fallback. The local page cannot reliably detect what
happens after navigation or automatically update relationship state.

## Verification and remaining limits

Completed: current source/docs/test inspection; official Substack guidance;
public client route inspection; signed-in desktop verification for two recipient
links, two subscription pages, and followed/unfollowed profile menus.

Not exercised: signed-out login-and-return behavior; iOS/Android handoff; custom
domains; blocked or tier-restricted recipients; deleted users; renamed profiles;
empty/non-Latin/long names; final send/follow/subscribe actions. Recheck these
before promising support beyond the tested desktop paths. Some publication
metadata in the collection may lag the live profile.

Before shipping, verify that each button opens the correct destination, the card
overlay does not intercept it, a chooser selects the intended publication, and
no click is presented locally as confirmation of a completed Substack action.
The original proposal required the repository's check/test/build commands for the code change.

This investigation created only documentation. No application tests were run
because runtime behavior was unchanged. Existing unrelated working-tree changes
were preserved. Browser navigation initialized empty DM conversations for the link
tests; no messages, follows, subscriptions, or pledges were submitted. No private
conversation content or session credentials are included in this note.
