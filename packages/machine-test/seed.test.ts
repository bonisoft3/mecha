import { assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import { parseCheckCliArgs } from "./check.ts";
import { parseCheckSqlCliArgs } from "./check-sql.ts";
import { deriveStream, reproduction, resolveSeed } from "./seed.ts";

const none = () => undefined;

Deno.test("the seed is the flag, else the environment, else the commit, else fresh", () => {
	const env = (values: Record<string, string>) => (name: string) => values[name];
	assertEquals(
		resolveSeed({ args: ["app", "--seed", "s1"], env: env({ BATTERY_SEED: "s2", GITHUB_SHA: "s3" }) }),
		{ seed: "s1", source: "flag" },
	);
	assertEquals(resolveSeed({ args: ["--seed=s1"], env: none }), { seed: "s1", source: "flag" });
	assertEquals(resolveSeed({ env: env({ BATTERY_SEED: "s2", GITHUB_SHA: "s3" }) }), { seed: "s2", source: "env" });
	assertEquals(resolveSeed({ env: env({ BATTERY_SEED: "", GITHUB_SHA: "s3" }) }), { seed: "s3", source: "commit" });
	assertEquals(resolveSeed({ env: none, fresh: () => "f" }), { seed: "f", source: "fresh" });
	assertThrows(() => resolveSeed({ args: ["--seed"], env: none }), Error, "requires a value");
	assertThrows(() => resolveSeed({ env: env({ BATTERY_SEED: "a b" }) }), Error, "not a seed");
});

Deno.test("one seed, purpose and identity draw one sequence; another label another", () => {
	const draws = (seed: string, ...labels: [string, ...string[]]) => {
		const stream = deriveStream(seed, ...labels);
		return Array.from({ length: 8 }, () => stream.int(0, 1_000_000));
	};
	assertEquals(draws("s", "tour", "deal"), draws("s", "tour", "deal"));
	assertNotEquals(draws("s", "tour", "deal"), draws("t", "tour", "deal"));
	assertNotEquals(draws("s", "tour", "deal"), draws("s", "witness", "deal"));
	assertNotEquals(draws("s", "tour", "deal"), draws("s", "tour", "spin"));
	assertEquals(deriveStream("s", "fc", "deal").seed32(), deriveStream("s", "fc", "deal").seed32());
	assertNotEquals(deriveStream("s", "fc", "deal").seed32(), deriveStream("t", "fc", "deal").seed32());
	assertThrows(() => deriveStream("s", ""), Error, "purpose");
});

Deno.test("a shuffle is a permutation and a pick is a member; ranges are checked", () => {
	const stream = deriveStream("s", "order");
	const items = Array.from({ length: 50 }, (_, i) => i);
	const shuffled = stream.shuffle(items);
	assertEquals([...shuffled].sort((a, b) => a - b), items);
	assertNotEquals(shuffled, items);
	for (let i = 0; i < 100; i++) {
		const n = stream.int(3, 5);
		assertEquals(n >= 3 && n <= 5, true);
		assertEquals(items.includes(stream.pick(items)), true);
	}
	assertThrows(() => stream.int(5, 3), Error, "range");
	assertThrows(() => stream.pick([]), Error, "nothing");
});

Deno.test("the reproduction line names the variable a rerun sets", () => {
	assertEquals(reproduction("abc"), "rerun with BATTERY_SEED=abc to reproduce");
});

Deno.test("CLI entrypoints strip --seed without shifting optional witnesses", () => {
	assertEquals(
		parseCheckCliArgs([".", "/omnishell", "out.json", "--seed=s1"]),
		{ app: ".", omnishell: "/omnishell", output: "out.json", witnesses: undefined },
	);
	assertEquals(
		parseCheckCliArgs(["--seed", "s1", ".", "/omnishell", "out.json", "roots.json"]),
		{ app: ".", omnishell: "/omnishell", output: "out.json", witnesses: "roots.json" },
	);
	assertThrows(() => parseCheckCliArgs([".", "/omnishell", "out.json", "--unknown"]), Error, "unknown flag");
	assertEquals(
		parseCheckSqlCliArgs([".", "/pronto", "/omnishell", "out.json", "--native", "--replay=sql.json", "--seed", "s1"]),
		{
			app: ".",
			pronto: "/pronto",
			omnishell: "/omnishell",
			output: "out.json",
			witnesses: undefined,
			native: true,
			replayPath: "sql.json",
		},
	);
	assertThrows(() => parseCheckSqlCliArgs([".", "/pronto", "/omnishell", "out.json", "--seed"]), Error, "requires a value");
});

Deno.test("the reducer runner accepts both Pronto path flag forms", () => {
	const args = ["app", "shell", "report"];
	assertEquals(parseCheckCliArgs([...args, "--pronto", "dir"]).pronto, "dir");
	assertEquals(parseCheckCliArgs([...args, "--pronto=dir"]).pronto, "dir");
	assertThrows(() => parseCheckCliArgs([...args, "--pronto="]), Error, "requires a value");
});
