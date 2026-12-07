import type { InputRead } from "./cases.ts";

export type InputDefinition = { key: string; value: unknown };

export function canonicalInput(value: unknown): string {
	const visit = (value: unknown): unknown => {
		if (
			value === null || typeof value === "string" || typeof value === "boolean"
		) return value;
		if (typeof value === "number" && Number.isFinite(value)) return value;
		if (Array.isArray(value)) return value.map(visit);
		if (
			typeof value === "object" &&
			Object.getPrototypeOf(value) === Object.prototype
		) {
			return Object.fromEntries(
				Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
					.map(([key, child]) => [key, visit(child)]),
			);
		}
		throw new Error("input definitions must contain JSON values");
	};
	return JSON.stringify(visit(value));
}

export class InputReadIndex {
	#cases = new Map<string, Map<string, string>>();
	#readers = new Map<string, Set<string>>();
	#definitions: Map<string, string>;

	constructor(definitions: readonly InputDefinition[] = []) {
		this.#definitions = this.#values(definitions);
	}

	#values(definitions: readonly InputDefinition[]): Map<string, string> {
		const values = new Map<string, string>();
		for (const definition of definitions) {
			if (values.has(definition.key)) {
				throw new Error(`duplicate input definition: ${definition.key}`);
			}
			values.set(
				definition.key,
				canonicalInput({ present: true, value: definition.value }),
			);
		}
		return values;
	}

	#receiptValues(
		id: string,
		reads: readonly InputRead[],
		definitions: Map<string, string>,
	): Map<string, string> {
		const values = new Map<string, string>();
		const absent = canonicalInput({ present: false, value: null });
		for (const read of reads) {
			if (!read.present && read.value !== null) {
				throw new Error("absent input receipt must have a null value");
			}
			const value = canonicalInput({
				present: read.present,
				value: read.value,
			});
			if (values.has(read.key) && values.get(read.key) !== value) {
				throw new Error(`input changed during case ${id}: ${read.key}`);
			}
			values.set(read.key, value);
		}
		for (const [key, value] of values) {
			if (value !== (definitions.get(key) ?? absent)) {
				throw new Error(
					`case ${id} observed input outside the supplied revision: ${key}`,
				);
			}
		}
		return values;
	}

	set(id: string, reads: readonly InputRead[]): void {
		this.#set(id, this.#receiptValues(id, reads, this.#definitions));
	}

	#set(id: string, values: Map<string, string>): void {
		this.delete(id);
		this.#cases.set(id, values);
		for (const key of values.keys()) {
			let readers = this.#readers.get(key);
			if (!readers) this.#readers.set(key, readers = new Set());
			readers.add(id);
		}
	}

	compare(
		definitions: readonly InputDefinition[],
	): { affected: Set<string>; changedKeys: string[]; readersVisited: number } {
		const current = this.#values(definitions);
		const affected = new Set<string>();
		const changedKeys: string[] = [];
		let readersVisited = 0;
		for (
			const key of new Set([...this.#definitions.keys(), ...current.keys()])
		) {
			if (this.#definitions.get(key) === current.get(key)) continue;
			changedKeys.push(key);
			for (const id of this.#readers.get(key) ?? []) {
				readersVisited++;
				affected.add(id);
			}
		}
		return { affected, changedKeys, readersVisited };
	}

	affected(definitions: readonly InputDefinition[]): Set<string> {
		return this.compare(definitions).affected;
	}

	commit(
		definitions: readonly InputDefinition[],
		updates: readonly { id: string; reads: readonly InputRead[] }[],
		removed: readonly string[] = [],
	): void {
		const current = this.#values(definitions);
		const values = updates.map(({ id, reads }) => ({
			id,
			values: this.#receiptValues(id, reads, current),
		}));
		const changed = this.compare(definitions).affected;
		const replaced = new Set([...removed, ...updates.map(({ id }) => id)]);
		for (const id of changed) {
			if (!replaced.has(id)) {
				throw new Error(`changed input still has an invalid case: ${id}`);
			}
		}
		for (const id of removed) this.delete(id);
		this.#definitions = current;
		for (const { id, values: receipts } of values) this.#set(id, receipts);
	}

	delete(id: string): void {
		for (const key of this.#cases.get(id)?.keys() ?? []) {
			const readers = this.#readers.get(key)!;
			readers.delete(id);
			if (!readers.size) this.#readers.delete(key);
		}
		this.#cases.delete(id);
	}

	clear(): void {
		this.#cases.clear();
		this.#readers.clear();
		this.#definitions.clear();
	}
}
