import { generateSealKey } from "./seal.ts";

// Existing deployments may need to rotate before their last RSA-only page closes.
if (Deno.args.length > 1 || (Deno.args.length === 1 && Deno.args[0] !== "--rsa")) throw new Error("usage: deno run seal-key.ts [--rsa]");
console.log(await generateSealKey(Deno.args.length ? "RSA" : "X-Wing"));
