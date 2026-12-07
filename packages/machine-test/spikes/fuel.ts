export type Units = "delivery" | "jessie" | "bytes";
export type Allowance = Readonly<Record<Units, number>>;

export class Exhausted extends Error {
	constructor(readonly scope: string, readonly unit: Units) {
		super(`fuel exhausted: ${scope}/${unit}`);
	}
}

export class Fuel {
	readonly spent: Record<Units, number> = { delivery: 0, jessie: 0, bytes: 0 };
	#failure?: Exhausted;
	constructor(
		readonly name: string,
		private readonly limit: Allowance,
		private readonly parent?: Fuel,
	) {
		for (const value of Object.values(limit)) {
			if (!Number.isSafeInteger(value) || value < 0) {
				throw new Error("invalid fuel allowance");
			}
		}
	}
	child(name: string, limit: Allowance): Fuel {
		return new Fuel(`${this.name}/${name}`, limit, this);
	}
	check(): void {
		if (this.#failure) throw this.#failure;
		this.parent?.check();
	}
	spend(unit: Units, amount = 1): void {
		if (!Number.isSafeInteger(amount) || amount < 0) {
			throw new Error("invalid fuel charge");
		}
		this.check();
		this.ensure(unit, amount);
		this.debit(unit, amount);
	}
	private ensure(unit: Units, amount: number): void {
		if (amount > this.limit[unit] - this.spent[unit]) {
			throw this.#failure = new Exhausted(this.name, unit);
		}
		this.parent?.ensure(unit, amount);
	}
	private debit(unit: Units, amount: number): void {
		this.spent[unit] += amount;
		this.parent?.debit(unit, amount);
	}
}
