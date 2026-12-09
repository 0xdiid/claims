#!/usr/bin/env bash
# Builds the demo explorer as static files: clones each library at its pinned tag, then snapshots the tree.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
while read -r repo tag; do
  dir="$work/${repo#*/}"
  git clone -q --depth 1 --branch "$tag" "https://github.com/$repo.git" "$dir" 2>/dev/null
  # Staleness and the Code view read origin/HEAD; point it at the pinned tag.
  git -C "$dir" update-ref refs/remotes/origin/HEAD HEAD
done < demo/repos.txt
mkdir -p demo/api
python3 ../skills/keeper/tree.py json demo/tree/mission.json --repos "$work" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); d["static"]="Snapshot at pinned releases"; json.dump(d,sys.stdout)' > demo/api/tree
cp ../skills/keeper/app/index.html demo/index.html
echo "Built site/demo"
