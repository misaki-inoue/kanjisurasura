#!/usr/bin/env bash
# Scan changes for secrets, credential files and personal info before they reach GitHub.
#
#   leak-scan.sh                 # scan staged changes (run before every commit)
#   leak-scan.sh <base>..<head>  # scan a commit range (run before every push), e.g. origin/main..HEAD
#
# Prints file:line and the rule that matched, never the matched text itself, so secrets
# don't end up in logs or transcripts. Exit 0 = clean, 1 = blocking finding, 2 = usage error.
set -u
export LC_ALL=C

range="${1:-}"
case "$range" in
  '' | *..*) ;;
  *) echo "usage: leak-scan.sh [<base>..<head>]" >&2; exit 2 ;;
esac
if [ -n "$range" ]; then
  diff_args=("$range")
else
  diff_args=(--cached)
fi

git rev-parse --git-dir >/dev/null 2>&1 || { echo "leak-scan: not in a git repository" >&2; exit 2; }

files=$(git diff --name-only --diff-filter=ACMR "${diff_args[@]}") || exit 2

# Added lines as "file:line:text". -U0 means every "+" line is new content.
added=$(set -o pipefail; git diff -U0 --no-color --no-ext-diff --diff-filter=ACMR "${diff_args[@]}" | awk '
  /^diff --git /        { in_hunk = 0; next }
  !in_hunk && /^\+\+\+ / { file = substr($0, 7); next }
  /^@@/                 { in_hunk = 1; match($0, /\+[0-9]+/); line = substr($0, RSTART + 1, RLENGTH - 1) - 1; next }
  /^\+/                 { line++; print file ":" line ":" substr($0, 2); next }
') || { echo "leak-scan: could not read the diff" >&2; exit 2; }

block=0
warn=0

report() { # severity rule matches...
  local sev="$1" rule="$2" hits="$3"
  [ -z "$hits" ] && return
  while IFS= read -r h; do
    printf '%-5s %-28s %s\n' "$sev" "$rule" "$h"
  done <<<"$hits"
  if [ "$sev" = "BLOCK" ]; then block=1; else warn=1; fi
}

# 1. Files that should almost never be committed.
risky=$(printf '%s\n' "$files" \
  | grep -Ei '(^|/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)|credentials[^/]*\.json|service[-_]?account[^/]*\.json|\.npmrc|\.pypirc|\.netrc|settings\.local\.json|[^/]*\.tfstate)$' \
  | grep -Evi '\.env\.(example|sample|template|defaults)$' || true)
report BLOCK "credential-like file" "$risky"

# 2. Known secret formats and generic "secret = <literal>" assignments.
scan() { # severity rule regex [extra grep flag, e.g. -i]
  local hits
  hits=$(printf '%s\n' "$added" | grep -E ${4:-} -- "$3" | cut -d: -f1,2 || true)
  report "$1" "$2" "$hits"
}
scan BLOCK "private key block"     '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----'
scan BLOCK "AWS access key"        'A(KIA|SIA)[0-9A-Z]{16}'
scan BLOCK "GitHub token"          '(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})'
scan BLOCK "Anthropic/OpenAI key"  'sk-(ant-|proj-)?[A-Za-z0-9_-]{20,}'
scan BLOCK "Slack token"           'xox[abposr]-[A-Za-z0-9-]{10,}'
scan BLOCK "Google API key"        'AIza[0-9A-Za-z_-]{35}'
scan BLOCK "Stripe live key"       '(sk|rk)_live_[0-9A-Za-z]{16,}'
scan BLOCK "JWT"                   'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
scan BLOCK "URL with password"     '[a-z][a-z0-9+.-]*://[^/:@[:space:]]+:[^/@[:space:]]{3,}@'
scan WARN  "secret-like assignment" '(api[_-]?key|secret|token|passw(or)?d|client[_-]?secret|auth)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'][^"'"'"'[:space:]]{8,}["'"'"']' -i

