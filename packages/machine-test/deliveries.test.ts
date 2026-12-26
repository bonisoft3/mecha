import { assertEquals } from "jsr:@std/assert@1.0.11";
import type { Coverage, MachineSession, Observation } from "./cases.ts";
import { probeDeliveries } from "./deliveries.ts";
import { rowGraph } from "./row-session.ts";

Deno.test("settlements sharing a phase keep literal, boolean and null distinctions through a later armed timer", async () => {
	const machine = {
		name: "Notice",
		entity: "notice",
		field: "status",
		initial: "pending",
		states: {
			pending: { invoke: { src: "send", onDone: "waiting", onError: "failed" } },
			waiting: { after: { 20: [
				{ guard: "NEW.result = 'can''t'", target: "failed" },
				{ guard: "NEW.blocked", target: "failed" },
				{ guard: "NEW.reason IS NOT NULL", target: "failed" },
				"sent",
			] } },
			failed: { type: "final" },
			sent: { type: "final" },
		},
	};
	const { spec } = rowGraph(machine, {
		send: {
			table: "notice",
			field: "status",
			state: "pending",
			onDone: "waiting",
			onError: "failed",
			row: ["id"],
			key: ["id"],
			idempotent: true,
			attempts: 3,
			handler: "send.js",
		},
	});
	const initial: Observation = { phase: "pending", state: "{}", timers: [] };
	function fork(): Promise<MachineSession> {
		let observation = initial;
		return Promise.resolve({
			fork,
			observe: () => Promise.resolve(observation),
			close: () => Promise.resolve(),
			step(stimulus) {
				const from = observation.phase;
				const timer = stimulus.kind === "timer";
				const key = timer ? "after:20" : stimulus.event;
				const success = key === "invoke:done";
				const row = JSON.parse(String(observation.state));
				const index = !timer || row.result === "can't" ? 0 : row.blocked ? 1 : row.reason != null ? 2 : 3;
				const to = success ? "waiting" : index === 3 ? "sent" : "failed";
				observation = {
					phase: to,
					state: timer ? "{}" : JSON.stringify(stimulus.payload),
					timers: success ? [{ event: "xstate.after.20.waiting", at: 20 }] : [],
				};
				return Promise.resolve({ kind: "accepted", observation, trace: [{ state: from, from, key, index, to }] });
			},
		});
	}
	const report: Coverage = { cases: [], declared: [], covered: [], gaps: [], failures: [], attempts: 0 };
	const samples = new Map([["send.invoke:done", [
		...["x", "y", "can't", "can't"].map(result => ({ result, blocked: false, reason: null })),
		{ result: "x", blocked: true, reason: null },
		{ result: "x", blocked: false, reason: "a" },
		{ result: "x", blocked: false, reason: "b" },
	]]]);
	await probeDeliveries(
		{ observe: () => Promise.resolve(initial), forkEphemeral: fork },
		machine,
		spec,
		"test",
		report,
		samples,
	);
	assertEquals(report.failures, []);
	assertEquals(report.gaps, []);
	// Six unique successes and one error. Nonliteral results and non-null reasons each share a timer probe.
	assertEquals(report.attempts, 11);
});
