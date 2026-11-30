# On-demand acquisition

Mecha batches compatible same-shape reads through a pure wave reducer and
self-contained `stepWave` driver inside `@mecha/client` (`acquisition-reducer.js`
and `acquisition-driver.ts`). Mecha exports `stepWave`, `acquisitionReducer`
and the `WaveStep` type for verification harnesses without importing Omnishell.

## Ownership

TanStack owns installed rows and their receipt metadata. Electric's local snapshot
receipt carries physical request identity and row count into the same transaction
as the rows. No response clone or second JSON parse obtains the count, and Mecha
has no independently maintained complete-predicate cache.

The pure reducer seals membership, groups bounded demands, derives individual
refills when a group saturates or crosses a reset, and produces terminal outcomes.
The chart settles a wave only after all physical requests have terminated.
Canceling every recipient does not release unfinished installation work. Cancellation
after acceptance cannot retract committed rows. The host transition is synchronous;
Mecha's driver performs fetch effects and supplies their eventual outcomes.

The admission queue, timer, Promise resolvers, AbortSignals and original errors
remain capabilities outside the replayable record. Replay reproduces decisions;
it does not authorize reissuing external effects. The completion fence is retained:
completed receipt facts cannot describe work still in flight.

## Transport priority

Electric `live=true` requests that carry no subset demand use Fetch's `low`
priority hint. They wait for future changes, including server-read invalidation;
initial snapshots and subset requests retain their normal priority because they
supply rows needed to render. The hint changes neither stream lifetime nor
readiness, receipt admission or transaction acknowledgements. HTTP/2 remains
necessary for multiplexing ([[proxy]]).

## Coverage and retention

For an in-memory collection, the pure receipt reader can certify an exhausted,
zero-offset, non-cursor acquisition of the current generation. Every requested
predicate branch must be covered. Refetch and aborted demands bypass this shortcut.
Readiness uses applied metadata; staged metadata alone cannot prove visible rows.
Reset stages the next generation before truncation so old applied receipts cannot
certify work while replacement is incomplete.

**Persisted collections never use this shortcut.** Their receipt metadata may be
restored before the corresponding subset rows. TanStack persistence owns demand
restoration, coverage, cache claims and retention checks, so those loads must reach
its existing lifecycle. Checking receipt row counts against a second client cache
would merely create another owner of the same facts.

A regression acquires A and B, closes SQLite, reopens and restores only A. B's
receipt is present while B's row is absent. Its read must reach persistence and
restore B, rather than return synchronously on that receipt. Further tests cover
expired cache claims, JSON hydration, temporary network loss, clean disk reopen,
reset after reopen, and separate principal namespaces.

Guest namespaces belong to one device. Switching principals requires retiring the
old client and isolating collection/storage identities. These tests do not certify
mutating authentication under an existing collection or prove backend RLS policy.
The browser regression uses the real shell, renderer, bundled client and service
worker with a fixture identity/shape service. It holds A's subset response, promotes
to B through the shell's sign-in flow, verifies B acquires its own same-key row,
and only then releases A's response. Navigation and reload must retain only B's
value. The document reload retires A's client; this is not hot identity mutation.

The fixture declares a private owner policy as well as transport-scoped rows.
Omnishell separates acquisition completeness from display visibility, as described
in [[../../../plugins/omnishell/docs/data#A table read lazily|lazy reads]]. This
covers filtered, uncapped private reads; capped private queries, private embeds
and on-demand grant-family unions remain unsupported. Real provider integration,
backend RLS, process crash recovery and arbitrary storage corruption remain outside
these guarantees.

## Packaging and validation

`packages/client/runtime` pins the patched DB, Electric adapter and Electric SDK.
The relocated build helper installs and links all three. Workspace installs use
the same patches; otherwise Node tests can accidentally exercise an unpatched
transport even when the browser bundle is correct. The SQLite forwarding patch
is pinned in the workspace for the maintained disk tests; SQLite is a client dev
dependency and is not added to the browser bundle.

Omnishell's ordinary data store supplies the host. Its normal vendor bundler and
release preparation carry the same modules; there is no browser interception or
feature switch selecting a second coalescer. The renderer's DOM update machinery,
SSR admission and progressive rendering policy are unchanged.

The unchanged acquisition conformance cases run through a native-metadata test
adapter. Generated histories execute the production reducer in the Jessie cage.
The store smoke suite uses the normal vendor bundle.


## Maintained regression suites

From the repository root:

```sh
mise x -- pnpm install --frozen-lockfile
mise x -- pnpm --filter @mecha/client test
mise x -- deno test -A --no-check --config plugins/omnishell/test/deno.json plugins/omnishell/test/acquisition-model.test.ts
mise x -- deno test -A --no-check --config plugins/omnishell/playwright-tests/deno.json --lock plugins/omnishell/playwright-tests/deno.lock --frozen plugins/omnishell/playwright-tests/recovery.pw.ts
```

The client suite discovers `src` and `test`, excluding archived experiments.
Its receipt, coverage, wave-driver, hydration and SQLite tests use workspace
packages and the production Omnishell machine host. The SQLite native dependency
is explicitly allowed to build. Generated Jessie histories are also discovered
by Omnishell's ordinary `test` command; principal handoff cases run in `test:pw`.

The supported dependency contract is the pinned pnpm patches. Upstream adoption
is not a prerequisite for this branch.
