#!/usr/bin/env python3
"""Work with the global claim tree: report cards, the explorer, and the edits a person or agent makes.

Usage: python3 tree.py card TREE [--node NODE] [--include STATUS] [--repos DIR]
       python3 tree.py json TREE [--include STATUS] [--repos DIR]
       python3 tree.py serve TREE [--port 4747] [--repos DIR]
       python3 tree.py repos TREE
       python3 tree.py bug TREE NODE --note TEXT --by NAME [--ticket ID]
       python3 tree.py fix TREE NODE [--bug N]
       python3 tree.py verify TREE NODE --by NAME
       python3 tree.py review TREE NODE --by NAME
       python3 tree.py status TREE NODE STATUS [--note TEXT] [--ticket ID]
       python3 tree.py add TREE PARENT ID --claim TEXT [--status STATUS] [--ref FILE] [--basis TEXT]
       python3 tree.py task TREE NODE --title TEXT --done-when TEXT --by NAME
       python3 tree.py drop TREE NODE --task N
       python3 tree.py work TREE [--role keeper|builder] [--repos DIR] [--json]
       python3 tree.py take TREE NODE --task N --by NAME
       python3 tree.py decide TREE NODE --title TEXT --option LABEL --by NAME
       python3 tree.py track TREE NODE --task N --state STATE [--ticket ID]
       python3 tree.py --self-test

TREE is the root file, usually mission.json. NODE is an id in it, or file.json#id for a node in a tree it reaches,
with the path relative to TREE's folder. --repos names a folder whose checkouts the evidence links point into, so
stale evidence shows. Every edit re-checks TREE and is undone if it adds a problem. Standard library only.
"""
import argparse
import collections
import concurrent.futures
import contextlib
import datetime
import fcntl
import hashlib
import http.server
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "claim"))
import check as C  # noqa: E402

LABELS = {
    "planned": "planned",
    "agent": "agent-verified",
    "human": "human-verified",
    "integration": "integration tested",
    "unit": "unit tested or formally verified",
    "gap": "gap or bug",
}
# What each leaf scores toward its tree's grade. The score is the mean over the leaves that count.
WEIGHT = {"planned": 0.0, "agent": 0.7, "human": 0.8, "integration": 0.95, "unit": 1.0, "gap": 0.0}
LETTERS = (("A", 0.9), ("B", 0.8), ("C", 0.7), ("D", 0.6), ("F", 0.0))
# Above this share of tracked leaves going stale, the letter caps at B.
STALE_SHARE = 0.25
# Above this share of leaves resting on an agent's or a person's read, the card says so.
INFORMAL_SHARE = 0.5


# The work queue, in the order to work it.
QUEUE = {
    "bugs": "Open bugs",
    "landed": "Tasks done, claim still a gap",
    "gaps": "Gaps",
    "drafts": "Draft tasks to file",
    "unreviewed": "Not reviewed",
    "stale": "Stale",
    "open": "Not graded yet",
    "informal": "Agent-verified only",
}


class EditError(Exception):
    pass


def plural(n, word, many=None):
    return f"{n} {word if n == 1 else many or word + 's'}"


def checkouts_in(folder):
    """One checkout per origin repo among folder's subfolders, preferring the one named for the repo over worktrees."""
    found = {}
    if not pathlib.Path(folder).is_dir():
        return []  # a workspace not cloned yet has no checkouts
    for sub in sorted(pathlib.Path(folder).iterdir()):
        if not (sub / ".git").exists():
            continue
        slug = slug_of(sub)
        if not slug:
            continue
        if slug not in found or sub.name.lower() == slug.split("/")[1]:
            found[slug] = sub
    return list(found.values())


class Stats:
    """What a report card counts under one node, treating that node as counted.

    Everything is keyed by (file, id), so a claim reached through two refs counts once.
    """

    def __init__(self):
        self.leaves = {}  # key -> strength
        self.bugs = {}  # key -> number of open bugs
        self.gaps, self.unreviewed, self.stale, self.tracked = set(), set(), set(), set()
        self.not_counted = {}  # key -> status

    def add(self, other):
        self.leaves |= other.leaves
        self.bugs |= other.bugs
        self.gaps |= other.gaps
        self.unreviewed |= other.unreviewed
        self.stale |= other.stale
        self.tracked |= other.tracked
        self.not_counted |= other.not_counted

    def card(self):
        mix = collections.Counter(self.leaves.values())
        leaves, bugs, gaps, unreviewed = len(self.leaves), sum(self.bugs.values()), len(self.gaps), len(self.unreviewed)
        stale, tracked = len(self.stale), len(self.tracked)
        out = {
            "leaves": leaves,
            "mix": {s: mix[s] for s in (*C.STRENGTHS, "gap") if mix[s]},
            "bugs": bugs,
            "gaps": gaps,
            "unreviewed": unreviewed,
            "stale": stale,
            "tracked": tracked,
            "notCounted": dict(collections.Counter(self.not_counted.values())),
        }
        if not leaves:
            return {**out, "letter": "-", "reasons": ["Nothing counted yet."]}
        score = sum(WEIGHT[s] for s in mix.elements()) / leaves
        letter = next(l for l, floor in LETTERS if score >= floor)
        typical = median(mix)
        reasons = [f"Score {score:.0%}: the typical leaf is {LABELS[typical]}."]
        informal = mix["agent"] + mix["human"]
        if informal / leaves > INFORMAL_SHARE:
            reasons.append(f"{round(100 * informal / leaves)}% of leaves rest on an agent's or a person's read, with nothing re-checking them.")
        caps = (
            ("D", bugs, f"{plural(bugs, 'open bug')}"),
            ("B", unreviewed, f"{plural(unreviewed, 'branch', 'branches')} not reviewed"),
            ("B", tracked and stale / tracked > STALE_SHARE, f"{plural(stale, 'stale leaf', 'stale leaves')} of {tracked} tracked"),
        )
        for cap, hit, text in caps:
            if hit:
                reasons.append(f"{text} caps it at {cap}." if cap >= letter else f"{text}.")
                letter = max(letter, cap)
        return {**out, "letter": letter, "reasons": reasons, "score": round(score, 3), "typical": typical}


