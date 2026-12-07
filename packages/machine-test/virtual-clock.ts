export const virtualClockMessage = "machine-test:virtual-clock";

export type VirtualClockTimer = {
	type: typeof virtualClockMessage;
	kind: "timer";
	id: number;
	at: number;
};

export type VirtualClockClear = {
	type: typeof virtualClockMessage;
	kind: "clear";
	id: number;
};

export type VirtualClockAdvanced = {
	type: typeof virtualClockMessage;
	kind: "advanced";
	request: number;
	now: number;
};

export type VirtualClockFlushed = {
	type: typeof virtualClockMessage;
	kind: "flushed";
	request: number;
};

export type VirtualClockEvent =
	| VirtualClockTimer
	| VirtualClockClear
	| VirtualClockAdvanced
	| VirtualClockFlushed;

export type VirtualClockWorker = {
	postMessage(message: unknown): void;
};

export function isVirtualClockEvent(
	value: unknown,
): value is VirtualClockEvent {
	if (value === null || typeof value !== "object") return false;
	const event = value as Partial<VirtualClockEvent>;
	return event.type === virtualClockMessage &&
		(event.kind === "timer" || event.kind === "clear" ||
			event.kind === "advanced" || event.kind === "flushed");
}

export class VirtualClock {
	#now: number;
	#request = 0;
	#timers = new Map<number, number>();
	#advanced = new Set<number>();
	#flushed = new Set<number>();

	constructor(now = 0) {
		if (!Number.isSafeInteger(now)) {
			throw new Error("virtual clock start must be a safe integer");
		}
		this.#now = now;
	}

	get now() {
		return this.#now;
	}

	observe(value: unknown): boolean {
		if (!isVirtualClockEvent(value)) return false;
		switch (value.kind) {
			case "timer":
				if (!Number.isSafeInteger(value.at) || value.at < this.#now) {
					throw new Error("virtual clock timer deadline must be a safe integer");
				}
				this.#timers.set(value.id, value.at);
				break;
			case "clear":
				this.#timers.delete(value.id);
				break;
			case "advanced":
				this.#now = value.now;
				this.#advanced.add(value.request);
				break;
			case "flushed":
				this.#flushed.add(value.request);
				break;
		}
		return true;
	}

	next(): number | undefined {
		return [...this.#timers.entries()]
			.sort(([leftId, left], [rightId, right]) =>
				left - right || leftId - rightId
			)[0]?.[0];
	}

	advance(worker: VirtualClockWorker, timer = this.next()): number {
		if (timer === undefined) {
			throw new Error("virtual clock has no pending timer");
		}
		const at = this.#timers.get(timer);
		if (at === undefined) {
			throw new Error(`virtual clock timer ${timer} is not pending`);
		}
		const request = this.advanceTo(worker, at);
		this.#timers.delete(timer);
		return request;
	}

	advanceTo(worker: VirtualClockWorker, now: number): number {
		if (!Number.isSafeInteger(now) || now < this.#now) {
			throw new Error(
				"virtual clock cannot move backwards or to a fractional time",
			);
		}
		const request = ++this.#request;
		worker.postMessage({
			type: virtualClockMessage,
			kind: "advance",
			request,
			now,
		});
		return request;
	}

	advanced(request: number): boolean {
		return this.#advanced.has(request);
	}

	flush(worker: VirtualClockWorker): number {
		const request = ++this.#request;
		worker.postMessage({ type: virtualClockMessage, kind: "flush", request });
		return request;
	}

	flushed(request: number): boolean {
		return this.#flushed.has(request);
	}
}

export function virtualClockWorkerPrelude(now = 0): string {
	if (!Number.isSafeInteger(now)) {
		throw new Error("virtual clock start must be a safe integer");
	}
	return `
const VIRTUAL_CLOCK = ${JSON.stringify(virtualClockMessage)};
let virtualNow = ${now};
let virtualNextTimer = 0;
const virtualTimers = new Map();
const RealDate = Date;
function VirtualDate(...args) {
  if (!new.target) return new RealDate(virtualNow).toString();
  return Reflect.construct(RealDate, args.length ? args : [virtualNow], new.target);
}
VirtualDate.prototype = RealDate.prototype;
Object.setPrototypeOf(VirtualDate, RealDate);
VirtualDate.now = () => virtualNow;
globalThis.Date = VirtualDate;
globalThis.setTimeout = (callback, delay = 0, ...args) => {
  const number = Number(delay);
  const ms = Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
  const at = virtualNow + ms;
  if (!Number.isSafeInteger(at)) {
    throw new RangeError("virtual clock timer deadline exceeds safe integer range");
  }
  const id = ++virtualNextTimer;
  virtualTimers.set(id, { at, callback, args });
  postMessage({ type: VIRTUAL_CLOCK, kind: "timer", id, at });
  return id;
};
globalThis.clearTimeout = (id) => {
  if (virtualTimers.delete(id)) postMessage({ type: VIRTUAL_CLOCK, kind: "clear", id });
};
const virtualTask = () => new Promise((resolve) => {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    channel.port2.close();
    resolve();
  };
  channel.port2.postMessage(undefined);
});
let virtualCommands = Promise.resolve();
addEventListener("message", (event) => {
  const command = event.data;
  if (command?.type !== VIRTUAL_CLOCK) return;
  virtualCommands = virtualCommands.then(async () => {
    if (command.kind === "flush") {
      postMessage({ type: VIRTUAL_CLOCK, kind: "flushed", request: command.request });
      return;
    }
    if (command.kind !== "advance") return;
    if (!Number.isSafeInteger(command.now) || command.now < virtualNow) {
      throw new Error("virtual clock cannot move backwards or to a fractional time");
    }
    const target = command.now;
    while (true) {
      const due = [...virtualTimers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort(([leftId, left], [rightId, right]) => left.at - right.at || leftId - rightId)[0];
      if (!due) break;
      const [id, timer] = due;
      virtualTimers.delete(id);
      virtualNow = timer.at;
      postMessage({ type: VIRTUAL_CLOCK, kind: "clear", id });
      timer.callback(...timer.args);
      // A task turn drains chained promise jobs before another virtual timer fires.
      await virtualTask();
    }
    virtualNow = target;
    postMessage({ type: VIRTUAL_CLOCK, kind: "advanced", request: command.request, now: virtualNow });
  });
});`;
}
