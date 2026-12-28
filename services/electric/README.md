# Electric image

The cluster uses the same pinned Electric 1.8.1 release on AMD64 and ARM64. Its image build runs `patch.exs` with the release's own Elixir compiler.

Electric accepts snapshot callers before asynchronous shape initialization finishes. `State.initialize` replaces the initial snapshot state and loses those callers. The snapshot can finish successfully while their HTTP requests wait until the 45-second timeout. The patch carries the waiting callers into the initialized state.

The build downloads one upstream source module from an immutable commit, verifies its SHA-256, changes one expression, compiles it and tests the actual consumer callbacks before writing the resulting module. Fetching the pinned source keeps its implementation upstream; the checksum and exact replacement prevent an upstream change from silently applying a different patch. No application starts and no database is needed during the build, but Electric's configuration reader requires placeholder `DATABASE_URL` and `ELECTRIC_SECRET` values.

The embedded regression covers early and late callers, fresh and restored snapshots, readiness replies and duplicate notifications. Run it against an unpatched image with `MECHA_ELECTRIC_TEST_ONLY=1` to demonstrate the failure. A future version bump must first pass that mode unmodified; then remove the patch and its image-build wiring together.

## Open files

Every long poll is a connection, and Electric keeps one for the poll's 20 s even after the client has gone. Past the soft limit on open files it accepts nothing until some end: with a limit of 1,024 and 1,830 polls left behind, its health check took 14.5 s. Container runtimes that no longer raise the limit start it at 1,024. Electric's documentation names no figure; it bounds itself at 10,000 concurrent requests, which 65,536 files hold with room for its shape storage.

[`open-files.sh`](open-files.sh) raises the soft limit to 65,536, and leaves a higher one. The image build appends it to the release's `env.sh`, which the release reads at every start, so it is stated once for every target that runs these files:

| target | how it is carried |
|---|---|
| docker compose | the image |
| k8s | the image: a pod spec has no field for the limit |
| gcp (Cloud Run) | the image: a service spec has no field for it either, and Cloud Run opens [at most 25,000 files an instance](https://docs.cloud.google.com/run/quotas), which every container of the service shares |
| the docker appliance | the release's files, copied out of the image |
| the host stack | none to state: `main.ts` stands in for Electric there, and Deno raises its own soft limit to the hard one |
| Cloudflare, Deno and Pages | no Electric: the cluster answers shapes itself |

A process cannot raise its hard limit. Where that is under 65,536 Electric takes all of it and says so on stderr as it starts.

Upstream source: [Electric State at 0f404200](https://github.com/electric-sql/electric/blob/0f404200402f918a4b1596bc5c8a53479a435349/packages/sync-service/lib/electric/shapes/consumer/state.ex), under the upstream [Apache 2.0 license](https://github.com/electric-sql/electric/blob/0f404200402f918a4b1596bc5c8a53479a435349/LICENSE).