def median(mix):
    """The strength of the middle leaf, ignoring gaps. 'planned' when nothing is graded."""
    ordered = [s for s in C.STRENGTHS for _ in range(mix[s])]
    return ordered[len(ordered) // 2] if ordered else "planned"


def leaf_strength(node, grade):
    """How strongly a leaf is checked, capped by its grade: a check that does not back the claim is worth less."""
    if node.get("bugs") or grade == "gap":
        return "gap"
    if grade == "open" or not node.get("enforcedBy"):
        return "planned"
    strength = C.STRENGTH_OF[node["enforcedBy"]]
    if grade == "asserted" and strength not in ("agent", "human"):
        return "agent"  # names a mechanical check that does not assert the claim
    if grade == "partial":
        # One rung down, skipping 'human': that rung means a person checked it, and nobody did.
        lower = [s for s in C.STRENGTHS[1:C.STRENGTHS.index(strength)] if s != "human"]
        return lower[-1] if lower else "agent"
    return strength


def build(root, counted=("shipped",), checkouts=None):
    """The whole tree, refs inlined, every node with its strength and every branch with its report card.

    Returns (problems, data). checkouts is a list of repo checkouts to compare evidence with; None skips staleness.
    """
    root = pathlib.Path(root).resolve()
    problems, grades, trees = C.check(root, counted)
    if problems:
        return problems, None
    changed, unknown, untracked = {}, set(), set()
    if checkouts is not None:
        changed, _, unknown, untracked = C.stale_links(root, trees, "origin/HEAD", checkouts)
        untracked = set(untracked)
    base = root.parent
    people = people_of(root, checkouts)
    queue, queued = collections.defaultdict(list), set()

    def rel(p):
        # A ref may leave TREE's folder; edits refuse those files, but the tree still shows them.
        return pathlib.Path(os.path.relpath(p, base)).as_posix()

    def key(p, cid):
        return cid if p == root else f"{rel(p)}#{cid}"

    def walk(p, cid, uid, counts, via=None, status=None, ref_key=None):
        """counts: whether this node counts toward the root. The work queue lists only those, each once."""
        node = trees[p]["claims"][cid]
        if "ref" in node:
            target = C.ref_target(p, node["ref"], trees)
            # The ref's own status, when it sets one, wins over the target's, so a status edit goes to the ref.
            return walk(*target, uid, counts, via=node["ref"], status=status or node.get("status"), ref_key=ref_key or key(p, cid))

        def todo(kind, detail):
            if counts and (kind, p, cid, detail) not in queued:
                queued.add((kind, p, cid, detail))
                queue[kind].append({"uid": uid, "detail": detail})

        status = status or node.get("status", "shipped")
        grade, stats, here = grades[(p, cid)], Stats(), (p, cid)
        out = {
            "uid": uid,
            "key": key(p, cid),
            "refKey": ref_key,
            "id": cid,
            "file": rel(p),
            "claim": node["claim"],
            "status": status,
            "grade": grade,
            "via": via,
        }
        for field in ("note", "basis", "enforcedBy", "verified", "reviewed", "liveFrom", "ticket", "bugs", "tasks"):
            if node.get(field):
                out[field] = node[field]
        if node.get("probe"):
            out["probe"] = node["probe"]["run"]
        if node.get("context"):
            out["context"] = [{**l, "kind": link_kind(l["url"])} for l in node["context"]]
        out["evidence"] = [{**C.github(link), **({"blame": f"https://github.com/{link['repo']}/blame/{link['sha']}/{link['path']}#L{link['line']}"} if "repo" in link else {})} for link in node.get("evidence", [])]
        if node.get("owner"):
            out["owner"] = {**node["owner"], **people["people"].get(node["owner"]["person"], {"name": node["owner"]["person"], "status": "unknown"})}
        out["source"] = [C.github(link) for link in node.get("source", [])]
        if node.get("bugs"):
            stats.bugs[here] = len(node["bugs"])
        for bug in node.get("bugs", []):
            todo("bugs", bug["note"])
        for task in node.get("tasks", []):
            if task["state"] == "draft":
                todo("drafts", task["title"])
        if "children" in node:
            out["kind"] = "branch"
            out["review"] = C.review_state(trees[p]["claims"], cid)
            if out["review"] != "reviewed":
                stats.unreviewed.add(here)
                todo("unreviewed", f"definition {out['review']}")
            kids = []
            for i, k in enumerate(node["children"]):
                kid, kid_stats = walk(p, k, f"{uid}.{i}", counts and C.status_of(p, k, trees) in counted)
                kids.append(kid)
                if kid["status"] in counted:
                    stats.add(kid_stats)
                else:
                    stats.not_counted[(p, k)] = kid["status"]
            if not stats.leaves:
                # Nothing under it counts yet, so it weighs on its parent as one planned claim.
                stats.leaves[here] = "planned"
                todo("open", "no part of it counts yet")
            out["children"] = kids
            out["card"] = stats.card()
            mix = collections.Counter(stats.leaves.values())
            out["strength"] = "gap" if out["card"]["bugs"] or out["card"]["gaps"] else median(mix)
            out["typical"] = median(mix)
        else:
            out["kind"] = "leaf" if "grade" in node else "open"
            strength = leaf_strength(node, grade)
            stats.leaves[here] = strength
            out["strength"] = strength
            links = [l for f in ("evidence", "source") for l in node.get(f, []) if "repo" in l]
            if checkouts is not None and links and not any(l["repo"] in unknown for l in links):
                stats.tracked.add(here)
            if (p, cid) in changed:
                stats.stale.add(here)
                out["stale"] = changed[(p, cid)]
                todo("stale", "; ".join(changed[(p, cid)]))
            if strength == "gap" and not node.get("bugs"):
                stats.gaps.add(here)
                todo("gaps", node.get("note") or (f"live from {node['liveFrom']}" if C.pending(node) else ""))
            elif strength == "planned":
                todo("open", "not graded yet")
            elif strength == "agent":
                todo("informal", "only a comment or doc says so" if node["enforcedBy"] == "comment" else "an agent read it once")
            if (p, cid) in untracked and strength not in ("gap", "planned"):
                out["untracked"] = True
        if out["strength"] == "gap":
            for task in node.get("tasks", []):
                if task["state"] == "done":
                    todo("landed", f"{task.get('ticket') or task['title']} is done but this is still a gap: grade it again")
        return {k: v for k, v in out.items() if v not in (None, [])}, stats

    tree, _ = walk(root, trees[root]["root"], "0", True)
    # Open questions the tree files carry, each addressed by its file's root so an answer can be written back.
    decisions = [{"node": key(p, t["root"]), "file": rel(p), "title": d["title"],
                  "claims": [key(*C.ref_target(p, c, trees)) if "#" in c else key(p, c) for c in d.get("claims", [])],
                  **{f: d[f] for f in ("band", "points", "options", "answer") if d.get(f)}}
                 for p, t in trees.items() for d in t.get("decisions", [])]
    return [], {
        "decisions": decisions,
        "root": root.name,
        "tree": tree,
        "queue": {k: queue[k] for k in QUEUE if queue[k]},
        "counted": list(counted),
        "staleChecked": checkouts is not None,
        "coverage": coverage(trees, checkouts) if checkouts is not None else None,
        "people": people,
    }


CODE = ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.sol", "*.py", "*.rs", "*.go", "*.swift", "*.kt"]
NOT_CODE = re.compile(r"(\.test\.|\.spec\.|\.t\.sol$|\.d\.ts$|(^|/)test[A-Z_-]|(^|/)(tests?|__tests__|__mocks__|mocks?|fixtures|goldens|generated|dist|build)/)")
_lines = {}


def code_lines(checkout):
    """{path: line count} for product code at origin/HEAD, cached per commit."""
    head = C.git(checkout, "rev-parse", "origin/HEAD").stdout.strip()
    if (checkout, head) not in _lines:
        out = C.git(checkout, "grep", "-c", "", "origin/HEAD", "--", *CODE).stdout
        found = {}
        for row in out.splitlines():
            path, _, n = row.removeprefix("origin/HEAD:").rpartition(":")
            if not NOT_CODE.search(path):
                found[path] = int(n)
        _lines[(checkout, head)] = found
    return _lines[(checkout, head)]


def tested_file(path, files):
    """The source file a cited test most likely covers: foo.test.ts or __tests__/foo.test.ts covers foo.ts."""
    name = re.sub(r"\.(integration\.)?(test|spec)(?=\.[a-z]+$)", "", path)
    for candidate in (name, re.sub(r"(^|/)__tests__/", r"\1", name)):
        if candidate != path and candidate in files:
            return candidate
    return None


def coverage(trees, checkouts, top=6):
    """How much product code sits in a file some claim cites as evidence, directly or through its test.

    A file counts whole once any line of it is cited. Only repos the tree cites at all count, so a stray checkout does not drag it down.
    """
    cited, mentioned = collections.defaultdict(set), set()
    for tree in trees.values():
        for node in (tree or {}).get("claims", {}).values():
            for field in ("evidence", "source"):
                for link in node.get(field, []):
                    if "repo" in link:
                        mentioned.add(link["repo"].lower())
                        if field == "evidence":
                            cited[link["repo"].lower()].add(link["path"])
    repos, skipped = [], []
    for checkout in checkouts:
        url = C.git(checkout, "remote", "get-url", "origin").stdout.strip().removesuffix(".git")
        slug = "/".join(url.replace(":", "/").split("/")[-2:])
        files = code_lines(checkout)
        if slug.lower() not in mentioned:
            skipped.append(slug)
            continue
        if not files:
            continue
        paths = cited[slug.lower()]
        tests = {p: t for p in paths if (t := tested_file(p, files))}
        hit = (paths | set(tests.values())) & files.keys()
        dirs = collections.defaultdict(lambda: [0, 0])
        for path, n in files.items():
            d = dirs["/".join(path.split("/")[:2]) if path.count("/") > 1 else path.split("/")[0] if "/" in path else "."]
            d[0] += n
            d[1] += n if path in hit else 0
        uncited = sorted(((n, p) for p, n in files.items() if p not in hit), reverse=True)
        repos.append({
            "repo": slug,
            "files": len(files), "citedFiles": len(hit),
            "lines": sum(files.values()), "cited": sum(files[p] for p in hit),
            "dirs": [{"dir": k, "lines": v[0], "cited": v[1]} for k, v in sorted(dirs.items(), key=lambda kv: kv[1][1] - kv[1][0])[:top]],
            "biggest": [{"path": p, "lines": n} for n, p in uncited[:top]],
            # Every file, for the code map. tests: a cited test file and the source file it covers.
            "paths": sorted([p, n] for p, n in files.items()),
            "tests": tests,
        })
    repos.sort(key=lambda r: -r["lines"])
    return {
        "lines": sum(r["lines"] for r in repos), "cited": sum(r["cited"] for r in repos),
        "files": sum(r["files"] for r in repos), "citedFiles": sum(r["citedFiles"] for r in repos),
        "repos": repos, "skipped": sorted(skipped, key=str.lower),
    }


NOREPLY = re.compile(r"^(?:\d+\+)?([a-z0-9-]+)@users\.noreply\.github\.com$")
LOGIN = re.compile(r"^[a-z0-9][a-z0-9-]*$")


def people_file(root):
    path = pathlib.Path(root).resolve().parent / "people.json"
    return path, (json.loads(path.read_text()) if path.exists() else {})


def people_of(root, checkouts=None):
    """Everyone who can own a claim, keyed by GitHub login, each with a name and a status.

    The company roster that people.json names says who works here; people.json adds what it lacks: commit emails GitHub ties
    to a login, people who left, bots, and the Linear check. Without the roster's checkout, current people are unknown.
    """
    _, f = people_file(root)
    by_slug = {slug_of(c): c for c in checkouts or []}
    spot = f.get("roster")
    roster = {}
    if spot and spot["repo"].lower() in by_slug:
        rows = json.loads(C.git(by_slug[spot["repo"].lower()], "show", f"origin/HEAD:{spot['path']}").stdout or "{}")
        roster = {r["github_login"].lower(): {**r, "email": e} for e, r in rows.items() if r.get("github_login")}
    live = f.get("linear", {}).get("active")
    people = {login: {"name": name, "status": "left"} for login, name in f.get("former", {}).items()}
    for login, r in roster.items():
        here = live is None or r.get("linear_email", r["email"]).lower() in live
        people[login] = {"name": r["name"], "status": "active" if here else "unlisted"}
    return {"people": people, "roster": roster, "git": {e.lower(): l.lower() for e, l in f.get("git", {}).items()},
            "bots": [b.lower() for b in f.get("bots", [])], "rosterLoaded": bool(roster)}


def person_for(people, email):
    """The GitHub login behind a commit email, and whether it is a bot. Only GitHub or the roster ties an email to a login."""
    email = email.strip("<>").lower()
    if email in people["bots"] or "[bot]" in email:
        return None, True
    if email in people["git"]:
        return people["git"][email], False
    if m := NOREPLY.match(email):
        return m[1], False
    return next((l for l, r in people["roster"].items() if email in (r["email"].lower(), r.get("linear_email", "").lower())), None), False


_blamed = {}


def blame_line(checkout, link):
    """Who last wrote the cited line at the pinned commit: {name, email, commit, time}.

    Blames the whole file once and caches every line, since a tree cites many lines per file.
    """
    k = (str(checkout), link["sha"], link["path"])
    if k not in _blamed:
        lines, head = {}, {}
        for row in C.git(checkout, "blame", "--line-porcelain", link["sha"], "--", link["path"]).stdout.splitlines():
            if row.startswith("\t"):
                lines[head["final"]] = {"name": head.get("author", ""), "email": head.get("author-mail", "").strip("<>"), "commit": head["commit"], "time": int(head.get("author-time", 0))}
                head = {}
            elif not head:
                commit, _, final, *_ = row.split()
                head = {"commit": commit, "final": int(final)}
            else:
                key, _, value = row.partition(" ")
                head[key] = value
        _blamed[k] = lines
    return _blamed[k].get(int(link["line"]))


_slugs = {}


def slug_of(checkout):
    """owner/name of a checkout's origin, lowercased, or '' without one. Cached: a folder's remote does not move."""
    if checkout not in _slugs:
        url = C.git(checkout, "remote", "get-url", "origin").stdout.strip().removesuffix(".git")
        _slugs[checkout] = url and "/".join(url.replace(":", "/").split("/")[-2:]).lower()
    return _slugs[checkout]


def blame(root, checkouts, node=None, unowned=False):
    """For every leaf with evidence, the people who last wrote its cited lines, and the one blame suggests as owner.

    The suggestion is the person behind the most cited lines, the latest commit breaking a tie. Bots never own.
    """
    root = pathlib.Path(root).resolve()
    problems, _, trees = C.check(root)
    if problems:
        raise EditError("; ".join(problems))
    by_slug = {slug_of(c): c for c in checkouts}
    people, base = people_of(root, checkouts), root.parent
    want = resolve(root, node) if node else None
    # Blame each cited file once, in parallel: git spends most of the time walking history.
    files = {(by_slug[l["repo"].lower()], l["sha"], l["path"]): l
             for path, tree in trees.items() for cid, n in (tree or {}).get("claims", {}).items()
             if (not want or (path, cid) == want) and not (unowned and n.get("owner")) for l in n.get("evidence", []) if l.get("repo", "").lower() in by_slug}
    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda kv: blame_line(kv[0][0], kv[1]), files.items()))
    out = []
    for path, tree in trees.items():
        for cid, n in (tree or {}).get("claims", {}).items():
            if (want and (path, cid) != want) or (unowned and n.get("owner")):
                continue
            authors = []
            for link in n.get("evidence", []):
                checkout = by_slug.get(link.get("repo", "").lower())
                hit = checkout and blame_line(checkout, link)
                if hit:
                    pid, bot = person_for(people, hit["email"])
                    authors.append({**hit, "person": pid, "bot": bot, "repo": link["repo"], "path": link["path"], "line": link["line"]})
            if not authors:
                continue
            tally = collections.Counter(a["person"] for a in authors if a["person"])
            latest = {a["person"]: a["time"] for a in sorted(authors, key=lambda a: a["time"]) if a["person"]}
            suggest = max(tally, key=lambda pid: (tally[pid], latest[pid])) if tally else None
            key = cid if path == root else f"{pathlib.Path(os.path.relpath(path, base)).as_posix()}#{cid}"
            out.append({"key": key, "claim": n["claim"], "owner": n.get("owner", {}).get("person"), "suggest": suggest, "authors": authors})
    return out


