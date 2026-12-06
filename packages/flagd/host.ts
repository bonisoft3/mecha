import flagdEvaluator from "./flagd.bundle.js"

export function flagHost() {
  const byKey = new Map<string, { source: string; resolve: (key: string, subject: string | null) => unknown }>()
  return { execute(input: unknown) {
    const { doc, key, subject } = input as { doc: unknown; key: string; subject: string | null }
    const source = JSON.stringify(doc)
    let held = byKey.get(key)
    if (source !== held?.source) {
      held = { source, resolve: flagdEvaluator(source) }
      byKey.set(key, held)
    }
    return held.resolve(key, subject)
  } }
}
