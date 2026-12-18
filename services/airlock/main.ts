// Airlock: loads effects.json and admits every handler, dying on one it
// refuses, reads the deployment it runs as (config.ts), holds this process's
// liveness, and runs every external effect a guard enqueues to an outcome
// (airlock.ts). Port 9997 opens once all of that is up: the cluster's
// healthcheck, and the ticker's wake, which GETs /healthz so that a cluster
// scaled to zero brings this process up for what a guard enqueued meanwhile.

import pg from "pg";
import { hold, start } from "./airlock.ts";
import { daprBlobs, s3Blobs } from "./blobs.ts";
import { load, reaches } from "./config.ts";
import { admitAll, meshTransport, tieredTransport } from "./handler.ts";
import { parseReads } from "./read.ts";
import { refuseDevKey, sealKeys, sealLocal } from "./seal.ts";

function required(name: string): string {
  const value = Deno.env.get(name);
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

if (import.meta.main) {
  const connectionString = required("DATABASE_URL");
  const mesh = required("MESH_URL");
  const dir = required("AIRLOCK_DIR");
  const { effects, handlers } = await admitAll(`${dir}/effects.json`, dir);
  const reads = parseReads(await Deno.readTextFile(`${dir}/effects.json`));
  // The deployment this airlock runs as, whose sinks settle an effect it does
  // not reach: every effect and read is held to naming one here, not at its
  // first run.
  const deployment = await load(`${dir}/config.json`, Deno.env.toObject());
  for (const name of [...Object.keys(effects), ...Object.keys(reads)]) {
    if (!Object.hasOwn(deployment.effects, name)) throw new Error(`deployment ${deployment.name} names no sink for effect ${name}: generate the app`);
  }
  // Read once here and handed to the handler at each call; written nowhere, not
  // the manifest and not the ledger. An effect the deployment does not reach
  // settles without a call, so a sandbox holds none of its keys.
  const reached = <T>(all: Record<string, T>) => Object.entries(all).filter(([name]) => reaches(deployment, name));
  const secrets = Object.fromEntries(
    reached(effects).map(([name, e]) => [name, Object.fromEntries((e.secrets ?? []).map((s) => [s, required(s)]))]),
  );
  // The credential a sink reads from a header: read here, added by the host
  // to each call, and handed to no handler.
  const headerValue = (name: string) => {
    const value = required(name);
    if (!/^[\x21-\x7e]+$/.test(value)) throw new Error(`${name}: a header value is visible ASCII with no space; a mounted file's trailing newline is the usual cause`);
    return value;
  };
  const headers = Object.fromEntries(
    [...reached(effects), ...reached(reads)].map(([name, e]) => [
      name,
      e.credential === undefined ? {} : { [e.credential.header]: `${e.credential.scheme === undefined ? "" : e.credential.scheme + " "}${headerValue(e.credential.secret)}` },
    ]),
  );
  // The key a secret field is sealed to, where an effect reads one, and the
  // one a rotation replaced, kept for what was sealed to it (seal.ts).
  const seal = Object.values(effects).some((e) => e.secretFields?.length)
    ? refuseDevKey(await sealKeys(required("AIRLOCK_SEAL_KEY"), Deno.env.get("AIRLOCK_SEAL_KEY_PREVIOUS") || undefined), sealLocal(Deno.env))
    : undefined;
  const db = new pg.Pool({ connectionString });
  const { key } = await hold(connectionString);
  // Set where the cluster has a blob plane: the URL a stored key is served at.
  const blobUrl = Deno.env.get("BLOB_URL") || undefined;
  const blobsS3Url = Deno.env.get("BLOBS_S3_URL") || undefined;
  if (blobsS3Url !== undefined && blobUrl === undefined) throw new Error("BLOB_URL is required when BLOBS_S3_URL is set");
  const blobs = blobUrl === undefined ? undefined : blobsS3Url !== undefined ? s3Blobs(blobsS3Url, blobUrl) : daprBlobs(mesh, blobUrl);
  // A release with no origin yet runs every effect that does not link back.
  const origin = Deno.env.get("ORIGIN");
  const runner = await start({ connectionString, db, effects, handlers, transport: tieredTransport(deployment, meshTransport(mesh)), secrets, headers, blobs, origin, deployment, reads, mesh, seal }, key);
  Deno.serve({ hostname: Deno.env.get("SAYT_PLATFORM") === "host" ? "127.0.0.1" : "0.0.0.0", port: Number(Deno.env.get("PORT") || 9997), onListen() {} }, (req) => new Response(null, { status: new URL(req.url).pathname === "/healthz" ? 204 : 404 }));
  await runner.promise;
  // On a signal Graphile returns its jobs and ends the process itself; a
  // worker that stops otherwise has nothing left to run.
  throw new Error("the airlock's worker stopped");
}
