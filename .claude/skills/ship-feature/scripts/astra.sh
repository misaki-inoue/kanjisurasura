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

if [ ! -d "$workdir" ]; then
  echo "astra.sh: no such working dir: $workdir" >&2
  exit 2
fi
workdir=$(cd "$workdir" && pwd -P)

if [ ! -w "$(dirname "$output")" ]; then
  echo "astra.sh: can't write to the folder of $output" >&2
  exit 2
fi

sensitive=$(find "$workdir" \( -name node_modules -o -name .git \) -prune -o \
  \( -type f -o -type l \) \( \
  -iname '.env' -o -iname '.env.*' ! -iname '.env.example' \
  -o -iname '*.tfvars' -o -iname '*.tfstate' -o -iname '*.tfstate.*' -o -iname '*.tfplan' \
  -o -iname '*.pem' -o -iname '*.key' -o -iname '*.p12' -o -iname '*.pfx' -o -iname '*.jks' -o -iname '*.keystore' \
  -o -iname 'id_rsa*' -o -iname 'id_dsa*' -o -iname 'id_ecdsa*' -o -iname 'id_ed25519*' \
  -o -iname 'credentials*.json' -o -iname 'service-account*.json' -o -iname 'service_account*.json' -o -iname 'serviceaccount*.json' -o -iname 'settings.local.json' \
  -o -iname '.npmrc' -o -iname '.netrc' -o -iname '.pypirc' \
  \) -print)
if [ -n "$sensitive" ]; then
  echo "astra.sh: not started, because these files could be sent to OpenAI:" >&2
  echo "$sensitive" >&2
  exit 3
fi

partial=$(mktemp)
log=$(mktemp)
trap 'rm -f "$partial" "$log"' EXIT

status=0
codex exec --model "$model" --effort "$effort" --sandbox "$sandbox" \
  --cd "$workdir" --skip-git-repo-check --ignore-user-config --ignore-rules --ephemeral \
  --web-search disabled --disable apps --disable plugins \
  --output-last-message "$partial" - >"$log" 2>&1 || status=$?

if [ "$status" -ne 0 ] || [ ! -s "$partial" ]; then
  tail -n 20 "$log" >&2
  echo "astra.sh: $model gave no usable result (codex exit $status)" >&2
  exit 1
fi

cp "$partial" "$output"
echo "$model wrote $output"
