#!/usr/bin/env bash
set -euo pipefail

usage="usage: astra.sh <read-only|workspace-write> <working dir> <output file> < prompt"
sandbox="${1:?$usage}"
workdir="${2:?$usage}"
output="${3:?$usage}"
model="${ASTRA_MODEL:-gpt-6.3-astra}"
effort="${ASTRA_EFFORT:-high}"

case "$sandbox" in
  read-only | workspace-write) ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac

if ! command -v codex >/dev/null 2>&1; then
  echo "astra.sh: codex is not installed" >&2
  exit 127
fi

partial=$(mktemp)
log=$(mktemp)
trap 'rm -f "$partial" "$log"' EXIT

status=0
codex exec --model "$model" --effort "$effort" --sandbox "$sandbox" \
  --cd "$workdir" --skip-git-repo-check --ignore-user-config --ignore-rules --ephemeral --web-search disabled \
  --output-last-message "$partial" - >"$log" 2>&1 || status=$?

if [ "$status" -ne 0 ] || [ ! -s "$partial" ]; then
  tail -n 20 "$log" >&2
  echo "astra.sh: $model gave no usable result (codex exit $status)" >&2
  exit 1
fi

cp "$partial" "$output"
echo "$model wrote $output"
