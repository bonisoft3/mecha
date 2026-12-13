import { assertRejects } from "jsr:@std/assert@1.0.11";
import { attachNative } from "./native.ts";

Deno.test("the native proof attaches to a PostgreSQL address and nothing else", async () => {
	await assertRejects(
		() => attachNative("https://database:5432/app"),
		Error,
		"native database address must be a postgres URL",
	);
	// Dropped silently, `sslmode=require` would connect in the clear.
	await assertRejects(
		() => attachNative("postgres://postgres:pw@database:5432/app?sslmode=require"),
		Error,
		"carries connection options",
	);
});
