// deno-lint-ignore no-import-prefix
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { type LiveAnswer, liveHandler } from "./live.ts";

/** An Electric whose polls each wait until the test answers or the caller aborts. */
function electric() {
  const open = new Map<string, { url: URL; authorization: string | null; answer: (res: Response) => void }>();
  let asked = 0;
  const aborted: string[] = [];
  const fetcher = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    const table = url.searchParams.get("table")!;
    return new Promise<Response>((resolve, reject) => {
      let held = true;
      asked++;
      open.set(table, { url, authorization: new Headers(init?.headers).get("authorization"), answer: (res) => { held = false; resolve(res); } });
      init?.signal?.addEventListener("abort", () => {
        if (!held) return;
        aborted.push(table);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;
  return { open, aborted, fetcher, asked: () => asked };
}

const admits = () => Promise.resolve(new Response("{}", { status: 200 }));
const ask = (polls: unknown) =>
  new Request("http://auth:9999/auth/shape/live", { method: "POST", body: JSON.stringify({ polls }) });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
const answersOf = async (res: Response) => (await res.json()).answers as LiveAnswer[];

Deno.test("answers the polls that have data and keeps the rest open at Electric", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 20 });
  const pending = live(ask([
    { id: "1", query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "Bearer n" },
    { id: "2", query: "table=item&where=b&offset=0_0&handle=h&live=true", authorization: "Bearer i" },
    { id: "3", query: "table=tag&where=c&offset=0_0&handle=h&live=true", authorization: "Bearer t" },
  ]));
  await settle();
  // The secret is the door's to add, and it rides every poll that passed.
  assertEquals(e.open.get("note")!.url.searchParams.get("secret"), "s3");
  // The host tier's stand-in for Electric reads the subject from the token.
  assertEquals(e.open.get("note")!.authorization, "Bearer n");
  e.open.get("note")!.answer(new Response("[1]", { headers: { "electric-offset": "0_1", "x-internal": "kept back" } }));
  // A second shape of the same transaction lands within the linger.
  await settle();
  e.open.get("tag")!.answer(new Response("[3]", { headers: { "electric-offset": "0_7" } }));
  const answers = await answersOf(await pending);
  assertEquals(answers.map((a) => [a.id, a.status, a.body, a.headers["electric-offset"]]), [["1", 200, "[1]", "0_1"], ["3", 200, "[3]", "0_7"]]);
  assertEquals(answers[0].headers["x-internal"], undefined);
  assertEquals(e.aborted, []);
});

Deno.test("a poll the gate refuses is answered as refused and never reaches Electric", async () => {
  const e = electric();
  const verify = (_method: string, uri: string) =>
    Promise.resolve(uri.includes("table=secret") ? new Response(`{"error":"where not authorized"}`, { status: 403 }) : new Response("{}"));
  const live = liveHandler({ verify, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0 });
  const answers = await answersOf(await live(ask([
    { id: "1", query: "table=secret&where=true&offset=0_0&handle=h&live=true", authorization: "Bearer x" },
    { id: "2", query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "Bearer n" },
  ])));
  assertEquals(answers, [{ id: "1", status: 403, headers: { "content-type": "application/json" }, body: `{"error":"where not authorized"}`, refused: true }]);
  assertEquals(e.open.has("secret"), false);
});

// A snapshot is as large as its table and a stream has no end, and a batch
// answers many at once: `live=true` on either is still not a poll.
Deno.test("only a long poll is held", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0 });
  const not = [
    "table=note&where=a&offset=-1",
    "table=note&where=a&offset=-1&live=true",
    "table=note&where=a&offset=now&handle=h&live=true",
    "table=note&where=a&offset=0_0&live=true",
    "table=note&where=a&offset=0_0&handle=h&live=true&live_sse=true",
    "table=note&where=a&offset=0_0&handle=h&live=true&experimental_live_sse=true",
    `table=note&where=a&offset=0_0&handle=h&live=true&subset__where=${encodeURIComponent('"id" = $1')}`,
  ];
  const answers = await answersOf(await live(ask(not.map((query, i) => ({ id: String(i), query, authorization: "" })))));
  assertEquals(answers.map((a) => a.status), not.map(() => 400));
  assertEquals(e.open.size, 0);
});

