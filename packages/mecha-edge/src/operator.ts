// Who may reach /import/* and /poke: on Cloudflare, an administrator of the
// account the cluster runs in, asked of Cloudflare with their own token; in a
// local runtime, the holder of its static token
// (docs/decisions/2026-12-01-cloudflare-operator-imports.md).

export interface OperatorEnv {
  /** A deployed Worker's account, which the publish sets. */
  CLOUDFLARE_ACCOUNT_ID?: string
  /** A local runtime's operator token: wrangler dev, tests, launch. */
  IMPORT_TOKEN?: string
}

const MEMBERSHIPS = 'https://api.cloudflare.com/client/v4/memberships'
const OPERATOR_ROLES = new Set(['Super Administrator - All Privileges', 'Administrator', 'Workers Admin'])
/** A release sends hundreds of import requests against the API's 1,200 calls per five minutes. */
const HELD_MS = 60_000
const held = new Map<string, number>()

/** The account decides: a deploy keeps the secrets it does not name, so an
 * IMPORT_TOKEN left from before is ignored until the publish deletes it. */
export function requireOperatorMode(env: OperatorEnv): void {
  if (!env.CLOUDFLARE_ACCOUNT_ID && !env.IMPORT_TOKEN) throw new Error('set CLOUDFLARE_ACCOUNT_ID or IMPORT_TOKEN: the operator of /import/* is configured, never inferred')
}

const digest = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('')

export async function isOperator(req: Request, env: OperatorEnv, fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch, now: () => number = Date.now): Promise<boolean> {
  const bearer = /^Bearer (\S+)$/.exec(req.headers.get('authorization') ?? '')?.[1]
  if (!bearer) return false
  const account = env.CLOUDFLARE_ACCOUNT_ID
  if (!account) return bearer === env.IMPORT_TOKEN
  const key = `${account}:${await digest(bearer)}`
  if ((held.get(key) ?? 0) > now()) return true
  const res = await fetcher(`${MEMBERSHIPS}?account.id=${encodeURIComponent(account)}`, { headers: { authorization: `Bearer ${bearer}` } })
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel()
    return false
  }
  if (!res.ok) throw new Error(`Cloudflare memberships answered ${res.status}: ${await res.text()}`)
  const answer = await res.json() as { success?: boolean; result?: { status?: string; account?: { id?: string }; roles?: string[] }[] }
  if (answer.success !== true || !Array.isArray(answer.result)) throw new Error(`Cloudflare memberships answered no memberships: ${JSON.stringify(answer)}`)
  const admitted = answer.result.some((m) => m.status === 'accepted' && m.account?.id === account && (m.roles ?? []).some((r) => OPERATOR_ROLES.has(r)))
  if (admitted) {
    for (const [k, until] of held) if (until <= now()) held.delete(k)
    held.set(key, now() + HELD_MS)
  }
  return admitted
}
