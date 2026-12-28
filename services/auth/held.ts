// The polls this service holds at Electric, for whichever requests wait on
// them. Electric keeps a poll's connection for its whole 20 s though the asker
// has gone, so a poll outlives the request that opened it, and the page's next
// request finds it instead of opening another.
//
// Nothing here is authorization: a request joins a poll only once the gate has
// passed that same poll for it (live.ts). The token is part of what a poll is,
// so its answer reaches no one who did not present that token.

/** What a poll asks: its query as the gate passed it, read and as stated. */
export type Asked = { query: string; authorization: string; params: Map<string, string[]> };
export type Answer = { status: number; headers: Record<string, string>; body: string };
/** One request's wait for a poll. It ends with `done`, `failed` or a `take`
 * answered false, or silently once the request leaves. */
export type Wait = {
  /** The answer began (0), or this many more of its bytes came. False leaves
   * the answer with Electric. */
  take: (bytes: number) => boolean;
  done: (answer: Answer & { bytes: number }) => void;
  failed: (error: unknown) => void;
};
type Poll = { key: string; since: number; waits: Set<Wait>; closing: AbortController; grace?: ReturnType<typeof setTimeout>; bytes: number | null };

export type HeldOptions = {
  electricUrl: string;
  secret: string;
  fetcher?: typeof fetch;
  graceMs?: number;
  joinMs?: number;
};

// How long a poll no request waits on is kept: a page's round trip on a slow
// line and the gate's judging of its polls. Electric holds the connection past
// this whatever is done here, so keeping it costs only this service's end.
const GRACE_MS = 5_000;
// How old a poll may be and still be joined. Polls opened at different times
// end at different times, each end a request of the page's: past this age one
// is opened anew with the rest, which leaves an idle page about 5 s between
// requests at least. The one it replaces stays open at Electric for the 5 s it
// had left, a third more connections over time, and twice as many where a
// page's polls are all renewed together. A poll Electric never ends is given
// up by the same rule.
const JOIN_MS = 15_000;

// What Electric's client reads off a response, and when to come back.
const passed = (name: string) => name.startsWith("electric-") || name === "content-type" || name === "retry-after";

/** An error's words, its causes' after them. */
const why = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}${error.cause === undefined ? "" : `: ${why(error.cause)}`}` : String(error);

/** A body as text and its size, or null once `take` refuses a chunk's bytes. */
export async function bounded(body: ReadableStream<Uint8Array> | null, take: (bytes: number) => boolean): Promise<{ text: string; bytes: number } | null> {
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

/** Joins the poll already open for what is asked, or opens it. The answer is
 * how the request leaves. */
export function heldPolls(opts: HeldOptions): (asked: Asked, wait: Wait) => () => void {
  const fetcher = opts.fetcher ?? fetch;
  const graceMs = opts.graceMs ?? GRACE_MS;
  const joinMs = opts.joinMs ?? JOIN_MS;
  const joinable = new Map<string, Poll>();

  // Ends the fetch, its body with it. A poll that will answer no one is closed
  // in the step that decides it, before anything is awaited: a request that
  // joined it after would wait on nothing.
  const close = (poll: Poll) => {
    clearTimeout(poll.grace);
    if (joinable.get(poll.key) === poll) joinable.delete(poll.key);
    poll.closing.abort();
  };
  const leave = (poll: Poll, wait: Wait) => {
    if (!poll.waits.delete(wait) || poll.waits.size > 0) return;
    const young = joinMs - (performance.now() - poll.since);
    // Bytes are read for a request alone, never on the chance of one.
    if (poll.bytes !== null || young <= 0) return close(poll);
    poll.grace = setTimeout(() => close(poll), Math.min(graceMs, young));
  };

  /** The poll's answer, or null where no request is left to read it. */
  async function ask(poll: Poll, asked: Asked): Promise<Answer & { bytes: number } | null> {
    // What goes on is the gate's reading re-encoded, so Electric cannot
    // read the text another way.
    const upstream = new URLSearchParams([...asked.params].map(([k, v]) => [k, v[0]]));
    upstream.set("secret", opts.secret);
    const { signal } = poll.closing;
    let res: Response;
    try {
      // The token goes on as the door sends it on: Electric ignores it, and
      // the host tier's stand-in for Electric reads the subject from it.
      res = await fetcher(`${opts.electricUrl}/v1/shape?${upstream}`, { signal, headers: asked.authorization === "" ? {} : { authorization: asked.authorization } });
    } catch (error) {
      if (signal.aborted) return null;
      // Raised anew: the error names the address it failed at, secret and
      // all, and whoever catches this one writes it down. Its words are
      // kept, the address is not.
      throw new Error(`Electric could not be reached (${why(error).replaceAll(opts.secret, "…").replace(/\bhttps?:\/\/[^\s)]+/g, "…")})`);
    }
    // An answer is not kept for a request to come: the page still states the
    // offset it answers, and Electric answers that again at once, with
    // whatever has followed.
    if (poll.waits.size === 0) {
      close(poll);
      return null;
    }
    // The gate passed this poll, so the refusal is of the secret: a cluster
    // wired wrong, which no page's retry answers.
    if (res.status === 401) throw new Error("Electric refused the secret this service holds (ELECTRIC_SECRET)");
    const headers: Record<string, string> = {};
    for (const [name, value] of res.headers) if (passed(name)) headers[name] = value;
    // Electric's 5xx carries Postgres's text, which the door keeps too.
    if (res.status >= 500) return { status: res.status, headers, body: JSON.stringify({ error: "sync unavailable" }), bytes: 0 };
    const offer = (bytes: number) => {
      poll.bytes = (poll.bytes ?? 0) + bytes;
      for (const wait of [...poll.waits]) if (!wait.take(bytes)) poll.waits.delete(wait);
      if (poll.waits.size === 0) close(poll);
      return poll.waits.size > 0;
    };
    if (!offer(0)) return null;
    try {
      const answer = await bounded(res.body, offer);
      return answer && { status: res.status, headers, body: answer.text, bytes: answer.bytes };
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
  }

  function open(key: string, asked: Asked): Poll {
    const poll: Poll = { key, since: performance.now(), waits: new Set(), closing: new AbortController(), bytes: null };
    joinable.set(key, poll);
    // Over before anyone hears of it, so no later request joins an answer
    // given or a failure. One that no request waited on is told to none: the
    // next opens its own, and hears what that meets.
    const over = () => {
      const waits = [...poll.waits];
      poll.waits.clear();
      close(poll);
      return waits;
    };
    ask(poll, asked).then(
      (answer) => {
        for (const wait of over()) {
          if (answer === null) wait.failed(new Error("a poll was closed while a request waited on it"));
          else wait.done(answer);
        }
      },
      (error) => { for (const wait of over()) wait.failed(error); },
    );
    return poll;
  }

  return (asked, wait) => {
    const key = `${asked.authorization}\n${asked.query}`;
    let poll = joinable.get(key);
    if (poll === undefined || performance.now() - poll.since >= joinMs) poll = open(key, asked);
    clearTimeout(poll.grace);
    poll.waits.add(wait);
    if (poll.bytes !== null && !wait.take(poll.bytes)) poll.waits.delete(wait);
    const joined = poll;
    return () => leave(joined, wait);
  };
}
