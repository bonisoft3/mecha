---
type: concept
title: Capabilities
description: The switches in cluster.cue that add planes to a cluster — data, change feed, auth, blobs, schedules, effects, the AI gateway — and what mecha's own stack runs beside them.
---

# Capabilities

A cluster (`#Cluster` in [`cluster.cue`](../cluster.cue)) states its
capabilities, and each one adds a plane of services. The consumer states what
it needs in its own cluster, not at `up`, and the `launch` target waits on
exactly what those capabilities instantiate. The planes layer as
[invariant 7](../README.md#7-additive-capabilities) states.

## The switches

| capability | default | instantiates | also |
|---|---|---|---|
| `server`, the data plane | on | database, crud, electric | Off, caddy runs alone and serves statics, for a consumer that stores nothing server-side |
| `capture`, the change feed | on where the cluster is given a pipeline or a schedule, off otherwise | redis, mesh-events, conduit; transform when a pipeline is given ([change capture](change-capture.md)) | Refused off where it is given one: the pipeline would never run, and the ticker's wake is addressed to mesh-events. Stated on, it runs without either. Turning it on turns `server` on |
| `auth`, the auth plane | off | auth: WebAuthn, and each provider `signIn` names, minting `app_user` JWTs ([its contract](../services/auth/README.md)) | crud verifies tokens (`PGRST_JWT_SECRET`) and transform is handed `SERVICE_JWT` ([routing](change-capture.md#routing)). Turning auth on turns `server` on, and naming a `signIn` provider turns auth on and requires its client at compose, from the program's settings for it or the deployment's `OIDC_<NAME>_CLIENT_ID`. The `auth_uid()` a policy reads the token's subject with is the tenancy floor's, in every database. crud verifies the service token also where a schedule or an effect wakes the cluster, auth off or on: PostgREST switches to `service` on the token's role claim, and the schedule tables admit no other role |
| `issuers`, trusted issuers | off | nothing new | crud verifies tokens an OAuth2 or OpenID issuer signed beside the stack's own, for the roles the caller declares: the deployment gives `PGRST_JWKS`, the stack's secret as an `oct` key beside the issuer's public keys, and crud holds a token to `TRUSTED_AUDIENCE`, else `<origin>/crud`. Without `PGRST_JWKS` crud verifies the stack's tokens alone. A token naming an `iss` acts only as a role `mecha.token_role` lists (the tenancy floor's `app_pre_request`). Turning it on turns `server` on |
| `blobs`, the blob plane | off | rclone-s3, imgproxy | |
| a name in `state.schedules` | none | ticker, clock ([its contract](../services/ticker/README.md)) | The database gets `schedule`, the table they sweep ([its step](schema.md#how-a-schema-reaches-the-database)), and `capture` turns on. Set by declaring a schedule, not by a flag |
| an entry in `state.effects` | none | airlock, airlock-mesh, a bridge per declared bridge, and the ticker and clock as a schedule brings them ([in a cluster](../services/airlock/README.md#in-a-cluster)) | The database gets Graphile's schema, the ledger and the schedule table ([their steps](schema.md#how-a-schema-reaches-the-database)), and `server` turns on and is refused off. The cluster publishes `surface.networks`, which the consumer declares in its compose model. mecha's own stack declares none: every app's compose includes its fragments, and those would name networks the app does not declare |

## The blob plane

**rclone-s3** is rclone 1.71.0 running `rclone serve s3` on `:3900` over
`/data`, which is the image's command. Each top-level directory is a bucket.
The entrypoint creates `RCLONE_LOCAL_BUCKET` (`mecha-objects`) at start. The
store has no auth keys, so it accepts any credentials. It mounts no volume
either, so its objects live on the container's writable layer: recreating the
container empties the bucket, just as recreating the database empties the
database. For a cloud bucket, run the same rclone with the command naming a
remote instead of `/data`. On GCS that is `gcs:` with
`RCLONE_CONFIG_GCS_TYPE="google cloud storage"`, which serves every bucket
the service's identity can see as an S3 bucket of the same name
([as deployed](deployment.md#clouds-as-built)).

**imgproxy** v3.31.1 listens on `:8081` and reads its sources over S3 from
`http://rclone-s3:3900`. It is given a placeholder key pair, because its S3
client insists on one, and region `rclone`. It caps a source at 50 megapixels
and passes the source's `Cache-Control` through. An image URL names its source
as `s3://mecha-objects/<key>`. No signing key is set, so imgproxy checks no
signature, and consumers write `insecure` in the signature segment.

**The routes** live in the consumer's Caddyfile ([routes](proxy.md#routes)).
`/blobs/*` goes to `rclone-s3:3900` and `/img/*` goes to `imgproxy:8081`, each
with its prefix stripped. A Caddyfile that keeps these routes while the plane
is off answers them with 502. mecha's own Caddyfile routes `/img` only.

An effect's answered bytes land here too: a cluster with effects puts rclone-s3 on
`airlock-egress` and gives the airlock's daprd a `blobs` binding (dapr's S3 binding), through
which the airlock stores them before an outcome settles ([the airlock](../services/airlock/README.md#a-handler)).

What bites:

- **Nothing here authorizes; pronto's door does.** Anyone who reaches rclone-s3 can
  list, read, overwrite and delete every object, so a door stands before it. Pronto's
  takes a write only from the session that claimed the key, and offers no listing and
  no delete ([what is built](decisions/2026-10-08-authorized-blob-plane.md)). A raw read
  by key stays open. Anyone who reaches `/img` can make imgproxy fetch and transform any
  object.
- **A blob is outside the database.** No row-level policy covers it and no
  change is captured for it. A row carries the object's key, and a key is safe
  to put on the bus where a credential is not.
- **`task integrate:blobs` asserts only imgproxy's health.** Its PUT and GET
  against rclone-s3 cannot fail the suite, and it drives neither route through
  the proxy.

At browser tier, `rclone-js` answers the same S3 subset over IndexedDB
([the browser platform](browser.md#what-stands-in-for-what)).

## The AI gateway

An AI effect or capability turns on **tsbifrost**
([`services/airlock/tsbifrost.ts`](../services/airlock/tsbifrost.ts)), mecha's
own TypeScript gateway, on `airlock-out` at port 8090. Handlers speak one
OpenAI-shaped contract to it (`/v1/chat/completions` — plain string or
multimodal `text` + `image_url` content parts — and `/v1/images/generations`
with a `tier`), and it resolves `(modality, tier)` to a provider and model:
Ollama and sd.cpp in compose and host, Workers AI on Cloudflare (the binding
inside mecha-edge, REST elsewhere), Gemini (translating multimodal
`image_url` parts to `inlineData`/`fileData` and filtering `thought` parts) and
Imagen on GCP, any OpenAI-compatible endpoint by override.

The models are the running deployment's: its section of `config.json`, which
`PRONTO_DEPLOYMENT` names, carries its `ai`, the tiers it declares and its
overrides ([`ai-models.ts`](../services/airlock/ai-models.ts)). They apply over
the defaults of its target, or for a dev-tier deployment, which reaches the
stand-ins, over those of the stack it runs in, `compose` or `host` by
`SAYT_PLATFORM`: the one thing the gateway's environment chooses. The
host's backend models are the developer's machine's, so each is a setting of
its environment, unset its default:

| Setting | Default |
|---|---|
| `AI_HOST_TEXT_CHEAP` | `gemma4:e4b` |
| `AI_HOST_TEXT_HEAVY` | `gemma4:26b` |
| `AI_HOST_IMAGE_CHEAP` | `sd-turbo-q8_0` |
| `AI_HOST_IMAGE_HEAVY` | `flux1-schnell-q4_k` |

A machine that runs lighter models sets them (`AI_HOST_TEXT_CHEAP=gemma3:1b
sayt launch@host`); an app states none.

A field only one provider knows goes one of two ways, and the head of
`tsbifrost.ts` gives the order they merge in:

- **A model's `params`** in its override, beside the model they belong to
  (`ai: image: heavy: {model: "@cf/leonardo/phoenix-1.0", params: guidance:
  4}`). They ride to that model alone: an override or a
  request that names another model leaves them behind. A handler's tier
  resolves to a different provider on each target, and Google answers a field
  it does not know with a 400, so this is where a provider's own knob belongs.
- **A request's `extra_params`**, Bifrost's passthrough: merged into the
  provider call only under the header `x-bf-passthrough-extra-params: true`,
  refused with a 400 naming the header without it. A handler sets the header
  through `sink.fetch`'s `headers`
  ([the handler contract](../services/airlock/README.md)).

A field either one names wins over the one tsbifrost builds, and
`extra_params` win over `params`.

A cloudflare deployment's backend tier may be **routed**: `ai: image: heavy:
{secret: "AI_IMAGE_HEAVY", routes: {google: {...}, cloudflare: {...}}}`.
One release then serves deployments that differ by a setting, not a build:
the dispatcher reads `AI_IMAGE_HEAVY` from its environment before each AI run
and calls the route it names, refusing the run when it is unset, names no
route, or selects one whose provider key the deployment does not hold. The
setting is a dispatcher secret, as a named origin is: a release's `vars` are
rewritten at each deploy, a secret is the deployment's. The publish requires
it carried or held and `sayt verify@cloudflare` asks for it by name; a route's
key is required only by a publish that carries the setting selecting it, since
a value held on the Worker alone cannot be read back. Only cloudflare routes:
a stack's environment is fixed when it starts.

An image tier can declare `{requestRoute: "google", routes: {...}}`. The
named route is the deployment’s default for image calls and model discovery.
The publisher requires that provider’s credentials and carries any available
credentials for the other declared routes. An effect can send a declared
`route` and a `model` ID to `/v1/images/generations` on each call, including
values resolved from server flags. A request route with missing credentials, model variables,
or endpoint variables returns HTTP 422. An image request can also name the expected
`provider`; the gateway refuses a mismatch before calling a provider.

[Maxim's Bifrost](https://github.com/maximhq/bifrost), the Go gateway, is the
alternative: more providers, but one more image and its configuration store,
and nothing for the Durable Object that mecha-edge runs tsbifrost in as a
function.

## Beside the cluster

`#Cluster` has no switch for two things mecha's own stack
([`bayt.cue`](../bayt.cue)) runs next to it:

- **Stream processing**: redpanda, `kafka-fanout` (a second rpk pipeline
  teeing `cdc-events` onto Kafka) and Arroyo
  ([streaming joins](streaming-joins.md)).
- **The AI gateway's seat**: `tsbifrost`, a busybox that holds port 8090.
  [The gateway](#the-ai-gateway) runs in an app's cluster. At browser tier,
  pipeline calls to a model URL are answered in the page, by the models its
  embedder supplies
  ([the browser platform](browser.md#what-stands-in-for-what)).

Both come up on a bare `up`, not as manual targets.

## Rejected

- **Garage as the object store.** Garage is a distributed store of its own. It
  needs a layout, an RPC secret, and a bootstrap container that creates the
  bucket and key before anything can write. rclone is one binary with no state
  of its own: it fronts the local filesystem in development and the cloud's
  own bucket in production.
- **Compose profiles per plane** (crud, sync, cdc, stream, blobs). The person
  typing `up` chose which services ran. A capability is stated in the
  consumer's cluster, so what a consumer needs travels with its source.
- **Stream processing and the AI seat as manual targets.** A wait on a manual
  target's service is a wait on nothing.
