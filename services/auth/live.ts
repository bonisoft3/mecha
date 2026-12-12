// Many shapes' live polls as one request. A browser holds a stream per
// request and its door caps them (docs/proxy.md), so the page sends every
// poll it is waiting on at once and this holds them against Electric, where
// nothing counts them. Each poll is judged by the gate with its own token, as
// if it had arrived alone.
import { strictQuery } from "./where.ts";

/** One shape's poll: the query of its `/v1/shape` request and its token. */
export type LivePoll = { id: string; query: string; authorization: string };
/** A poll's response, as Electric gave it or the gate refused it. `refused`
 * says the gate did: the page asks such a poll again alone, where a session
 * refused for its age is renewed behind the request. */
export type LiveAnswer = { id: string; status: number; headers: Record<string, string>; body: string; refused?: true };
type Answer = Omit<LiveAnswer, "id">;
type Held = Answer & { bytes: number };

export type LiveOptions = {
  /** The gate: what `/auth/shape/verify` answers for this request. */
  verify: (method: string, uri: string, authorization: string | null) => Promise<Response>;
  /** Electric's address, and the secret the door adds to what passes the gate. */
  electricUrl: string;
  secret: string;
  fetcher?: typeof fetch;
  lingerMs?: number;
  timeoutMs?: number;
  stallMs?: number;
  answerBytes?: number;
};

// A page's shapes, with room: past this a batch is not one screen's reads,
// and the page sends its polls in requests of this many (live-mux.ts).
export const LIVE_MAX_POLLS = 1024;
// That many polls, each a query and a token of a kilobyte or so, with room;
// more is read no further.
const LIVE_MAX_BYTES = 4 * 1024 * 1024;
// What one response carries of Electric's answers. A poll is answered with
// the changes since its offset, megabytes of them where a shape is busy, and
// a thousand of those are not held here at once: an answer past this stays
// with Electric, and the page, which still waits on it, asks again in its
// next request. The first answer to arrive is taken whole, since Electric
// bounds a chunk itself.
const LIVE_ANSWER_BYTES = 16 * 1024 * 1024;
// How many polls the gate judges at a time: each may be a question of
// Postgres, whose pool this service's sign-ins share.
const JUDGING = 16;
// Changes of one transaction land on several shapes within the same moment;
// answering the first alone would cost the page a round trip per shape.
const LINGER_MS = 10;
// Electric answers a poll within 20s. A poll still open well past that is
// held by nothing, and the page asks again.
const TIMEOUT_MS = 60_000;
// An answer on its way in is read while it arrives. One that brings nothing
// for this long was begun and left, and is not what the rest wait for.
const STALL_MS = 10_000;

// What Electric's client reads off a response, and when to come back.
const passed = (name: string) => name.startsWith("electric-") || name === "content-type" || name === "retry-after";

const JSON_TYPE = { "content-type": "application/json" };
const refusal = (status: number, error: string): Answer => ({ status, headers: JSON_TYPE, body: JSON.stringify({ error }) });

function polls(body: unknown): LivePoll[] | null {
  const list = (body as { polls?: unknown } | null)?.polls;
  if (!Array.isArray(list) || list.length === 0 || list.length > LIVE_MAX_POLLS) return null;
  const ids = new Set<string>();
  for (const p of list) {
    if (typeof p !== "object" || p === null) return null;
    const { id, query, authorization } = p as Record<string, unknown>;
    if (typeof id !== "string" || id.length === 0 || id.length > 64 || ids.has(id)) return null;
    if (typeof query !== "string" || typeof authorization !== "string") return null;
    ids.add(id);
  }
  return list as LivePoll[];
}

/** A body as text and its size, or null once `take` refuses a chunk's bytes. */
async function bounded(body: ReadableStream<Uint8Array> | null, take: (bytes: number) => boolean): Promise<{ text: string; bytes: number } | null> {
  if (body === null) return { text: "", bytes: 0 };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    if (!take(chunk.byteLength)) return null;
    bytes += chunk.byteLength;
    chunks.push(chunk);
  }
  return { text: await new Blob(chunks as BlobPart[]).text(), bytes };
}

