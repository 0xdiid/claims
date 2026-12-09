# Plan a feature

A feature is done when we can say what it does and prove it. This skill starts from that statement and works down to tasks. Proven leaves are work that already exists. Gaps are the plan.

Read `../claim/SKILL.md`, `../claim/schema.md`, and `../claim/diagram.md` first. Their tree format, grades, review rules, and page apply here unchanged. `check.py` below is `python3 ../claim/check.py`, relative to this skill's directory. Write only the tree and the plan doc. Do not change code, and file tickets only as `SKILL.md`'s "File tickets" says.

## 1. Write the launch claim

Restate the request as the one sentence we would put on the website or in the docs when it ships ("Workspaces can close an accounting period and lock it from edits"). Show it to the person and settle the wording before anything else. Every later step hangs off it.

The tree goes under the global tree's `features` area when there is one (`SKILL.md`, "Attach a tree"), otherwise in `docs/claims/<feature>.json`, with `status: planned` on its root, so a tree that refs it does not count the feature as shipped. If the argument names an existing tree, continue from its open nodes.

## 2. Decompose to leaves

Break the claim down by `claim` step 2, with the same review gate and digest. Unlike `claim`, keep going in this session until every leaf is one behavior on one surface. Ask about one level at a time.

After the first level, draw the feature's map: the states the thing moves through and the actions between them, each bound to its claims. Each level's review is a `Definition` decision on the same page, as `claim` step 2 describes, so the person watches one picture fill in. Bind every new leaf into the map.

- The basis is the request, any spec or PRD it names, and the alternatives when the claim is comparative.
- Reuse what other trees establish through a `ref`.
- When the tree passes about 30 leaves, the feature is more than one plan. Suggest splitting the root and plan one part.

## 3. Grade against today's code

Grade every leaf by `claim` step 3, against a snapshot of each repo's default branch (`git archive origin/<branch>`). Pin links to that SHA.

- `proven`: already exists. The plan reuses it and does not touch it.
- `partial` or `asserted`: exists in part. The task finishes it or adds the missing test.
- `gap`: to build.

Publish the page again. The map now shows what exists in green and what the plan has to build in red.

## 4. Settle assumptions

List every decision the request, spec, and code leave open: numbers and limits, who may do it, which plans and surfaces, what happens on failure, how it interacts with existing features. Each one is a decision, at most 4 open at a time:

- `band` is `Assumption`. `title` is the question. `claims` are the leaves that rest on it.
- `points` are "Open question" and "Why it matters".
- `options` are the possible answers, your recommendation first, each with what it does to scope.
- The diagram is the part of the map the answer changes, with each answer drawn as a way out.

Publish and ask. Delete each decision when it is answered. Each answer does one of four things:

- **Keep:** the leaf stays in scope. Put the decision in its `note`.
- **Cut:** set the leaf's `status` to `cut`, with the reason in its `note`. The qualified statement then lists it after "Cut:", which keeps the launch claim honest ("… Cut: period reopening.").
- **Later:** set the leaf's `status` to `proposed`. It leaves this plan and stays in the tree as an idea.
- **Reword:** change the claim, then stamp the parent's review again.

Repeat until no leaf rests on a guess.

## 5. Write the plan

Run `check.py` on the tree. Then write `docs/plans/<YYYY-MM-DD>-feat-<feature>-plan.md`, with front matter `title`, `type: feat`, `status: active`, `date`, and `tickets` (empty until tickets exist), and these sections:

1. **Launch claim:** the qualified statement once every task is done, which names only the cut leaves.
2. **Decisions:** each settled assumption in one line, with who decided it.
3. **Already true:** the proven leaves the work builds on, with evidence links.
4. **Tasks:** one per in-scope leaf that is not proven. Merge leaves that would change the same files into one task. Each task gives:
   - its leaf ids
   - what to build, in two or three sentences
   - "Done when": the test, lint, type rule, or probe that would grade the leaf `proven`
   - what it depends on
5. **Order:** the tasks in dependency order. Mark the ones that can run in parallel.

Add a second map, "Order": one node per task, bound to its leaves, with an edge for each "depends on" and parallel tasks on the same row. It turns green as tasks land. Build and publish the page, and put its link at the top of the plan doc. Report:

- the page link
- the launch claim
- the counts of tasks, cut leaves, and leaves already proven
- the first task to start

## 6. Tickets (on the person's yes)

Draft each task on the tree with `tree.py task`, on the lowest node that holds all its leaves, with the task's "Done when". Then file the drafts the person agrees to, as `SKILL.md`'s "File tickets" says, and write the ticket ids into the plan's `tickets` field. Each ticket is picked up with the `close-claim` skill. The plan is finished when every in-scope leaf is `proven` after the keeper grades the merged work. Then delete the root's `status`, and the claim counts as shipped wherever it is reffed.
