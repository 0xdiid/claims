# Claims

Agent skills for Claude Code that treat what a product promises as a set of claims, and check each claim against the code and its tests.

| Skill | What it does |
|---|---|
| `claim` | Break a claim into a reviewed tree of sub-claims, grade each leaf against the code, draw it as a page |
| `audit-claims` | Collect what the website, docs, and app tell users into claim trees, grade them, rank what is false or mislabeled |
| `investigate-claims` | Map a competitor's claims against their code, then grade the same claims against yours |
| `claim-deck` | Build a one-slide-per-claim review page for a pull request, with evidence grades and diagrams |
| `keeper` | Keep one global tree from the mission down to every claim: grade it, plan features and gaps into tasks, file them to Linear, and explore it in a local app |
| `close-claim` | Work a ticket the keeper planned: write the check its "done when" names, make it pass, and open a PR |

Every leaf gets one grade: `proven` (a test, lint rule, type rule, or probe of the running system enforces it), `partial`, `asserted` (only a comment or a one-off check says so), or `gap`. A branch takes its weakest child's grade, and stays capped at `asserted` until a person agrees its children cover it. `claim/schema.md` has the format.

A tree can hold more than what is true today. Each claim has a status: `shipped`, `planned`, `proposed` (an idea), or `cut`. Only shipped claims count toward the grade, so a gap in one is a bug, and plans and ideas sit in the same tree without turning it red. `check.py --stale` names the claims whose evidence changed since they were graded, `check.py --probe` re-runs the probes, and `check.py --diff <rev>` fails when a shipped claim grades worse than it did at that commit, so an agent or a CI job can keep a tree current without grading all of it again.

Each leaf also has a strength, from how it is checked: planned, agent-verified, human-verified, integration tested, or unit tested / formally verified. A person can file a bug on any claim, which turns it and everything above it red until it is fixed. The `keeper` skill joins every tree into one, under the mission, and grades the whole thing or any branch with a letter: open bugs, gaps, unreviewed definitions, stale evidence, and how much rests on one-off reads all pull it down. `python3 skills/keeper/tree.py serve <mission.json> --repos <workspace>` opens the explorer, where the tree is drawn colored by strength and kept up to date as agents edit it. Try it on `skills/keeper/example/mission.json`. `keeper/` wraps the explorer in a desktop app with a keeper agent that grades the tree and drafts tasks, which a person files to Linear with one click.

The plugin does the same work without the app. `/claims:keeper` keeps the tree in the conversation and files the drafts you name through a Linear connector; the `keeper` subagent refreshes it in the background. `/claims:close-claim <ticket>` is the other side: it does the work a ticket asks for and opens the PR, and the keeper grades the claim again once it merges.

Every skill ends in a page you scroll one slide at a time. Each open decision is a slide with a diagram of what it is about and the options, recommended first. Each map draws the claims as one picture, colored by grade. `claim/diagram.md` has the diagram grammar.

## Install

In Claude Code:

```
/plugin install claims --marketplace 0xdiid/claims
```

On Claude Code older than 2.1.275, add the marketplace first:

```
/plugin marketplace add 0xdiid/claims
/plugin install claims@diid
```

The skills then run as `/claims:claim`, `/claims:audit-claims`, and so on. Get updates with `/plugin marketplace update diid`.

For other agents, such as Cursor or Codex: `npx skills add 0xdiid/claims`.

The scripts need only Python 3. Check them with `python3 skills/claim/check.py --self-test` and `python3 skills/keeper/tree.py --self-test`. The keeper app's tests run with `pnpm test` in `keeper/`.
