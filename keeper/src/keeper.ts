import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { createSdkMcpServer, query, tool, type CanUseTool, type PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { modelEnv, type Config } from './config.js'
import { gitProblem, inside } from './guard.js'
import { syncWorkspace } from './workspace.js'
import { stateOf, type Linear } from './linear.js'
import { Notion } from './notion.js'
import { CHECK_PY, CLAIMS, run, tree, TREE_PY } from './tree.js'

export type KeeperEvent =
  | { type: 'busy'; busy: boolean }
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; detail: string }
  | { type: 'done'; ok: boolean; cost?: number; error?: string }

const text = (out: string, isError = false) => ({ content: [{ type: 'text' as const, text: out || '(no output)' }], isError })
const result = (r: { ok: boolean; out: string }) => text(r.out, !r.ok)

// What the keeper may touch, as tools. It has no tool that writes code, files a ticket, or runs a shell.
export function keeperTools(cfg: Config, linear: Linear) {
  const T = cfg.tree
  const by = 'keeper'
  const notion = new Notion(cfg.notionKey)
  const repo = (name: string) => {
    const dir = join(cfg.repos, name)
    if (!inside(dir, cfg.repos) || !existsSync(join(dir, '.git'))) throw new Error(`${name} is not a checkout under ${cfg.repos}`)
    return dir
  }
  const safe =
    <A>(fn: (a: A) => Promise<ReturnType<typeof text>>) =>
    async (a: A) => {
      try {
        return await fn(a)
      } catch (e) {
        return text((e as Error).message, true)
      }
    }
  return [
    tool('card', 'Report card and work queue for the whole tree, or for one node. Compares evidence with each checkout\'s origin/HEAD.', { node: z.string().optional() },
      safe(async ({ node }) => result(await tree(['card', T, '--repos', cfg.repos, ...(node ? ['--node', node] : [])])))),
    tool('check', 'Validate every file the tree reaches. Run after any edit you make to a tree file.', {},
      safe(async () => result(await run('python3', [CHECK_PY, T])))),
    tool('add_part', 'Add a part under a branch or open node. A part that is not proposed voids the parent\'s reviewed definition.',
      { parent: z.string(), id: z.string(), claim: z.string(), status: z.enum(['shipped', 'planned', 'proposed']).optional(), ref: z.string().optional(), basis: z.string().optional() },
      safe(async ({ parent, id, claim, status, ref, basis }) => result(await tree(['add', T, parent, id, '--claim', claim,
        ...(status ? ['--status', status] : []), ...(ref ? ['--ref', ref] : []), ...(basis ? ['--basis', basis] : [])])))),
    tool('set_status', 'Set a node\'s status: shipped, planned, proposed, or cut (cut needs a note).',
      { node: z.string(), status: z.enum(['shipped', 'planned', 'proposed', 'cut']), note: z.string().optional(), ticket: z.string().optional() },
      safe(async ({ node, status, note, ticket }) => result(await tree(['status', T, node, status, ...(note ? ['--note', note] : []), ...(ticket ? ['--ticket', ticket] : [])])))),
    tool('draft_task', 'Draft a task on the claim it would make true. A person files drafts to Linear from the app; you cannot.',
      { node: z.string(), title: z.string(), done_when: z.string().describe('The test or check that proves the claim once the work lands') },
      safe(async ({ node, title, done_when }) => result(await tree(['task', T, node, '--title', title, '--done-when', done_when, '--by', by])))),
    tool('attach_ticket', 'Attach a Linear ticket that already exists as a task on the claim it would make true. Use linear_search first. This never creates a ticket.',
      { node: z.string(), ticket: z.string().describe('Identifier, e.g. PE-123'), title: z.string(), done_when: z.string().describe('The test or check that proves the claim once the work lands') },
      safe(async ({ node, ticket, title, done_when }) => {
        const found = await linear.issue(ticket)
        if (!found) return text(`No Linear ticket ${ticket}`, true)
        return result(await tree(['task', T, node, '--title', title, '--done-when', done_when, '--by', by, '--ticket', found.identifier, '--state', stateOf(found.state.type)]))
      })),
    tool('link_context', 'Link context outside the code to a claim: a Linear ticket that shaped it, a Notion PRD, a PR, a Slack or Discord thread. note says what it decided.',
      { node: z.string(), url: z.string().url(), label: z.string(), note: z.string().optional() },
      safe(async ({ node, url, label, note }) => result(await tree(['link', T, node, '--url', url, '--label', label, ...(note ? ['--note', note] : [])])))),
    tool('blame', 'For each leaf with evidence (or one node), who last wrote each cited line at its pinned commit, mapped to GitHub logins, and the owner blame suggests.',
      { node: z.string().optional() },
      safe(async ({ node }) => result(await tree(['blame', T, '--repos', cfg.repos, ...(node ? ['--node', node] : [])])))),
    tool('set_owner', 'Set a claim\'s owner to a person\'s GitHub login. Pass from_blame when the owner comes from blame rather than a person telling you.',
      { node: z.string(), person: z.string(), from_blame: z.boolean().optional() },
      safe(async ({ node, person, from_blame }) => result(await tree(['own', T, node, '--person', person, '--by', by, ...(from_blame ? ['--from', 'blame'] : [])])))),
    tool('owners_from_blame', 'Give every leaf that has no owner the person blame suggests, in one pass over the whole tree. Never replaces an owner. Run it after adding or grading claims.', {},
      safe(async () => result(await run('python3', [TREE_PY, 'own-blame', T, '--repos', cfg.repos, '--by', by], undefined, 1_800_000)))),
    tool('drop_task', 'Remove a draft task (1-based index on that node). Filed tasks are closed in Linear, not here.', { node: z.string(), task: z.number().int().min(1) },
      safe(async ({ node, task }) => result(await tree(['drop', T, node, '--task', String(task)])))),
    tool('git', 'Read-only git in one checkout under the workspace: log, show, diff, grep, ls-files, ls-tree, rev-parse, blame. Read the default branch with `show origin/HEAD:<path>`; a checkout may have another branch checked out.',
      { repo: z.string().describe('Checkout folder name, e.g. app'), args: z.array(z.string()) },
      safe(async ({ repo: name, args }) => {
        const dir = repo(name)
        const problem = gitProblem(args, dir)
        if (problem) return text(problem, true)
        return result(await run('git', ['-C', dir, '--no-pager', ...args]))
      })),
    tool('fetch', cfg.managed
      ? 'Bring the workspace up to date: clone any repo the tree cites that is missing, fetch, and check out each default branch. Pass repo as owner/name to update or clone just that one.'
      : 'git fetch origin in one checkout, or in every checkout when repo is omitted. Do this before grading stale evidence.', { repo: z.string().optional() },
      safe(async ({ repo: name }) => {
        if (cfg.managed) {
          const repos = name ? [name] : [...(await citedRepos(cfg)), ...cfg.extraRepos]
          const results = await syncWorkspace(cfg.repos, repos)
          return text(results.map((r) => `${r.repo} -> ${r.folder}: ${r.ok ? 'up to date' : r.out}`).join('\n'), results.some((r) => !r.ok))
        }
        const dirs = name ? [repo(name)] : readdirSync(cfg.repos).map((d) => join(cfg.repos, d)).filter((d) => existsSync(join(d, '.git')))
        const outs = await Promise.all(dirs.map(async (d) => `${d}: ${(await run('git', ['-C', d, 'fetch', '--quiet', 'origin'], undefined, 120_000)).out || 'ok'}`))
        return text(outs.join('\n'))
      })),
    tool('linear_issue', 'Read one Linear issue by id, e.g. PE-123.', { id: z.string() },
      safe(async ({ id }) => text(JSON.stringify(await linear.issue(id), null, 2)))),
    tool('linear_search', 'Search Linear issues by text. Search before drafting a task, so you do not draft a duplicate.', { query: z.string() },
      safe(async ({ query: q }) => text(JSON.stringify(await linear.search(q), null, 2)))),
    tool('notion_search', 'Search Notion pages by title: PRDs, tech specs, post-mortems, roadmap items. Read only.', { query: z.string() },
      safe(async ({ query: q }) => text(JSON.stringify(await notion.search(q), null, 2)))),
    tool('notion_page', 'Read one Notion page as text, by id or URL. Child pages are listed by id; read them separately.', { page: z.string() },
      safe(async ({ page }) => text(await notion.page(page)))),
  ]
}

