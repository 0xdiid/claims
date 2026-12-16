import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { CLAIMS } from './tree.js'

export type Provider = 'openrouter' | 'anthropic'
export const PROVIDERS: Provider[] = ['openrouter', 'anthropic']
export const DEFAULT_MODEL: Record<Provider, string> = { openrouter: 'anthropic/claude-opus-5.5', anthropic: 'claude-opus-5-5' }
export const EXAMPLE_TREE = join(CLAIMS, 'skills', 'keeper', 'example', 'mission.json')

export type Secrets = { openrouterKey?: string; linearKey?: string; notionKey?: string }
// What lives in config.json. Keys are kept apart, encrypted by the app.
// tickMinutes: how often the keeper runs with nobody asking. Unset or 0 is never.
// repos: a folder of checkouts to use instead of the app's own workspace. extraRepos: owner/name to clone beyond what the tree cites.
export type Settings = { tree?: string; repos?: string; extraRepos?: string[]; provider?: Provider; model?: string; linearTeam?: string; tickMinutes?: number }

export type Config = {
  tree: string
  example: boolean
  repos: string
  // The app clones and updates the checkouts itself, apart from anyone's working copies.
  managed: boolean
  extraRepos: string[]
  provider: Provider
  model: string
  openrouterKey?: string
  linear: { apiKey?: string; team?: string }
  notionKey?: string
  tickMinutes: number
}

export const CONFIG_DIR = join(homedir(), '.config', 'claim-keeper')

export function readSettings(dir = CONFIG_DIR): Settings {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    // Earlier configs nested the team under linear.
    return { ...raw, linearTeam: raw.linearTeam ?? raw.linear?.team, linear: undefined }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`${dir}/config.json: ${(e as Error).message}`)
  }
}

export function writeSettings(patch: Settings, dir = CONFIG_DIR) {
  const empty = (v: unknown) => v === undefined || v === '' || (Array.isArray(v) && !v.length)
  const next = Object.fromEntries(Object.entries({ ...readSettings(dir), ...patch }).filter(([, v]) => !empty(v)))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(next, null, 2) + '\n')
  chmodSync(join(dir, 'config.json'), 0o600)
}

// The environment wins over saved settings, so a shell can point at another tree for one run.
export function loadConfig(env: NodeJS.ProcessEnv = process.env, dir = CONFIG_DIR, secrets: Secrets = {}): Config {
  const s = readSettings(dir)
  const chosen = env.CLAIM_TREE ?? s.tree
  const tree = resolve(chosen ?? EXAMPLE_TREE)
  const provider = (env.KEEPER_PROVIDER ?? s.provider ?? 'openrouter') as Provider
  if (!PROVIDERS.includes(provider)) throw new Error(`provider must be one of ${PROVIDERS.join(', ')}`)
  return {
    tree,
    example: !chosen,
    repos: resolve(env.CLAIM_REPOS ?? s.repos ?? join(dir, 'workspace')),
    managed: !(env.CLAIM_REPOS ?? s.repos),
    extraRepos: s.extraRepos ?? [],
    provider,
    model: env.KEEPER_MODEL ?? s.model ?? DEFAULT_MODEL[provider],
    openrouterKey: env.OPENROUTER_API_KEY ?? secrets.openrouterKey,
    linear: { apiKey: env.LINEAR_API_KEY ?? secrets.linearKey, team: env.LINEAR_TEAM ?? s.linearTeam },
    notionKey: env.NOTION_API_KEY ?? secrets.notionKey,
    tickMinutes: Math.max(0, Number(env.KEEPER_TICK_MINUTES ?? s.tickMinutes) || 0),
  }
}

// The Agent SDK's process environment for the chosen provider. OpenRouter speaks Anthropic's API at this base URL.
export function modelEnv(cfg: Config, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const base = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined))
  if (cfg.provider === 'anthropic') return base
  if (!cfg.openrouterKey) throw new Error('No OpenRouter key: add one in Settings')
  return { ...base, ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: cfg.openrouterKey, ANTHROPIC_API_KEY: '' }
}
