import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { run } from './tree.js'

// repo: the owner/name evidence links use. copies: other checkouts of it, such as worktrees, which evidence never reads.
// tracked: it has origin/HEAD, which staleness compares against.
export type Checkout = { name: string; repo: string | null; tracked: boolean; copies: number }

export const slugOf = (url: string) => url.replace(/\.git$/, '').replace(/:/g, '/').split('/').slice(-2).join('/').toLowerCase()

// The checkouts evidence can point into, one per repo, picked as tree.py's checkouts_in picks them.
export async function checkouts(repos: string): Promise<Checkout[]> {
  let names: string[]
  try {
    names = readdirSync(repos, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(repos, d.name, '.git'))).map((d) => d.name).sort()
  } catch {
    return []
  }
  const found = await Promise.all(
    names.map(async (name) => {
      const r = await run('git', ['-C', join(repos, name), 'remote', 'get-url', 'origin'])
      return { name, repo: r.ok && r.out ? slugOf(r.out) : null }
    }),
  )
  const picked = new Map<string, { name: string; copies: number }>()
  for (const { name, repo } of found) {
    if (!repo) continue
    const seen = picked.get(repo)
    if (!seen) picked.set(repo, { name, copies: 0 })
    else picked.set(repo, { name: name.toLowerCase() === repo.split('/')[1] ? name : seen.name, copies: seen.copies + 1 })
  }
  const out = await Promise.all(
    [...picked].map(async ([repo, { name, copies }]) => ({
      name,
      repo,
      copies,
      tracked: (await run('git', ['-C', join(repos, name), 'rev-parse', '--verify', '--quiet', 'origin/HEAD'])).ok,
    })),
  )
  const loose = found.filter((f) => !f.repo).map((f) => ({ ...f, tracked: false, copies: 0 }))
  return [...out.sort((a, b) => a.name.localeCompare(b.name)), ...loose]
}

export const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/

// One folder per repo, named for it; owner-name only when two owners share a name.
export function folderFor(repo: string, all: string[]): string {
  const [owner, name] = repo.split('/')
  const clash = all.some((r) => r.toLowerCase() !== repo.toLowerCase() && r.split('/')[1].toLowerCase() === name.toLowerCase())
  return clash ? `${owner}-${name}` : name
}

export type SyncResult = { repo: string; folder: string; ok: boolean; out: string }

// Fail instead of waiting on a password prompt nobody can see.
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
const git = (args: string[], timeout = 600_000) => run('git', args, undefined, timeout, GIT_ENV)

// Clone if missing, then fetch and check out the default branch, detached. The workspace belongs to the app,
// so anything else in its working trees is thrown away.
export async function updateRepo(workspace: string, repo: string, folder: string, host = 'https://github.com/'): Promise<SyncResult> {
  if (!REPO.test(repo)) return { repo, folder, ok: false, out: `${repo} is not owner/name` }
  const dir = join(workspace, folder)
  const steps: string[][] = existsSync(join(dir, '.git'))
    ? [['-C', dir, 'fetch', '--quiet', '--prune', 'origin'], ['-C', dir, 'remote', 'set-head', 'origin', '--auto']]
    : [['clone', '--quiet', '--filter=blob:none', '--no-checkout', `${host}${repo}.git`, dir]]
  steps.push(['-C', dir, 'checkout', '--quiet', '--detach', '--force', 'origin/HEAD'])
  for (const step of steps) {
    const r = await git(step)
    if (!r.ok) return { repo, folder, ok: false, out: r.out }
  }
  return { repo, folder, ok: true, out: '' }
}

let inflight: Promise<SyncResult[]> | null = null

// One sync at a time; a second call while one runs gets the running one.
export function syncWorkspace(workspace: string, repos: string[], parallel = 4, host?: string): Promise<SyncResult[]> {
  if (inflight) return inflight
  mkdirSync(workspace, { recursive: true })
  const queue = [...new Map(repos.map((r) => [r.toLowerCase(), r])).values()]
  const all = [...queue]
  const results: SyncResult[] = []
  const worker = async () => {
    for (let repo = queue.shift(); repo; repo = queue.shift()) results.push(await updateRepo(workspace, repo, folderFor(repo, all), host))
  }
  inflight = Promise.all(Array.from({ length: parallel }, worker))
    .then(() => results.sort((a, b) => a.repo.localeCompare(b.repo)))
    .finally(() => (inflight = null))
  return inflight
}
