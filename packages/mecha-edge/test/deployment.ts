// The release's config.json of a fixture Worker without effects: one
// deployment on cloudflare, which its PRONTO_DEPLOYMENT var names, turning on
// no provider.
import type { Config } from '../../../services/airlock/config.ts'

export const config: Config = { deployments: { test: { tier: 'production', target: 'cloudflare' } } }
