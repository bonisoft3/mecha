import { hostStep } from "../mecha-edge/src/machines.ts";
import { loadIncrementalViews } from "../incremental-views/runtime.ts";
import type { DatabaseFactory } from "./snapshot.ts";

// Use the production host import, including its SQL error unwinding. Stock
// PGlite cannot run a Mecha reducer inside a trigger's transaction.
export async function workerdFactory(
	directory: URL,
	machines: Record<string, (input: unknown) => unknown>,
): Promise<DatabaseFactory> {
	const { PGlite } = await import(new URL("index.js", directory).href);
	const [pgliteWasmModule, initdbWasmModule, data, icu] = await Promise.all([
		Deno.readFile(new URL("pglite.wasm", directory)).then((bytes) =>
			WebAssembly.compile(bytes)
		),
		Deno.readFile(new URL("initdb.wasm", directory)).then((bytes) =>
			WebAssembly.compile(bytes)
		),
		Deno.readFile(new URL("pglite.data", directory)),
		Deno.readFile(new URL("icu-root.tgz", directory)),
	]);
	return async (options) => {
		const db = await PGlite.create({
			...options,
			pgliteWasmModule,
			initdbWasmModule,
			fsBundle: new Blob([data]),
			icuDataDir: new Blob([icu]),
			initialMemory: 16 * 1024 * 1024,
		});
		db.Module.pglStep = hostStep(
			Object.fromEntries(
				Object.entries(machines).map(([name, execute]) => [name, { execute }]),
			),
		);
		await db.exec("SET TIME ZONE 'UTC'");
		await loadIncrementalViews(db);
		return db;
	};
}
