def main [pronto: path, omnishell: path, mecha: path] {
  let mt = ($mecha | path join packages machine-test)
  let dom = ($omnishell | path join test)
  ^deno cache --frozen --config ($mt | path join deno.json) --lock ($mt | path join deno.lock) ($mt | path join check.ts) ($mt | path join app-guards.ts) ($mt | path join check-sql.ts) ($mt | path join authored-pool.ts)
  ^deno cache --frozen --config ($dom | path join deno.json) --lock ($dom | path join deno.lock) ($omnishell | path join check-machines.ts) ($dom | path join mecha-local.ts)
  ^deno cache --frozen --config ($pronto | path join deno.json) --lock ($pronto | path join deno.lock) ($pronto | path join bundle edge-scripts.ts) ($pronto | path join cortex-coverage.ts) ($pronto | path join app-guard-generator.ts) ($pronto | path join cli conformance.ts)
  let lint = (open .bayt/checks.yaml | get say.lint.rulemap)
  for service in [{rule: admitEffects, name: airlock}, {rule: admit, name: compute}] {
    if $service.rule in $lint {
      let dir = ($mecha | path join services $service.name)
      let config = ($dir | path join deno.json)
      ^deno cache --frozen --config $config --lock ($dir | path join deno.lock) ($dir | path join admit.ts)
      if $service.name == 'compute' and ('computations' | path exists) {
        ^deno test --no-run --frozen --config $config --permit-no-files --unstable-worker-options computations
      }
    }
  }
}
