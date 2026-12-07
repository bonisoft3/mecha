type Request<Init, Job> =
  | { type: "initialize"; init: Init }
  | { type: "run"; id: number; job: Job }
  | { type: "close" };

type Reply<Result> =
  | { type: "initialized" }
  | { type: "result"; id: number; result: Result }
  | { type: "closed" }
  | { type: "failure"; phase: "initialize" | "run" | "close"; error: Failure };

type Failure = { name: string; message: string; stack?: string };

type Slot<Job, Result> = {
  worker: Worker;
  state: "initializing" | "idle" | "busy" | "closing";
  task?: Task<Job, Result>;
};

type Task<Job, Result> = {
  id: number;
  job: Job;
  resolve(result: Result): void;
  reject(error: Error): void;
};

export type WorkerPoolOptions<Init> = {
  url: URL;
  size: number;
  init: Init;
  signal?: AbortSignal;
};

export type WorkerPoolRunOptions = { signal?: AbortSignal };

export type WorkerServer<Init, Job, Result, State> = {
  initialize(init: Init): Promise<State> | State;
  run(job: Job, state: State): Promise<Result> | Result;
  close(state: State): Promise<void> | void;
};

function errorFrom(value: unknown, prefix?: string): Error {
  let message: string;
  if (value instanceof Error) {
    message = value.message;
  } else if (typeof value === "string") {
    message = value;
  } else {
    try {
      message = String(value);
    } catch {
      message = "unprintable failure";
    }
  }
  const error = new Error(prefix ? `${prefix}: ${message}` : message, {
    cause: value,
  });
  if (value instanceof Error && value.stack) error.stack = value.stack;
  return error;
}

function failure(error: unknown): Failure {
  const value = errorFrom(error);
  return { name: value.name, message: value.message, stack: value.stack };
}

function failedWorker(
  worker: number,
  phase: "initialize" | "run" | "close",
  error: Failure,
): Error {
  const value = new Error(
    `worker ${worker} ${phase} failed: ${error.name}: ${error.message}`,
  );
  if (error.stack) value.stack = error.stack;
  return value;
}

function abortError(reason: unknown): Error {
  return errorFrom(
    reason ?? new DOMException("operation aborted", "AbortError"),
  );
}

export class ManagedWorkerPool<Init, Job, Result> {
  #slots: Slot<Job, Result>[] = [];
  #queue: Task<Job, Result>[] = [];
  #nextTask = 0;
  #ready: Promise<void>;
  #resolveReady!: () => void;
  #rejectReady!: (error: Error) => void;
  #fatal?: Error;
  #closing = false;
  #closed = false;
  #closePromise?: Promise<void>;
  #closeResolve?: () => void;
  #closeReject?: (error: Error) => void;
  #closeAcks = 0;
  #drainWaiters: (() => void)[] = [];
  #abortListeners: { signal: AbortSignal; listener: () => void }[] = [];

  private constructor() {
    this.#ready = new Promise<void>((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
  }

