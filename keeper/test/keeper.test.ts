import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig, modelEnv, readSettings, writeSettings } from '../src/config.js'
import { gitProblem, inside } from '../src/guard.js'
import { permissions } from '../src/keeper.js'
import { issueBody, Linear, stateOf } from '../src/linear.js'

const ws = mkdtempSync(join(tmpdir(), 'keeper-'))
const treeDir = join(ws, 'claim-tree')
mkdirSync(join(ws, 'app', 'src'), { recursive: true })
mkdirSync(treeDir)
writeFileSync(join(treeDir, 'mission.json'), '{}')
symlinkSync(tmpdir(), join(ws, 'app', 'out'))
const cfg = loadConfig({ CLAIM_TREE: join(treeDir, 'mission.json'), CLAIM_REPOS: ws }, join(ws, 'nope'))

describe('guard', () => {
  it('keeps paths inside the folder, links resolved', () => {
    expect(inside(join(ws, 'app', 'src', 'new.ts'), ws)).toBe(true)
    expect(inside(join(ws, '..', 'x'), ws)).toBe(false)
    expect(inside(join(ws, 'app', 'out', 'x'), ws)).toBe(false)
    expect(inside(join(ws, 'missing', 'deep', 'x'), ws)).toBe(false)
  })

  it('allows only read-only git', () => {
    const app = join(ws, 'app')
    expect(gitProblem(['log', '-5', '--', 'src/a.ts'], app)).toBeNull()
    expect(gitProblem(['log', '--oneline', 'HEAD~1..HEAD'], app)).toBeNull()
    expect(gitProblem(['push'], app)).toMatch(/not allowed/)
    expect(gitProblem(['diff', '--output=/tmp/x'], app)).toMatch(/--output/)
    expect(gitProblem(['diff', '--outp=/tmp/x'], app)).toMatch(/--outp/)
    expect(gitProblem(['diff', '--no-index', '/etc/passwd', 'x'], app)).toMatch(/--no-index/)
    expect(gitProblem(['grep', '-nO', 'x'], app)).toMatch(/-nO/)
    expect(gitProblem(['diff', '/dev/null', '/etc/hosts'], app)).toMatch(/outside/)
    expect(gitProblem(['diff', '--', '../claim-tree/mission.json'], app)).toMatch(/outside/)
    expect(gitProblem(['blame', '--contents', '/etc/hosts', 'src/a.ts'], app)).toMatch(/--contents/)
    expect(gitProblem(['blame', '--ignore-revs-file=/etc/hosts', 'src/a.ts'], app)).toMatch(/outside/)
    expect(gitProblem([], app)).toMatch(/not allowed/)
  })
})

describe('permissions', () => {
  const can = permissions(cfg)
  const ask = (name: string, input: Record<string, unknown>, source?: string) =>
    can(name, input, { signal: new AbortController().signal, ...(source ? { mcpServer: { name: 'keeper', source } } : {}) } as never)

  it('lets the keeper read the workspace and edit only tree JSON', async () => {
    expect((await ask('Read', { file_path: join(ws, 'app', 'src', 'a.ts') })).behavior).toBe('allow')
    expect((await ask('Read', { file_path: '/etc/hosts' })).behavior).toBe('deny')
    expect((await ask('Grep', { pattern: 'x' })).behavior).toBe('allow')
    expect((await ask('Glob', { pattern: '**/*.ts' })).behavior).toBe('allow')
    expect((await ask('Glob', { pattern: '/etc/*' })).behavior).toBe('deny')
    expect((await ask('Glob', { pattern: '../../*' })).behavior).toBe('deny')
    expect((await ask('Edit', { file_path: join(treeDir, 'mission.json') })).behavior).toBe('allow')
    expect((await ask('Write', { file_path: join(ws, 'app', 'src', 'a.json') })).behavior).toBe('deny')
    expect((await ask('Write', { file_path: join(treeDir, 'notes.md') })).behavior).toBe('deny')
    expect((await ask('Edit', { file_path: join(treeDir, 'people.json') })).behavior).toBe('deny')
    expect((await ask('Bash', { command: 'ls' })).behavior).toBe('deny')
  })

  it('trusts only its own in-process tools', async () => {
    expect((await ask('mcp__keeper__card', {}, 'sdk')).behavior).toBe('allow')
    expect((await ask('mcp__keeper__card', {}, 'project')).behavior).toBe('deny')
    expect((await ask('mcp__linear__save_issue', {}, 'user')).behavior).toBe('deny')
  })
})

