# Global claim tree

How it works is in `skills/keeper/SKILL.md` and `skills/claim/schema.md`. This file keeps the decisions behind it.

## Decisions

- Trees live in their own data-only repo, with `mission.json` at the top. This plugin stays a generic tool.
- Strength ladder: planned < agent-verified < human-verified < integration tested < unit tested / formally verified. Gaps and bugs sit outside it, in red.
- Bugs are a person's report, kept apart from a leaf's grade, so clearing one restores what was there.
- The explorer runs locally (`tree.py serve`), so a private tree is never published. The GitHub Pages site (`site/`) shows only a read-only snapshot of a demo tree of public libraries, pinned to release tags in `site/demo/repos.txt` and rebuilt by `site/build.sh`.
- The keeper agent keeps the tree and plans; it never executes. Code changes come from other agents working from tasks on the tree, which carry the claim key and a "done when". The keeper sees the merge in git and grades the claim again, so the task is the only handoff.
- Approving a task is the person's call, and so is filing it. The app's keeper has no tool that creates an issue or changes a task's state, so no prompt can get it to; a person clicks in the Inbox. In Claude Code, the `keeper` skill files through a Linear connector, one issue per call, only for drafts the person names in the conversation, and records each with `tree.py track`.
- A tracker is optional. A task lives on the claim it would make true, and a person can approve and move it there with no ticket. With a ticket, the tracker owns its state and the app syncs it back. Linear should never be the only place the work can be managed.
- There are two queues and nothing sits in both. The Inbox is what waits on a person: decisions, definitions, drafts. `tree.py work` is what needs no person. An agent that needs a person writes a decision into the tree instead of asking in a chat, so every question has one place to be answered.
- A person's answer is recorded on the decision, and an agent applies it. Agreeing to a definition is the exception: it only stamps a review, so the edit does it at once.
- `tree.py take` is the lock between builders. It is a field in a file under the same lock every edit takes, not a service, so any harness can use it.
- The unattended tick is a section of the keeper skill, not app code. The app only decides when to start one: on a timer, when the keeper's work list is not empty and differs from what the last tick left. That guard matters because a gap that stays a gap stays listed, and each tick spends model tokens. It is off by default.
- The keeper's role lives in `skills/keeper/SKILL.md`, which the app's prompt includes whole. The app's prompt adds only what differs there: its tools, its workspace, and that it cannot file.
- The plugin is the executor side as well: `close-claim` takes a ticket the keeper planned, writes the check its "done when" names, and opens the PR. It never edits the tree; the keeper grades the claim again after the merge.
- The `keeper` subagent cannot be held to read-only code the way the app's keeper is: plugin agents may not ship hooks, so its limits are in its prompt. The app is the place for unattended runs.
- The desktop app is Electron, so the Agent SDK runs in its main process; it reuses `tree.py serve` and the explorer page rather than porting them.
- The keeper reads its own clones, which the app builds from the repos the tree cites and keeps on each default branch. It never sees anyone's working copies, branches, or worktrees, and evidence is pinned to what is on the default branch.
- The keeper runs on the Agent SDK pointed at OpenRouter, not on nanocode. nanocode's OpenRouter route covers only Codex models, and it has no way to deny tools, so it could not hold the keeper to read-only code and tree-only writes.
