import {
	assertBattery,
	type BatteryCase,
	type BatteryReportCallback,
	executeBattery,
} from "./battery.ts";

export type JourneyBattery = Pick<
	BatteryCase,
	"id" | "host" | "isolation" | "planningCost" | "obligations" | "reuse"
>;

export function batteryJourney<
	Args extends unknown[],
	T extends {
		spec: { battery: JourneyBattery };
		run(...args: Args): Promise<void>;
	},
>(journey: T, onReport: BatteryReportCallback): T {
	return {
		...journey,
		async run(...args: Args) {
			const spec = journey.spec.battery;
			const report = await executeBattery([{
				...spec,
				title: spec.id,
				origin: "authored",
				obligations: [...spec.obligations, `case:${spec.id}`],
				run: () => journey.run(...args),
			}]);
			await onReport(report);
			assertBattery(report);
		},
	};
}
