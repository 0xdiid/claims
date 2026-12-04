import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const real = (p: string): string | null => {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

// Symlinks resolved, so a link inside the folder cannot point the keeper outside it.
// A file that does not exist yet counts by its folder, which must exist.
export function inside(path: string, dir: string): boolean {
  const abs = resolve(dir, path)
  const parent = real(dirname(abs))
  const target = real(abs) ?? (parent && join(parent, basename(abs)))
  const root = real(dir)
  if (!target || !root) return false
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

export const GIT_READ = ['log', 'show', 'diff', 'grep', 'ls-files', 'ls-tree', 'rev-parse', 'blame']
// Options that write files, read outside the repo, or run another program. Git accepts any unambiguous prefix of a long option.
const DENY_LONG = ['output', 'open-files-in-pager', 'no-index', 'ext-diff', 'contents']
const denied = (a: string) => {
  const long = a.match(/^--([^=]+)/)?.[1]
  return long ? DENY_LONG.some((d) => d.startsWith(long) || long.startsWith(d)) : /^-[^-]*O/.test(a)
}
// git diff and blame read any path they are handed, so no argument or option value may name a file outside the checkout.
const escapes = (a: string, dir: string) => [a, a.slice(a.indexOf('=') + 1)].some((p) => p && existsSync(resolve(dir, p)) && !inside(p, dir))

export function gitProblem(args: string[], dir: string): string | null {
  const [sub, ...rest] = args
  if (!sub || !GIT_READ.includes(sub)) return `git ${sub ?? ''} is not allowed; use one of ${GIT_READ.join(', ')}`
  const bad = rest.find(denied)
  if (bad) return `${bad} is not allowed`
  const out = rest.find((a) => escapes(a, dir))
  return out ? `${out} is outside the checkout` : null
}
