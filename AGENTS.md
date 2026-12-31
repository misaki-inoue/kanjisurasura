Project rules are in [CLAUDE.md](CLAUDE.md). Follow them.

## Code Review Rules

Report real defects the PR introduces. No style nits, naming preferences or refactoring ideas. For each finding, name the affected file and line, and give a short reproduction or the consequence.

Look first for:

- Correctness regressions, data loss and broken learning flows.
- Lost or corrupted local progress: saved `localStorage` data, daily sets, XP, streaks and the missed-kanji review list.
- Missing authorization, workflow permissions wider than needed, unsafe use of event data (comment, title, branch name, artifact contents), exposed secrets and unsafe deploys. Every push to `main` deploys to production.
- Changes that weaken the approval logic (`.github/`), these review rules (`AGENTS.md`), CI checks or production deploy controls.

Facts about the project:

- Build the app with `cd kanji-app && npm ci && npm run build`.
- Test the automation and the architecture model with `node --test architecture/test/*.test.mjs`.
- The app has no test suite, linter or formatter. A missing app test is not a finding by itself.
- New code comments and docstrings are not allowed. Tool directives are.
- Only the owner runs `terraform apply`.
