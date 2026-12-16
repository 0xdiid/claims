import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { keeperTools } from '../src/keeper.js'
import { Linear } from '../src/linear.js'
import { pageId } from '../src/notion.js'
import { blank, CLAIMS, createTree } from '../src/tree.js'

const ws = mkdtempSync(join(tmpdir(), 'keeper-tools-'))
cpSync(join(CLAIMS, 'skills', 'keeper', 'example'), join(ws, 'claim-tree'), { recursive: true })
const app = join(ws, 'app')
mkdirSync(app)
const git = (...a: string[]) => execFileSync('git', ['-C', app, ...a], { encoding: 'utf8' })
git('init', '-q')
writeFileSync(join(app, 'a.ts'), 'export const a = 1\n')
git('add', '.')
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'first')

const cfg = loadConfig({ CLAIM_TREE: join(ws, 'claim-tree', 'mission.json'), CLAIM_REPOS: ws }, join(ws, 'none'))
const tools = Object.fromEntries(keeperTools(cfg, new Linear()).map((t) => [t.name, t]))
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await tools[name].handler(args as never, {})
  return { text: (r.content[0] as { text: string }).text, error: Boolean(r.isError) }
}

describe('createTree', () => {
  it('writes a root that passes the check and never overwrites a tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeper-new-'))
    const file = await createTree(dir, ' We ship what we say ')
    expect(JSON.parse(readFileSync(file, 'utf8')).claims.mission.claim).toBe('We ship what we say')
    expect(blank(file)).toBe(true)
    expect(blank(cfg.tree)).toBe(false)
    await expect(createTree(dir, 'Again')).rejects.toThrow(/already exists/)
    await expect(createTree(mkdtempSync(join(tmpdir(), 'keeper-new-')), ' ')).rejects.toThrow(/mission/)
  })
})

describe('keeper tools', () => {
  it('has no tool that files a ticket, writes code, or runs a shell', () => {
    expect(Object.keys(tools).sort()).toEqual(['add_part', 'attach_ticket', 'blame', 'card', 'check', 'draft_task', 'drop_task', 'fetch', 'git', 'linear_issue', 'linear_search', 'link_context', 'notion_page', 'notion_search', 'owners_from_blame', 'set_owner', 'set_status', 'work'])
  })

  it('grades and checks the tree', async () => {
    expect((await call('card', {})).text).toMatch(/^Grade [A-F]: /)
    expect((await call('check', {})).error).toBe(false)
  })

  it('drafts and drops tasks, and cannot file them', async () => {
    const file = join(ws, 'claim-tree', 'features', 'payouts.json')
    const node = 'features/payouts.json'
    const r = await call('draft_task', { node, title: 'Add a refund test', done_when: 'a unit test asserts refunds' })
    expect(r).toEqual({ text: expect.stringMatching(/^Drafted task 1 on /), error: false })
    const root = JSON.parse(readFileSync(file, 'utf8'))
    expect(root.claims[root.root].tasks[0]).toMatchObject({ by: 'keeper', state: 'draft' })
    expect((await call('drop_task', { node, task: 1 })).error).toBe(false)
    expect((await call('drop_task', { node, task: 1 })).text).toMatch(/no task 1/)
    expect((await call('work', {})).error).toBe(false)
  })

  it('runs read-only git in a checkout under the workspace', async () => {
    expect((await call('git', { repo: 'app', args: ['log', '--format=%s'] })).text).toBe('first')
    expect((await call('git', { repo: 'app', args: ['push'] })).error).toBe(true)
    expect((await call('git', { repo: '../..', args: ['log'] })).text).toMatch(/not a checkout/)
  })

  it('reports Linear as not set up instead of failing silently', async () => {
    expect((await call('linear_search', 'link_context', { query: 'x' })).text).toMatch(/No Linear key/)
  })

  it('reports Notion as not set up, and reads page ids from URLs', async () => {
    expect((await call('notion_search', { query: 'x' })).text).toMatch(/No Notion key/)
    expect(pageId('https://app.notion.com/p/Some-PRD-0123456789abcdef0123456789abcdef')).toBe('0123456789abcdef0123456789abcdef')
    expect(pageId('01234567-89ab-cdef-0123-456789abcdef')).toBe('0123456789abcdef0123456789abcdef')
    expect(() => pageId('not-a-page')).toThrow(/not a Notion page/)
  })
})