# 3. Personal info about whoever is running this.
is_noreply() {
  printf '%s\n' "$1" | grep -Eiq '^([^@[:space:]]+@users\.noreply\.github\.com|noreply@github\.com)$'
}
scan_email() {
  local hits
  hits=$(printf '%s\n' "$added" | grep -iF -- "$2" | cut -d: -f1,2 || true)
  report BLOCK "$1" "$hits"
}
git_email=$(git config user.email || true)
if [ -n "$git_email" ] && ! is_noreply "$git_email"; then
  scan_email "your git email" "$git_email"
fi
private_emails=$(git config --get-all leakscan.privateEmail | grep -v '^[[:space:]]*$' || true)
if [ -z "$private_emails" ]; then
  report WARN "private email check is off" "leakscan.privateEmail is not set (setup: .claude/hooks/git-pre-commit.sh)"
else
  while read -r private_email; do
    scan_email "your private email" "$private_email"
  done <<<"$private_emails"
fi

next_commit_email() {
  local ident
  ident=$(git var "$1" 2>/dev/null) || return 0
  ident=${ident##*<}
  printf '%s\n' "${ident%%>*}"
}
commits_without_noreply() {
  local sha email
  while read -r sha email; do
    [ -n "$sha" ] || continue
    is_noreply "$email" || printf 'commit %s\n' "$sha"
  done <<<"$1"
}
if [ -n "$range" ]; then
  log_range=${range/.../..}
  authors=$(git log --no-show-signature --format='%h %ae' "$log_range" --) || exit 2
  committers=$(git log --no-show-signature --format='%h %ce' "$log_range" --) || exit 2
  bad_authors=$(commits_without_noreply "$authors")
  bad_committers=$(commits_without_noreply "$committers")
else
  bad_authors=""
  bad_committers=""
  is_noreply "$(next_commit_email GIT_AUTHOR_IDENT)" || bad_authors="next commit"
  is_noreply "$(next_commit_email GIT_COMMITTER_IDENT)" || bad_committers="next commit"
fi
report BLOCK "author email not noreply" "$bad_authors"
report BLOCK "committer email not noreply" "$bad_committers"
if [ -n "$bad_authors$bad_committers" ]; then
  if [ -n "$range" ]; then
    echo "leak-scan: redo the listed commits with your GitHub noreply address if they are unpushed (git commit --amend --reset-author for the latest one). If they are already pushed, don't rewrite them; tell the repo owner."
  else
    echo "leak-scan: set user.email to your GitHub noreply address, unset any GIT_AUTHOR_EMAIL or GIT_COMMITTER_EMAIL, and commit again. If you are amending an unpushed commit, add --reset-author."
  fi
fi
if [ -n "${HOME:-}" ] && [ "$HOME" != "/" ]; then
  hits=$(printf '%s\n' "$added" | grep -F -- "$HOME" | cut -d: -f1,2 || true)
  report BLOCK "your home directory path" "$hits"
fi
scan WARN  "email address"         '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'

# 4. Large files (often data dumps, builds or binaries committed by accident).
while IFS= read -r f; do
  [ -f "$f" ] || continue
  size=$(wc -c <"$f" | tr -d ' ')
  if [ "$size" -gt 1048576 ]; then report WARN "file over 1 MB" "$f"; fi
done <<<"$files"

if command -v gitleaks >/dev/null 2>&1; then
  echo "leak-scan: gitleaks is installed; also run it for broader coverage (see SKILL.md)."
fi

if [ "$block" -eq 1 ]; then
  echo "leak-scan: BLOCKED. Remove or replace the flagged content before committing/pushing."
  exit 1
fi
if [ "$warn" -eq 1 ]; then
  echo "leak-scan: passed with warnings. Look at each WARN line and confirm it is safe to publish."
  exit 0
fi
echo "leak-scan: clean"
exit 0