def op_own(root, node, person, by, source=None):
    person = person.lower()
    if not LOGIN.match(person):
        raise EditError(f"{person} is not a GitHub login")
    def change(tree, claims, cid):
        if "ref" in claims[cid]:
            raise EditError(f"{cid} is a ref; set the owner on the node it points at, {claims[cid]['ref']}")
        claims[cid]["owner"] = {"person": person, "by": by, "date": today(), **({"from": source} if source else {})}
        return f"{person} owns {cid}."
    return edit(root, node, change)


def op_own_blame(root, repos, by):
    """Give every leaf without an owner the one blame suggests. Never replaces an owner, and writes each file once."""
    root = pathlib.Path(root).resolve()
    rows = blame(root, checkouts_in(repos), unowned=True)
    todo = [r for r in rows if not r["owner"] and r["suggest"] and LOGIN.match(r["suggest"])]
    unmapped = sum(1 for r in rows if not r["owner"] and not r["suggest"])
    with locked(root):
        old, _, _ = C.check(root)
        by_file = collections.defaultdict(list)
        for r in todo:
            by_file[resolve(root, r["key"])[0]].append((resolve(root, r["key"])[1], r["suggest"]))
        before = {p: p.read_text() for p in by_file}
        for p, owners in by_file.items():
            tree = json.loads(before[p])
            for cid, person in owners:
                tree["claims"][cid]["owner"] = {"person": person, "by": by, "date": today(), "from": "blame"}
            write(p, tree)
        new, _, _ = C.check(root)
        added = [x for x in new if x not in old]
        if added:
            for p, text in before.items():
                replace(p, text)
            raise EditError("; ".join(added))
    return f"Set {len(todo)} owners from blame." + (f" {unmapped} unowned leaves have no author blame can map to a login." if unmapped else "")


