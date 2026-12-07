import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import {
	VirtualClock,
	virtualClockMessage,
	virtualClockWorkerPrelude,
} from "./virtual-clock.ts";

type Event = { type: string; label?: string; at?: number };

function worker() {
	return new Worker(
		URL.createObjectURL(
			new Blob([
				virtualClockWorkerPrelude(),
				`
const report = (label) => {
  postMessage({ type: "callback", label, at: Date.now() });
  Promise.resolve().then(() => postMessage({ type: "microtask", label, at: Date.now() }));
};
setTimeout(() => {
  report("ten");
  Promise.resolve().then(() => {}).then(() => setTimeout(() => report("nested"), 0));
}, 10);
setTimeout(() => report("twenty"), 20);
addEventListener("message", (event) => {
  if (event.data?.type === "schedule") setTimeout(() => report("later"), event.data.delay);
});`,
			], { type: "application/javascript" }),
		),
		{ type: "module" },
	);
}

Deno.test("virtual clock drains chained promises between due timers before advancing", async () => {
	const clock = new VirtualClock();
	const events: Event[] = [];
	const subject = worker();
	let wake = () => {};
	const until = (done: () => boolean) =>
		new Promise<void>((resolve, reject) => {
			const watchdog = setTimeout(
				() => reject(new Error(`timed out; events ${JSON.stringify(events)}`)),
				1_000,
			);
			wake = () => {
				if (!done()) return;
				clearTimeout(watchdog);
				resolve();
			};
			wake();
		});
	subject.onmessage = (event) => {
		clock.observe(event.data);
		events.push(event.data);
		wake();
	};
	try {
		await until(() => clock.next() !== undefined);
		const first = clock.advanceTo(subject, 20);
		await until(() => clock.advanced(first));
		assertEquals(clock.next(), undefined);
		assertEquals(
			events.filter((event) =>
				event.type === "callback" || event.type === "microtask"
			),
			[
				{ type: "callback", label: "ten", at: 10 },
				{ type: "microtask", label: "ten", at: 10 },
				{ type: "callback", label: "nested", at: 10 },
				{ type: "microtask", label: "nested", at: 10 },
				{ type: "callback", label: "twenty", at: 20 },
				{ type: "microtask", label: "twenty", at: 20 },
			],
		);

		subject.postMessage({ type: "schedule", delay: 5 });
		const flush = clock.flush(subject);
		await until(() => clock.flushed(flush));
		const second = clock.advance(subject);
		await until(() => clock.advanced(second));
		assertEquals(clock.next(), undefined);
		assertEquals(
			events.filter((event) => event.label === "later"),
			[
				{ type: "callback", label: "later", at: 25 },
				{ type: "microtask", label: "later", at: 25 },
			],
		);

		subject.postMessage({ type: "schedule", delay: 0.5 });
		const fractionalFlush = clock.flush(subject);
		await until(() => clock.flushed(fractionalFlush));
		const third = clock.advance(subject);
		await until(() => clock.advanced(third));
		assertEquals(clock.now, 25);
		assertThrows(
			() =>
				clock.observe({
					type: virtualClockMessage,
					kind: "timer",
					id: 99,
					at: 25.5,
				}),
			Error,
			"safe integer",
		);
	} finally {
		subject.terminate();
	}
});
