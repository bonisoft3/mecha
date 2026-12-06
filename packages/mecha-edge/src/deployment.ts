// Which deployment an edge Worker runs as, and where each of its effects
// calls there: the section of the release's config.json its PRONTO_DEPLOYMENT
// var names (mecha's services/airlock/config.ts), read by the object to
// settle what the deployment does not reach and by the dispatcher at each run.
import { type Config, type Deployment, deploymentNamed, expandedSink } from '../../../services/airlock/config.ts'

/** Where one run of an effect calls: the AI gateway at the tier the
 * deployment's sink names, an origin, or a bridge deployed here, a `container` called through its binding or an `isolate`, a
 * Worker of its own, through its service binding. */
export type EdgeTarget =
  | { kind: 'tsbifrost'; tier: string }
  | { kind: 'origin'; url: string }
  | { kind: 'container'; bridge: string; binding: string; instanceKey?: string }
  | { kind: 'isolate'; bridge: string; binding: string }

/** The bridges a release runs on cloudflare, by name (pronto's edge-effects.ts). */
export type EdgeBridges = Record<string, { binding: string; isolate: boolean; instanceKey?: string }>

/** The deployment a Worker runs as: the section of the config.json it was
 * built with that its PRONTO_DEPLOYMENT var names, on cloudflare. */
export function edgeDeployment(config: Config, env: Record<string, unknown>): Deployment {
  const named = env.PRONTO_DEPLOYMENT
  return deploymentNamed(config, typeof named === 'string' ? named : undefined, 'cloudflare')
}

/** Where effect `name` calls in `deployment`, its references expanded from
 * the Worker's environment at each run, so a deployment missing one, or
 * holding something else there, fails the run without calling anywhere. An
 * effect the deployment does not reach the object settles undispatched. */
export function edgeTarget(deployment: Deployment, name: string, bridges: EdgeBridges, strings: Record<string, string | undefined>): EdgeTarget {
  if (!Object.hasOwn(deployment.effects, name)) throw new Error(`deployment ${deployment.name} names no sink for effect ${name}: generate the app`)
  const sink = expandedSink(name, deployment.effects[name], strings)
  if (sink === null || 'deployed' in sink) throw new Error(`effect ${name} is not deployed on ${deployment.name}, which the object settles undispatched`)
  if ('origin' in sink) return { kind: 'origin', url: sink.origin }
  if ('ai' in sink) return { kind: 'tsbifrost', tier: sink.tier }
  const bound = bridges[sink.bridge]
  if (bound === undefined) throw new Error(`effect ${name}: the bridge ${sink.bridge} is not bound to this dispatcher: release the deployment's own build`)
  if (bound.isolate) return { kind: 'isolate', bridge: sink.bridge, binding: bound.binding }
  return { kind: 'container', bridge: sink.bridge, binding: bound.binding, ...(bound.instanceKey === undefined ? {} : { instanceKey: bound.instanceKey }) }
}
