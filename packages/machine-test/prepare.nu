def main [pronto: path, omnishell: path, mecha: path] {
  let mt = ($mecha | path join packages machine-test)
  let dom = ($omnishell | path join test)
  ^deno cache --frozen --config ($mt | path join deno.json) --lock ($mt | path join deno.lock) ($mt | path join app-guards.ts) ($mt | path join check-sql.ts)
  ^deno cache --frozen --config ($dom | path join deno.json) --lock ($dom | path join deno.lock) ($omnishell | path join check-machines.ts) ($dom | path join mecha-local.ts)
  ^deno cache --frozen --config ($pronto | path join deno.json) --lock ($pronto | path join deno.lock) ($pronto | path join bundle edge-scripts.ts) ($pronto | path join cortex-coverage.ts) ($pronto | path join app-guard-generator.ts) ($pronto | path join cli conformance.ts)
}