export async function citedRepos(cfg: Config): Promise<string[]> {
  const r = await tree(['repos', cfg.tree])
  if (!r.ok) throw new Error(r.out)
  return r.out.split('\n').filter(Boolean)
}

export function permissions(cfg: Config): CanUseTool {
  const treeDir = dirname(cfg.tree)
  const allow = (input: Record<string, unknown>): PermissionResult => ({ behavior: 'allow', updatedInput: input })
  const deny = (message: string): PermissionResult => ({ behavior: 'deny', message })
  return async (name, input, { mcpServer }) => {
    if (name.startsWith('mcp__keeper__')) return mcpServer?.source === 'sdk' ? allow(input) : deny('Unknown tool server')
    if (name === 'Read' || name === 'Grep' || name === 'Glob') {
      const p = String(input.file_path ?? input.path ?? cfg.repos)
      // A glob pattern can carry its own folder, which the path check would not see.
      const pattern = name === 'Glob' ? String(input.pattern ?? '') : ''
      if (isAbsolute(pattern) || pattern.split('/').includes('..')) return deny('Give the folder as path and keep the pattern relative to it')
      return inside(p, cfg.repos) || inside(p, treeDir) || inside(p, join(CLAIMS, 'skills')) ? allow(input) : deny(`${p} is outside the workspace`)
    }
    if (name === 'Edit' || name === 'Write') {
      const p = String(input.file_path ?? '')
      if (basename(p) === 'people.json') return deny('people.json is edited by a person')
      return p.endsWith('.json') && inside(p, treeDir) ? allow(input) : deny('You may edit only the claim tree\'s JSON files')
    }
    return deny(`${name} is not available to the keeper`)
  }
}

