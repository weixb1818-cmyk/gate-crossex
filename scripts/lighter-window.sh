#!/usr/bin/env bash
# Run from the repository root. Write only to a new report directory.
set -euo pipefail
mode=${1:?use prefix or closed}
out=${2:?new report directory required}
raw=${3:-.local-data/lighter-v1}
case "$mode" in
  prefix) seconds=(600); cutoff=2026-12-14T06:00:00+00:00 ;;
  closed) seconds=(); cutoff=2026-12-14T12:00:00+00:00 ;;
  *) exit 2 ;;
esac
mkdir "$out"
for window in L1 L2; do
  cmp "$raw/$window/meta.json" "docs/gatex-discovery/lighter/$window-meta.json"
  node scripts/lighter-scan.mjs "$raw/$window" "$out/$window.json" "${seconds[@]}"
  if [[ "$mode" == closed ]]; then
    cp "$raw/$window/receipt.json" "$out/$window-receipt.json"
    cp "$raw/$window/health.ndjson" "$out/$window-health.ndjson"
  fi
done
python3 scripts/lighter-roll.py "$raw" "$out/rolling.csv" "$cutoff"
python3 scripts/lighter-report.py "$out" >"$out/README.md"
python3 scripts/lighter-report.py "$out" | cmp - "$out/README.md"
