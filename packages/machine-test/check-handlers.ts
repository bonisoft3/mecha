import { deepStrictEqual } from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { appSuite } from "./battery-deno.ts";
import { oracleCases } from "./oracle.ts";
import { batterySeed, deriveStream } from "./seed.ts";

type Handler = { src: string; input: "codepoints" | "iso-date"; output: "boolean" | "iso-date" } &
	({ event: string } | { item: string });

function decode(codec: Handler["input"] | Handler["output"], values: number[]) {
	if (codec === "codepoints") return String.fromCodePoint(...values);
	if (codec === "boolean" && values.length === 1 && [0, 1].includes(values[0])) return Boolean(values[0]);
	if (codec === "iso-date" && values.length === 3) return values.map((n, i) => String(n).padStart(i ? 2 : 4, "0")).join("-");
	throw Error(`Invalid ${codec} observation [${values}]`);
}

const [omnishell, app] = Deno.args;
const host = (file: string) => pathToFileURL(resolve(omnishell, "interpreter", file)).href;
await import(host("vendor/ses.umd.min.js"));
const { evaluateHandler } = await import(host("jessie.js"));
const suite = appSuite(app, pathToFileURL(Deno.cwd() + "/"));
const { oracles } = JSON.parse(await Deno.readTextFile(".pronto/check-inputs.json"));
const requested = Deno.env.get("MECHA_GENERATED_FUEL") || "64";
const fuel = requested === "max" ? Number.MAX_SAFE_INTEGER : Number(requested);
if (!Number.isSafeInteger(fuel) || fuel < 0) throw Error("Invalid generated fuel budget");
const { seed } = batterySeed();
for (const [id, binding] of Object.entries<Handler>(oracles.handler)) {
	const cases = await oracleCases(".", id);
	if (!fuel) continue;
	const handler = await evaluateHandler(await Deno.readTextFile(binding.src));
	const selected = deriveStream(seed, "inputs", id).shuffle([...cases]).reverse().slice(0, fuel);
	const test = suite({ id, host: "omnishell", origin: "generated", budget: selected.length });
	for (const [key, expected] of selected) {
		const value = decode(binding.input, JSON.parse(key));
		const args = "item" in binding ? { context: { items: [{ [binding.item]: value }] } } : { event: { [binding.event]: value } };
		test(JSON.stringify(value), () => deepStrictEqual(handler(args), decode(binding.output, expected)));
	}
}
