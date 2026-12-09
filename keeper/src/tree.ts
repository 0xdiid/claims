import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CLAIMS = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const TREE_PY = join(CLAIMS, 'skills', 'keeper', 'tree.py')
export const CHECK_PY = join(CLAIMS, 'skills', 'claim', 'check.py')

export type Task = { title: string; doneWhen: string; by: string; date: string; state: string; ticket?: string }
export type TreeNode = {
  key: string
  claim: string
  grade: string
  strength: string
  note?: string
  evidence?: { label: string; url?: string }[]
  tasks?: Task[]
  children?: TreeNode[]
}

export function run(cmd: string, args: string[], cwd?: string, timeout = 300_000, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; out: string }> {
  return new Promise((done) =>
    execFile(cmd, args, { cwd, timeout, env, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      done({ ok: !err, out: (stdout + stderr).trim() || (err ? err.message : '') }),
    ),
  )
}

export const tree = (args: string[]) => run('python3', [TREE_PY, ...args])

// A new tree is one open root, the mission. The keeper or a person adds the rest.
export async function createTree(dir: string, mission: string): Promise<string> {
  const file = join(dir, 'mission.json')
  if (!mission.trim()) throw new Error('Write the mission first')
  if (existsSync(file)) throw new Error(`${file} already exists; choose it under Tree instead`)
  writeFileSync(file, JSON.stringify({ root: 'mission', claims: { mission: { claim: mission.trim() } } }, null, 2) + '\n')
  const r = await run('python3', [CHECK_PY, file])
  if (!r.ok) {
    rmSync(file)
    throw new Error(r.out)
  }
  return file
}

// Only the root so far, so the app offers to set the tree up.
export function blank(file: string): boolean {
  try {
    return Object.keys(JSON.parse(readFileSync(file, 'utf8')).claims).length === 1
  } catch {
    return false
  }
}

export function nodes(root: TreeNode): TreeNode[] {
  const seen = new Map<string, TreeNode>()
  const walk = (n: TreeNode) => {
    seen.set(n.key, n)
    n.children?.forEach(walk)
  }
  walk(root)
  return [...seen.values()]
}
