#!/usr/bin/env bash
set -euo pipefail

repo=$1
capture=$2
start_utc=$3
end_utc=$4
runtime=$capture/report-runtime
report_stem=docs/eth-crossex-shadow-independent-$(date -u -d "$start_utc" +%Y%m%d)
export GIT_TERMINAL_PROMPT=0

cd "$runtime"
sha256sum -c "$capture/report-runtime.sha256"
if [[ ! -s "$capture/manifest.json" ]]; then
  echo 'Recorder manifest missing after the registered end. Review the retained capture and recorder log.'
  exit 1
fi

if [[ ! -s "$capture/shadow-report.json" || ! -f "$capture/shadow-trades.ndjson" ]]; then
  if ! node scripts/report-eth-crossex-shadow.mjs "$capture" "$start_utc" "$end_utc" --independent \
      >> "$capture/replay.log" 2>&1; then
    echo "Replay failed. Review $capture/replay.log."
    exit 1
  fi
fi
python3 - "$capture/shadow-report.json" "$start_utc" "$end_utc" <<'PY'
from pathlib import Path
import json
import sys

report = json.loads(Path(sys.argv[1]).read_text())
if not report.get("independentWindow") or [report["startUtc"], report["endUtc"]] != sys.argv[2:]:
    raise SystemExit("Replay result does not match the registered independent window")
PY
python3 scripts/summarize-eth-crossex-shadow.py "$capture" "$capture/formal-report.md"

git -C "$repo" fetch origin main
checkout=$(mktemp -d "$capture/review-publication.XXXXXX")
git -C "$repo" worktree add --detach "$checkout" FETCH_HEAD
if [[ -f "$checkout/$report_stem.md" ]]; then
  cmp "$capture/formal-report.md" "$checkout/$report_stem.md"
  cmp "$capture/shadow-report.json" "$checkout/$report_stem.json"
  cmp "$capture/shadow-trades.ndjson" "$checkout/$report_stem-trades.ndjson"
else
  mkdir -p "$checkout/docs"
  cp "$capture/formal-report.md" "$checkout/$report_stem.md"
  cp "$capture/shadow-report.json" "$checkout/$report_stem.json"
  cp "$capture/shadow-trades.ndjson" "$checkout/$report_stem-trades.ndjson"
  git -C "$checkout" add -- "$report_stem.md" "$report_stem.json" "$report_stem-trades.ndjson"
  git -C "$checkout" diff --cached --check
  git -C "$checkout" commit -m 'Publish the independent ETH CrossEx shadow window report'
  for attempt in 1 2 3; do
    if git -C "$checkout" push origin HEAD:refs/heads/main; then
      break
    fi
    if (( attempt == 3 )); then
      echo "Publication failed. Verified artifacts remain at $capture."
      exit 1
    fi
    sleep 15
    git -C "$checkout" fetch origin main
    git -C "$checkout" rebase FETCH_HEAD
  done
fi
git -C "$checkout" rev-parse HEAD > "$capture/published-report-commit.txt"
git -C "$repo" worktree remove "$checkout"