// Electric's 5xx quotes Postgres, which the door replaces with a fixed body.
Deno.test("an upstream failure keeps its status and loses its text", async () => {
  const fetcher = (() => Promise.resolve(new Response("ERROR: relation secret_table", { status: 503, headers: { "retry-after": "2" } }))) as typeof fetch;
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher, lingerMs: 0 });
  const [answer] = await answersOf(await live(ask([{ id: "1", query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "" }])));
  assertEquals([answer.status, answer.headers["retry-after"], answer.body], [503, "2", `{"error":"sync unavailable"}`]);
});

const NOTE = { query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "Bearer n" };
const ITEM = { query: "table=item&where=b&offset=0_0&handle=h&live=true", authorization: "Bearer i" };
/** A request the page may leave. */
const leaving = (polls: unknown) => {
  const gone = new AbortController();
  return { req: new Request(ask(polls), { signal: gone.signal }), leave: () => gone.abort() };
};

// Regression: every answer, and every shape that joined, opened all of the
// page's polls again, and Electric kept each one left for the rest of its
// 20 s: 120 shapes with one change a second held some 2,100 connections.
Deno.test("the page's next request finds the polls the last one left", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0 });
  const first = live(ask([{ id: "1", ...NOTE }, { id: "2", ...ITEM }]));
  await settle();
  e.open.get("note")!.answer(new Response("[1]"));
  assertEquals((await answersOf(await first)).map((a) => a.id), ["1"]);
  const second = leaving([{ id: "3", ...NOTE, query: NOTE.query.replace("0_0", "0_1") }, { id: "2", ...ITEM }]);
  const replaced = live(second.req);
  await settle();
  second.leave();
  assertEquals((await replaced).status, 499);
  const third = live(ask([{ id: "2", ...ITEM }]));
  await settle();
  assertEquals([e.asked(), e.aborted], [3, []]);
  e.open.get("item")!.answer(new Response("[2]"));
  assertEquals((await answersOf(await third)).map((a) => [a.id, a.body]), [["2", "[2]"]]);
});

// A session revoked, or a grant withdrawn, while its poll was held.
Deno.test("a poll the gate no longer admits is refused, though it is held and answered", async () => {
  const e = electric();
  let admitted = true;
  let judged = 0;
  const verify = () => (judged++, Promise.resolve(new Response("{}", { status: admitted ? 200 : 401 })));
  const live = liveHandler({ verify, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 20 });
  const first = leaving([{ id: "1", ...NOTE }]);
  const left = live(first.req);
  await settle();
  first.leave();
  await left;
  admitted = false;
  const second = live(ask([{ id: "2", ...NOTE }]));
  await settle();
  e.open.get("note")!.answer(new Response("[1]"));
  assertEquals((await answersOf(await second)).map((a) => [a.status, a.refused, a.body]), [[401, true, "{}"]]);
  assertEquals([judged, e.asked()], [2, 1]);
});

// Regression: a whole and an app_shape_key shape state no reader in their
// predicate, so Electric went on answering a poll opened before the grant was
// withdrawn, and a row written after reached a reader the gate refuses.
Deno.test("an answer is judged once it is here, in the request that held it throughout", async () => {
  const e = electric();
  const withdrawn = new Set<string>();
  // The other shape's answer comes while the first is judged.
  let judging = () => Promise.resolve();
  const verify = async (_method: string, uri: string) => {
    await judging();
    return ([...withdrawn].some((t) => uri.includes(t)) ? new Response(`{"error":"whole not admitted"}`, { status: 403 }) : new Response("{}"));
  };
  const live = liveHandler({ verify, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0, answerBytes: 12 });
  const pending = live(ask([{ id: "1", ...NOTE }, { id: "2", ...NOTE }, { id: "3", ...ITEM }]));
  await settle();
  withdrawn.add("table=note").add("table=item");
  judging = () => {
    e.open.get("item")!.answer(new Response("[2]"));
    return settle();
  };
  e.open.get("note")!.answer(new Response("[1,2,3]"));
  const refused = { status: 403, headers: { "content-type": "application/json" }, body: `{"error":"whole not admitted"}`, refused: true as const };
  assertEquals(await answersOf(await pending), [{ id: "1", ...refused }, { id: "2", ...refused }]);
});