def op_people(root, active):
    """Record which emails Linear lists as active users, so a roster member Linear dropped shows up."""
    path, f = people_file(root)
    live = sorted({e.strip().lower() for e in active.split(",") if e.strip()})
    changed = f.get("linear", {}).get("active") != live
    # Rewriting only on a change or a new day keeps the explorer from reloading on every sync.
    if changed or f.get("linear", {}).get("checked") != today():
        f["linear"] = {"active": live, "checked": today()}
        write(path, f)
    return f"Checked against Linear, {plural(len(live), 'active user')}" + (", changed." if changed else ", no change.")


def cited_repos(root):
    """Every owner/name an evidence or source link points into, so a workspace can be built from the tree."""
    problems, _, trees = C.check(pathlib.Path(root).resolve())
    if problems:
        raise EditError("; ".join(problems))
    found = {}
    for tree in trees.values():
        for node in (tree or {}).get("claims", {}).values():
            for link in node.get("evidence", []) + node.get("source", []):
                if "repo" in link:
                    found.setdefault(link["repo"].lower(), link["repo"])
    if roster := people_file(root)[1].get("roster"):
        found.setdefault(roster["repo"].lower(), roster["repo"])
    return sorted(found.values(), key=str.lower)


def find(tree, uid):
    node = tree
    for i in uid.split(".")[1:]:
        node = node["children"][int(i)]
    return node


def card_text(data, uid="0"):
    node = find(data["tree"], uid)
    if "card" not in node:
        return f"{node['key']} is a leaf: {LABELS[node['strength']]}, grade {node['grade']}."
    card = node["card"]
    lines = [f"Grade {card['letter']}: {node['claim']}"] + [f"  {r}" for r in card["reasons"]]
    mix = ", ".join(f"{card['mix'][s]} {LABELS[s]}" for s in (*C.STRENGTHS, "gap") if s in card["mix"])
    lines.append(f"Leaves: {card['leaves']} ({mix})" if mix else "Leaves: 0")
    lines.append(f"Bugs: {card['bugs']}  Gaps: {card['gaps']}  Branches not reviewed: {card['unreviewed']}"
                 + (f"  Stale: {card['stale']} of {card['tracked']} tracked" if data["staleChecked"] else "  Stale: not checked (pass --repos)"))
    if card["notCounted"]:
        lines.append("Not counted: " + ", ".join(f"{n} {s}" for s, n in card["notCounted"].items()))
    under = lambda item: item["uid"] == uid or item["uid"].startswith(uid + ".")
    for kind, items in data["queue"].items():
        items = [i for i in items if under(i)]
        if items:
            lines.append(f"{QUEUE[kind]}:")
            lines += [f"  {find(data['tree'], i['uid'])['key']}: {i['detail']}".rstrip(": ") for i in items]
    cov = data.get("coverage")
    if cov and uid == "0" and cov["lines"]:
        lines.append(f"Code cited: {cov['citedFiles']} of {cov['files']} files, {cov['cited'] / cov['lines']:.0%} of lines")
        for r in cov["repos"]:
            if r["biggest"]:
                lines.append(f"  {r['repo']}: {r['files'] - r['citedFiles']} files no claim cites, biggest first:")
                lines += [f"    {b['path']} ({b['lines']} lines)" for b in r["biggest"]]
    return "\n".join(lines)


# What an agent may pick up with no person in the loop, in the order to do it. Everything else waits in the Inbox.
WORK = {
    "answer": "A person answered this decision: record the answer where it belongs, then delete the decision",
    "landed": "Its task is done: grade the claim again",
    "stale": "Its evidence moved: grade it again and pin the links",
    "open": "Not graded yet: grade it",
    "plan": "A gap with no task: draft one",
    "task": "Approved and not taken: take it, then do it",
}


def work(data, role=None):
    """The work that needs no person. A keeper keeps the tree; a builder changes code. Each node is listed once."""
    nodes, stack = {}, [data["tree"]]
    while stack:
        n = stack.pop(0)
        nodes.setdefault(n["key"], n)
        stack = n.get("children", []) + stack
    by_uid = lambda kind: [find(data["tree"], i["uid"]) for i in data["queue"].get(kind, [])]
    live = lambda n: any(t["state"] in ("draft", "filed", "started") for t in n.get("tasks", []))
    item = lambda kind, n, **more: {"kind": kind, "do": WORK[kind], "node": n["key"], "claim": n["claim"], **more}
    out = []
    if role != "builder":
        out += [{"kind": "answer", "do": WORK["answer"], "node": d["node"], "title": d["title"], "answer": d["answer"]["option"]}
                for d in data["decisions"] if d.get("answer")]
        out += [item("landed", n) for n in by_uid("landed")]
        out += [item("stale", n, detail="; ".join(n["stale"])) for n in by_uid("stale")]
        out += [item("open", n) for n in by_uid("open") if n["kind"] != "branch"]
        out += [item("plan", n, **({"detail": n["note"]} if n.get("note") else {})) for n in by_uid("gaps") if not live(n)]
    if role != "keeper":
        out += [item("task", n, task=i, title=t["title"], doneWhen=t["doneWhen"], **({"ticket": t["ticket"]} if t.get("ticket") else {}))
                for n in nodes.values() for i, t in enumerate(n.get("tasks", []), 1) if t["state"] == "filed" and "worker" not in t]
    seen = set()
    return [w for w in out if (k := json.dumps(w, sort_keys=True)) not in seen and not seen.add(k)]


def work_text(items):
    if not items:
        return "Nothing to do: what is left waits on a person, in the Inbox."
    lines = []
    for kind in WORK:
        mine = [w for w in items if w["kind"] == kind]
        if mine:
            lines.append(f"{WORK[kind]}:")
        for w in mine:
            what = f"{w['title']} = {w['answer']}" if kind == "answer" else w["claim"]
            if kind == "task":
                what = f"task {w['task']}{' (' + w['ticket'] + ')' if 'ticket' in w else ''}: {w['title']}. Done when: {w['doneWhen']}"
            lines.append(f"  {w['node']}: {what}" + (f" [{w['detail']}]" if w.get("detail") else ""))
    return "\n".join(lines)


def resolve(root, name):
    """A node name: an id in TREE, file.json#id, or file.json for that file's root."""
    p, cid = C.locate(root, name if "#" in name or not name.endswith(".json") else name + "#")
    p = p.resolve()
    if p != root and root.parent not in p.parents:
        raise EditError(f"{name} is outside the tree's folder")
    if not p.exists():
        raise EditError(f"{p.name} does not exist")
    return p, cid or json.loads(p.read_text()).get("root")


def replace(p, text):
    """Write by rename, so a reader never sees half a file."""
    tmp = p.with_name(f".{p.name}.{os.getpid()}.tmp")
    tmp.write_text(text)
    os.replace(tmp, p)


def write(p, tree):
    replace(p, json.dumps(tree, indent=2, ensure_ascii=False) + "\n")


