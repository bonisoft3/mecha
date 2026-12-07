/// <reference lib="dom" />
import type { JsonValue } from "./battery.ts";

export type BrowserObservation = { pass: boolean; actual: JsonValue };
// This function crosses the browser boundary; every dependency stays inside it.
export function domOracle(
	serialized: string,
): BrowserObservation | boolean {
	const query = JSON.parse(serialized) as {
		oracle: string;
		params: Record<string, JsonValue>;
		wait?: boolean;
	};
	const p = query.params;
	const selector = typeof p.selector === "string" ? p.selector : "";
	const elements = selector
		? Array.from(document.querySelectorAll(selector))
		: [];
	const element = elements[0] as HTMLElement | undefined;
	const shown = (node: Element | undefined) => {
		if (!node) return false;
		const style = getComputedStyle(node), rect = node.getBoundingClientRect();
		return style.visibility !== "hidden" && style.visibility !== "collapse" &&
			rect.width > 0 && rect.height > 0;
	};
	const normal = (value: string) => p.ignoreCase ? value.toLowerCase() : value;
	const matches = (value: string | null): boolean => {
		if (value === null) return false;
		const actual = normal(value);
		if (typeof p.contains === "string") {
			return actual.includes(normal(p.contains));
		}
		if (typeof p.startsWith === "string") {
			return actual.startsWith(normal(p.startsWith));
		}
		return typeof p.value === "string" && actual === normal(p.value);
	};
	let pass = false;
	let actual: JsonValue = null;
	switch (query.oracle) {
		case "visible":
			actual = shown(element);
			pass = actual;
			break;
		case "hidden":
			actual = shown(element);
			pass = !actual;
			break;
		case "count":
			actual = elements.length;
			pass = actual === p.value;
			break;
		case "value":
			actual = (element as HTMLInputElement | undefined)?.value ?? null;
			pass = matches(actual);
			break;
		case "text": {
			const values = (p.all ? elements : elements.slice(0, 1)).map((node) =>
				((node as HTMLElement).innerText ?? node.textContent ?? "").trim()
			);
			actual = values;
			pass = values.length > 0 && values.every(matches);
			break;
		}
		case "text-delta":
			actual = element?.innerText?.trim() ?? null;
			pass = actual !== null &&
				Number(actual) === Number(p.value) + Number(p.delta);
			break;
		case "attribute":
			actual = element?.getAttribute(String(p.name)) ?? null;
			pass = matches(actual);
			break;
		case "attribute-not":
			actual = element?.getAttribute(String(p.name)) ?? null;
			pass = actual !== null && !matches(actual);
			break;
		case "attribute-in":
			actual = element?.getAttribute(String(p.name)) ?? null;
			pass = Array.isArray(p.values) && p.values.includes(actual);
			break;
		case "changed":
			actual = element?.getAttribute(String(p.name)) ?? null;
			pass = actual !== null && actual !== p.value;
			break;
		case "url": {
			const search = new URLSearchParams(location.search);
			for (const name of Array.isArray(p.ignoreQuery) ? p.ignoreQuery : []) {
				search.delete(String(name));
			}
			actual = location.pathname + (search.size ? `?${search}` : "");
			pass = typeof p.pattern === "string"
				? new RegExp(p.pattern).test(actual)
				: actual === p.path;
			break;
		}
		case "matches":
			actual = !!element?.matches(String(p.pseudo));
			pass = !!element && actual === p.value;
			break;
		case "fits": {
			const rect = element?.getBoundingClientRect();
			actual = {
				width: document.documentElement.scrollWidth,
				viewport: innerWidth,
				left: rect?.left ?? 0,
				right: rect?.right ?? innerWidth,
			};
			pass = Boolean(selector) && shown(element) &&
				document.documentElement.scrollWidth <= innerWidth &&
				(rect?.left ?? 0) >= 0 && (rect?.right ?? innerWidth) <= innerWidth;
			break;
		}
		case "same-attribute": {
			const other = document.querySelector(String(p.other));
			const left = element?.getAttribute(String(p.name)) ?? null;
			let right = other?.getAttribute(String(p.name)) ?? null;
			if (
				right && typeof p.replaceFrom === "string" &&
				typeof p.replaceTo === "string"
			) right = right.replace(p.replaceFrom, p.replaceTo);
			actual = { left, right };
			pass = left !== null && left === right;
			break;
		}
		default:
			throw Error(`Unknown browser oracle ${query.oracle}`);
	}
	return query.wait ? pass : { pass, actual };
}
