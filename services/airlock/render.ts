// Writes the airlock daprd's HTTPEndpoints for the running deployment into
// the directory daprd loads them from, before daprd starts: one per effect it
// reaches, at the URL its config.json section names, expanded from this
// environment and checked (config.ts expandedSink). The directory is the
// endpoints' alone and is written afresh, so none an earlier start rendered
// outlives it. Only the effects are expanded, so the daprd holds no variable
// another reader of the section needs.
//
// A runtime that runs one target alone names it, and a deployment on another
// is refused before daprd starts.
//
//   deno run --allow-read --allow-write=<dir> --allow-env render.ts <config.json> <dir> [target]

import { endpoints, expandedSink, load } from "./config.ts";

if (import.meta.main) {
  const [builtIn, dir, target, ...rest] = Deno.args;
  if (builtIn === undefined || dir === undefined || rest.length > 0) throw new Error("usage: render.ts <config.json> <dir> [target]");
  const env = Deno.env.toObject();
  const deployment = await load(builtIn, env, target);
  const files = endpoints(Object.fromEntries(Object.entries(deployment.effects).map(([name, s]) => [name, expandedSink(name, s, env)])));
  await Deno.remove(dir, { recursive: true }).catch((e) => e instanceof Deno.errors.NotFound ? undefined : Promise.reject(e));
  await Deno.mkdir(dir);
  for (const [file, text] of Object.entries(files)) await Deno.writeTextFile(`${dir}/${file}`, text);
}
