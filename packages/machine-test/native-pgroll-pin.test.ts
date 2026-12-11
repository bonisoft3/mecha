// What the native pgroll replay reads before it touches Docker: the pinned
// image and the migration names it accepts.
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import { BASELINE, ledgerName, pgrollImage } from "./native-pgroll.ts";

const DIGEST = "a".repeat(64);

Deno.test("the pgroll image is the one bayt.cue pins, by digest", async () => {
	const bayt = await Deno.readTextFile(new URL("../../bayt.cue", import.meta.url));
	assert(/^ghcr\.io\/xataio\/pgroll:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/.test(pgrollImage(bayt)));
});

Deno.test("only the _pgroll declaration pins the image, not a mention of one", () => {
	const text = `// the _pgroll: "ghcr.io/xataio/pgroll:v0.0.1@sha256:${"b".repeat(64)}" once\n  _pgroll: "ghcr.io/xataio/pgroll:v9.9.9@sha256:${DIGEST}"\n_pgroll:  "ghcr.io/xataio/pgroll:v1.2.3@sha256:${DIGEST}"\n`;
	assertEquals(pgrollImage(text), `ghcr.io/xataio/pgroll:v1.2.3@sha256:${DIGEST}`);
	assertThrows(() => pgrollImage('_pgroll: "ghcr.io/xataio/pgroll:v1.2.3"'), Error, "pins no pgroll image");
});

Deno.test("a migration name is pgroll's ledger name, and nothing else", () => {
	assertEquals(ledgerName("01_game_depth.json"), "01_game_depth");
	assertEquals(ledgerName("01_game_depth"), "01_game_depth");
	for (const bad of ["../x.json", "a'b.json", "A_b.json", "_x.json", "x y.json", `${BASELINE}.json`, ".json"]) {
		assertThrows(() => ledgerName(bad), Error, "not a valid pgroll migration name");
	}
});
