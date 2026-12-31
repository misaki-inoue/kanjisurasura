---
name: review-gate
description: Independent pass/fail check of whether a branch is ready to go up for human review. A fresh reviewer that didn't write the code (an Opus subagent, or Astra through the Codex CLI in critical mode) re-runs the build and tests, checks every Definition of Done item for evidence, checks that every review finding was fixed or dismissed for a sound reason, re-scans for leaked secrets, and looks for scope creep and leftovers, then returns PASS, FAIL or NEEDS-HUMAN with the blocking items. When the branch has a PR, the full report is posted as a PR comment. Use this at the end of review-fix-loop, before marking a PR ready, or whenever the user asks "is this ready?", "gate this", "can this be merged/reviewed?".
---

# Review Gate

A yes/no check on whether a branch is ready for a human reviewer. It is run by a **fresh subagent or a fresh Astra session**, not by whoever wrote or fixed the code, so it isn't grading its own work. It **doesn't edit code**. It only reports: to `gate.md` and, when the branch has a PR, in a PR comment.

## Inputs

- Base and head (default `origin/<default branch>` and `HEAD`)
- Definition of Done (from the caller, the PR body or a brief). If there's none, say so in the verdict; the gate then judges correctness and hygiene only.
- Build/test/lint commands
- `TOOLS`: absolute path of the `.claude` folder holding `hooks/no-new-comments.py` and `skills/ship-feature/scripts/leak-scan.sh`
- Mode: standard or critical
- The review log (`review-log.md`) if one exists
- PR number, if the branch has one (from the caller or `gh pr view --json number`)
- Notes folder for the output (default: the folder holding the review log, or `$(cd "$(git rev-parse --git-common-dir)" && pwd)/review-gate/`)

## Run it

Start one `general-purpose` subagent with `model: "opus"`, in the foreground (you need its verdict next). In critical mode, or when the user asks for the strictest check, run Astra instead, as described in "Astra gate" below. Use absolute paths. Prompt:

```
You are the review gate for a code branch. Decide whether it is ready for a human
reviewer. You did not write this code. Be skeptical and check things yourself;
don't trust claims in the log or commit messages without looking.

Do NOT modify, stage, commit or push anything in the repo. Apart from writing your
report files and posting the one PR comment described at the end, read and run
commands only.

Repo: <absolute path to worktree>
Diff: git diff <base>...<head>   (also: git log --oneline <base>..<head>)
Definition of Done:
<items, or "none provided">
Build/test/lint commands: <commands>
Review log: <absolute path, or "none">
PR: <number, or "none">
Gate model: <model used; add "Astra unavailable" if it is a fallback>
Leak scan: bash <TOOLS>/skills/ship-feature/scripts/leak-scan.sh <base>..<head>
Comment check: python3 <TOOLS>/hooks/no-new-comments.py --range <base>..<head>

Check every item. Each is PASS, FAIL or N/A with evidence:

1. Build and tests: run them yourself now. Paste the result line(s).
2. Definition of Done: for each item, point to the code (file:line), test, or
   command output that shows it is met. Unverifiable = FAIL, not PASS.
3. Review findings: every "important" finding in the log is either fixed (look at
   the code at that spot now) or dismissed with a reason you agree with. A
   dismissal you disagree with is FAIL; one that is a judgment call is NEEDS-HUMAN.
4. Correctness spot check: read the diff for bugs the review may have missed,
   especially edge cases, error paths and state handling. Only report what you
   can describe with a concrete failure scenario.
5. Leaks and security: the leak scan exits 0 and every WARN line it prints is
   harmless; no secrets, personal data, private URLs or local paths in the diff,
   commit messages or test fixtures.
6. No new comments: the comment check exits 0. The house rule is no new code
   comments or docstrings; only tool directives (eslint-disable, @ts-expect-error,
   noqa, ...) are allowed. Any reported comment is FAIL.
7. Scope and hygiene: no changes unrelated to the DoD, no debug output, stray
   TODOs, commented-out code, committed build output, or lockfile churn
   without a dependency change.

Verdict:
- PASS: every item is PASS or N/A.
- FAIL: at least one item fails and the fix is clear.
- NEEDS-HUMAN: something needs a person's decision (ambiguous DoD, a judgment-call
  dismissal, a trade-off), and nothing else fails.

Write the report to <notes>/gate.md in this format and also return it:

# Gate: PASS | FAIL | NEEDS-HUMAN
## Blocking
- <item #> <file:line>: <problem>, <what would fix it>
## Non-blocking notes
- …
## Checks
| # | Check | Result | Evidence |

Then, if there is a PR, post your report on it yourself:
1. Write <notes>/gate-comment.md: the full report above, with the line
   "Commit checked: <full SHA of head>" and the "Gate model" line under the title, followed by a
   "## Review findings" table of every finding in the review log (file:line,
   severity, finding, decision, fix commit or dismissal reason).
2. The comment is published, so clean it first. Use repo-relative paths, and
   remove home-directory paths, email addresses, secret values, private URLs and
   quotes from private specs. Search the file, ignoring case, for $HOME, the
   output of `git config user.email` and each value of
   `git config --get-all leakscan.privateEmail`; there must be no matches. Don't
   print those values.
3. gh pr comment <number> --body-file <notes>/gate-comment.md
Post a new comment on every run, whatever the verdict, and don't edit earlier
ones. Return the comment URL, or the reason it wasn't posted.
```

