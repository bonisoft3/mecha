---
type: decision
title: Cloudflare operators import
description: A deployed edge cluster admits /import/* and /poke for whoever administers its Cloudflare account, checked against Cloudflare's memberships API with the caller's own token; the per-release IMPORT_TOKEN, and the window in which the previous version refused it, go. Local runtimes keep a static token.
status: accepted
---

# Cloudflare operators import

`/import/*` and `/poke` are how a release reaches the data directory inside the
cluster's Durable Object: loading it, migrating it, storing seed blobs,
resetting it. They are public routes, so they need an operator credential.

## What it replaces

Each publish minted an `IMPORT_TOKEN`, deployed it as a secret in the same
version and kept it only in memory: no long-lived database credential existed
anywhere. The cost was a race. After `wrangler deploy`, Cloudflare serves the
previous version beside the new one for up to a minute, measured on
snapcards.fun on 2026-12-01 as answers flipping between 200 and 401 for about
50 seconds. The previous version refuses the new token, and `settled()`'s three
straight answers can pass inside the window. Snapcards' staging and production
publishes then failed on their first seed blob, production twice, after the
Worker was deployed and before any migration ran.

## The decision

Administering the Cloudflare account that runs the cluster already lets a person
replace its code, read its storage and set its secrets. Database access adds no
authority they lack, so the operator credential is the Cloudflare one:

- A deployed Worker carries `CLOUDFLARE_ACCOUNT_ID`, a plain variable the
  publish sets. Every `/import/*` and `/poke` request sends the caller's
  Cloudflare token as its bearer.
- The Worker asks `GET /client/v4/memberships?account.id=<account>` with that
  token. It admits the request when the answer names a role among
  `Super Administrator - All Privileges`, `Administrator` and `Workers Admin`,
  and refuses it otherwise; an answer it cannot read fails the request.
- An admission is held for 60 seconds per token digest in the isolate. A
  release sends hundreds of import requests, and the API allows 1,200 calls per
  five minutes. A refusal is not held.
- The publish sends `wrangler auth token`, the operator's own login, and
  deploys no import secret. Nothing is minted, stored or rotated, so a version
  that has not yet reached an isolate admits the same caller as the one that
  has.

Memberships, not a Worker endpoint: `…/workers/scripts/<name>/settings`,
`…/secrets` and `…/versions` admit read-only permissions such as Workers Tail
Read, and `user/tokens/verify` refuses OAuth tokens. The membership answers who
the caller is on the account, which is the rule.

A local runtime (`wrangler dev`, the integration tests, `launch`) has no
Cloudflare account to ask and keeps a static `IMPORT_TOKEN` variable. A Worker
with neither refuses every request: the mode is configured, never inferred.
`CLOUDFLARE_ACCOUNT_ID` decides, because a deploy keeps the secrets it does not
name: refusing both would break the first deploy that adds the account, and
deleting the secret first would break the version still serving. The publish
deletes a left-over `IMPORT_TOKEN` secret right after its deploy.

## Consequences

- A person's database access follows their Cloudflare role at once: removing
  them from the account removes it.
- Only person tokens release a cluster. An account-owned API token has no
  membership; no workflow releases an edge cluster from CI today. A CI release
  would need its own decision.
- Releases are under 20 minutes; an OAuth token lives about an hour, so a
  publish reads it once.

Rejected:

- **Retrying 401 after a deploy** (#2701): it hides the race behind a timing
  guess.
- **Pinning requests to the new version** with
  `Cloudflare-Workers-Version-Overrides`: on a staging deploy on 2026-12-01 it
  changed nothing measurable, and nothing promises an isolate without the new
  deployment honours it.
- **A stable token in SOPS**: a long-lived database credential outside
  Cloudflare, which is what the per-release token avoided.
- **A stable token in a plain variable**: readable in the dashboard and in the
  generated config.
