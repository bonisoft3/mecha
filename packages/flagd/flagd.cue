@extern(embed)

package flagd

import "strings"

#Bundle: string @embed(file="flagd.bundle.js",type=text)

#Postgres: """
	CREATE EXTENSION IF NOT EXISTS plv8;
	CREATE OR REPLACE FUNCTION pronto_flags.evaluate(doc jsonb, key text, subject text)
	RETURNS jsonb LANGUAGE plv8 AS $pronto_flagd$
	const source = JSON.stringify(doc);
	let engine = globalThis.prontoFlagd;
	if (!engine) {
		\(strings.TrimSuffix(#Bundle, "export default ProntoFlagd.evaluator;\n"))
		engine = globalThis.prontoFlagd = {create: ProntoFlagd.evaluator, byKey: new Map()};
	}
	let cached = engine.byKey.get(key);
	if (!cached || cached.source !== source) {
		cached = {source, resolve: engine.create(source)};
		engine.byKey.set(key, cached);
	}
	return cached.resolve(key, subject);
	$pronto_flagd$;
	REVOKE ALL ON FUNCTION pronto_flags.evaluate(jsonb, text, text) FROM PUBLIC;
	"""