## Astra gate

Astra runs through `<TOOLS>/skills/ship-feature/scripts/astra.sh`; "Running Astra" in the `ship-feature` skill explains its limits. It has no network and can't write to the notes folder, so it judges and you handle the files and the PR comment.

1. Install dependencies in the worktree if the build needs them, since Astra can't download anything.
2. Write the prompt above to `<notes>/gate-prompt.md`, with these changes: replace "Write the report to <notes>/gate.md in this format and also return it" with "Your final message is saved as gate.md. Make it the full report, in this format"; remove everything from "Then, if there is a PR" on; reduce the exception in "Do NOT modify" to build output; and add: "Read CLAUDE.md in the repo first and check the diff against its rules. Read only files tracked by git, plus the files named in this prompt. If a check can't run because of the sandbox (no network, a denied write outside the repo, a denied socket or port), mark it BLOCKED, not FAIL. If nothing else fails, the verdict is NEEDS-HUMAN."
3. `git status --porcelain --untracked-files=no` must print nothing; if it does, stop and ask the user what to do with those changes. Then run the leak scan from the prompt yourself and look at every WARN line, and check `gate-prompt.md` and the notes files it names (such as the review log) for secrets and personal data; the absolute paths the prompt needs are fine. If the scan blocks, a WARN isn't harmless or the notes contain any, use the Opus subagent instead, so nothing sensitive goes to OpenAI. Save `git status --short`, then run with Bash `run_in_background`:
   `bash <TOOLS>/skills/ship-feature/scripts/astra.sh workspace-write <worktree> <notes>/gate.md < <notes>/gate-prompt.md`
4. Compare `git status --short` again, also when the script failed. If a tracked file changed or a new untracked file appeared, the gate broke its rules: delete `gate.md`, skip steps 5 and 6, show the user the changes and return NEEDS-HUMAN. Run the Opus subagent only after the worktree is back to its state before the run.
5. For each BLOCKED item, run the command yourself only if it is one of the build/test/lint commands you were given and the repo's rules allow agents to run it. Show the user the output, or the command if you didn't run it, so they can decide. Don't send it to a fixer, and don't change the verdict or the report.
6. If there is a PR, do the three PR comment steps from the prompt yourself, with the report's wording unchanged apart from the cleaning.

If the script exits non-zero and step 4 found no changes, run the Opus subagent with the original prompt. Whenever Opus replaces Astra, for any reason, tell the user why and set "Gate model" to say so.

## After the verdict

Read `gate.md` and pass the verdict, blocking items and comment URL to the caller or user unchanged. If a subagent gate didn't post its comment, say so; don't write a replacement yourself. Don't overrule the gate yourself. If you think it's wrong, say why and let the user decide.
