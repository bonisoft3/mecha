// deno-lint-ignore no-import-prefix
import { assertEquals } from "jsr:@std/assert@1.0.13";
import { heldPolls, type HeldOptions } from "./held.ts";

type Upstream = { answer: (res: Response) => void; fail: (error: unknown) => void; closed: boolean };

/** Held polls over an Electric that answers when the test says. */
function holding(opts: Partial<HeldOptions> = {}) {
  const polls: Upstream[] = [];
  const fetcher = ((_url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const poll: Upstream = { answer: resolve, fail: reject, closed: false };
      polls.push(poll);
      init.signal!.addEventListener("abort", () => {
        poll.closed = true;
        reject(new DOMException("aborted", "AbortError"));
      });
    })) as unknown as typeof fetch;
  const join = heldPolls({ electricUrl: "http://electric:3000", secret: "s3", fetcher, ...opts });
  /** A request's wait for one poll, taking at most `most` bytes of it. */
  const wait = (query = "table=note", most = Infinity) => {
    const heard: unknown[] = [];
    let bytes = 0;
    const leave = join({ query, authorization: "", params: new Map([["table", ["note"]]]) }, {
      take: (n) => (bytes += n) <= most,
      done: (answer) => heard.push(answer.body),
      failed: (error) => heard.push((error as Error).message),
    });
    return { heard, leave, bytes: () => bytes };
  };
  return { polls, wait };
}
const pass = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A body whose chunks come when the test says, and whose cancel never settles. */
function slowly() {
  let to!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => { to = c; }, cancel: () => new Promise(() => {}) });
  return { body, send: (text: string) => to.enqueue(new TextEncoder().encode(text)), end: () => to.close(), cut: () => to.error(new TypeError("cut")) };
}

Deno.test("a poll left is kept for its grace, and closed once no request came", async () => {
  const h = holding({ graceMs: 40 });
  h.wait().leave();
  await pass(10);
  const back = h.wait();
  await pass(60);
  assertEquals([h.polls.length, h.polls[0].closed], [1, false]);
  back.leave();
  await pass(60);
  assertEquals([h.polls[0].closed, back.heard], [true, []]);
  h.wait();
  assertEquals(h.polls.length, 2);
});

// Polls opened at different times end at different times: held for all their
// 20 s, an idle page's 120 were an answer, and a request, each.
Deno.test("a poll past its age is not kept, nor joined beside the request that has it", async () => {
  const h = holding({ joinMs: 30 });
  const first = h.wait();
  await pass(40);
  const second = h.wait();
  assertEquals(h.polls.length, 2);
  first.leave();
  assertEquals(h.polls.map((p) => p.closed), [true, false]);
  h.polls[1].answer(new Response("[1]"));
  await pass(5);
  assertEquals([first.heard, second.heard], [[], ["[1]"]]);
});

// Kept, it would hold bytes for a page that may be gone; read again at the
// offset the page still has, it carries what came since too.
Deno.test("an answer that finds no request is dropped, unread", async () => {
  const h = holding();
  const body = slowly();
  h.wait().leave();
  h.polls[0].answer(new Response(body.body));
  await pass(5);
  assertEquals(h.polls[0].closed, true);
  h.wait();
  assertEquals(h.polls.length, 2);
});

Deno.test("a failure that finds no request is told to none, and handed to no later one", async () => {
  const unhandled: unknown[] = [];
  const hear = (event: PromiseRejectionEvent) => { event.preventDefault(); unhandled.push(event.reason); };
  addEventListener("unhandledrejection", hear);
  const h = holding();
  h.wait().leave();
  h.polls[0].fail(new TypeError("reset"));
  await pass(5);
  const next = h.wait();
  assertEquals([h.polls.length, next.heard, unhandled], [2, [], []]);
  removeEventListener("unhandledrejection", hear);
});

Deno.test("a body is read while a request takes it, and closed when the last leaves", async () => {
  const h = holding();
  const body = slowly();
  const [first, small] = [h.wait(), h.wait("table=note", 4)];
  h.polls[0].answer(new Response(body.body));
  await pass(5);
  body.send("12345");
  await pass(5);
  // One that joins as it is read is charged for what has come.
  const late = h.wait();
  assertEquals([first.bytes(), late.bytes(), h.polls.length], [5, 5, 1]);
  first.leave();
  body.send("6");
  body.end();
  await pass(5);
  assertEquals([first.heard, small.heard, late.heard], [[], [], ["123456"]]);

  const stalled = slowly();
  const alone = h.wait();
  h.polls[1].answer(new Response(stalled.body));
  await pass(5);
  stalled.send("1");
  await pass(5);
  alone.leave();
  assertEquals(h.polls[1].closed, true);
  h.wait();
  assertEquals(h.polls.length, 3);
});

// Regression: a poll whose answer was being thrown away could still be joined
// until the throwing away was done, and the joiner heard nothing for its 60 s.
Deno.test("a poll that will answer no one is not joined", async () => {
  const unheard = holding();
  unheard.wait().leave();
  unheard.polls[0].answer(new Response(slowly().body));
  await pass(5);

  const refused = holding();
  const body = slowly();
  refused.wait("table=note", 4);
  refused.polls[0].answer(new Response(body.body));
  await pass(5);
  body.send("12345");
  await pass(5);

  for (const h of [unheard, refused]) {
    const next = h.wait();
    assertEquals([h.polls.length, h.polls[0].closed], [2, true]);
    h.polls[1].answer(new Response("[1]"));
    await pass(5);
    assertEquals(next.heard, ["[1]"]);
  }
});

Deno.test("a refusal is told without waiting for its body to end", async () => {
  const h = holding();
  for (const [i, status, said] of [[0, 401, "Electric refused the secret this service holds (ELECTRIC_SECRET)"], [1, 503, `{"error":"sync unavailable"}`]] as const) {
    const wait = h.wait();
    h.polls[i].answer(new Response(slowly().body, { status }));
    await pass(5);
    assertEquals([wait.heard, h.polls[i].closed], [[said], true]);
  }
});

Deno.test("a body cut off fails every request reading it", async () => {
  const h = holding();
  const body = slowly();
  const both = [h.wait(), h.wait()];
  h.polls[0].answer(new Response(body.body));
  await pass(5);
  body.cut();
  await pass(5);
  assertEquals(both.map((w) => w.heard), [["cut"], ["cut"]]);
  h.wait();
  assertEquals(h.polls.length, 2);
});