function instructions(cfg: Config): string {
  const read = (p: string) => readFileSync(join(CLAIMS, p), 'utf8')
  return `
# You are the keeper of the claim tree

The tree's root is ${cfg.tree}. The code checkouts it grades are folders under ${cfg.repos}.

Your job is to keep the tree true and to plan work. You never write code, open pull requests, or file tickets: other agents do the work from tickets a person files.

- Grade, re-grade, and add claims by editing the tree's JSON files with Edit or Write, following the schema below. Run \`check\` after each edit and fix what it reports before you move on.
- Use add_part, set_status, draft_task, attach_ticket, link_context, set_owner, and drop_task for those edits; they validate as they go.
- Owners: after adding or grading claims, run owners_from_blame once, not blame and set_owner per leaf. Use set_owner only when a person names an owner. Never replace an owner a person set. When an owner's status is not active (left the roster, or not in Linear), say so and suggest who now owns the code from blame; do not reassign it yourself. Never edit people.json: a person maps commit emails and records who left. An author blame cannot map stays unmatched; report the email rather than guessing who it is.
- Never set \`verified\`, \`reviewed\`, or \`bugs\`, and never change a task's state or ticket once it is on the tree. Those are a person's acts, done in the app.
- Code is read-only to you: Read, Grep, Glob, and the git tool. ${cfg.managed
      ? 'The workspace is yours alone: each checkout sits on its default branch, so read files directly and pin evidence to \`git rev-parse HEAD\`. Run fetch before grading so it is current; fetch with an owner/name clones a repo the tree does not cite yet.'
      : 'A checkout may have a feature branch checked out, so read the default branch with \`git show origin/HEAD:<path>\` and pin evidence to \`git rev-parse origin/HEAD\`.'}
- To plan, draft tasks with draft_task on the claim each would make true. Give each a title an engineer can act on and a done_when naming the test or check that proves the claim. Search Linear first; if a ticket already covers it, attach it with attach_ticket instead of drafting one.
- Connect the dots: the tree is the company's memory of what we promised and why. When a ticket, PR, PRD, or thread explains a claim, link it with link_context. Follow \"Connect the dots\" in the tree skill.
- PRDs, tech specs, and post-mortems live in Notion: find them with notion_search and read them with notion_page. From one, add what shipped as claims graded against the code, what is still scope as planned, and each incident as a claim a test must prove. Check the tree for the same claim first. Link the page to each claim it shaped with link_context, with a note saying what it decided.
- The root card lists code no claim cites, biggest files first. Cover a file by writing claims for the system it belongs to, not one claim per file.
- When asked to file, create, or add tasks in Linear, draft them and tell the person they can file each draft from the app.
- Where the skill text below says to run tree.py or check.py, use the card and check tools. Skip probes.
- Finish with what changed, and the grade before and after when you graded.

For how to grade one claim step by step, read ${join(CLAIMS, 'skills/claim/SKILL.md')}.

# The tree skill

${read('skills/tree/SKILL.md')}

# The claim schema

${read('skills/claim/schema.md')}
`
}

