import assert from "node:assert/strict";

const absent = Symbol("absent");
export function canonical(value) {
  if (value === absent) return "<absent>";
  if (value === null || typeof value !== "object") {
    assert(
      ["string", "boolean", "number"].includes(typeof value) || value === null,
      "only JSON values are supported",
    );
    assert(typeof value !== "number" || Number.isFinite(value));
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${Array.from(value, canonical).join(",")}]`;
  }
  assert.equal(
    Object.getPrototypeOf(value),
    Object.prototype,
    "only JSON objects are supported",
  );
  return `{${
    Object.keys(value).sort().map((k) =>
      `${JSON.stringify(k)}:${canonical(value[k])}`
    ).join(",")
  }}`;
}
function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export class Session {
  cells = new Map();
  nodes = [];
  ids = new Set();
  queue = [];
  subscribers = new Map();
  pending = new Set();
  metrics = {};
  active = null;
  constructor(inputs) {
    for (const [key, value] of inputs) this.cells.set(key, this.cell(value));
  }
  cell(value) {
    return {
      value: freeze(structuredClone(value)),
      signature: canonical(value),
    };
  }
  define(id, kind, compute) {
    assert(!this.ids.has(id), `duplicate computation ${id}`);
    this.ids.add(id);
    const node = {
      id,
      kind,
      compute,
      rank: this.nodes.length,
      reads: new Map(),
      outputs: new Set(),
    };
    this.nodes.push(node);
    this.enqueue(node.rank);
  }
  enqueue(rank) {
    if (this.pending.has(rank)) return;
    this.pending.add(rank);
    let i = this.queue.length;
    this.queue.push(rank);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.queue[parent] <= rank) break;
      this.queue[i] = this.queue[parent];
      i = parent;
    }
    this.queue[i] = rank;
  }
  dequeue() {
    const first = this.queue[0], last = this.queue.pop();
    if (this.queue.length) {
      let i = 0;
      while (i * 2 + 1 < this.queue.length) {
        let child = i * 2 + 1;
        if (
          child + 1 < this.queue.length &&
          this.queue[child + 1] < this.queue[child]
        ) child++;
        if (this.queue[child] >= last) break;
        this.queue[i] = this.queue[child];
        i = child;
      }
      this.queue[i] = last;
    }
    this.pending.delete(first);
    return first;
  }
  read(key) {
    assert(this.active, "reads must belong to a computation");
    const cell = this.cells.get(key);
    if (cell?.producer !== undefined) {
      assert(
        cell.producer < this.active.rank,
        "dependency must precede consumer",
      );
    }
    this.active.reads.set(key, cell?.signature ?? canonical(absent));
    let readers = this.subscribers.get(key);
    if (!readers) this.subscribers.set(key, readers = new Set());
    readers.add(this.active.rank);
    return cell?.value;
  }
  publish(key, value, producer) {
    const before = this.cells.get(key);
    if (before) {
      assert.equal(before.producer, producer, "one producer per state cell");
    }
    const after = value === absent
      ? undefined
      : { ...this.cell(value), producer };
    if (before?.signature === after?.signature) return;
    if (after) this.cells.set(key, after);
    else this.cells.delete(key);
    for (const rank of this.subscribers.get(key) ?? []) this.enqueue(rank);
    this.metrics.changedCells++;
  }
  edit(changes) {
    assert.equal(this.active, null);
    this.metrics = { executed: 0, changedCells: 0, byKind: {} };
    for (const [key, value] of changes) {
      assert(key.startsWith("input/"), "edits must target explicit inputs");
      this.publish(key, value === undefined ? absent : value, undefined);
    }
    return this.flush();
  }
  flush() {
    this.metrics = {
      executed: 0,
      changedCells: this.metrics.changedCells ?? 0,
      byKind: {},
    };
    // Rank order coalesces changes from multiple producers before a consumer runs.
    while (this.queue.length) {
      const rank = this.dequeue();
      const node = this.nodes[rank];
      for (const key of node.reads.keys()) {
        this.subscribers.get(key).delete(rank);
      }
      node.reads = new Map();
      this.active = node;
      this.read("input/runtime");
      const output = node.compute((key) => this.read(key));
      this.active = null;
      const keys = new Set(Object.keys(output).map((k) => `${node.id}/${k}`));
      for (const key of node.outputs) {
        if (!keys.has(key)) this.publish(key, absent, rank);
      }
      for (const [key, value] of Object.entries(output)) {
        this.publish(`${node.id}/${key}`, value, rank);
      }
      node.outputs = keys;
      this.metrics.executed++;
      this.metrics.byKind[node.kind] = (this.metrics.byKind[node.kind] ?? 0) +
        1;
    }
    assert.equal(this.pending.size, 0, "backward dependency or cycle");
    return this.metrics;
  }
  outputs() {
    return [...this.cells].filter(([, c]) => c.producer !== undefined)
      .map(([key, cell]) => [key, cell.value]);
  }
  receipts() {
    return this.nodes.map((n) => ({
      id: n.id,
      reads: [...n.reads],
      outputs: [...n.outputs],
    }));
  }
}
