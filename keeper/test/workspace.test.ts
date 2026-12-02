import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { checkouts, folderFor, syncWorkspace } from '../src/workspace.js'

const root = mkdtempSync(join(tmpdir(), 'keeper-ws-'))
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' })

// A stand-in for GitHub: bare repos at <root>/remote/<owner>/<name>.git, each with one commit on main.
function remote(repo: string, content: string) {
  const work = join(root, 'src', repo)
  mkdirSync(work, { recursive: true })
  git(work, 'init', '-q', '-b', 'main')
  writeFileSync(join(work, 'a.txt'), content)
  git(work, 'add', '.')
  git(work, 'commit', '-qm', content)
  execFileSync('git', ['clone', '-q', '--bare', work, join(root, 'remote', `${repo}.git`)])
  return work
}
const host = `file://${join(root, 'remote')}/`

describe('managed workspace', () => {
  it('is the default, inside the app config folder', () => {
    const c = loadConfig({}, join(root, 'conf'))
    expect([c.managed, c.repos]).toEqual([true, join(root, 'conf', 'workspace')])
    expect(loadConfig({ CLAIM_REPOS: root }, join(root, 'conf')).managed).toBe(false)
  })

  it('names folders after repos, and owner-name only on a clash', () => {
    expect(folderFor('acme/app', ['acme/app', 'acme/web'])).toBe('app')
    expect(folderFor('acme/app', ['acme/app', 'other/app'])).toBe('acme-app')
  })

  it('clones, then follows the default branch and discards local changes', async () => {
    const work = remote('acme/app', 'one')
    const ws = join(root, 'ws')
    const [first] = await syncWorkspace(ws, ['acme/app'], 4, host)
    expect(first).toMatchObject({ repo: 'acme/app', folder: 'app', ok: true })
    expect(readFileSync(join(ws, 'app', 'a.txt'), 'utf8')).toBe('one')

    writeFileSync(join(ws, 'app', 'a.txt'), 'local edit')
    writeFileSync(join(work, 'a.txt'), 'two')
    git(work, 'commit', '-qam', 'two')
    git(work, 'push', '-q', join(root, 'remote', 'acme/app.git'), 'main')
    await syncWorkspace(ws, ['acme/app'], 4, host)
    expect(readFileSync(join(ws, 'app', 'a.txt'), 'utf8')).toBe('two')
    expect(await checkouts(ws)).toEqual([{ name: 'app', repo: 'acme/app', tracked: true, copies: 0 }])
  })

  it('reports a repo it cannot reach without stopping the rest', async () => {
    remote('acme/web', 'w')
    const results = await syncWorkspace(join(root, 'ws2'), ['acme/missing', 'acme/web', '-x/y'], 2, host)
    expect(results.map((r) => [r.repo, r.ok])).toEqual([['-x/y', false], ['acme/missing', false], ['acme/web', true]])
  })
})