// What a poll's offset is once its shape has been read to the present: a
// snapshot's is `-1` or `now`, and its answer is as large as its table.
const LIVE_OFFSET = /^[0-9]+_([0-9]+|inf)$/;
/** Whether a query is a long poll: one request, answered with what follows
 * its offset. A snapshot, a subset and an event stream are not. */
function longPoll(params: Map<string, string[]>): boolean {
  const one = (key: string) => params.get(key)?.[0];
  if (one("live") !== "true" || !LIVE_OFFSET.test(one("offset") ?? "") || !one("handle")) return false;
  for (const key of params.keys()) if (key.startsWith("subset__") || key.endsWith("live_sse")) return false;
  return true;
}

/** An error's words, its causes' after them. */
const why = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}${error.cause === undefined ? "" : `: ${why(error.cause)}`}` : String(error);

export function liveHandler(opts: LiveOptions): (req: Request) => Promise<Response> {
  const fetcher = opts.fetcher ?? fetch;
  const lingerMs = opts.lingerMs ?? LINGER_MS;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const answerBytes = opts.answerBytes ?? LIVE_ANSWER_BYTES;
  const stallMs = opts.stallMs ?? STALL_MS;

  return async function live(req: Request): Promise<Response> {
    let read = 0;
    const text = (await bounded(req.body, (bytes) => (read += bytes) <= LIVE_MAX_BYTES))?.text ?? null;
    if (text === null) {
      return new Response(JSON.stringify({ error: `a batch is at most ${LIVE_MAX_BYTES} bytes` }), { status: 413, headers: JSON_TYPE });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const asked = polls(body);
    if (asked === null) {
      return new Response(JSON.stringify({ error: `polls must be 1 to ${LIVE_MAX_POLLS} of {id, query, authorization}` }), {
        status: 400,
        headers: JSON_TYPE,
      });
    }
    // A poll stated twice is judged and held once: a request of one poll a
    // thousand times over is one question of the gate and one of Electric.
    type Stated = { query: string; authorization: string; ids: string[]; admitted?: Map<string, string[]>; reading: boolean; done?: Promise<void> };
    const stated = new Map<string, Stated>();
    for (const p of asked) {
      const at = `${p.authorization}\n${p.query}`;
      const same = stated.get(at);
      if (same === undefined) stated.set(at, { query: p.query, authorization: p.authorization, ids: [p.id], reading: false });
      else same.ids.push(p.id);
    }
    const answers: LiveAnswer[] = [];
    // What the response weighs: a poll stated twice is read once and written
    // twice.
    let written = 0;
    let first!: () => void;
    const answered = new Promise<void>((resolve) => (first = resolve));
    const say = (poll: Stated, { bytes, whole, ...said }: Held & { whole?: boolean }) => {
      for (const [copy, id] of poll.ids.entries()) {
        // The answer taken whole is written once whatever it weighs.
        if (!(whole && copy === 0) && answers.length > 0 && written + bytes > answerBytes) break;
        written += bytes;
        answers.push({ id, ...said });
      }
      first();
    };

    // Every poll is judged before any is held, a few at a time: the gate asks
    // Postgres, and a request of a thousand polls is not a thousand questions
    // at once, nor any left running once this has answered. A gate that fails
    // fails the request here, while there is a response to fail.
    const queue = [...stated.values()];
    let failed = false;
    await Promise.all(Array.from({ length: Math.min(JUDGING, queue.length) }, async () => {
      for (let poll = queue.pop(); poll !== undefined && !failed && !req.signal.aborted; poll = queue.pop()) {
        const judged = await opts.verify("GET", `/v1/shape?${poll.query}`, poll.authorization === "" ? null : poll.authorization).catch((error) => {
          failed = true;
          throw error;
        });
        if (judged.status !== 200) {
          say(poll, { status: judged.status, headers: JSON_TYPE, body: await judged.text(), refused: true, bytes: 0 });
          continue;
        }
        // The gate read the query strictly, so it parses here.
        const params = strictQuery(poll.query)!;
        // Only a poll waits on nothing but the log: a snapshot's size is its
        // table's, a stream's has no end, and this route answers many at once.
        if (longPoll(params)) poll.admitted = params;
        else say(poll, { ...refusal(400, "not a live poll"), bytes: 0 });
      }
    }));

    // The page replaces a request as its polls change: one it has left is
    // judged no further, and holds nothing.
    if (req.signal.aborted) return new Response(null, { status: 499 });

    // Whatever is still open when this answers, or when the page stops
    // listening, is closed against Electric with it, and says no more.
    const closing = new AbortController();
    const signal = AbortSignal.any([closing.signal, req.signal]);
    // The bytes of Electric's answers being read and read, and whether one
    // reader already has leave to pass the bound.
    let spent = 0;
    let whole = false;

    /** One poll's answer, or null where it is left with Electric. */
    async function hold(poll: Stated): Promise<(Held & { whole: boolean }) | null> {
      // What goes on is the gate's reading re-encoded, so Electric cannot
      // read the text another way.
      const upstream = new URLSearchParams([...poll.admitted!].map(([k, v]) => [k, v[0]]));
      upstream.set("secret", opts.secret);
      let res: Response;
      try {
        // The token goes on as the door sends it on: Electric ignores it, and
        // the host tier's stand-in for Electric reads the subject from it.
        res = await fetcher(`${opts.electricUrl}/v1/shape?${upstream}`, { signal, headers: poll.authorization === "" ? {} : { authorization: poll.authorization } });
      } catch (error) {
        if (signal.aborted) return null;
        // Raised anew: the error names the address it failed at, secret and
        // all, and whoever catches this one writes it down. Its words are
        // kept, the address is not.
        throw new Error(`Electric could not be reached (${why(error).replaceAll(opts.secret, "…").replace(/\bhttps?:\/\/[^\s)]+/g, "…")})`);
      }
      if (signal.aborted) {
        await res.body?.cancel();
        return null;
      }
      // The gate passed this poll, so the refusal is of the secret: a cluster
      // wired wrong, which no page's retry answers.
      if (res.status === 401) {
        await res.body?.cancel();
        throw new Error("Electric refused the secret this service holds (ELECTRIC_SECRET)");
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of res.headers) if (passed(name)) headers[name] = value;
      // Electric's 5xx carries Postgres's text, which the door keeps too.
      if (res.status >= 500) {
        await res.body?.cancel();
        return { status: res.status, headers, body: JSON.stringify({ error: "sync unavailable" }), bytes: 0, whole: false };
      }
      const exempt = !whole;
      whole = true;
      poll.reading = true;
      let mine = 0;
      let answer: { text: string; bytes: number } | null;
      try {
        answer = await bounded(res.body, (bytes) => {
          mine += bytes;
          spent += bytes;
          return exempt || spent <= answerBytes;
        });
      } catch (error) {
        if (signal.aborted) return null;
        throw error;
      } finally {
        poll.reading = false;
      }
      if (answer === null) {
        spent -= mine;
        return null;
      }
      return { status: res.status, headers, body: answer.text, bytes: answer.bytes, whole: exempt };
    }

    const held = [...stated.values()].filter((poll) => poll.admitted !== undefined);
    for (const poll of held) {
      poll.done = hold(poll).then((answer) => {
        if (answer !== null && !closing.signal.aborted) say(poll, answer);
      });
    }
    const all = Promise.all(held.map((poll) => poll.done));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)));
    try {
      await Promise.race([answered, timeout, all]);
      if (answers.length < asked.length && written < answerBytes) {
        await Promise.race([all, new Promise((resolve) => setTimeout(resolve, lingerMs))]);
      }
      // An answer on its way in is waited for: cut off here, it would be read
      // from its start again by the page's next request, and by the one after.
      // Only while it arrives: a body Electric began and left unfinished
      // does not keep the answers that are whole.
      for (let reading = held.filter((poll) => poll.reading); reading.length > 0; reading = held.filter((poll) => poll.reading)) {
        const had = spent;
        let stall: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all(reading.map((poll) => poll.done)), new Promise((resolve) => (stall = setTimeout(resolve, stallMs)))]);
        clearTimeout(stall);
        if (spent === had) break;
      }
      return new Response(JSON.stringify({ answers: [...answers] }), {
        headers: { ...JSON_TYPE, "cache-control": "no-store" },
      });
    } finally {
      clearTimeout(timer);
      closing.abort();
    }
  };
}
