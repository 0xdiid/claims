# Claim Keeper

A desktop app for the global claim tree: the explorer, an Inbox where a person signs off on decisions, definitions, and draft tasks, a keeper agent that grades the tree and drafts tasks, and optional Linear filing and sync.

## Run it

```bash
pnpm install
pnpm start
```

It needs Python 3. On first launch it shows the example tree and opens Settings.

## Start a new tree

In Settings, open "Start a new tree", write your mission in one sentence, list your GitHub repos as `owner/name`, and choose a folder. The app writes `mission.json` there and restarts with a first message to the keeper already written. Send it, and the keeper reads your code and builds the rest. Commit the folder as its own repo.

## Settings

Everything is set in the app's Settings tab:

- **Tree**: the root `mission.json` of your claim tree repo.
- **Workspace**: the code the keeper reads. By default the app builds its own, apart from your checkouts: it clones every repo the tree's evidence cites (`tree.py repos`), plus any you list under "Also clone", into `~/.config/claim-keeper/workspace`, and keeps each one on its default branch, detached. It updates them at launch, when you press Update now, and when the keeper runs its fetch tool, and throws away anything else in those folders. Clones use your git credentials for github.com over HTTPS. You can point it at a folder of your own instead, but then the keeper reads whatever branch each checkout has out.
- **Model**: OpenRouter by default (`anthropic/claude-opus-5.5`), or Anthropic directly through a Claude login or `ANTHROPIC_API_KEY`.
- **Keys**: OpenRouter, Linear, and Notion. The Notion key is an internal integration's; the keeper reads only pages shared with it. They are encrypted with the macOS keychain and never shown again.
- **Linear team**: the team key drafts are filed to, such as `PE`. Leave Linear out and tasks are tracked in the tree.
- **Run the keeper by itself**: minutes between unattended ticks. 0, the default, is never.

Settings live in `~/.config/claim-keeper/`. `CLAIM_TREE`, `CLAIM_REPOS` (a folder of your own), `KEEPER_PROVIDER`, `KEEPER_MODEL`, `OPENROUTER_API_KEY`, `LINEAR_API_KEY`, `LINEAR_TEAM`, `NOTION_API_KEY`, and `KEEPER_TICK_MINUTES` override them for one run.

## What each side can do

| | Keeper agent | You, in the app |
|---|---|---|
| Code checkouts | read, and read-only git | |
| Tree JSON | edit, draft and drop tasks, write decisions | everything the explorer does |
| Inbox | reads your answers and applies them | answer decisions, agree to definitions, approve and move tasks |
| Linear (optional) | read and search | file a draft as an issue |
| Notion | search and read pages | |

The keeper runs only when you message it, unless you set "Run the keeper by itself every N minutes" in Settings (or `KEEPER_TICK_MINUTES`). Then it ticks on that interval when the tree has new work for it, as "Run unattended" in the keeper skill says; other harnesses can run the same loop from the `take-work` skill.

Linear is optional. Without it, approve a draft in the Inbox and move it there by hand. With it, every minute the app pulls the state of each filed ticket into its task. A ticket that is done while its claim is still a gap shows at the top of the Work queue.

The keeper's conversation persists across restarts; New conversation starts over. With OpenRouter, the code and tree the keeper reads pass through OpenRouter to the model provider.
