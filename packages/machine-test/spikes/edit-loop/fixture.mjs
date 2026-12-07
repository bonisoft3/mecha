import { Session } from "./engine.mjs";

export function fixture(machines = 8, cases = 16, steps = 12) {
  const inputs = new Map([["input/runtime", "explicit-machine-fixture-v1"]]);
  for (let m = 0; m < machines; m++) {
    inputs.set(`input/${m}/guard`, { maximum: 1000 });
    inputs.set(`input/${m}/helper`, { multiplier: 1 });
    inputs.set(`input/${m}/handler/advance`, { target: "active" });
    inputs.set(`input/${m}/oracle`, { maximum: 1000 });
    inputs.set(`input/${m}/initial`, { balance: 0, phase: "active" });
    for (let c = 0; c < cases; c++) {
      inputs.set(`input/${m}/blocked/${c}`, false);
    }
  }
  return { inputs, machines, cases, steps };
}

export function build({ inputs, machines, cases, steps }) {
  const session = new Session(inputs);
  for (let m = 0; m < machines; m++) {
    session.define(`inventory/${m}`, "discovery", (read) => ({
      events: ["advance", "finish"].filter((event) =>
        read(`input/${m}/handler/${event}`) !== undefined
      ),
    }));
    for (let c = 0; c < cases; c++) {
      let previous = null;
      for (let s = 0; s < steps; s++) {
        const base = `${m}/${c}/${s}`, prior = previous;
        const event = s === steps - 1 ? "finish" : "advance";
        const state = (read, field) =>
          prior === null
            ? read(`input/${m}/initial`)[field]
            : read(`${prior}/state/${field}`);
        session.define(`${base}/dispatch`, "dispatch", (read) => {
          const handler = read(`input/${m}/handler/${event}`);
          if (handler === undefined) return { decision: "unhandled" };
          if (read(`input/${m}/blocked/${c}`)) return { decision: "blocked" };
          const guard = read(`input/${m}/guard`);
          return {
            decision: state(read, "balance") <= guard.maximum
              ? handler.target
              : "guard-refused",
          };
        });
        session.define(`${base}/state`, "transition", (read) => {
          const decision = read(`${base}/dispatch/decision`);
          const balance = state(read, "balance"), phase = state(read, "phase");
          if (decision !== "active") {
            return { balance, phase, disposition: decision };
          }
          return {
            balance: balance +
              (c % 3 + 1) *
                (read(`input/${m}/helper/${c}`) ?? read(`input/${m}/helper`))
                  .multiplier,
            phase: "active",
            disposition: "accepted",
          };
        });
        session.define(`${base}/oracle`, "oracle", (read) => ({
          violation:
            read(`${base}/state/balance`) > read(`input/${m}/oracle`).maximum,
        }));
        previous = base;
      }
    }
  }
  return session;
}

export function edits() {
  return [
    { name: "unobserved input", changes: [["input/unobserved", 1]] },
    {
      name: "guard edit, same decisions",
      changes: [["input/0/guard", { maximum: 999 }]],
    },
    {
      name: "guard edit, changed decisions",
      changes: [["input/0/guard", { maximum: 8 }]],
    },
    {
      name: "oracle edit introduces failures",
      changes: [["input/0/oracle", { maximum: 5 }]],
    },
    {
      name: "add absent handler",
      changes: [["input/0/handler/finish", { target: "active" }]],
    },
    {
      name: "actor-specific action edit",
      changes: [["input/0/helper/0", { multiplier: 3 }]],
    },
    { name: "helper edit", changes: [["input/0/helper", { multiplier: 2 }]] },
    {
      name: "query changes empty to matching",
      changes: [["input/0/blocked/0", true]],
    },
    {
      name: "initial state edit",
      changes: [["input/0/initial", { balance: 3, phase: "active" }]],
    },
    {
      name: "remove handler",
      changes: [["input/0/handler/advance", undefined]],
    },
    {
      name: "runtime version edit",
      changes: [["input/runtime", "explicit-machine-fixture-v2"]],
    },
  ];
}

export function apply(inputs, changes) {
  for (const [key, value] of changes) {
    if (value === undefined) inputs.delete(key);
    else inputs.set(key, value);
  }
}
