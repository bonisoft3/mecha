import { mechaPglite } from "../mecha-pglite/fetch.ts";
import { loadIncrementalViews } from "../incremental-views/runtime.ts";
import type { DatabaseFactory } from "./snapshot.ts";

export async function workerdFactory(directory: URL): Promise<DatabaseFactory> {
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
		await db.exec("SET TIME ZONE 'UTC'");
		await loadIncrementalViews(db);
		return db;
	};
}

export async function edgeDatabase(options: Parameters<DatabaseFactory>[0] = {}) {
	const create = await workerdFactory(await mechaPglite(".pronto/development", true));
	return create(options);
}