describe('config', () => {
  it('uses the workspace it is given, and defaults the model to Opus on OpenRouter', () => {
    expect(cfg.repos).toBe(ws)
    expect([cfg.provider, cfg.model]).toEqual(['openrouter', 'anthropic/claude-opus-5.5'])
  })

  it('shows the example tree until one is chosen', () => {
    const c = loadConfig({}, join(ws, 'nope'))
    expect([c.example, c.tree.endsWith('example/mission.json')]).toEqual([true, true])
  })

  it('saves settings, keeps keys out of them, and lets the environment win', () => {
    const dir = join(ws, 'conf')
    writeSettings({ tree: join(treeDir, 'mission.json'), provider: 'anthropic', linearTeam: 'PE' }, dir)
    writeSettings({ model: 'claude-sonnet-5-5' }, dir)
    expect(readSettings(dir)).toEqual({ tree: join(treeDir, 'mission.json'), provider: 'anthropic', linearTeam: 'PE', model: 'claude-sonnet-5-5' })
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600)
    const c = loadConfig({ LINEAR_TEAM: 'XX' }, dir, { linearKey: 'k' })
    expect([c.example, c.provider, c.linear.team, c.linear.apiKey]).toEqual([false, 'anthropic', 'XX', 'k'])
  })

  it('reads the older nested Linear team', () => {
    const dir = join(ws, 'old')
    mkdirSync(dir)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ linear: { team: 'PE' } }))
    expect(readSettings(dir)).toEqual({ linearTeam: 'PE' })
  })

  it('points the Agent SDK at OpenRouter with the saved key', () => {
    expect(() => modelEnv(cfg, {})).toThrow(/No OpenRouter key/)
    const env = modelEnv({ ...cfg, openrouterKey: 'sk-or-x' }, { PATH: '/bin', ANTHROPIC_API_KEY: 'real' })
    expect(env).toEqual({ PATH: '/bin', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: 'sk-or-x', ANTHROPIC_API_KEY: '' })
    expect(modelEnv({ ...cfg, provider: 'anthropic' }, { ANTHROPIC_API_KEY: 'real' })).toEqual({ ANTHROPIC_API_KEY: 'real' })
  })
})

describe('linear', () => {
  it('maps workflow states onto task states', () => {
    expect(['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'].map(stateOf)).toEqual([
      'filed', 'filed', 'filed', 'started', 'done', 'canceled', 'canceled',
    ])
  })

  it('writes the claim and its proof into the ticket', () => {
    const body = issueBody(
      { key: 'features/x.json#y', claim: 'Y holds', grade: 'gap', strength: 'gap', note: 'No test.', evidence: [{ label: 'a.ts:1', url: 'https://github.com/a' }, { label: 'b', url: 'javascript:x' }] },
      { title: 'T', doneWhen: 'a unit test asserts Y', by: 'keeper', date: '2026-12-01', state: 'draft' },
    )
    expect(body).toContain('**Done when:** a unit test asserts Y')
    expect(body).toContain('`features/x.json#y`')
    expect(body).toContain('[a.ts:1](https://github.com/a)')
    expect(body).not.toContain('javascript:')
  })

  it('refuses ids it would inline into a query', async () => {
    const linear = new Linear('k', 'PE')
    await expect(linear.issue('PE-1") { x }')).rejects.toThrow(/not an issue id/)
    expect(await linear.states(['bad"id'])).toEqual({})
    expect(new Linear(undefined, 'PE').ready).toBe(false)
  })
})

describe('workspace', () => {
  it('lists each git checkout and whether staleness can track it', async () => {
    const { checkouts } = await import('../src/workspace.js')
    execFileSync('git', ['init', '-q', join(ws, 'app')])
    expect(await checkouts(ws)).toEqual([{ name: 'app', repo: null, tracked: false, copies: 0 }])
    for (const name of ['app-wt', 'App']) {
      execFileSync('git', ['init', '-q', join(ws, 'ws2', name)])
      execFileSync('git', ['-C', join(ws, 'ws2', name), 'remote', 'add', 'origin', 'git@github.com:Acme/app.git'])
    }
    expect(await checkouts(join(ws, 'ws2'))).toEqual([{ name: 'App', repo: 'acme/app', tracked: false, copies: 1 }])
    expect(await checkouts(join(ws, 'missing'))).toEqual([])
  })
})
