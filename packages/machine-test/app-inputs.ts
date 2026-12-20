import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AppReducer, Artifact } from "./app.ts";
import type { EventCases } from "./cases.ts";

type Reducer = { declaration: AppReducer; compiled: Artifact; cases?: EventCases };

export async function machineInputs(app: string, pronto?: string, sql = false) {
	const inputs = JSON.parse(await Deno.readTextFile(resolve(app, ".pronto/check-inputs.json")));
	if (inputs?.version === 1) {
		const record = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
		if (!record(inputs.reducers) || !record(inputs.machines)) throw Error("invalid v1 machine inputs");
		const names = Object.keys(inputs.reducers);
		const artifacts = names.length
			? JSON.parse(await Deno.readTextFile(resolve(app, ".pronto/mecha-reducers.json")))
			: {};
		const reducers: Record<string, Reducer> = Object.fromEntries(names.map(name => [name, {
			declaration: inputs.reducers[name], compiled: artifacts[name], cases: inputs.reducerCases?.[name],
		}]));
		return { inputs, reducers, rows: Object.keys(inputs.machines), engineSql: undefined };
	}
	if (inputs?.version !== 2) throw Error("unsupported machine inputs version");
	if (!pronto) throw Error("v2 machine inputs require --pronto <dir>");
	const { verification, engineSql, isSharedInputs } = await import(pathToFileURL(resolve(pronto, "verification-files.ts")).href);
	if (!isSharedInputs(inputs)) throw Error("invalid v2 machine inputs");
	const files = await verification(app);
	const reducers: Record<string, Reducer> = await files.reducers();
	if (sql) inputs.machines = await files.rows();
	return { inputs, reducers, rows: files.rowNames as string[],
		engineSql: engineSql as (script: string, name: string, engine: Artifact["engine"]) => string };
}
