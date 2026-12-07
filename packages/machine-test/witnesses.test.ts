import { assertEquals } from "jsr:@std/assert@1.0.11";
import { type Shape, witnesses } from "./cases.ts";
import { deriveStream } from "./seed.ts";

const shapes: Record<string, Shape> = {
	count: { type: "integer", min: -3, max: 40 },
	name: { type: "string", maxLength: 12 },
	seat: { type: "string", maxLength: 8, values: ["north", "south"] },
	flag: { type: "boolean" },
	picks: { type: "array", maxItems: 5, items: { type: "integer", min: 0, max: 9 } },
	move: {
		type: "object",
		fields: { count: { type: "integer", min: -3, max: 40 }, name: { type: "string", maxLength: 12 } },
	},
};

function within(shape: Shape, value: unknown): boolean {
	switch (shape.type) {
		case "boolean":
			return typeof value === "boolean";
		case "integer":
			return Number.isSafeInteger(value) && (value as number) >= shape.min && (value as number) <= shape.max;
		case "string":
			return typeof value === "string" && value.length <= shape.maxLength && (!shape.values || shape.values.includes(value));
		case "array":
			return Array.isArray(value) && value.length <= shape.maxItems && value.every((item) => within(shape.items, item));
		case "object":
			return typeof value === "object" && value !== null &&
				Object.entries(shape.fields).every(([name, field]) => within(field, (value as Record<string, unknown>)[name]));
	}
}

// The witness table was the whole input search, so a payload off its
// boundaries was never tried; a seed adds draws after the table, never
// instead of it, so what a battery always tried it still tries.
Deno.test("a seed adds in-bound witnesses after the boundary table, within the limit, the same for the same seed", () => {
	for (const [label, shape] of Object.entries(shapes)) {
		const fixed = witnesses(shape, 16);
		const seeded = witnesses(shape, 16, deriveStream("s", "witness", label));
		assertEquals(seeded.slice(0, fixed.length), fixed, label);
		assertEquals(seeded.length <= 16, true, label);
		assertEquals(seeded.every((value) => within(shape, value)), true, label);
		assertEquals(new Set(seeded.map((value) => JSON.stringify(value))).size, seeded.length, label);
		assertEquals(witnesses(shape, 16, deriveStream("s", "witness", label)), seeded, label);
		if (shape.type === "boolean" || (shape.type === "string" && shape.values)) {
			assertEquals(seeded, fixed, label);
		} else {
			assertEquals(seeded.length > fixed.length, true, label);
		}
	}
	assertEquals(
		witnesses(shapes.count, 16, deriveStream("s", "witness", "count")) !==
			witnesses(shapes.count, 16, deriveStream("t", "witness", "count")),
		true,
	);
});