Deno.test("an answer is judged once it is here, for a poll an earlier request opened", async () => {
  const e = electric();
  let admitted = true;
  const verify = () => Promise.resolve(new Response("{}", { status: admitted ? 200 : 403 }));
  const live = liveHandler({ verify, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0 });
  const first = leaving([{ id: "1", ...NOTE }]);
  const left = live(first.req);
  await settle();
  first.leave();
  await left;
  const second = live(ask([{ id: "2", ...NOTE }]));
  await settle();
  admitted = false;
  e.open.get("note")!.answer(new Response("[1]"));
  assertEquals((await answersOf(await second)).map((a) => [a.status, a.refused, a.body]), [[403, true, "{}"]]);
  assertEquals(e.asked(), 1);
});

// The host tier's stand-in for Electric answers by the token's subject, so
// one query under two tokens is two polls.
Deno.test("a held poll's answer reaches no other token", async () => {
  const asked: string[] = [];
  const answer: (() => void)[] = [];
  const fetcher = ((_url: string, init: RequestInit) => {
    const token = new Headers(init.headers).get("authorization")!;
    asked.push(token);
    return new Promise<Response>((resolve) => answer.push(() => resolve(new Response(`rows of ${token}`))));
  }) as unknown as typeof fetch;
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher, lingerMs: 0 });
  const first = leaving([{ id: "1", ...NOTE, authorization: "Bearer ana" }]);
  const left = live(first.req);
  await settle();
  first.leave();
  await left;
  const second = live(ask([{ id: "1", ...NOTE, authorization: "Bearer bo" }]));
  await settle();
  for (const go of answer) go();
  assertEquals((await answersOf(await second)).map((a) => a.body), ["rows of Bearer bo"]);
  assertEquals(asked, ["Bearer ana", "Bearer bo"]);
});

Deno.test("two requests waiting on one poll are both answered", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0 });
  const [first, second] = [live(ask([{ id: "1", ...NOTE }])), live(ask([{ id: "2", ...NOTE }]))];
  await settle();
  assertEquals(e.asked(), 1);
  e.open.get("note")!.answer(new Response("[1]"));
  assertEquals([await answersOf(await first), await answersOf(await second)].flat().map((a) => [a.id, a.body]), [["1", "[1]"], ["2", "[1]"]]);
});

// The page still states the offset the lost answer was for.
Deno.test("an answer a request left before it was told is asked of Electric again", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 1000 });
  const first = leaving([{ id: "1", ...NOTE }, { id: "2", ...ITEM }]);
  const left = live(first.req);
  await settle();
  e.open.get("note")!.answer(new Response("[1]"));
  await settle();
  first.leave();
  assertEquals((await left).status, 499);
  const second = live(ask([{ id: "1", ...NOTE }]));
  await settle();
  assertEquals(e.asked(), 3);
  e.open.get("note")!.answer(new Response("[1,2]"));
  assertEquals((await answersOf(await second)).map((a) => a.body), ["[1,2]"]);
});

Deno.test("every request waiting on a poll that fails hears it, and the next asks again", async () => {
  let down = true;
  let fail!: () => void;
  const fetcher = (() => down
    ? new Promise<Response>((_, reject) => { fail = () => reject(new TypeError("reset")); })
    : Promise.resolve(new Response("[1]"))) as unknown as typeof fetch;
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher, lingerMs: 0 });
  const both = [live(ask([{ id: "1", ...NOTE }])), live(ask([{ id: "1", ...NOTE }]))];
  const heard = Promise.all(both.map((res) => assertRejects(() => res, Error, "Electric could not be reached")));
  await settle();
  fail();
  await heard;
  down = false;
  assertEquals((await answersOf(await live(ask([{ id: "1", ...NOTE }])))).map((a) => a.body), ["[1]"]);
});

Deno.test("refuses a batch that is no list of polls, or repeats an id", async () => {
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: electric().fetcher });
  for (const polls of [[], "x", [{ id: "1", query: 1, authorization: "" }], [{ id: "1", query: "", authorization: "" }, { id: "1", query: "", authorization: "" }]]) {
    assertEquals((await live(ask(polls))).status, 400);
  }
});

Deno.test("reads no further than a batch's bound", async () => {
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: electric().fetcher });
  const res = await live(ask([{ id: "1", query: "x".repeat(5 * 1024 * 1024), authorization: "" }]));
  assertEquals(res.status, 413);
});

