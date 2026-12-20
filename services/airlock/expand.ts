// Environment references in a configuration's string values, in the shell's
// spelling and only its plainest forms:
//   $NAME, ${NAME}       the variable's value; unset is an error
//   ${NAME:-default}     the default when the variable is unset or empty
//   $$                   a literal dollar
// A name is the longest [A-Za-z_][A-Za-z0-9_]*, as in POSIX; a `$` that starts
// no name stays literal, as in compose. Every other shell form is refused, and
// a default is literal text, never another reference.

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
type Env = Readonly<Record<string, string | undefined>>;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const FORMS = "$NAME, ${NAME} or ${NAME:-default}";

const lookup = (env: Env, name: string): string | undefined => Object.hasOwn(env, name) ? env[name] : undefined;

export class MissingEnvironmentVariable extends Error {}

const required = (env: Env, name: string, at: string): string => {
  const value = lookup(env, name);
  if (value === undefined) throw new MissingEnvironmentVariable(`${name} is not set (${at})`);
  return value;
};

/** Expands one string; `at` names where it was read, for the error. */
export const expandString = (s: string, env: Env, at = "value"): string => {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const dollar = s.indexOf("$", i);
    if (dollar < 0) return out + s.slice(i);
    out += s.slice(i, dollar);
    const rest = s.slice(dollar + 1);
    if (rest.startsWith("$")) {
      out += "$";
      i = dollar + 2;
    } else if (rest.startsWith("{")) {
      const close = rest.indexOf("}");
      if (close < 0) throw new Error(`an unterminated \${ in ${JSON.stringify(s)} (${at}): write ${FORMS}`);
      const body = rest.slice(1, close);
      const name = NAME.exec(body)?.[0];
      const operator = name === undefined ? body : body.slice(name.length);
      if (name !== undefined && operator === "") {
        out += required(env, name, at);
      } else if (name !== undefined && operator.startsWith(":-") && !operator.includes("$")) {
        const value = lookup(env, name);
        out += value === undefined || value === "" ? operator.slice(2) : value;
      } else {
        throw new Error(`\${${body}} in ${JSON.stringify(s)} (${at}) is not a supported form: write ${FORMS}`);
      }
      i = dollar + 2 + close;
    } else {
      const name = NAME.exec(rest)?.[0];
      if (name === undefined) {
        out += "$";
        i = dollar + 1;
      } else {
        out += required(env, name, at);
        i = dollar + 1 + name.length;
      }
    }
  }
  return out;
};

const walk = (value: Json, env: Env, at: string): Json => {
  if (typeof value === "string") return expandString(value, env, at);
  if (Array.isArray(value)) return Object.freeze(value.map((v, i) => walk(v, env, `${at}[${i}]`)));
  if (value !== null && typeof value === "object") {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, env, at === "" ? k : `${at}.${k}`)])));
  }
  return value;
};

/** A configuration with every string value expanded, deeply frozen; keys are never expanded. */
export const expand = (config: Json, env: Env, at = ""): Json => walk(config, env, at);

/** The variables a string's references name, each once, in order, and
 * whether one has no default, so an unset one stops the deployment. */
export const references = (s: string): { name: string; required: boolean }[] => {
  const seen = new Map<string, boolean>();
  for (const m of s.replaceAll("$$", "").matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/g)) {
    const name = m[1] ?? m[3];
    seen.set(name, (seen.get(name) ?? false) || m[2] === undefined);
  }
  return [...seen].map(([name, required]) => ({ name, required }));
};
