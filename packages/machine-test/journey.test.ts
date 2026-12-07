import assert from "node:assert/strict";
import { batteryJourney } from "./journey.ts";
import type { BatteryReport } from "./battery.ts";

Deno.test("deployed journey preserves its host arguments and records failures before rejecting", async () => {
	const reports: BatteryReport[] = [];
	let calls = 0;
	const journey = batteryJourney({
		spec: {
			battery: {
				id: "live",
				host: "browser",
				isolation: "shared" as const,
				planningCost: 1,
				obligations: ["payment"],
				reuse: "opaque" as const,
			},
		},
		async run(page: { approved: boolean }, context: { url: string }) {
			calls++;
			assert.equal(context.url, "https://fixture.invalid");
			assert(page.approved, "payment was not approved");
		},
	}, (report) => {
		reports.push(report);
	});
	await assert.rejects(() =>
		journey.run({ approved: false }, { url: "https://fixture.invalid" })
	);
	assert.equal(calls, 1);
	assert.deepEqual(reports[0].coveredObligations, []);
	assert.match(
		reports[0].cases[0].history.errors[0].message,
		/payment was not approved/,
	);
	await journey.run({ approved: true }, { url: "https://fixture.invalid" });
	assert.deepEqual(reports[1].coveredObligations, ["case:live", "payment"]);
});