  static async create<Init, Job, Result>(
    options: WorkerPoolOptions<Init>,
  ): Promise<ManagedWorkerPool<Init, Job, Result>> {
    if (!Number.isSafeInteger(options.size) || options.size < 1) {
      throw new Error("worker pool size must be a positive safe integer");
    }
    const pool = new ManagedWorkerPool<Init, Job, Result>();
    if (options.signal) pool.#watchAbort(options.signal);
    if (pool.#fatal) {
      await pool.#ready;
      throw pool.#fatal;
    }
    try {
      for (let index = 0; index < options.size; index++) {
        const worker = new Worker(options.url, { type: "module" });
        const slot: Slot<Job, Result> = { worker, state: "initializing" };
        pool.#slots.push(slot);
        worker.onmessage = (event: MessageEvent<unknown>) => {
          try {
            pool.#receive(index, event.data);
          } catch (error) {
            pool.#fail(error);
          }
        };
        worker.onerror = (event) => {
          event.preventDefault();
          pool.#fail(
            errorFrom(event.error ?? event.message, `worker ${index} error`),
          );
        };
        worker.onmessageerror = () => {
          pool.#fail(new Error(`worker ${index} sent an unreadable message`));
        };
        worker.postMessage(
          { type: "initialize", init: options.init } satisfies Request<
            Init,
            Job
          >,
        );
      }
    } catch (error) {
      pool.#fail(error);
    }
    await pool.#ready;
    return pool;
  }

  run(
    jobs: readonly Job[],
    options: WorkerPoolRunOptions = {},
  ): Promise<Result[]> {
    if (this.#fatal) return Promise.reject(this.#fatal);
    if (this.#closing || this.#closed) {
      return Promise.reject(new Error("worker pool is closed"));
    }
    if (options.signal?.aborted) {
      const error = abortError(options.signal.reason);
      this.#fail(error);
      return Promise.reject(error);
    }
    const unwatch = options.signal
      ? this.#watchAbort(options.signal)
      : undefined;
    const tasks = jobs.map((job) =>
      new Promise<Result>((resolve, reject) => {
        this.#queue.push({ id: ++this.#nextTask, job, resolve, reject });
      })
    );
    this.#pump();
    return Promise.all(tasks).finally(unwatch);
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    if (this.#fatal) return Promise.reject(this.#fatal);
    if (this.#closed) return Promise.resolve();
    this.#closing = true;
    this.#closePromise = this.#finishClose();
    return this.#closePromise;
  }

  #watchAbort(signal: AbortSignal): () => void {
    const listener = () => this.#fail(abortError(signal.reason));
    const watched = { signal, listener };
    this.#abortListeners.push(watched);
    signal.addEventListener("abort", listener, { once: true });
    if (signal.aborted) listener();
    return () => {
      signal.removeEventListener("abort", listener);
      const index = this.#abortListeners.indexOf(watched);
      if (index !== -1) this.#abortListeners.splice(index, 1);
    };
  }

  #receive(index: number, value: unknown): void {
    if (this.#fatal || this.#closed) return;
    if (value === null || typeof value !== "object" || !("type" in value)) {
      throw new Error(`worker ${index} sent an invalid protocol message`);
    }
    const reply = value as Reply<Result>;
    const slot = this.#slots[index];
    switch (reply.type) {
      case "initialized":
        if (slot.state !== "initializing") {
          throw new Error(`worker ${index} initialized twice`);
        }
        slot.state = "idle";
        if (
          this.#slots.every((candidate) => candidate.state !== "initializing")
        ) {
          this.#resolveReady();
          this.#pump();
        }
        return;
      case "result":
        if (slot.state !== "busy" || slot.task?.id !== reply.id) {
          throw new Error(`worker ${index} returned an unexpected job result`);
        }
        slot.task.resolve(reply.result);
        slot.task = undefined;
        slot.state = "idle";
        this.#drained();
        this.#pump();
        return;
      case "closed":
        if (slot.state !== "closing") {
          throw new Error(`worker ${index} closed unexpectedly`);
        }
        this.#closeAcks++;
        if (this.#closeAcks === this.#slots.length) {
          this.#terminate();
          this.#closeResolve?.();
        }
        return;
      case "failure":
        this.#fail(failedWorker(index, reply.phase, reply.error));
        return;
      default:
        throw new Error(`worker ${index} sent an unknown protocol message`);
    }
  }

  #pump(): void {
    if (this.#closed || this.#fatal) return;
    for (const slot of this.#slots) {
      if (slot.state !== "idle") continue;
      const task = this.#queue.shift();
      if (!task) break;
      slot.task = task;
      slot.state = "busy";
      try {
        slot.worker.postMessage(
          { type: "run", id: task.id, job: task.job } satisfies Request<
            Init,
            Job
          >,
        );
      } catch (error) {
        this.#fail(error);
        return;
      }
    }
    this.#drained();
  }

  #drained(): void {
    if (
      this.#queue.length !== 0 ||
      this.#slots.some((slot) => slot.state === "busy")
    ) {
      return;
    }
    for (const resolve of this.#drainWaiters.splice(0)) resolve();
  }

  async #finishClose(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (
        this.#queue.length === 0 &&
        this.#slots.every((slot) => slot.state !== "busy")
      ) {
        resolve();
      } else {
        this.#drainWaiters.push(resolve);
      }
    });
    if (this.#fatal) throw this.#fatal;
    const closed = new Promise<void>((resolve, reject) => {
      this.#closeResolve = resolve;
      this.#closeReject = reject;
    });
    for (const slot of this.#slots) {
      slot.state = "closing";
      try {
        slot.worker.postMessage(
          { type: "close" } satisfies Request<Init, Job>,
        );
      } catch (error) {
        this.#fail(error);
        return await closed;
      }
    }
    await closed;
  }

  #fail(error: unknown): void {
    if (this.#fatal) return;
    this.#fatal = errorFrom(error);
    this.#closing = true;
    this.#closed = true;
    for (const task of this.#queue.splice(0)) task.reject(this.#fatal);
    for (const slot of this.#slots) {
      if (slot.task) slot.task.reject(this.#fatal);
      slot.task = undefined;
    }
    this.#rejectReady(this.#fatal);
    this.#closeReject?.(this.#fatal);
    for (const resolve of this.#drainWaiters.splice(0)) resolve();
    this.#terminate();
  }

  #terminate(): void {
    if (this.#closed && this.#slots.length === 0) return;
    this.#closed = true;
    for (const { signal, listener } of this.#abortListeners.splice(0)) {
      signal.removeEventListener("abort", listener);
    }
    for (const slot of this.#slots) {
      slot.worker.onmessage = null;
      slot.worker.onerror = null;
      slot.worker.onmessageerror = null;
      slot.worker.terminate();
    }
    this.#slots = [];
  }
}

export function serveWorker<Init, Job, Result, State>(
  server: WorkerServer<Init, Job, Result, State>,
): void {
  const endpoint = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(
      type: "message",
      listener: (event: MessageEvent<unknown>) => void,
    ): void;
  };
  let state: State;
  let initialized = false;
  let failed = false;
  let commands = Promise.resolve();
  const report = (phase: "initialize" | "run" | "close", error: unknown) => {
    if (failed) return;
    failed = true;
    endpoint.postMessage(
      { type: "failure", phase, error: failure(error) } satisfies Reply<Result>,
    );
  };
  endpoint.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (failed) return;
    commands = commands.then(async () => {
      const request = event.data;
      if (
        request === null || typeof request !== "object" || !("type" in request)
      ) {
        throw new Error("worker received an invalid protocol message");
      }
      const message = request as Request<Init, Job>;
      switch (message.type) {
        case "initialize":
          if (initialized) throw new Error("worker initialized twice");
          state = await server.initialize(message.init);
          initialized = true;
          endpoint.postMessage({ type: "initialized" } satisfies Reply<Result>);
          return;
        case "run":
          if (!initialized) throw new Error("worker ran before initialization");
          endpoint.postMessage(
            {
              type: "result",
              id: message.id,
              result: await server.run(message.job, state),
            } satisfies Reply<Result>,
          );
          return;
        case "close":
          if (!initialized) {
            throw new Error("worker closed before initialization");
          }
          await server.close(state);
          endpoint.postMessage({ type: "closed" } satisfies Reply<Result>);
          return;
        default:
          throw new Error("worker received an unknown protocol message");
      }
    }).catch((error) => {
      const request = event.data as Partial<Request<Init, Job>>;
      report(
        request?.type === "initialize"
          ? "initialize"
          : request?.type === "close"
          ? "close"
          : "run",
        error,
      );
    });
  });
}
