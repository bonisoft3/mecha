export type SelectPath = readonly (string | null)[];
export type SelectItem = string | SelectPath;

type SelectTrie = {
  all: boolean;
  star?: SelectTrie;
  fields?: Map<string, SelectTrie>;
};

const validDense = <T>(
  items: unknown,
  check: (value: unknown) => value is T,
): items is readonly T[] => {
  if (!Array.isArray(items) || items.length === 0) return false;
  for (let i = 0; i < items.length; i++) {
    if (!(i in items) || !check(items[i])) return false;
  }
  return true;
};

const validSegment = (segment: unknown): segment is string | null =>
  segment === null || (typeof segment === "string" && segment.length > 0);

const validItem = (item: unknown): item is SelectItem =>
  typeof item === "string" ? item.length > 0 : validDense(item, validSegment);

export function normalizeSelect(select: unknown): SelectItem[] | undefined {
  if (select === undefined) return undefined;
  if (!validDense(select, validItem)) {
    throw new TypeError("WASM output select must be a non-empty list of field names or path tuples");
  }
  const seen = new Set<string>();
  const out: SelectItem[] = [];
  for (const item of select) {
    const segments = typeof item === "string" ? [item] : [...item];
    const key = JSON.stringify(segments);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(typeof item === "string" ? item : segments);
  }
  return out;
}

function buildTrie(items: readonly SelectItem[]): SelectTrie {
  const root: SelectTrie = { all: false };
  for (const item of items) {
    const segments = typeof item === "string" ? [item] : item;
    let node = root;
    for (const part of segments) {
      if (node.all) break;
      if (part === null) {
        node = (node.star ??= { all: false });
      } else {
        node.fields ??= new Map();
        let next = node.fields.get(part);
        if (!next) {
          next = { all: false };
          node.fields.set(part, next);
        }
        node = next;
      }
    }
    node.all = true;
    node.star = undefined;
    node.fields = undefined;
  }
  return root;
}

function mergeTries(a: SelectTrie, b: SelectTrie): SelectTrie {
  if (a.all || b.all) return { all: true };
  const star = a.star && b.star ? mergeTries(a.star, b.star) : (a.star ?? b.star);
  let fields: Map<string, SelectTrie> | undefined;
  if (a.fields || b.fields) {
    fields = new Map(a.fields);
    for (const [key, child] of b.fields ?? []) {
      const prior = fields.get(key);
      fields.set(key, prior ? mergeTries(prior, child) : child);
    }
  }
  return {
    all: false,
    ...(star ? { star } : {}),
    ...(fields ? { fields } : {}),
  };
}

function applyTrie(value: unknown, trie: SelectTrie): unknown {
  if (trie.all || value === null) return value;
  if (Array.isArray(value)) {
    if (!trie.star || trie.fields?.size) {
      throw new TypeError("selected WASM array path must use null wildcard");
    }
    return value.map((item) => applyTrie(item, trie.star!));
  }
  if (typeof value !== "object") {
    throw new TypeError("selected WASM path target must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const picked: Record<string, unknown> = Object.create(null);
  if (trie.star) {
    for (const key of Object.keys(record)) {
      const specific = trie.fields?.get(key);
      picked[key] = applyTrie(
        record[key],
        specific ? mergeTries(trie.star, specific) : trie.star,
      );
    }
    return picked;
  }
  for (const [key, child] of trie.fields ?? []) {
    if (Object.hasOwn(record, key)) {
      picked[key] = applyTrie(record[key], child);
    }
  }
  return picked;
}

export function projectOutput(
  raw: string,
  select?: readonly SelectItem[],
): string {
  const parsed = JSON.parse(raw);
  const normalized = normalizeSelect(select);
  if (!normalized) return raw;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("selected WASM output must be a JSON object");
  }
  return JSON.stringify(applyTrie(parsed, buildTrie(normalized)));
}
