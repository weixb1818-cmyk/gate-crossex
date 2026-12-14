#!/usr/bin/env bash
# Run from an immutable archive of the analyzer, independently of the working branch.
set -euo pipefail
repo=${1:?repository}
raw=${2:?recording directory}
export GIT_TERMINAL_PROMPT=0
sha256sum --check "$raw/analyzer.sha256"
report=$(mktemp -d "$raw/analysis.XXXXXX")
bash scripts/lighter-window.sh closed "$report/closed" "$raw"
python3 - "$report/closed" <<'PY'
from pathlib import Path
import json,sys
p=Path(sys.argv[1])
for window,expected in [('L1',1797225255000),('L2',1797225465000)]:
    r=json.loads((p/(window+'.json')).read_text())
    if not r['full'] or r['start']!=expected or r['end']!=expected+21600000:
        raise SystemExit('window mismatch')
PY

git -C "$repo" fetch origin main
checkout="$report/publish"
git -C "$repo" worktree add --detach "$checkout" FETCH_HEAD
cd "$checkout"
dest=docs/gatex-discovery/lighter/closed
plan=docs/gatex-discovery/README.md
if [[ -d "$dest" ]]; then
  diff -qr "$report/closed" "$dest"
else
  cp -r "$report/closed" "$dest"
  python3 - "$plan" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1])
s=p.read_text()
s=s.replace('L1 与 L2 采集中','L1 与 L2 已收窗').replace('19:14:15、19:17:45 计划收窗','复核价差与资金费线索')
s+='\n**12 月 14 日收窗**　L1、L2 均按预登记结束，已核对接收序号与回执摘要。[六小时数据和资金费复核](lighter/closed/README.md) 已交付。真实资金额度保持为零，未启动 24 小时独立验证。\n'
p.write_text(s)
PY
  git add -- "$dest" "$plan"
  git diff --cached --check
  git -c advice.implicitIdentity=false commit -qm 'Publish Lighter six-hour screening and matched receipt hashes'
  for attempt in 1 2 3; do
    if git push origin HEAD:refs/heads/main; then break; fi
    if [[ "$attempt" == 3 ]]; then exit 1; fi
    sleep 15
    git fetch origin main
    git rebase FETCH_HEAD
  done
fi
git rev-parse HEAD >"$raw/closed-report-commit.txt"
cd "$repo"
git worktree remove "$checkout"
