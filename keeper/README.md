# Claim Keeper

A desktop app for the global claim tree: the explorer, a keeper agent that grades the tree and drafts tasks, and Linear filing and sync.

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
- **Linear team**: the team key drafts are filed to, such as `PE`.

Settings live in `~/.config/claim-keeper/`. `CLAIM_TREE`, `CLAIM_REPOS` (a folder of your own), `KEEPER_PROVIDER`, `KEEPER_MODEL`, `OPENROUTER_API_KEY`, `LINEAR_API_KEY`, `LINEAR_TEAM`, and `NOTION_API_KEY` override them for one run.

## What each side can do

| | Keeper agent | You, in the app |
|---|---|---|
| Code checkouts | read, and read-only git | |
| Tree JSON | edit, draft and drop tasks | everything the explorer does |
| Linear | read and search | file a draft as an issue |
| Notion | search and read pages | |

Every minute the app pulls the state of each filed ticket into its task. A ticket that is done while its claim is still a gap shows at the top of the Work queue.

The keeper's conversation persists across restarts; New conversation starts over. With OpenRouter, the code and tree the keeper reads pass through OpenRouter to the model provider.