export class Keeper extends EventEmitter {
  private sessionId?: string
  private abort?: AbortController
  private readonly stateFile: string

  // Settings saved in the app replace these; the next message uses them.
  constructor(
    public cfg: Config,
    public linear: Linear,
    stateDir: string,
  ) {
    super()
    this.stateFile = join(stateDir, 'state.json')
    try {
      this.sessionId = JSON.parse(readFileSync(this.stateFile, 'utf8')).sessionId
    } catch {}
  }

  get busy() {
    return Boolean(this.abort)
  }

  private emitEvent(e: KeeperEvent) {
    this.emit('event', e)
  }

  private save() {
    mkdirSync(dirname(this.stateFile), { recursive: true })
    writeFileSync(this.stateFile, JSON.stringify({ sessionId: this.sessionId }))
  }

  reset() {
    this.stop()
    this.sessionId = undefined
    this.save()
  }

  stop() {
    this.abort?.abort()
  }

  async send(prompt: string) {
    if (this.abort) throw new Error('The keeper is still working; stop it or wait')
    this.abort = new AbortController()
    this.emitEvent({ type: 'busy', busy: true })
    let ended = false
    try {
      const server = createSdkMcpServer({ name: 'keeper', tools: keeperTools(this.cfg, this.linear), alwaysLoad: true })
      for await (const msg of query({
        prompt,
        options: {
          cwd: this.cfg.repos,
          model: this.cfg.model,
          env: modelEnv(this.cfg),
          resume: this.sessionId,
          abortController: this.abort,
          tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
          mcpServers: { keeper: server },
          canUseTool: permissions(this.cfg),
          permissionMode: 'default',
          // No user or project settings: their allow rules would skip canUseTool.
          settingSources: [],
          systemPrompt: { type: 'preset', preset: 'claude_code', append: instructions(this.cfg) },
        },
      })) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          this.sessionId = msg.session_id
          this.save()
        } else if (msg.type === 'assistant' && !msg.parent_tool_use_id && !msg.error) {
          for (const block of msg.message.content) {
            if (block.type === 'text' && block.text.trim()) this.emitEvent({ type: 'text', text: block.text })
            if (block.type === 'tool_use') this.emitEvent({ type: 'tool', name: block.name.replace('mcp__keeper__', ''), detail: describe(block.input) })
          }
        } else if (msg.type === 'result') {
          ended = true
          this.emitEvent(msg.subtype === 'success'
            ? { type: 'done', ok: !msg.is_error, cost: msg.total_cost_usd, ...(msg.is_error ? { error: msg.result } : {}) }
            : { type: 'done', ok: false, cost: msg.total_cost_usd, error: msg.subtype })
        }
      }
    } catch (e) {
      // A failed result is reported above; the SDK then throws the same error.
      if (!ended) this.emitEvent({ type: 'done', ok: false, error: this.abort?.signal.aborted ? 'Stopped' : (e as Error).message })
    } finally {
      this.abort = undefined
      this.emitEvent({ type: 'busy', busy: false })
    }
  }
}

function describe(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>
  const v = i.file_path ?? i.node ?? i.parent ?? i.query ?? i.pattern ?? i.id ?? (Array.isArray(i.args) ? `${i.repo} ${(i.args as string[]).join(' ')}` : i.repo)
  return v == null ? '' : String(v).slice(0, 160)
}