// Deno's fetch error carries the address it failed at, and whoever catches
// what this raises writes it down. It says why all the same: with only the
// error's name kept, a stream the host tier's Electric refused could not be
// told from an Electric that was down.
Deno.test("an unreachable Electric fails the request, saying why without naming its address", async () => {
  const fetcher = (() => Promise.reject(new TypeError("error sending request for url (http://electric:3000/v1/shape?secret=s3)", { cause: new Error("stream error received: refused stream") }))) as typeof fetch;
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher, lingerMs: 0 });
  const error = await assertRejects(() => live(ask([{ id: "1", query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "" }])), Error, "Electric could not be reached (TypeError: error sending request for url (…): Error: stream error received: refused stream)");
  assertEquals([error.message.includes("s3"), error.message.includes("electric:3000"), error.cause], [false, false, undefined]);
});

// Passed on as the poll's own refusal, a secret this service holds wrong
// would read to every page as a token to renew, for ever.
Deno.test("an Electric that refuses the secret fails the request", async () => {
  const fetcher = (() => Promise.resolve(new Response(`{"message":"Unauthorized"}`, { status: 401 }))) as typeof fetch;
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "wrong", fetcher, lingerMs: 0 });
  await assertRejects(() => live(ask([{ id: "1", query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "" }])), Error, "ELECTRIC_SECRET");
});

// The gate's own failure is not Electric's absence.
Deno.test("a gate that fails fails the request", async () => {
  const verify = () => Promise.reject(new Error("the database is gone"));
  const live = liveHandler({ verify, electricUrl: "http://electric:3000", secret: "s3", fetcher: electric().fetcher, lingerMs: 0 });
  await assertRejects(() => live(ask([{ id: "1", query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "" }])), Error, "the database is gone");
});

// A request of one poll a thousand times over is one question of the gate
// and one request held.
Deno.test("a poll stated twice is judged and held once, and answers both", async () => {
  const e = electric();
  let judged = 0;
  const verify = () => (judged++, admits());
  const live = liveHandler({ verify, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0 });
  const same = { query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "Bearer n" };
  const pending = live(ask([{ id: "1", ...same }, { id: "2", ...same }, { id: "3", ...same, authorization: "Bearer other" }]));
  await settle();
  assertEquals([judged, e.asked()], [2, 2]);
  e.open.get("note")!.answer(new Response("[1]"));
  const answers = await answersOf(await pending);
  assertEquals(answers.map((a) => a.body), answers.map(() => "[1]"));
});

// A poll far behind is answered with a chunk of the log.
Deno.test("an answer past what one response carries is left for the page's next request", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 20, answerBytes: 10 });
  const pending = live(ask([
    { id: "1", query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "" },
    { id: "2", query: "table=item&where=b&offset=0_0&handle=h&live=true", authorization: "" },
  ]));
  await settle();
  e.open.get("note")!.answer(new Response("123456"));
  await settle();
  e.open.get("item")!.answer(new Response("7890123"));
  assertEquals((await answersOf(await pending)).map((a) => a.id), ["1"]);
});

// Answers that arrive together are read together, each seeing the others' bytes.
Deno.test("answers arriving at once share what one response carries", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 20, answerBytes: 10 });
  const pending = live(ask(["note", "item", "tag"].map((t, i) => ({ id: String(i), query: `table=${t}&where=a&offset=0_0&handle=h&live=true`, authorization: "" }))));
  await settle();
  for (const t of ["note", "item", "tag"]) e.open.get(t)!.answer(new Response("12345678"));
  assertEquals((await answersOf(await pending)).length, 1);
});

// Read once, a poll stated a thousand times is still written a thousand.
Deno.test("a poll stated twice weighs twice in the response", async () => {
  const e = electric();
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher, lingerMs: 0, answerBytes: 10 });
  const same = { query: "table=note&where=a&offset=0_0&handle=h&live=true", authorization: "" };
  const pending = live(ask([{ id: "1", ...same }, { id: "2", ...same }, { id: "3", ...same }]));
  await settle();
  e.open.get("note")!.answer(new Response("123456"));
  assertEquals((await answersOf(await pending)).length, 1);
});

