import { FlagdCore } from "@openfeature/flagd-core";

export function evaluator(document) {
  const core = new FlagdCore(undefined, undefined, { disableDynamicCodeGeneration: true });
  const source = JSON.parse(document);
  if (source.$evaluators) {
    const rules = source.$evaluators;
    const expanded = new Map();
    function expand(node) {
      if (Array.isArray(node)) return node.map(expand);
      if (!node || typeof node !== "object") return node;
      if (Object.hasOwn(node, "$ref")) {
        const key = node.$ref;
        if (!expanded.has(key)) expanded.set(key, expand(rules[key]));
        return expanded.get(key);
      }
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, expand(value)]));
    }
    for (const flag of Object.values(source.flags)) if (flag.targeting) flag.targeting = expand(flag.targeting);
    delete source.$evaluators;
  }
  core.setConfigurations(JSON.stringify(source));
  return (key, subject) => {
    const flag = core.getFlag(key);
    if (!flag) throw new Error(`FLAG_NOT_FOUND: ${key}`);
    const variant = flag.defaultVariant;
    const value = flag.variants.get(variant);
    if (subject === null) return { value, variant };
    const details = core.resolve(typeof value, key, value, { targetingKey: subject });
    if (details.errorCode || details.reason === "ERROR") {
      throw new Error(`${key}: ${details.errorCode}: ${details.errorMessage}`);
    }
    return { value: details.value, variant: details.reason === "DISABLED" ? variant : details.variant };
  };
}
