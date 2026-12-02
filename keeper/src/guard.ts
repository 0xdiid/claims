import { realpathSync } from 'node:fs'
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
// Flags that write files, read outside the repo, or run another program.
const GIT_DENY = [/^--output/, /^--open-files-in-pager/, /^--no-index/, /^--ext-diff/, /^-[^-]*O/]

export function gitProblem(args: string[]): string | null {
  const [sub, ...rest] = args
  if (!sub || !GIT_READ.includes(sub)) return `git ${sub ?? ''} is not allowed; use one of ${GIT_READ.join(', ')}`
  const bad = rest.find((a) => GIT_DENY.some((re) => re.test(a)))
  return bad ? `${bad} is not allowed` : null
}
