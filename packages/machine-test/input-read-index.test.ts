import assert from "node:assert/strict";
import { InputReadIndex } from "./input-read-index.ts";

Deno.test("input read index invalidates observations, including absent definitions and present null", () => {
	const definitions = [{ key: "used", value: { b: 2, a: 1 } }, {
		key: "nullable",
		value: null,
	}];
	const index = new InputReadIndex(definitions);
	index.set("read", [{ key: "used", present: true, value: { a: 1, b: 2 } }]);
	index.set("absent", [{ key: "new", present: false, value: null }]);
	index.set("null", [{ key: "nullable", present: true, value: null }]);
	assert.deepEqual([
		...index.affected([...definitions, { key: "unread", value: "changed" }]),
	], []);
	assert.deepEqual([
		...index.affected([...definitions, { key: "new", value: null }]),
	], ["absent"]);
	assert.deepEqual(
		[...index.affected([{ key: "used", value: { a: 3 } }])].sort(),
		["null", "read"],
	);
	index.set("read", []);
	assert.deepEqual([...index.affected([{ key: "nullable", value: null }])], []);
	index.delete("null");
	assert.deepEqual([...index.affected([])], []);
	index.clear();
	assert.deepEqual([...index.affected([{ key: "new", value: 1 }])], []);
});

Deno.test("revision differences visit only subscribers of changed inputs and commit atomically", () => {
	const original = [{ key: "a", value: 1 }, { key: "b", value: 2 }];
	const index = new InputReadIndex(original);
	index.set("one", [{ key: "a", present: true, value: 1 }]);
	index.set("two", [{ key: "b", present: true, value: 2 }]);
	assert.equal(
		index.compare([...original, { key: "unread", value: 3 }]).readersVisited,
		0,
	);
	const changed = [{ key: "a", value: 4 }, original[1]];
	const compared = index.compare(changed);
	assert.equal(compared.readersVisited, 1);
	assert.deepEqual([...compared.affected], ["one"]);
	assert.throws(() => index.commit(changed, []), /still has an invalid case/);
	assert.equal(index.compare(original).readersVisited, 0);
	index.commit(changed, [{
		id: "one",
		reads: [{ key: "a", present: true, value: 4 }],
	}]);
	assert.equal(index.compare(changed).readersVisited, 0);
	assert.deepEqual([...index.affected(original)], ["one"]);
});

Deno.test("input read index refuses conflicting observations and duplicate revision cells", () => {
	const index = new InputReadIndex();
	assert.throws(() =>
		index.set("case", [
			{ key: "key", present: false, value: null },
			{ key: "key", present: true, value: null },
		]), /changed during case/);
	assert.throws(
		() => index.affected([{ key: "key", value: 1 }, { key: "key", value: 1 }]),
		/duplicate input/,
	);
});
