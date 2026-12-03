import { assertEquals, assertThrows } from "@std/assert";
import { expand, references } from "./expand.ts";

const env = { HOST: "api.example", HOST_v2: "v2.example", EMPTY: "", KEY: "k-1" };

Deno.test("$NAME and ${NAME} read the environment", () => {
  for (const [given, want] of [
    ["https://$HOST/x", "https://api.example/x"],
    ["https://${HOST}/x", "https://api.example/x"],
    ["${HOST}${KEY}", "api.examplek-1"],
    ["$HOST.$KEY", "api.example.k-1"],
    ["${EMPTY}", ""],
    ["plain", "plain"],
  ]) assertEquals(expand(given, env), want, given);
});

// POSIX takes the longest name: `$HOST_v2` is HOST_v2, never HOST then "_v2".
// The braces are how a name ends early.
Deno.test("a bare name is the longest one", () => {
  assertEquals(expand("$HOST_v2", env), "v2.example");
  assertEquals(expand("${HOST}_v2", env), "api.example_v2");
});

Deno.test("${NAME:-default} takes the default when the variable is unset or empty", () => {
  for (const [given, want] of [
    ["${MISSING:-fallback}", "fallback"],
    ["${EMPTY:-fallback}", "fallback"],
    ["${HOST:-fallback}", "api.example"],
    ["${MISSING:-}", ""],
    ["${MISSING:-a b:c/d}", "a b:c/d"],
  ]) assertEquals(expand(given, env), want, given);
});

// Compose's escape, and its reading of a `$` that starts no name: prices and
// patterns pass through untouched.
Deno.test("$$ is a dollar and a lone $ stays literal", () => {
  for (const [given, want] of [
    ["$$HOST", "$HOST"],
    ["$${HOST}", "${HOST}"],
    ["$5", "$5"],
    ["a$", "a$"],
    ["$-x", "$-x"],
  ]) assertEquals(expand(given, env), want, given);
});

// Compose substitutes an empty string and warns; a copy missing a key it was
// told to read must not start.
Deno.test("an unset variable with no default refuses, naming where it was read", () => {
  assertThrows(() => expand({ sink: { secret: "$PRODIGI_KEY" } }, env), Error, "PRODIGI_KEY is not set (sink.secret)");
  assertThrows(() => expand(["${PRODIGI_KEY}"], env), Error, "PRODIGI_KEY is not set ([0])");
  assertThrows(() => expand("$constructor", env), Error, "constructor is not set");
});

// Every other form of the shell's is refused rather than half-supported: the
// alternate value `:+` is the "else" that makes compose files hard to read.
Deno.test("only $NAME, ${NAME} and ${NAME:-default} are accepted", () => {
  for (const bad of ["${HOST:+x}", "${HOST-x}", "${HOST:?x}", "${HOST:=x}", "${#HOST}", "${1}", "${}", "${HOST", "${MISSING:-${HOST}}", "${MISSING:-$HOST}"]) {
    assertThrows(() => expand(bad, env), Error, "write $NAME, ${NAME} or ${NAME:-default}", bad);
  }
});

Deno.test("only string values are expanded; keys, numbers, booleans and null pass", () => {
  const given = { "$HOST": "$HOST", n: 5, b: true, z: null, list: ["${KEY}", 1] };
  assertEquals(expand(given, env), { "$HOST": "api.example", n: 5, b: true, z: null, list: ["k-1", 1] });
});

Deno.test("the result is frozen and the input is left as it was", () => {
  const given = { a: { b: ["$KEY"] } };
  const out = expand(given, env) as { a: { b: string[] } };
  assertEquals(given, { a: { b: ["$KEY"] } });
  assertEquals([Object.isFrozen(out), Object.isFrozen(out.a), Object.isFrozen(out.a.b)], [true, true, true]);
});

// verify and the publish ask a deployment for the variables its references
// require by name; a `$$` is a dollar, and a defaulted one is no requirement.
Deno.test("a string's references name their variables once, required where any names no default", () => {
  assertEquals(references("${A}${B:-x}$C-$$D $$$E ${A:-y} ${B}"), [
    { name: "A", required: true },
    { name: "B", required: true },
    { name: "C", required: true },
    { name: "E", required: true },
  ]);
  assertEquals(references("${BRIDGE_X_URL:-http://x:8080} $$HOME"), [{ name: "BRIDGE_X_URL", required: false }]);
  assertEquals(references("https://api.example"), []);
});
