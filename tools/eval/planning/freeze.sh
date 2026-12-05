#!/usr/bin/env bash
# freeze.sh [SPECS_DIR]: (re)create specs/<id>.md and refs/<id>.txt from Notes/specs and the git history.
# specs/: sanitized copy of the L1 spec (home paths -> /home/user, emails and names masked).
# refs/: the split that actually got merged: subjects of the merged branch + `git diff --stat` of the merge.
# Run from the repo root. The frozen files are committed; this script is only for adding a spec later.
set -eu
SPECS=${1:-Notes/specs}
HERE=tools/eval/planning
# id|spec file|merge commit (first parent = base)
ROWS='stall-units|spec-codegraph-stall-units.md|80d9733e
issue-38-inc4|spec-issue-38-inc4.md|d20c4de9
merge-env-leak|spec-merge-env-leak-tests.md|c7bf62e6
provider-role-key|spec-provider-role-key.md|4c0be081
eval-not-local|spec-eval-providers-not-local.md|3e60ad67
tests-notice|spec-tests-notice-unclearable.md|37985e37
posttrain-extractor|spec-posttrain-extractor.md|e76e3763'
mkdir -p "$HERE/specs" "$HERE/refs"
# bases.json: id -> base commit (first parent of the merge) = the frozen checkout the read-only planning mode explores
echo "$ROWS" | while IFS='|' read -r id file commit; do printf '%s %s\n' "$id" "$(git rev-parse "$commit^1")"; done \
  | { printf '{\n'; sep=''; while read -r id sha; do printf '%s "%s": "%s"' "$sep" "$id" "$sha"; sep=$',\n'; done; printf '\n}\n'; } > "$HERE/bases.json"
san() { sed -E -e 's#/Users/[A-Za-z0-9._-]+/#/home/user/#g' -e 's#/home/[a-z0-9._-]+/#/home/user/#g' \
  -e 's#[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}#<email>#g' -e 's#Capgemini#a client#g' -e 's#Matthias( Nott)?#<operator>#g'; }
echo "$ROWS" | while IFS='|' read -r id file commit; do
  san < "$SPECS/$file" > "$HERE/specs/$id.md"
  {
    echo "Merged work for spec '$id' (merge commit $commit):"
    git log --format='- %s' "$commit^1..$commit^2" | san
    echo
    git diff --stat=120 "$commit^1" "$commit" | grep -v '\.png' | san
  } > "$HERE/refs/$id.txt"
done
echo frozen: "$(echo "$ROWS" | wc -l)" specs
