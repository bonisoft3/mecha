// workerd compiles no WebAssembly at runtime, which Emscripten's addFunction
// does for each JS function it puts in the table: a callback takes a slot
// instead, whose trampoline pgl_host.c compiled in. A pre-js: the runtime
// starts, and PGlite registers its callbacks, before a post-js runs.
Module['pglTrampolines'] = { 1: [], 2: [] }
const pglSlotOf = new Map()
Module['addFunction'] = (fn, signature) => {
  const arity = signature.length - 1
  const slots = Module['pglTrampolines'][arity]
  if (!slots) throw new Error(`addFunction: no trampoline takes ${arity} arguments (${signature})`)
  let slot = 0
  while (slots[slot]) slot++
  const pointer = Module['_pgl_trampoline'](arity, slot)
  if (!pointer) throw new Error(`addFunction: every ${arity}-argument trampoline is taken`)
  slots[slot] = fn
  pglSlotOf.set(pointer, [slots, slot])
  return pointer
}
Module['removeFunction'] = (pointer) => {
  const at = pglSlotOf.get(pointer)
  if (!at) throw new Error(`removeFunction: ${pointer} is no trampoline`)
  at[0][at[1]] = undefined
  pglSlotOf.delete(pointer)
}
