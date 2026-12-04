const ADMISSION_TIMEOUT_MS = 90_000;

/** One admission batch shares SES initialization, never a compartment. */
export class Admission {
  private worker = new Worker(new URL("./cage.ts", import.meta.url), { type: "module", deno: { permissions: "none" } });
  private closed = false;
  private failure?: Error;
  private file?: string;
  private pending?: (error: Error) => void;

  constructor() {
    this.worker.onerror = (event) => {
      event.preventDefault();
      this.failure = new Error(`admission ${this.file ?? "worker startup"}: ${event.message}`);
      this.close();
    };
  }

  async run(input: { file: string; compiled: object; endowments: string[] }, timeoutMs = ADMISSION_TIMEOUT_MS): Promise<string[]> {
    if (this.closed) throw this.failure ?? new Error("Admission is closed");
    if (this.pending) throw new Error("Admission already in progress");
    this.file = input.file;
    try {
      return await new Promise<string[]>((resolve, reject) => {
        const finish = (error?: Error, exports?: string[]) => {
          clearTimeout(timer);
          this.pending = undefined;
          this.worker.onmessage = null;
          if (error) reject(error);
          else resolve(exports!);
        };
        const timer = setTimeout(() => finish(new Error(`admission gave no answer in ${timeoutMs}ms`)), timeoutMs);
        this.pending = finish;
        this.worker.onmessage = ({ data }) => {
          if ("error" in data) finish(new Error(String(data.error)));
          else finish(undefined, data.exports);
        };
        try {
          this.worker.postMessage({ source: input.compiled, file: input.file, endowments: input.endowments, admission: true });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      this.close();
      throw error;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    this.pending?.(this.failure ?? new Error("Admission is closed"));
  }

  [Symbol.dispose]() {
    this.close();
  }
}
