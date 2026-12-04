# Global claim tree

How it works is in `skills/tree/SKILL.md` and `skills/claim/schema.md`. This file keeps the decisions behind it.

## Decisions

- Trees live in their own data-only repo, with `mission.json` at the top. This plugin stays a generic tool.
- Strength ladder: planned < agent-verified < human-verified < integration tested < unit tested / formally verified. Gaps and bugs sit outside it, in red.
- Bugs are a person's report, kept apart from a leaf's grade, so clearing one restores what was there.
- The explorer runs locally (`tree.py serve`). No GitHub Pages, so a private tree is never published.
- The keeper agent keeps the tree and plans; it never executes. Code changes come from other agents working from Linear tickets, which carry the claim key and a "done when". The keeper sees the merge in git and grades the claim again, so the ticket is the only handoff.
- Filing a ticket needs a person's click for now. The keeper has no tool that creates an issue, so no prompt can get it to file one.
- The desktop app is Electron, so the Agent SDK runs in its main process; it reuses `tree.py serve` and the explorer page rather than porting them.
- The keeper reads its own clones, which the app builds from the repos the tree cites and keeps on each default branch. It never sees anyone's working copies, branches, or worktrees, and evidence is pinned to what is on the default branch.
- The keeper runs on the Agent SDK pointed at OpenRouter, not on nanocode. nanocode's OpenRouter route covers only Codex models, and it has no way to deny tools, so it could not hold the keeper to read-only code and tree-only writes.
