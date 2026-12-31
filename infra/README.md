# Site hosting with Terraform

## What this creates

A private S3 bucket (the site bucket), a CloudFront distribution that serves it over HTTPS, and a Route 53 record that points `kanjisurasura.com` at the distribution. The certificate and hosted zone already exist: Terraform only looks them up (`data`) and never changes them. Terraform does not upload the site files. CI does that.

It also creates the GitHub OIDC provider, which lets AWS trust tokens from GitHub Actions, and a deploy role that only this repository's `prod` environment can use. So no AWS keys are stored in GitHub.

## Files

| File | What it holds | Console screen it replaces |
| --- | --- | --- |
| `versions.tf` | Terraform and provider versions, the region, and where state is kept | None (the region picker is the closest) |
| `s3.tf` | The site bucket, its public access block and its bucket policy | S3 > bucket > Permissions |
| `cloudfront.tf` | The distribution, Origin Access Control, and the lookups for the certificate and cache policy | CloudFront > Create distribution |
| `dns.tf` | The hosted zone lookup and the alias A record | Route 53 > Hosted zones > Create record |
| `github.tf` | The GitHub OIDC provider, the deploy role and its policy | IAM > Identity providers, IAM > Roles |
| `outputs.tf` | Values printed after apply: the site bucket name, distribution ID and deploy role ARN | The details pages where you copy names and IDs |
| `tests/` | Tests that check the wiring with a fake AWS | None |
| `.terraform.lock.hcl` | The exact provider version. Commit it | None |

## Words to know

- **Provider:** the plugin that lets Terraform talk to a service, here AWS.
- **Resource:** a thing Terraform creates and manages.
- **Data source:** a thing Terraform only reads.
- **State:** Terraform's record of the resources it created.
- **Backend:** where the state is kept, here an S3 bucket.
- **Plan:** a preview of what would change.
- **Apply:** making those changes in AWS.
- **OIDC provider:** AWS's record that it trusts tokens from an outside service, here GitHub Actions.
- **Role:** a set of permissions that someone can borrow for a short time.

## One-time setup: the state bucket

Make this bucket by hand. Terraform needs somewhere to keep state before it can create anything. Turn on versioning, so you can undo a damaged state file. State contains your account ID, so never commit it.

Open CloudShell in ap-northeast-1 and run:

```bash
aws s3api create-bucket --bucket kanjisurasura-tfstate --region ap-northeast-1 --create-bucket-configuration LocationConstraint=ap-northeast-1
aws s3api put-bucket-versioning --bucket kanjisurasura-tfstate --versioning-configuration Status=Enabled
```

New buckets block public access by default.

## Each session: start Terraform in CloudShell

Open CloudShell in ap-northeast-1. CloudShell wipes `/tmp` when the session ends, so repeat these steps each session. Your state is safe in the state bucket.

First check the free space:

```bash
df -h /tmp
```

You need at least 2 GB under `Avail`. The AWS provider alone is over 800 MB, and your home directory holds only 1 GB. If there is less, stop here.

Then install Terraform:

```bash
mkdir -p /tmp/bin && cd /tmp/bin
curl -fsSO https://releases.hashicorp.com/terraform/1.17.3/terraform_1.17.3_linux_amd64.zip
curl -fsSO https://releases.hashicorp.com/terraform/1.17.3/terraform_1.17.3_SHA256SUMS
sha256sum --ignore-missing -c terraform_1.17.3_SHA256SUMS && unzip -o terraform_1.17.3_linux_amd64.zip terraform
export PATH=/tmp/bin:$PATH
export TF_DATA_DIR=/tmp/terraform-data
```

The `sha256sum` line must print `OK`. If it does not, nothing is installed. Stop and download again. `TF_DATA_DIR` keeps the large provider download out of your home directory.

Get the code. The first time only, clone it:

```bash
git clone https://github.com/misaki-inoue/kanjisurasura.git ~/kanjisurasura
```

Every time, update it:

```bash
cd ~/kanjisurasura
git switch main
git pull
```

CloudShell keeps your clone between sessions, so it may still be on an old, merged branch, and you would plan old code.

One exception: if the code you want to apply is not merged yet, run `git switch` with the branch name shown on the pull request. Then run `git pull`.

Then go to this folder:

```bash
cd ~/kanjisurasura/infra
```

## Init, plan, apply