@contextlib.contextmanager
def locked(root):
    """One edit at a time per tree, across the server's threads and any CLI run alongside it."""
    name = hashlib.sha256(str(root.parent).encode()).hexdigest()[:16]
    with open(pathlib.Path(tempfile.gettempdir()) / f"claim-tree-{name}.lock", "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def edit(root, name, change):
    """Apply change(tree, claims, cid) to the file holding name, then undo it if TREE gains a problem."""
    root = pathlib.Path(root).resolve()
    with locked(root):
        p, cid = resolve(root, name)
        before = p.read_text()
        tree = json.loads(before)
        if cid not in tree.get("claims", {}):
            raise EditError(f"no node '{cid}' in {p.name}")
        old, _, _ = C.check(root)
        message = change(tree, tree["claims"], cid)
        write(p, tree)
        new, _, _ = C.check(root)
        added = [x for x in new if x not in old]
        if added:
            replace(p, before)
            raise EditError("; ".join(added))
        return message


def today():
    return datetime.date.today().isoformat()


def op_bug(root, node, note, by, ticket=None):
    def change(tree, claims, cid):
        if "ref" in claims[cid]:
            raise EditError(f"{cid} is a ref; report the bug on the node it points at, {claims[cid]['ref']}")
        bug = {"note": note, "by": by, "date": today(), **({"ticket": ticket} if ticket else {})}
        claims[cid].setdefault("bugs", []).append(bug)
        return f"Bug filed on {cid}."
    return edit(root, node, change)


def op_fix(root, node, bug=None):
    def change(tree, claims, cid):
        bugs = claims[cid].get("bugs", [])
        if not bugs:
            raise EditError(f"{cid} has no open bugs")
        if bug is None:
            claims[cid].pop("bugs")
            return f"Cleared {plural(len(bugs), 'bug')} on {cid}."
        if not 1 <= bug <= len(bugs):
            raise EditError(f"{cid} has {plural(len(bugs), 'bug')}; there is no bug {bug}")
        bugs.pop(bug - 1)
        if not bugs:
            claims[cid].pop("bugs")
        return f"Cleared bug {bug} on {cid}."
    return edit(root, node, change)


def op_verify(root, node, by):
    def change(tree, claims, cid):
        n = claims[cid]
        if "children" in n or "ref" in n:
            raise EditError(f"{cid} is not a leaf; agree to a branch's definition with review instead")
        if n.get("grade") == "gap":
            raise EditError(f"{cid} is a gap; grade it again once it holds, then verify")
        if "grade" not in n:
            n["grade"] = "asserted"
        if C.STRENGTHS.index(C.STRENGTH_OF.get(n.get("enforcedBy"), "planned")) < C.STRENGTHS.index("human"):
            n["enforcedBy"] = "review"
        n["verified"] = {"by": by, "date": today()}
        return f"{cid} verified by {by}."
    return edit(root, node, change)


def op_review(root, node, by):
    def change(tree, claims, cid):
        if "children" not in claims[cid]:
            raise EditError(f"{cid} is not a branch; verify a leaf instead")
        claims[cid]["reviewed"] = {"by": by, "date": today(), "digest": C.digest(claims, cid)}
        return f"Definition of {cid} agreed by {by}."
    return edit(root, node, change)


def op_status(root, node, status, note=None, ticket=None):
    if status not in C.STATUSES:
        raise EditError(f"status must be one of {', '.join(C.STATUSES)}")

    def change(tree, claims, cid):
        n = claims[cid]
        if status == "shipped":
            n.pop("status", None)
        else:
            n["status"] = status
        if status == "cut" and not (note or n.get("note")):
            raise EditError("say why it was cut in a note")
        if note:
            n["note"] = note
        if ticket:
            n["ticket"] = ticket
        return f"{cid} is now {status}."
    return edit(root, node, change)


def op_add(root, parent, id, claim, status="shipped", ref=None, basis=None):
    def change(tree, claims, cid):
        n = claims[cid]
        if "grade" in n or "ref" in n:
            raise EditError(f"{cid} is a {'leaf' if 'grade' in n else 'ref'}; only a branch or an open node takes children")
        if id in claims:
            raise EditError(f"{id} already exists in this file")
        if "children" not in n:
            if not basis:
                raise EditError(f"{cid} becomes a branch, so give a basis: where its parts come from")
            n["basis"] = basis
        n.setdefault("children", []).append(id)
        claims[id] = {"claim": claim, **({"status": status} if status != "shipped" else {}), **({"ref": ref} if ref else {})}
        return f"Added {id} under {cid}."
    return edit(root, parent, change)


def op_task(root, node, title, done_when, by, ticket=None, state=None):
    """Draft a task, or with ticket and state, attach a ticket that already exists. Never files a new one."""
    if bool(ticket) != bool(state) or state == "draft":
        raise EditError("give --ticket and --state together, with a state other than draft, or neither")
    def change(tree, claims, cid):
        if "ref" in claims[cid]:
            raise EditError(f"{cid} is a ref; put the task on the node it points at, {claims[cid]['ref']}")
        tasks = claims[cid].setdefault("tasks", [])
        if ticket and any(t.get("ticket") == ticket for t in tasks):
            raise EditError(f"{ticket} is already a task on {cid}")
        tasks.append({"title": title, "doneWhen": done_when, "by": by, "date": today(), "state": state or "draft", **({"ticket": ticket} if ticket else {})})
        return f"{'Attached ' + ticket + ' as' if ticket else 'Drafted'} task {len(tasks)} on {cid}."
    return edit(root, node, change)


def op_link(root, node, url, label, note=None):
    def change(tree, claims, cid):
        if "ref" in claims[cid]:
            raise EditError(f"{cid} is a ref; link context on the node it points at, {claims[cid]['ref']}")
        links = claims[cid].setdefault("context", [])
        if any(l["url"] == url for l in links):
            raise EditError(f"{cid} already links {url}")
        links.append({"url": url, "label": label, **({"note": note} if note else {})})
        return f"Linked {label} on {cid}."
    return edit(root, node, change)


def op_unlink(root, node, url):
    def change(tree, claims, cid):
        links = claims[cid].get("context", [])
        if not any(l["url"] == url for l in links):
            raise EditError(f"{cid} does not link {url}")
        claims[cid]["context"] = [l for l in links if l["url"] != url]
        if not claims[cid]["context"]:
            claims[cid].pop("context")
        return f"Unlinked {url} from {cid}."
    return edit(root, node, change)


def link_kind(url):
    """What a context link points at, from its address alone."""
    host = url.split("/")[2].lower() if url.count("/") >= 2 else ""
    for kind, test in (("linear", "linear.app" in host), ("notion", "notion." in host), ("slack", "slack.com" in host),
                       ("discord", "discord" in host), ("pr", "github.com" in host and "/pull/" in url),
                       ("issue", "github.com" in host and "/issues/" in url), ("figma", "figma.com" in host)):
        if test:
            return kind
    return "web"


def pick_task(claims, cid, task):
    tasks = claims[cid].get("tasks", [])
    if not 1 <= task <= len(tasks):
        raise EditError(f"{cid} has {plural(len(tasks), 'task')}; there is no task {task}")
    return tasks


def op_drop(root, node, task):
    def change(tree, claims, cid):
        tasks = pick_task(claims, cid, task)
        if tasks[task - 1]["state"] != "draft":
            raise EditError(f"task {task} on {cid} is {tasks[task - 1].get('ticket') or 'approved'}, not a draft; cancel it instead")
        tasks.pop(task - 1)
        if not tasks:
            claims[cid].pop("tasks")
        return f"Dropped task {task} on {cid}."
    return edit(root, node, change)


def op_track(root, node, task, state, ticket=None):
    """Record a task's state, and its ticket when a tracker holds it. Approving a draft is a person's act."""
    def change(tree, claims, cid):
        t = pick_task(claims, cid, task)[task - 1]
        if ticket:
            t["ticket"] = ticket
        t["state"] = state
        return f"Task {task} on {cid} is {state}."
    return edit(root, node, change)


def op_take(root, node, task, by):
    """Claim an approved task so no other agent starts it. Without a ticket it also becomes started; a ticket's state is its tracker's."""
    def change(tree, claims, cid):
        t = pick_task(claims, cid, task)[task - 1]
        if t["state"] != "filed":
            raise EditError(f"task {task} on {cid} is {t['state']}; only an approved task can be taken")
        if "worker" in t:
            raise EditError(f"task {task} on {cid} is already taken by {t['worker']['by']}")
        t["worker"] = {"by": by, "date": today()}
        if not t.get("ticket"):
            t["state"] = "started"
        return f"{by} took task {task} on {cid}."
    return edit(root, node, change)


def op_decide(root, node, title, option, by):
    """Record a person's answer to an open decision in node's file. Agreeing to a definition stamps it and closes the decision."""
    def change(tree, claims, cid):
        open_ = tree.get("decisions", [])
        d = next((d for d in open_ if d["title"] == title and "answer" not in d), None)
        if not d:
            raise EditError(f"no open decision '{title}' in that file")
        labels = [o["label"] for o in d["options"]]
        if option not in labels:
            raise EditError(f"'{option}' is not an option; choose one of {labels}")
        branches = [c for c in d["claims"] if "children" in claims.get(c, {})]
        if d.get("band") == "Definition" and option == labels[0] and branches:
            for c in branches:
                claims[c]["reviewed"] = {"by": by, "date": today(), "digest": C.digest(claims, c)}
            open_.remove(d)
            if not open_:
                tree.pop("decisions")
            return f"Definition of {', '.join(branches)} agreed by {by}."
        d["answer"] = {"option": option, "by": by, "date": today()}
        return f"Answered: {option}."
    return edit(root, node, change)


EDITS = {"take": op_take, "decide": op_decide, "people": op_people, "own": op_own, "own-blame": op_own_blame, "link": op_link, "unlink": op_unlink, "task": op_task, "drop": op_drop, "track": op_track, "bug": op_bug, "fix": op_fix, "verify": op_verify, "review": op_review, "status": op_status, "add": op_add}


def version(root):
    """Changes whenever a tree file in TREE's folder does, so the explorer can poll cheaply."""
    folder = pathlib.Path(root).resolve().parent
    stamps = sorted((str(f), f.stat().st_mtime_ns) for f in folder.rglob("*.json") if ".git" not in f.parts)
    return hashlib.sha256(json.dumps(stamps).encode()).hexdigest()[:16]


def me(root):
    name = C.git(pathlib.Path(root).resolve().parent, "config", "user.name").stdout.strip()
    return name or os.environ.get("USER", "")


def serve(root, port, repos, counted):
    root = pathlib.Path(root).resolve()
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
    origins = {f"http://{h}" for h in hosts}
    index = HERE / "app" / "index.html"

    class Handler(http.server.BaseHTTPRequestHandler):
        def send(self, code, body, kind="application/json"):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", kind)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def tree(self):
            # Read the folder each time, so a checkout cloned while the explorer runs is used at once.
            problems, data = build(root, counted, checkouts_in(repos) if repos else None)
            if problems:
                return {"problems": problems, "version": version(root)}
            return {**data, "version": version(root), "me": me(root), "editable": True}

        def foreign(self):
            # A Host check stops DNS rebinding: another site's name pointed at 127.0.0.1 cannot read the tree.
            if self.headers.get("Host") not in hosts:
                self.send(403, {"error": "forbidden"})
                return True
            return False

        def do_GET(self):
            if self.foreign():
                return
            path = self.path.split("?")[0]
            if path == "/":
                return self.send(200, index.read_bytes(), "text/html; charset=utf-8")
            if path == "/api/tree":
                return self.send(200, self.tree())
            if path == "/api/version":
                return self.send(200, {"version": version(root)})
            self.send(404, {"error": "not found"})

        def do_POST(self):
            if self.foreign():
                return
            # Only the page this server hands out may edit: a JSON body and a matching Origin rule out other sites.
            if self.headers.get("Origin") not in origins or "application/json" not in self.headers.get("Content-Type", ""):
                return self.send(403, {"error": "forbidden"})
            if self.path != "/api/edit":
                return self.send(404, {"error": "not found"})
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                op = EDITS[body.pop("op")]
                message = op(root, **body)
            except EditError as e:
                return self.send(400, {"error": str(e)})
            except (KeyError, TypeError, ValueError) as e:
                return self.send(400, {"error": f"bad request: {e}"})
            self.send(200, {"message": message, **self.tree()})

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Claim tree explorer on http://127.0.0.1:{port} for {root}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


def self_test():
    pin = {"repo": "acme/app", "sha": "s", "path": "p", "line": 1}
    with tempfile.TemporaryDirectory() as d:
        d = pathlib.Path(d).resolve()
        (d / "areas").mkdir()
        mission = {
            "root": "m",
            "claims": {
                "m": {"claim": "M", "basis": "b", "children": ["f", "i"]},
                "f": {"claim": "F", "ref": "areas/features.json"},
                "i": {"claim": "I", "status": "planned"},
            },
        }
        features = {
            "root": "f",
            "claims": {
                "f": {"claim": "F", "basis": "b", "children": ["a", "h", "it", "u", "g", "o"]},
                "a": {"claim": "A", "grade": "asserted", "enforcedBy": "agent"},
                "h": {"claim": "H", "grade": "asserted", "enforcedBy": "review"},
                "it": {"claim": "IT", "grade": "proven", "enforcedBy": "integration", "evidence": [pin]},
                "u": {"claim": "U", "grade": "proven", "enforcedBy": "test", "evidence": [pin]},
                "g": {"claim": "G", "grade": "gap", "note": "No ticket."},
                "o": {"claim": "O"},
            },
        }
        features["claims"]["f"]["reviewed"] = {"by": "t", "date": "d", "digest": C.digest(features["claims"], "f")}
        write(d / "mission.json", mission)
        write(d / "areas" / "features.json", features)
        root = d / "mission.json"

        problems, data = build(root)
        assert not problems, problems
        f = find(data["tree"], "0.0")
        assert (f["key"], f["via"], f["file"]) == ("areas/features.json#f", "areas/features.json", "areas/features.json"), f
        strengths = [k["strength"] for k in f["children"]]
        assert strengths == ["agent", "human", "integration", "unit", "gap", "planned"], strengths
        card = f["card"]
        # (0.7 + 0.8 + 0.95 + 1 + 0 gap + 0 open) / 6 = 0.575: an F.
        assert (card["letter"], card["score"], card["gaps"], card["leaves"]) == ("F", 0.575, 1, 6), card
        assert data["tree"]["card"]["notCounted"] == {"planned": 1}, data["tree"]["card"]
        assert data["tree"]["card"]["unreviewed"] == 1 and data["tree"]["card"]["letter"] == "F", data["tree"]["card"]
        assert [i["uid"] for i in data["queue"]["gaps"]] == ["0.0.4"] and [i["uid"] for i in data["queue"]["open"]] == ["0.0.5"], data["queue"]
        assert data["queue"]["informal"] == [{"uid": "0.0.0", "detail": "an agent read it once"}], data["queue"]
        text = card_text(data, "0.0")
        assert text.startswith("Grade F: F\n  Score 58%: the typical leaf is human-verified."), text
        assert "Gaps:\n  areas/features.json#g: No ticket." in text, text

        assert op_bug(root, "areas/features.json#u", "breaks on retry", "will") == "Bug filed on u."
        assert op_bug(root, "areas/features.json", "x", "will") == "Bug filed on f."
        op_fix(root, "areas/features.json")
        _, data = build(root)
        card = find(data["tree"], "0.0")["card"]
        # Already below D, so the bug is listed without capping.
        assert card["letter"] == "F" and "1 open bug." in card["reasons"], card
        assert find(data["tree"], "0.0.3")["strength"] == "gap"
        op_fix(root, "areas/features.json#u")
        assert "bugs" not in json.loads((d / "areas" / "features.json").read_text())["claims"]["u"]

        op_verify(root, "areas/features.json#a", "will")
        a = json.loads((d / "areas" / "features.json").read_text())["claims"]["a"]
        assert (a["enforcedBy"], a["verified"]["by"]) == ("review", "will"), a
        op_verify(root, "areas/features.json#u", "will")
        assert json.loads((d / "areas" / "features.json").read_text())["claims"]["u"]["enforcedBy"] == "test"

        for call, why in (
            (lambda: op_verify(root, "areas/features.json#g", "will"), "is a gap"),
            (lambda: op_review(root, "areas/features.json#a", "will"), "not a branch"),
            (lambda: op_add(root, "areas/features.json#a", "x", "X"), "only a branch"),
            (lambda: op_add(root, "i", "x", "X"), "give a basis"),
            (lambda: op_bug(root, "f", "x", "will"), "is a ref"),
            (lambda: op_bug(root, "../x.json#y", "x", "will"), "outside"),
            (lambda: op_status(root, "i", "cut"), "say why"),
        ):
            try:
                call()
                raise AssertionError(f"expected an error with '{why}'")
            except EditError as e:
                assert why in str(e), (why, e)

        # The eighth child breaks the 7-child limit, so the edit is undone.
        before = (d / "areas" / "features.json").read_text()
        op_add(root, "areas/features.json#f", "p", "P", status="proposed")
        try:
            op_add(root, "areas/features.json#f", "q", "Q")
            raise AssertionError("expected the 7-child limit")
        except EditError as e:
            assert "1 to 7 children" in str(e), e
        assert "\"q\"" not in (d / "areas" / "features.json").read_text()
        assert (d / "areas" / "features.json").read_text() != before

        op_add(root, "i", "i1", "I1", basis="b")
        op_review(root, "m", "will")
        op_status(root, "i", "shipped")
        _, data = build(root)
        # A status is not part of the wording, so the review holds.
        assert data["tree"]["review"] == "reviewed", data["tree"]
        assert data["tree"]["card"]["reasons"][-1] == "1 branch not reviewed.", data["tree"]["card"]
        assert find(data["tree"], "0.1")["status"] == "shipped" and "open" in data["queue"]

        _, data = build(root, checkouts=[])
        assert find(data["tree"], "0.0")["card"]["tracked"] == 0, "links into a repo with no checkout are not tracked"
        # Two refs to one tree count it once, and a status edit on a ref goes to the ref.
        op_add(root, "m", "f2", "F again", ref="areas/features.json")
        _, data = build(root)
        assert data["tree"]["card"]["leaves"] == len({k for k in ("a", "h", "it", "u", "g", "o")}) + 1, data["tree"]["card"]
        assert find(data["tree"], "0.2")["refKey"] == "f2" and find(data["tree"], "0.2")["key"] == "areas/features.json#f"
        assert len(data["queue"]["gaps"]) == 1, data["queue"]
        op_status(root, "f2", "planned")
        assert "status" not in json.loads((d / "areas" / "features.json").read_text())["claims"]["f"]

        # A check that does not back the claim is worth less than the check it names.
        assert leaf_strength({"enforcedBy": "unit"}, "asserted") == "agent"
        assert leaf_strength({"enforcedBy": "formal"}, "partial") == "integration"
        assert leaf_strength({"enforcedBy": "agent"}, "partial") == "agent"
        assert leaf_strength({"enforcedBy": "integration"}, "partial") == "agent", "no person checked it"
        assert leaf_strength({"enforcedBy": "review"}, "partial") == "agent"

        # A branch with nothing counted under it weighs as one planned claim, so the parent cannot ignore it.
        empty = {"root": "r", "claims": {
            "r": {"claim": "R", "basis": "b", "children": ["u", "e"]},
            "u": {"claim": "U", "grade": "proven", "enforcedBy": "unit", "evidence": [pin]},
            "e": {"claim": "E", "basis": "b", "children": ["x"], "bugs": [{"note": "n", "by": "t", "date": "d"}]},
            "x": {"claim": "X", "status": "planned"},
        }}
        write(d / "empty.json", empty)
        _, data = build(d / "empty.json")
        assert data["tree"]["card"]["mix"] == {"planned": 1, "unit": 1}, data["tree"]["card"]
        assert find(data["tree"], "0.1")["card"]["letter"] == "F" and data["tree"]["card"]["bugs"] == 1

        # A ref outside TREE's folder still builds; edits to it are refused.
        write(d.parent / f"{d.name}-outside.json", {"root": "o", "claims": {"o": {"claim": "O", "grade": "gap", "note": "n"}}})
        write(d / "out.json", {"root": "r", "claims": {"r": {"claim": "R", "basis": "b", "children": ["o"]}, "o": {"claim": "O", "ref": f"../{d.name}-outside.json"}}})
        problems, data = build(d / "out.json")
        assert not problems and find(data["tree"], "0.0")["file"] == f"../{d.name}-outside.json", (problems, data)
        (d.parent / f"{d.name}-outside.json").unlink()

        # Edits from many threads at once all land.
        import threading
        threads = [threading.Thread(target=op_bug, args=(root, "areas/features.json#a", f"bug {i}", "t")) for i in range(12)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        assert len(json.loads((d / "areas" / "features.json").read_text())["claims"]["a"]["bugs"]) == 12
        op_fix(root, "areas/features.json#a")

        repo = d / "work" / "app"
        repo.mkdir(parents=True)
        C.git(repo, "init", "-q")
        C.git(repo, "remote", "add", "origin", "git@github.com:Acme/App.git")
        assert checkouts_in(d / "work") == [repo] and checkouts_in(d / "nowhere") == []
        assert cited_repos(root) == ["acme/app"], cited_repos(root)
        _, data = build(root, checkouts=[repo])
        assert data["staleChecked"] and find(data["tree"], "0.0")["card"]["tracked"] == 2

        # Tasks: an agent drafts, a person files, the tracker's state syncs back.
        g = "areas/features.json#g"
        assert op_task(root, g, "Fix G", "a unit test asserts G", "keeper") == "Drafted task 1 on g."
        op_task(root, g, "Other", "x", "keeper")
        _, data = build(root)
        assert [i["detail"] for i in data["queue"]["drafts"]] == ["Fix G", "Other"], data["queue"]
        op_drop(root, g, 2)
        assert op_task(root, g, "Old", "x", "keeper", ticket="PE-9", state="started") == "Attached PE-9 as task 2 on g."
        assert op_link(root, g, "https://linear.app/x/issue/PE-9", "Plan") == "Linked Plan on g."
        assert link_kind("https://linear.app/x/issue/PE-9") == "linear" and link_kind("https://github.com/a/b/pull/1") == "pr" and link_kind("https://x.notion.site/p") == "notion"
        op_unlink(root, g, "https://linear.app/x/issue/PE-9")
        # Owners: the roster says who works here, people.json maps commit emails and keeps who left, Linear flags the rest.
        team = d / "work" / "ai"
        team.mkdir(parents=True)
        (team / "map.json").write_text(json.dumps({"ann@co.org": {"name": "Ann", "linear_email": "ann@co.org", "github_login": "Ann-1"},
                                                    "cy@co.org": {"name": "Cy", "linear_email": "cy@co.org", "github_login": "cy"}}))
        for args in (("init", "-q"), ("remote", "add", "origin", "git@github.com:Acme/AI.git"), ("add", "."),
                     ("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "map"), ("update-ref", "refs/remotes/origin/main", "HEAD"),
                     ("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")):
            C.git(team, *args)
        (pathlib.Path(root).parent / "people.json").write_text(json.dumps({"roster": {"repo": "Acme/AI", "path": "map.json"},
            "git": {"ann@gmail.com": "Ann-1"}, "former": {"bo": "Bo"}, "bots": ["ci@co.org"]}))
        assert cited_repos(root) == ["Acme/AI", "acme/app"], cited_repos(root)
        ppl = people_of(root, [repo, team])
        assert person_for(ppl, "<ANN@gmail.com>") == ("ann-1", False) and person_for(ppl, "ci@co.org") == (None, True)
        assert person_for(ppl, "9+bo@users.noreply.github.com") == ("bo", False) and person_for(ppl, "cy@co.org") == ("cy", False)
        assert person_for(ppl, "who@gmail.com") == (None, False), "an email nothing ties to a login stays unmatched"
        assert op_own(root, g, "Ann-1", "t", "blame") == "ann-1 owns g."
        assert "changed" in op_people(root, "cy@co.org")
        (team / "x.py").write_text("a = 1\nb = 2\n")
        C.git(team, "add", "x.py")
        C.git(team, "-c", "user.name=Ann", "-c", "user.email=ann@gmail.com", "commit", "-qm", "x")
        sha = C.git(team, "rev-parse", "HEAD").stdout.strip()
        ff = d / "areas" / "features.json"
        t = json.loads(ff.read_text())
        t["claims"]["a"]["evidence"] = [{"repo": "Acme/AI", "sha": sha, "path": "x.py", "line": 2}]
        write(ff, t)
        assert op_own_blame(root, d / "work", "t").startswith("Set 1 owners"), "g already has an owner, and only i cites mapped code"
        assert json.loads(ff.read_text())["claims"]["a"]["owner"]["person"] == "ann-1"
        assert json.loads(ff.read_text())["claims"]["g"]["owner"]["person"] == "ann-1"
        _, data = build(root, checkouts=[repo, team])
        assert find(data["tree"], "0.0.4")["owner"] == {"person": "ann-1", "by": "t", "date": today(), "from": "blame", "name": "Ann", "status": "unlisted"}
        op_own(root, g, "bo", "t")
        assert find(build(root, checkouts=[repo, team])[1]["tree"], "0.0.4")["owner"]["status"] == "left"
        assert find(build(root)[1]["tree"], "0.0.4")["owner"]["name"] == "Bo", "former people need no roster"
        try:
            op_own(root, g, "not a login", "t")
            raise AssertionError("expected a bad login")
        except EditError as e:
            assert "not a GitHub login" in str(e)
        op_track(root, g, 1, "filed", "PE-1")
        for call, why in (
            (lambda: op_drop(root, g, 1), "is PE-1, not a draft"),
            (lambda: op_drop(root, g, 5), "no task 5"),
            (lambda: op_track(root, g, 1, "draft"), "so it cannot have a ticket"),
            (lambda: op_task(root, "f", "x", "y", "k"), "is a ref"),
        ):
            try:
                call()
                raise AssertionError(f"expected an error with '{why}'")
            except EditError as e:
                assert why in str(e), (why, e)
        op_track(root, g, 1, "done")
        _, data = build(root)
        assert "drafts" not in data["queue"] and list(data["queue"])[:2] == ["landed", "gaps"], data["queue"]
        assert find(data["tree"], "0.0.4")["tasks"][0] == {"title": "Fix G", "doneWhen": "a unit test asserts G", "by": "keeper",
                                                            "date": today(), "state": "done", "ticket": "PE-1"}
        # Without a tracker: a person approves a draft and moves it by hand, no ticket needed.
        op_task(root, g, "Local", "x", "keeper")
        op_track(root, g, 3, "filed")
        op_track(root, g, 3, "done")
        assert "Local is done" in build(root)[1]["queue"]["landed"][1]["detail"]
        # Decisions: an answer is recorded for the keeper to apply; agreeing to a definition stamps it and closes the question.
        ff = d / "areas" / "features.json"
        t = json.loads(ff.read_text())
        dia = {"nodes": [{"id": "n", "label": "N", "col": 0, "row": 0, "claims": ["g"]}]}
        t["decisions"] = [{"title": "Q", "claims": ["g"], "options": [{"label": "Fix"}, {"label": "Leave"}], "diagram": dia},
                          {"title": "Cover?", "band": "Definition", "claims": ["f"], "options": [{"label": "They cover it"}, {"label": "Revise"}], "diagram": dia}]
        write(ff, t)
        _, data = build(root)
        assert [(x["node"], x["claims"]) for x in data["decisions"]] == [("areas/features.json#f", [g]), ("areas/features.json#f", ["areas/features.json#f"])], data["decisions"]
        assert op_decide(root, g, "Q", "Leave", "t") == "Answered: Leave."
        assert op_decide(root, g, "Cover?", "They cover it", "t") == "Definition of f agreed by t."
        _, data = build(root)
        assert [x.get("answer", {}).get("option") for x in data["decisions"]] == ["Leave"], data["decisions"]
        assert find(data["tree"], "0.0")["review"] == "reviewed"
        # Work for agents: the answered decision for a keeper, the approved task for a builder, and a task is taken once.
        op_task(root, "areas/features.json#a", "Test A", "a unit test asserts A", "keeper")
        op_track(root, "areas/features.json#a", 1, "filed")
        assert [(w["kind"], w.get("answer")) for w in work(data, "keeper")][:2] == [("answer", "Leave"), ("landed", None)], work(data, "keeper")
        built = work(build(root)[1], "builder")
        assert [(w["node"], w["task"], w["title"]) for w in built] == [("areas/features.json#a", 1, "Test A")], built
        assert "Test A. Done when: a unit test asserts A" in work_text(built)
        assert op_take(root, "areas/features.json#a", 1, "bot") == "bot took task 1 on a."
        assert find(build(root)[1]["tree"], "0.0.0")["tasks"][0]["state"] == "started" and not work(build(root)[1], "builder")
        try:
            op_take(root, "areas/features.json#a", 1, "bot2")
            raise AssertionError("expected an error")
        except EditError as e:
            assert "only an approved task" in str(e)
        try:
            op_decide(root, g, "Q", "Fix", "t")
            raise AssertionError("expected no open decision")
        except EditError as e:
            assert "no open decision" in str(e)
    files = {"src/a.ts": 1, "src/b.ts": 1}
    assert tested_file("src/a.test.ts", files) == "src/a.ts"
    assert tested_file("src/__tests__/b.integration.test.ts", files) == "src/b.ts"
    assert tested_file("src/c.test.ts", files) is None and tested_file("src/a.ts", files) is None
    assert NOT_CODE.search("src/__tests__/x.ts") and NOT_CODE.search("foo/Bar.t.sol") and not NOT_CODE.search("src/latest/x.ts")
    print("self-test passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--self-test", action="store_true")
    sub = parser.add_subparsers(dest="cmd")

    def command(name, *extra):
        p = sub.add_parser(name)
        p.add_argument("tree", type=pathlib.Path)
        for args, kwargs in extra:
            p.add_argument(*args, **kwargs)
        return p

    include = (("--include",), {"action": "append", "default": [], "choices": C.STATUSES[1:]})
    repos = (("--repos",), {"type": pathlib.Path, "help": "folder holding the checkouts evidence links point into"})
    node, by = (("node",), {}), (("--by",), {"required": True})
    command("card", (("--node",), {}), include, repos)
    command("json", include, repos)
    command("repos")
    command("serve", (("--port",), {"type": int, "default": 4747}), include, repos)
    command("bug", node, (("--note",), {"required": True}), by, (("--ticket",), {}))
    command("fix", node, (("--bug",), {"type": int}))
    command("verify", node, by)
    command("review", node, by)
    command("status", node, (("status",), {"choices": C.STATUSES}), (("--note",), {}), (("--ticket",), {}))
    command("add", (("parent",), {}), (("id",), {}), (("--claim",), {"required": True}),
            (("--status",), {"choices": C.STATUSES, "default": "shipped"}), (("--ref",), {}), (("--basis",), {}))
    task = (("--task",), {"type": int, "required": True})
    command("task", node, (("--title",), {"required": True}), (("--done-when",), {"required": True, "dest": "done_when"}), by,
            (("--ticket",), {"help": "attach a ticket that already exists"}), (("--state",), {"choices": C.TASK_STATES[1:]}))
    command("link", node, (("--url",), {"required": True}), (("--label",), {"required": True}), (("--note",), {}))
    command("unlink", node, (("--url",), {"required": True}))
    command("own", node, (("--person",), {"required": True}), by, (("--from",), {"dest": "source", "choices": ["blame"]}))
    command("own-blame", (("--repos",), {"type": pathlib.Path, "required": True}), by)
    command("people", (("--active",), {"required": True, "help": "comma-separated emails of active Linear users"}))
    command("blame", repos, (("--node",), {}))
    command("work", (("--role",), {"choices": ["keeper", "builder"]}), (("--json",), {"action": "store_true"}), include, repos)
    command("take", node, task, by)
    command("decide", node, (("--title",), {"required": True}), (("--option",), {"required": True}), by)
    command("drop", node, task)
    command("track", node, task, (("--state",), {"choices": C.TASK_STATES[1:], "required": True}), (("--ticket",), {}))
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    if not args.cmd:
        parser.error("give a command or --self-test")
    if args.cmd in EDITS:
        fields = {k: v for k, v in vars(args).items() if k not in ("cmd", "tree", "self_test") and v is not None}
        try:
            print(EDITS[args.cmd](args.tree, **fields))
        except EditError as e:
            sys.exit(f"Not changed: {e}")
        return
    if args.cmd == "blame":
        if not args.repos:
            sys.exit("blame needs --repos")
        try:
            return print(json.dumps(blame(args.tree, checkouts_in(args.repos), args.node), indent=2, ensure_ascii=False))
        except EditError as e:
            sys.exit(str(e))
    if args.cmd == "repos":
        try:
            return print("\n".join(cited_repos(args.tree)))
        except EditError as e:
            sys.exit(str(e))
    counted = ("shipped", *args.include)
    if args.cmd == "serve":
        return serve(args.tree, args.port, args.repos, counted)
    checkouts = checkouts_in(args.repos) if args.repos else None
    problems, data = build(args.tree, counted, checkouts)
    if problems:
        sys.exit("\n".join(problems))
    if args.cmd == "work":
        items = work(data, args.role)
        return print(json.dumps(items, indent=2, ensure_ascii=False) if args.json else work_text(items))
    if args.cmd == "json":
        return print(json.dumps(data, indent=2, ensure_ascii=False))
    stack = [data["tree"]]
    while args.node and stack and stack[-1]["key"] != args.node:
        stack += stack.pop().get("children", [])
    if not stack:
        sys.exit(f"no node {args.node} under {args.tree}")
    print(card_text(data, stack[-1]["uid"]))


if __name__ == "__main__":
    main()
