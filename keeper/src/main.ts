import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { CONFIG_DIR, loadConfig, PROVIDERS, writeSettings, type Config, type Provider, type Settings } from './config.js'
import { citedRepos, Keeper, keeperWork, TICK } from './keeper.js'
import { Linear } from './linear.js'
import { readSecrets, writeSecrets } from './secrets.js'
import { fileDraft, syncPeople, syncTickets } from './sync.js'
import { blank, CLAIMS, createTree, TREE_PY } from './tree.js'
import { checkouts, REPO, syncWorkspace, type SyncResult } from './workspace.js'

const SYNC_MS = 60_000

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => done(port))
    })
    s.on('error', fail)
  })
}

async function waitUp(origin: string, server: ChildProcess) {
  for (let i = 0; i < 150; i++) {
    if (server.exitCode !== null) throw new Error('tree.py serve exited; run it by hand to see why')
    try {
      if ((await fetch(`${origin}/api/version`)).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('tree.py serve did not start')
}

type SettingsPatch = Settings & { openrouterKey?: string; linearKey?: string; notionKey?: string }

async function start() {
  const load = async () => loadConfig(process.env, CONFIG_DIR, await readSecrets(CONFIG_DIR))
  let cfg: Config = await load()
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const server = spawn('python3', [TREE_PY, 'serve', cfg.tree, '--repos', cfg.repos, '--port', String(port)], { stdio: ['ignore', 'inherit', 'inherit'] })
  // app.exit (used to relaunch) and Ctrl+C skip will-quit, so tie the server to the process itself.
  process.on('exit', () => server.kill())
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => app.quit())
  await waitUp(origin, server)

  const keeper = new Keeper(cfg, new Linear(cfg.linear.apiKey, cfg.linear.team), CONFIG_DIR)
  app.on('will-quit', () => keeper.stop())

  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    title: 'Claim Keeper',
    webPreferences: { preload: join(CLAIMS, 'keeper', 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  const external = (url: string) => {
    if (url.startsWith('https://')) shell.openExternal(url)
  }
  win.webContents.setWindowOpenHandler(({ url }) => (external(url), { action: 'deny' }))
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(origin + '/')) (e.preventDefault(), external(url))
  })
  keeper.on('event', (ev) => win.isDestroyed() || win.webContents.send('keeper:event', ev))

  // The app's own workspace: cloned and kept on each default branch by the app, never by hand.
  let sync: { running: boolean; at?: string; failed: SyncResult[] } = { running: false, failed: [] }
  const syncRepos = async () => {
    if (!cfg.managed) return
    sync = { ...sync, running: true }
    win.webContents.send('workspace:event', sync)
    try {
      const results = await syncWorkspace(cfg.repos, [...(await citedRepos(cfg)), ...cfg.extraRepos])
      sync = { running: false, at: new Date().toISOString(), failed: results.filter((r) => !r.ok) }
    } catch (e) {
      sync = { running: false, at: new Date().toISOString(), failed: [{ repo: 'tree', folder: '', ok: false, out: (e as Error).message }] }
    }
    if (!win.isDestroyed()) win.webContents.send('workspace:event', sync)
  }

  // Only the tree page this app serves may call in.
  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) =>
    ipcMain.handle(channel, (e: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!e.senderFrame?.url.startsWith(origin + '/')) throw new Error('forbidden')
      return fn(...(args as A))
    })

  const info = () => ({ linear: keeper.linear.ready, team: cfg.linear.team ?? null, model: cfg.model, provider: cfg.provider, busy: keeper.busy, example: cfg.example, blank: !cfg.example && blank(cfg.tree) })
  const overridden = ['CLAIM_TREE', 'CLAIM_REPOS', 'KEEPER_PROVIDER', 'KEEPER_MODEL', 'OPENROUTER_API_KEY', 'LINEAR_API_KEY', 'LINEAR_TEAM', 'NOTION_API_KEY'].filter((k) => process.env[k])
  handle('app:info', info)
  // Keys never go back to the page: only whether one is saved.
  handle('settings:get', async () => ({
    tree: cfg.tree,
    example: cfg.example,
    repos: cfg.repos,
    provider: cfg.provider,
    providers: PROVIDERS,
    model: cfg.model,
    linearTeam: cfg.linear.team ?? '',
    hasOpenrouterKey: Boolean(cfg.openrouterKey),
    hasLinearKey: Boolean(cfg.linear.apiKey),
    hasNotionKey: Boolean(cfg.notionKey),
    managed: cfg.managed,
    extraRepos: cfg.extraRepos,
    tickMinutes: cfg.tickMinutes,
    sync,
    overridden,
    checkouts: await checkouts(cfg.repos),
  }))
  handle('settings:pick', async (what: 'tree' | 'repos') => {
    const r = await dialog.showOpenDialog(win, what === 'tree'
      ? { title: 'Choose the tree\'s mission.json', properties: ['openFile'], filters: [{ name: 'Claim tree', extensions: ['json'] }] }
      : { title: 'Choose the folder that holds your code checkouts', properties: ['openDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  const repoList = (raw: unknown[]): string[] => {
    const bad = raw.find((r) => typeof r !== 'string' || !REPO.test(r))
    if (bad !== undefined) throw new Error(`${bad} is not owner/name`)
    return raw as string[]
  }
  handle('tree:create', async (mission: string, repos: unknown) => {
    if (process.env.CLAIM_TREE) throw new Error('CLAIM_TREE is set in the environment, so the app cannot switch trees; unset it and start again')
    if (!mission.trim()) throw new Error('Write the mission first')
    const extra = repoList(Array.isArray(repos) ? repos : [])
    const r = await dialog.showOpenDialog(win, { title: 'Choose a folder for the new tree', buttonLabel: 'Create tree here', properties: ['openDirectory', 'createDirectory'] })
    if (r.canceled) return null
    const tree = await createTree(r.filePaths[0], mission)
    writeSettings({ tree, extraRepos: [...new Set([...cfg.extraRepos, ...extra])] })
    // The old conversation was about another tree.
    keeper.reset()
    app.relaunch()
    app.exit(0)
    return { relaunching: true }
  })
  handle('settings:set', async (raw: SettingsPatch) => {
    const fields = ['tree', 'repos', 'provider', 'model', 'linearTeam', 'openrouterKey', 'linearKey', 'notionKey'] as const
    const patch: SettingsPatch = Object.fromEntries(fields.filter((f) => typeof raw?.[f] === 'string').map((f) => [f, (raw[f] as string).trim()]))
    if (Array.isArray(raw?.extraRepos)) patch.extraRepos = repoList(raw.extraRepos)
    if (raw?.tickMinutes !== undefined) patch.tickMinutes = Math.max(0, Math.round(Number(raw.tickMinutes)) || 0)
    const { openrouterKey, linearKey, notionKey, ...rest } = patch
    // A bad path here would stop the next launch before any window opens, so check it first.
    if (rest.tree && !(existsSync(rest.tree) && statSync(rest.tree).isFile())) throw new Error(`${rest.tree} is not a file`)
    if (rest.repos && !(existsSync(rest.repos) && statSync(rest.repos).isDirectory())) throw new Error(`${rest.repos} is not a folder`)
    if (rest.provider && !PROVIDERS.includes(rest.provider as Provider)) throw new Error('Unknown provider')
    if (openrouterKey !== undefined || linearKey !== undefined || notionKey !== undefined) await writeSecrets(CONFIG_DIR, { openrouterKey, linearKey, notionKey })
    // An empty workspace folder means the app's own one again.
    const moved = (rest.tree && rest.tree !== cfg.tree) || (rest.repos !== undefined && (rest.repos || null) !== (cfg.managed ? null : cfg.repos))
    writeSettings(rest)
    if (moved) {
      // tree.py serve is bound to one tree and workspace, so start over with the new ones.
      app.relaunch()
      app.exit(0)
      return { relaunching: true }
    }
    cfg = await load()
    keeper.cfg = cfg
    keeper.linear = new Linear(cfg.linear.apiKey, cfg.linear.team)
    if (rest.extraRepos) void syncRepos()
    return { relaunching: false, info: info() }
  })
  handle('workspace:sync', () => void syncRepos())
  handle('keeper:send', (text: string) => {
    if (keeper.busy) throw new Error('The keeper is still working; stop it or wait')
    void keeper.send(text)
  })
  handle('keeper:stop', () => keeper.stop())
  handle('keeper:reset', () => keeper.reset())
  // A person's click is the only path to a new ticket.
  handle('linear:file', (key: string, task: number) => fileDraft(cfg.tree, origin, keeper.linear, key, task))

  const syncLinear = () => keeper.linear.ready && Promise.all([syncTickets(cfg.tree, origin, keeper.linear), syncPeople(cfg.tree, keeper.linear)]).catch((e) => console.error('Linear sync:', e.message))
  void syncLinear()
  setInterval(syncLinear, SYNC_MS)

  // The tick: the keeper runs by itself when the tree has work for it that the last tick did not already see.
  let tickedAt = Date.now()
  let left = ''
  const tick = async () => {
    if (!cfg.tickMinutes || cfg.example || keeper.busy || sync.running || Date.now() - tickedAt < cfg.tickMinutes * 60_000) return
    tickedAt = Date.now()
    await syncRepos()
    const work = await keeperWork(cfg)
    if (!work.startsWith('[') || work === '[]' || work === left || keeper.busy) return
    await keeper.send(TICK)
    left = await keeperWork(cfg)
  }
  setInterval(() => void tick().catch((e) => console.error('Tick:', e.message)), SYNC_MS)

  await win.loadURL(origin + '/')
  void syncRepos()
}

app.whenReady().then(start).catch((e) => {
  dialog.showErrorBox('Claim Keeper could not start', (e as Error).message)
  app.quit()
})
app.on('window-all-closed', () => app.quit())