// Answered while the gate still judged the rest, a request left its questions
// of Postgres running with nothing waiting on them, a thousand per request.
Deno.test("every poll is judged before the request is answered", async () => {
  let judging = 0, most = 0, judged = 0;
  const verify = async (_method: string, uri: string) => {
    most = Math.max(most, ++judging);
    await new Promise((resolve) => setTimeout(resolve, 2));
    judging--;
    judged++;
    return uri.includes("table=t0&") ? new Response("{}", { status: 403 }) : new Response("{}");
  };
  const live = liveHandler({ verify, electricUrl: "http://electric:3000", secret: "s3", fetcher: electric().fetcher, lingerMs: 0 });
  const asked = Array.from({ length: 40 }, (_, i) => ({ id: String(i), query: `table=t${i}&where=a&offset=0_0&handle=h&live=true`, authorization: "" }));
  const answers = await answersOf(await live(ask(asked)));
  assertEquals([answers.map((a) => a.id), judged, most <= 16], [["0"], 40, true]);
});

// Cut off as the response went, a large answer was read from its start by
// every request after, for as long as anything else answered meanwhile.
Deno.test("an answer on its way in is waited for", async () => {
  let arrive!: () => void;
  const slow = new ReadableStream<Uint8Array>({
    start: (c) => {
      c.enqueue(new TextEncoder().encode("[1"));
      arrive = () => { c.enqueue(new TextEncoder().encode(",2]")); c.close(); };
    },
  });
  const fetcher = ((input: string) =>
    Promise.resolve(new URL(input).searchParams.get("table") === "note" ? new Response(slow) : new Response("[9]"))) as typeof fetch;
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher, lingerMs: 0 });
  const pending = live(ask(["note", "item"].map((t) => ({ id: t, query: `table=${t}&where=a&offset=0_0&handle=h&live=true`, authorization: "" }))));
  await new Promise((resolve) => setTimeout(resolve, 20));
  arrive();
  assertEquals((await answersOf(await pending)).map((a) => [a.id, a.body]).sort(), [["item", "[9]"], ["note", "[1,2]"]]);
});

// One stalled shape withheld every answer already whole: the last wait had no
// end of its own.
Deno.test("a body Electric leaves unfinished does not keep the answers that are whole", async () => {
  const fetcher = ((input: string, init?: RequestInit) => {
    if (new URL(input).searchParams.get("table") !== "note") return Promise.resolve(new Response("[9]"));
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start: (c) => {
        c.enqueue(new TextEncoder().encode("[1"));
        init!.signal!.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
      },
    })));
  }) as typeof fetch;
  const live = liveHandler({ verify: admits, electricUrl: "http://electric:3000", secret: "s3", fetcher, lingerMs: 0, stallMs: 50 });
  const res = await live(ask(["note", "item"].map((t) => ({ id: t, query: `table=${t}&where=a&offset=0_0&handle=h&live=true`, authorization: "" }))));
  assertEquals((await answersOf(res)).map((a) => [a.id, a.body]), [["item", "[9]"]]);
});

// The page replaces a request as its polls change, and a gate that fails
// answers at once: either way the rest of a thousand polls were still asked
// of Postgres, for a request with no one to answer.
Deno.test("a request the page left, or the gate failed, is judged no further", async () => {
  const forty = Array.from({ length: 40 }, (_, i) => ({ id: String(i), query: `table=t${i}&where=a&offset=0_0&handle=h&live=true`, authorization: "" }));
  let judged = 0;
  const gone = new AbortController();
  const slow = async () => {
    judged++;
    await settle();
    gone.abort();
    return new Response("{}", { status: 200 });
  };
  const e = electric();
  const left = liveHandler({ verify: slow, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher });
  const res = await left(new Request("http://auth:9999/auth/shape/live", { method: "POST", signal: gone.signal, body: JSON.stringify({ polls: forty }) }));
  assertEquals([res.status, judged, e.asked()], [499, 16, 0]);

  judged = 0;
  const failing = async () => {
    judged++;
    await settle();
    throw new Error("the database is gone");
  };
  const failed = liveHandler({ verify: failing, electricUrl: "http://electric:3000", secret: "s3", fetcher: e.fetcher });
  await assertRejects(() => failed(ask(forty)), Error, "the database is gone");
  await settle();
  assertEquals(judged, 16);
});