Before the first apply, restrict the `prod` environment. It is step 1 of [One-time setup: turn on deploys from GitHub](#one-time-setup-turn-on-deploys-from-github).

```bash
terraform init
```

`init` downloads the provider and connects to the state bucket.

### First apply only: check for an existing GitHub provider

An AWS account can hold only one provider for GitHub.

```bash
aws iam list-open-id-connect-providers
```

If no ARN ends in `oidc-provider/token.actions.githubusercontent.com`, go on. If one does, import it:

```bash
terraform import aws_iam_openid_connect_provider.github <that ARN>
```

### Plan and apply

```bash
terraform plan -out=/tmp/site.tfplan
```

`plan` changes nothing. Read the plan before you go on. The signs mean:

- `+` create
- `~` change in place
- `-` destroy
- `-/+` destroy, then create again

The first plan must say `9 to add, 0 to change, 0 to destroy`, or `8 to add, 0 to change, 0 to destroy` after an import. Stop if it shows a change or a destroy. After an import, a change means another project uses the provider with other settings.

Then apply the plan you just read:

```bash
terraform apply /tmp/site.tfplan
```

The CloudFront step can take several minutes. Press a key now and then, because CloudShell closes after 20-30 minutes without input.

## First apply only: upload a test page

Skip this once CI deploys the site, because it overwrites the live home page.

```bash
echo '<!doctype html><title>kanjisurasura</title><h1>It works</h1>' > /tmp/index.html
aws s3 cp /tmp/index.html "s3://$(terraform output -raw site_bucket)/index.html" --cache-control no-cache
curl -I https://kanjisurasura.com
```

Expect `200`. Without `--cache-control no-cache`, CloudFront may keep the page for 24 hours. The first CI deploy replaces this page.

## One-time setup: turn on deploys from GitHub

Do these in order:

1. Restrict the `prod` environment.
2. Run the first apply.
3. Set the `prod` values.
4. Turn deploys on.

### 1. Create and restrict the `prod` environment

Do this before the apply. AWS trusts the environment name, not the branch. Without this rule, any branch in this repository could deploy.

On the Mac:

```bash
gh api -X PUT repos/misaki-inoue/kanjisurasura/environments/prod -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api -X POST repos/misaki-inoue/kanjisurasura/environments/prod/deployment-branch-policies -f name=main -f type=branch
gh api repos/misaki-inoue/kanjisurasura/environments/prod/deployment-branch-policies --jq '.branch_policies[].name'
```

The last command must print only `main`. Web alternative: Settings > Environments > New environment > `prod` > Deployment branches and tags > Selected branches and tags > add `main`.

### 2. Run the first apply

Follow [Init, plan, apply](#init-plan-apply).

### 3. Set the `prod` values

Print them in CloudShell with `terraform output`. Then on the Mac:

```bash
gh secret set AWS_ROLE_ARN --env prod
gh variable set SITE_BUCKET --env prod --body kanjisurasura-site
gh variable set CLOUDFRONT_DISTRIBUTION_ID --env prod --body <cloudfront_distribution_id>
gh variable set SITE_URL --env prod --body https://kanjisurasura.com
```

The first command prompts for the `deploy_role_arn` value. `SITE_URL` has no trailing slash. `AWS_REGION` is not needed.

### 4. Turn deploys on, last

```bash
gh variable set AWS_DEPLOY_ENABLED --body true
```

`AWS_DEPLOY_ENABLED` is a repository variable, so there is no `--env`. A job's `if` cannot read environment variables. Delete the variable to switch deploys off.

## Check it

- `curl -I http://kanjisurasura.com` redirects to `https://`.
- `curl -I https://kanjisurasura-site.s3.ap-northeast-1.amazonaws.com/index.html` gives `403`, so the site bucket is private.
- `terraform plan` says "No changes".
- After a push to `main`, `Deploy site (prod)` in the `CI` workflow is green, including its smoke test.
- `E2E (deployed site)` in the same run is green too.
- The CloudFront console shows the distribution on pay-as-you-go, not a flat-rate plan.

## If something goes wrong

| Problem | What to do |
| --- | --- |
| `BucketAlreadyExists` | Another AWS account owns that bucket name. Names are global. Stop and pick a new name with whoever owns the plan. |
| No matching ACM certificate | Check that the certificate is `Issued` in us-east-1. The lookup may skip some key types, such as ECDSA. |
| `403` on the site | No `index.html` is uploaded yet, or the object name is wrong. |
| "Error acquiring the state lock" after a closed session | Make sure no other run is active. Then run `terraform force-unlock <ID>` with the ID from the error. Then run `terraform plan`. A closed session can leave a resource that exists in AWS but not in the state, most likely the CloudFront distribution. If the plan wants to create something you can already see in the console, do not apply. Import it first, for example `terraform import aws_cloudfront_distribution.site <distribution ID>`, then plan again. |
| `EntityAlreadyExists` for the OIDC provider | The account already has it. Import it as described in [First apply only: check for an existing GitHub provider](#first-apply-only-check-for-an-existing-github-provider), then plan again. |
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` in CI | The token does not match the trust policy. Check that the job uses the `prod` environment and that the secret holds the `deploy_role_arn` output. Print the current prefix with `gh api repos/misaki-inoue/kanjisurasura/actions/oidc/customization/sub`. It changes if the repository is renamed or moved. |
| `Deploy site (prod)` is skipped | `AWS_DEPLOY_ENABLED` is missing, or it is set on the environment instead of the repository. |

Never edit these resources in the console. The next apply would undo your edit.

## Check without AWS

These need no AWS account and create nothing:

```bash
terraform init -backend=false
terraform fmt -check -recursive
terraform validate
terraform test
```

## Codex review and PR approval

### How it works

Codex reviews a pull request and posts a summary comment. The `Codex PR approval` workflow runs from `main` when that comment is created or edited. If Codex finished with no findings for the current commit, `github-actions[bot]` approves that commit. You still merge by hand.

It never approves drafts, forks, pull requests that do not target `main`, or changes to these protected paths:

- `.github/`
- any `AGENTS.md`, `AGENTS.override.md` or `CLAUDE.md`
- any `.codex` or `.agents` directory
- `.claude/hooks/`, `.claude/settings.json` and `.claude/skills/ship-feature/scripts/leak-scan.sh`
- `architecture/test/codex-approval.test.mjs`, `architecture/test/leak-scan.test.mjs` and `architecture/test/workflow-policy.test.mjs`

Other changes in `.claude/`, such as skills, can be approved.

The review must be a full one. To ask for it, comment exactly `@codex review`, on GitHub or from Linear. Linear adds a hidden marker to the comment, which the bot accepts. Any other wording that asks for a review, such as `@codex review for typos`, blocks the bot. Deleting or editing that comment does not unblock it. Open a new pull request, or use your bypass.

The bot never approves a pull request from which any comment was deleted. GitHub isn't confirmed to record the deletion of inline comments, so test that below. The bot also never approves a pull request where a comment that ever mentioned `@codex` was edited. Unrelated edits are fine.

A pull request whose base branch was changed is never approved. Open a new pull request, or use your bypass.

### Before merging this feature

1. In [Codex](https://chatgpt.com/codex), connect this repository under the code review settings.
2. Turn on automatic reviews for it. Codex then reviews a pull request when it is opened for review or a draft is marked ready. For one that was already open, comment exactly `@codex review`.
3. Wait for a finished, clean review on a pull request, then print the comment:

```bash
gh api repos/{owner}/{repo}/issues/<pr number>/comments --jq '.[] | select(.user.login == "chatgpt-codex-connector[bot]") | {login: .user.login, id: .user.id, type: .user.type, app: .performed_via_github_app.slug, body}'
```

It must show:

- `login` `chatgpt-codex-connector[bot]`, `id` `199175422`, `type` `Bot` and `app` `chatgpt-codex-connector`.
- A `body` whose first line is `<!-- codex-pull-request-review-summary -->`.
- A second line `<!-- codex-review-state:v1 {...} -->`, with `codex-review-state` nowhere else in the body.

The JSON in the second line must hold exactly these fields, with the full commit SHA:

```json
{
  "code_review": { "commit_sha": "<sha>", "has_any_findings": false, "has_unresolved_findings": false, "status": "completed" },
  "security_review": { "commit_sha": null, "has_any_findings": null, "has_unresolved_findings": null, "status": null }
}
```

If anything differs, do not merge. The workflow would skip every review. Update `.github/scripts/codex-approval.cjs` and its tests first.

This pull request changes protected paths, so merge it with your ruleset bypass after reading the diff. Then check that `Deploy site (prod)` in the `CI` workflow is green.

### After merging: settings

- [ ] Settings > Actions > General > Workflow permissions: keep **Read repository contents and packages permissions**.
- [ ] Settings > Actions > General > Approval for running fork pull request workflows from contributors: **Require approval for all external contributors**.
- [ ] Settings > Rules > Rulesets > the `main` ruleset > Require a pull request before merging: **Required approvals** is 1.
- [ ] Same rule: turn on **Dismiss stale pull request approvals when new commits are pushed**. This must be on before the next step.
- [ ] Settings > Actions > General > Workflow permissions: turn on **Allow GitHub Actions to create and approve pull requests**. Only do this after the merge.
- [ ] Settings > Rules > Rulesets > the `main` ruleset > Require a pull request before merging > Allowed merge methods: **Squash** only.
- [ ] Same ruleset > Require status checks to pass: add `detect`, `Site (Vite build + tests)` and `c4`. Do not add `comment`, the API jobs or the shellcheck job. They do not run on every pull request.
- [ ] Same ruleset > Bypass list: keep your bypass.
- [ ] Settings > General > Pull Requests: **Allow auto-merge** is off.

The **Allow GitHub Actions** setting covers the whole repository. Any workflow with `pull-requests: write` can then approve, so give write access only to people you trust and read every workflow change.

### After merging: live tests

It is not confirmed that an approval from `github-actions[bot]` counts toward the ruleset. On the first clean pull request, check that the merge box shows the approval requirement as met without using your bypass. If the bot's review appears but does not count, stop, keep using your bypass, and plan a small GitHub App to submit the approval instead.

- [ ] **Clean change.** Open a small pull request outside the protected paths, such as a docs fix. Expect one approval from `github-actions[bot]` for the latest commit.
- [ ] **New push.** Push a second commit. The approval must be dismissed. Comment `@codex review` and expect a new approval for the new commit. The C4 comment must be updated in place, with working viewer links.
- [ ] **Normal merge.** Wait for the required checks, then squash merge without the bypass.
- [ ] **Planted bug.** In a separate pull request, break progress saving, for example by making `save()` in `kanji-app/src/main.js` drop the current progress. Keep the build passing. Codex must report it and no approval must appear. **Close it. Never merge it**, because `main` deploys to production.
- [ ] **Protected path.** Change `AGENTS.md` in another pull request. Even with a clean review, no approval must appear. Close it.
- [ ] **Re-run.** Re-run a `Codex PR approval` run that approved. No second approval must appear.
- [ ] **Deleted request.** On a test pull request, comment `@codex review for typos`, then delete the comment. After the next clean review, the bot must refuse with `deleted-comment`. Repeat on another test pull request with an inline comment on the diff. If it approves either one, disable the workflow.
- [ ] **Edited request.** On another test pull request, post the same comment, then edit it to unrelated text. Expect `edited-request` after the next clean review. If it approves, disable the workflow.
- [ ] **Withdrawal.** It is not confirmed that the bot may dismiss its own approval under this ruleset. You can't easily force this, so check the first `withdrawn` run: the approval must show as dismissed. If the run fails with a permission error, dismiss the approval by hand and disable the workflow.

Note the pull request numbers, commit SHAs and results. A skipped run alone does not show that Codex found the planted bug, so read its review.

### Day to day

- After you push to a reviewed pull request, comment exactly `@codex review`.
- The bot never approves protected-path pull requests. Read the diff, then merge with your bypass. Keep the bypass for these and for emergencies.
- An approval already given is not withdrawn if a later Codex review of the same commit finds something. Read the latest review before you merge, and dismiss the approval if needed. The bot will not approve that commit again.

### If it stops working

Open the `Codex PR approval` run under Actions. Its log gives the outcome, a reason such as `invalid-state`, `stale-head`, `protected-path`, `focused-review`, `deleted-comment`, `edited-request`, `base-changed` or `conflicting-review`, and the commit SHA. The outcome `withdrawn` means the bot approved and then dismissed its own approval. `invalid-state` is normal while Codex is still reviewing or when it found something. A run can also show as skipped, when the comment is not a Codex summary on a pull request.

- `protected-path`: the pull request changes a protected path, listed under How it works. Merge with your bypass after reading the diff.
- `focused-review`: a comment, review or inline comment mentions `@codex` and `review` but is not exactly `@codex review`. Deleting or editing it does not unblock the pull request. Open a new pull request, or use your bypass.
- `deleted-comment`: a comment was deleted from the pull request. Open a new pull request, or use your bypass.
- `edited-request`: a comment, review or inline comment that mentions or mentioned `@codex` was edited, or its edit history can't be fully read. Open a new pull request, or use your bypass.
- `base-changed`: the base branch was changed. Open a new pull request, or use your bypass.
- `conflicting-review`: another Codex result for the same commit is not clean, or a Codex summary can't be read. For a finding, read it, push a fix, then comment `@codex review`. A new push does not clear an unreadable summary, so open a new pull request or use your bypass.
- `withdrawn`: the pull request changed or couldn't be checked during approval, so the approval was dismissed. The bot won't approve that commit again, so push a new commit and comment `@codex review`, or use your bypass.

If a run fails, times out or is cancelled, check the pull request for an approval from `github-actions[bot]`. Dismiss it unless you have checked it, because the bot may have been unable to confirm it.

If Codex changes its comment format or the workflow misbehaves, disable it under Actions > Codex PR approval > **...** > Disable workflow. Merge with your bypass after reading the diff. Do not loosen the parser or remove required checks to get unstuck. Disabling the workflow does not revoke approvals already given, so check open pull requests before you merge them.
