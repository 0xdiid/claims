import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { issueBody, type Linear } from './linear.js'
import { nodes, type TreeNode, tree } from './tree.js'

export type TreeData = { tree: TreeNode }

export async function getTree(origin: string): Promise<TreeData> {
  const res = await fetch(`${origin}/api/tree`)
  const data = (await res.json()) as TreeData & { problems?: string[] }
  if (data.problems) throw new Error(`The tree does not pass the check: ${data.problems[0]}`)
  return data
}

// Pull each filed task's state from Linear into the tree. Returns how many changed.
export async function syncTickets(treeFile: string, origin: string, linear: Linear): Promise<number> {
  const filed = nodes((await getTree(origin)).tree).flatMap((n) =>
    (n.tasks ?? []).map((t, i) => ({ key: n.key, index: i + 1, ...t })).filter((t) => t.ticket),
  )
  if (!filed.length) return 0
  const states = await linear.states(filed.map((t) => t.ticket!))
  let changed = 0
  for (const t of filed) {
    const state = states[t.ticket!]
    if (!state || state === t.state) continue
    const r = await tree(['track', treeFile, t.key, '--task', String(t.index), '--state', state])
    if (!r.ok) throw new Error(r.out)
    changed++
  }
  return changed
}

// Record who Linear lists as active, so a roster member Linear dropped shows up.
export async function syncPeople(treeFile: string, linear: Linear): Promise<void> {
  if (!existsSync(join(dirname(treeFile), 'people.json'))) return
  const r = await tree(['people', treeFile, '--active', (await linear.activeEmails()).join(',')])
  if (!r.ok) throw new Error(r.out)
}

// File one draft. The index is found again by title right before recording, so a draft the keeper dropped meanwhile cannot shift it.
export async function fileDraft(treeFile: string, origin: string, linear: Linear, key: string, index: number) {
  const find = async () => nodes((await getTree(origin)).tree).find((n) => n.key === key)
  const node = await find()
  const task = node?.tasks?.[index - 1]
  if (!node || !task) throw new Error(`No task ${index} on ${key}`)
  if (task.state !== 'draft') throw new Error(`Task ${index} on ${key} is already filed as ${task.ticket}`)
  const issue = await linear.create(task.title, issueBody(node, task))
  const now = (await find())?.tasks?.findIndex((t) => t.state === 'draft' && t.title === task.title) ?? -1
  const r = now < 0 ? { ok: false, out: 'the draft is gone' } : await tree(['track', treeFile, key, '--task', String(now + 1), '--state', 'filed', '--ticket', issue.identifier])
  if (!r.ok) throw new Error(`Filed ${issue.identifier}, but could not record it on the claim: ${r.out}`)
  return issue
}
