# Site hosting with Terraform

## What this creates

The site in two environments, `prod` and `dev`. Each has a private S3 bucket, a CloudFront distribution that serves it over HTTPS, a Route 53 record that points its hostname at the distribution, and a deploy role that only the matching GitHub environment can use. So no AWS keys are stored in GitHub. Terraform does not upload the site files. CI does that.

| | prod | dev | Console screen |
| --- | --- | --- | --- |
| Hostname | `kanjisurasura.com` | `dev.kanjisurasura.com` | Route 53 > Hosted zones |
| Branch and GitHub environment | `main`, `prod` | `dev`, `dev` | None |
| Site bucket | `kanjisurasura-site` | `kanjisurasura-site-dev` | S3 > Buckets |
| CloudFront distribution | For `kanjisurasura.com` | For `dev.kanjisurasura.com` | CloudFront > Distributions |
| Certificate | Already exists. Terraform only looks it up | Terraform creates it and validates it with a DNS record | Certificate Manager, in us-east-1 |
| Deploy role | `kanjisurasura-deploy-prod` | `kanjisurasura-deploy-dev` | IAM > Roles |

Both share the hosted zone (only looked up), the GitHub OIDC provider (which lets AWS trust tokens from GitHub Actions), the CloudFront cache policy and the state bucket.

The dev site exists only after you [set up the dev site](#set-up-the-dev-site).

## Files

| File | What it holds | Console screen it replaces |
| --- | --- | --- |
| `versions.tf` | Terraform and provider versions, the region, and where state is kept | None (the region picker is the closest) |
| `s3.tf` | The site bucket, its public access block and its bucket policy | S3 > bucket > Permissions |
| `cloudfront.tf` | The distribution, Origin Access Control, and the lookups for the certificate and cache policy | CloudFront > Create distribution |
| `dns.tf` | The hosted zone lookup and the alias A record | Route 53 > Hosted zones > Create record |
| `github.tf` | The GitHub OIDC provider, the prod deploy role and its policy | IAM > Identity providers, IAM > Roles |
| `dev.tf` | The dev bucket, distribution, certificate and DNS records | S3, CloudFront, Certificate Manager and Route 53 |
| `github-dev.tf` | The dev deploy role and its policy | IAM > Roles |
| `outputs.tf` | Values printed after apply: each environment's bucket name, distribution ID and deploy role ARN, and the dev URL | The details pages where you copy names and IDs |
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

Before the first apply, restrict both GitHub environments: `prod` in step 1 of [One-time setup: turn on deploys from GitHub](#one-time-setup-turn-on-deploys-from-github), and `dev` in [Create and restrict the `dev` environment](#2-create-and-restrict-the-dev-environment).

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

On a fresh installation, the first plan must say `20 to add, 0 to change, 0 to destroy`, or `19 to add, 0 to change, 0 to destroy` after an import. To add dev to the live site, follow [Set up the dev site](#set-up-the-dev-site) instead. Stop if it shows a change or a destroy. After an import, a change means another project uses the provider with other settings.

Then apply the plan you just read:

```bash
terraform apply /tmp/site.tfplan
```

The CloudFront step can take several minutes. Press a key now and then, because CloudShell closes after 20-30 minutes without input.

## First apply only: upload a test page

This is for a fresh installation only. Never run it for the live site, or once CI deploys the site, because it overwrites the home page.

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

## Set up the dev site

This adds `https://dev.kanjisurasura.com` to the live installation. You run every step yourself, in this order. Stop if a result differs from what is written.

On a fresh installation the first apply already creates the dev resources. Do step 2 before that apply, and steps 4 to 7 after `prod` is set up and its first deploy has finished.

### 1. Check the starting state

Until step 6, nobody may push a `dev` branch or run an unreviewed workflow that uses the `dev` environment.

On the Mac, check that there is no `dev` branch and no `dev` environment:

```bash
git ls-remote --heads origin refs/heads/dev
gh api repos/misaki-inoue/kanjisurasura/environments --jq '.environments[].name'
```

The first command must print nothing. The second must not list `dev`.

On the Mac, check that `prod` allows only `main`:

```bash
gh api repos/misaki-inoue/kanjisurasura/environments/prod/deployment-branch-policies --jq '.branch_policies[].name'
```

On the Mac, check that deploys are on. Expect `true`, and leave it on:

```bash
gh variable get AWS_DEPLOY_ENABLED
```

In CloudShell, follow [Each session: start Terraform in CloudShell](#each-session-start-terraform-in-cloudshell) with the code that holds `dev.tf`. Then connect to the state:

```bash
terraform init
```

In CloudShell, check what is in the state:

```bash
git rev-parse HEAD
terraform workspace show
terraform state list
```

Expect the `default` workspace and the prod resources, including `aws_iam_openid_connect_provider.github`. Stop if the state is empty, resources are missing, or Terraform asks to migrate state. Do not create the state bucket or import the provider again.

### 2. Create and restrict the `dev` environment

Do this before the apply. AWS trusts the environment name, not the branch. Without this rule, any branch in this repository could deploy to dev.

On the Mac:

```bash
gh api -X PUT repos/misaki-inoue/kanjisurasura/environments/dev -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api -X POST repos/misaki-inoue/kanjisurasura/environments/dev/deployment-branch-policies -f name=dev -f type=branch
```

On the Mac, check the rule:

```bash
gh api repos/misaki-inoue/kanjisurasura/environments/dev --jq '.deployment_branch_policy'
gh api repos/misaki-inoue/kanjisurasura/environments/dev/deployment-branch-policies --jq '.branch_policies[] | [.type, .name] | @tsv'
```

Expect `custom_branch_policies` `true`, `protected_branches` `false`, and only one rule: `branch`, `dev`. Do not use "Protected branches", because only `main` is protected.

### 3. Plan and apply

In CloudShell:

```bash
terraform plan -out=/tmp/site.tfplan
```

Read it as described in [Plan and apply](#plan-and-apply). It must say `11 to add, 0 to change, 0 to destroy`: three S3, two CloudFront, two ACM, two Route 53 and two IAM resources. New outputs are expected. Stop for anything else.

In CloudShell, apply that plan:

```bash
terraform apply /tmp/site.tfplan
```

It waits for the certificate and for CloudFront, which can take several minutes. Then check that nothing is left to do:

```bash
terraform plan
```

Expect "No changes". In the console, check that the dev certificate is `Issued` in us-east-1 and the dev distribution is deployed. Keep the certificate's CNAME record, because renewal needs it. The dev bucket is empty, so the dev site gives `403` until the first deploy.

### 4. Set the `dev` values

In CloudShell, print the values:

```bash
terraform output
```

The role ARN is hidden there. In CloudShell, print it on its own, and do not publish it:

```bash
terraform output -raw dev_deploy_role_arn
```

On the Mac, set the secret. Paste the role ARN at the prompt:

```bash
gh secret set AWS_ROLE_ARN --env dev
```

On the Mac, set the variables. Use the `dev_cloudfront_distribution_id` output:

```bash
gh variable set SITE_BUCKET --env dev --body kanjisurasura-site-dev
gh variable set CLOUDFRONT_DISTRIBUTION_ID --env dev --body "<dev_cloudfront_distribution_id>"
gh variable set SITE_URL --env dev --body https://dev.kanjisurasura.com
```

On the Mac, compare `dev` with `prod`:

```bash
gh secret list --env dev
gh variable list --env dev
gh variable list --env prod
```

`dev` must have the `AWS_ROLE_ARN` secret and three variables that match Terraform. Its bucket and distribution must differ from `prod`.

### 5. Record the prod baseline

This lets you show later that the dev deploy left prod alone. First merge the dev setup into `main`, if you haven't, and wait for its deploy to finish. Then don't merge into `main` until you finish step 7.

In CloudShell, from `infra/`:

```bash
set -o pipefail
prod_bucket=$(terraform output -raw site_bucket)
prod_distribution=$(terraform output -raw cloudfront_distribution_id)
production_snapshot() {
  curl -fsS https://kanjisurasura.com/ | sha256sum
  aws s3api list-objects-v2 --bucket "$prod_bucket" --query 'Contents[].[Key,ETag,Size,LastModified]' --output json | sha256sum
  aws cloudfront list-invalidations --distribution-id "$prod_distribution" --query 'InvalidationList.Items[].Id' --output json | sha256sum
}
production_snapshot
```

Note the three hashes, check that no command printed an error, and keep the session open. Then check that the dev bucket is empty:

```bash
aws s3 ls "s3://$(terraform output -raw dev_site_bucket)/"
```

It must print nothing. If it lists files, find out why before you go on.

### 6. Create the `dev` branch, last

`AWS_DEPLOY_ENABLED` is already on for the whole repository, so a push to `dev` tries to deploy at once. Finish every step above first.

On the Mac, check `main`:

```bash
git fetch origin main
git ls-tree --name-only origin/main infra/dev.tf
git ls-remote --heads origin refs/heads/dev
```

The second command must print `infra/dev.tf`. The third must print nothing.

On the Mac, create the branch:

```bash
git push origin refs/remotes/origin/main:refs/heads/dev
```

### 7. Check the deployment

In the `CI` run for the push to `dev`, check that `Site (Vite build + tests)`, `E2E (built preview)`, `Deploy site (dev)` and `E2E (deployed site)` pass. The deployment URL must be `https://dev.kanjisurasura.com`, and no `Deploy site (prod)` job may run.

In CloudShell, from `infra/`:

```bash
curl -I http://dev.kanjisurasura.com
curl -I https://dev.kanjisurasura.com
curl -I https://kanjisurasura-site-dev.s3.ap-northeast-1.amazonaws.com/index.html
aws s3 ls "s3://$(terraform output -raw dev_site_bucket)/index.html"
```

Expect a redirect to `https://`, then `200`, then `403`, then the uploaded `index.html`.

In CloudShell, check prod and Terraform:

```bash
production_snapshot
terraform plan
```

The three hashes must match the baseline, and the plan must say "No changes".

In a browser, open the dev URL. It must stay on the dev hostname and show the practice tiles. Trace the first stroke of `一`, reload, and check that the progress is still there. Note the commit SHA, the CI run link and the result.

If the deploy fails, stop pushing to `dev` and see [If something goes wrong](#if-something-goes-wrong). Don't widen permissions, change `prod` values or turn off `AWS_DEPLOY_ENABLED` to fix dev.

### Day to day with dev

To try a change on dev, merge its feature branch into `dev` and push. On the Mac, with no uncommitted changes:

```bash
git fetch origin
git switch dev
git pull
git merge "origin/<feature branch>"
git push origin dev
```

Never merge `dev` into `main`. A change reaches prod through its own pull request from the feature branch. Progress is saved per hostname, so dev starts empty and does not touch your progress on `kanjisurasura.com`.

## If something goes wrong

| Problem | What to do |
| --- | --- |
| `BucketAlreadyExists` | Another AWS account owns that bucket name. Names are global. Stop and pick a new name with whoever owns the plan. |
| No matching ACM certificate | Check that the certificate is `Issued` in us-east-1. The lookup may skip some key types, such as ECDSA. |
| `403` on the site | No `index.html` is uploaded yet, or the object name is wrong. On dev this is expected until the first deploy. |
| Apply keeps waiting on `aws_acm_certificate_validation.dev` | The dev certificate is still `Pending validation`. In the `kanjisurasura.com` public hosted zone, check that the CNAME matches the one Certificate Manager (us-east-1) shows. If a record with that name already existed, find out what uses it before you change it. |
| "Error acquiring the state lock" after a closed session | Make sure no other run is active. Then run `terraform force-unlock <ID>` with the ID from the error. Then run `terraform plan`. A closed session can leave a resource that exists in AWS but not in the state, most likely the CloudFront distribution. If the plan wants to create something you can already see in the console, do not apply. Import it first, for example `terraform import aws_cloudfront_distribution.site <distribution ID>`, then plan again. |
| `EntityAlreadyExists` for the OIDC provider | The account already has it. Import it as described in [First apply only: check for an existing GitHub provider](#first-apply-only-check-for-an-existing-github-provider), then plan again. |
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` in CI | The token does not match the trust policy. Check that the job uses the `prod` or `dev` environment, and that the environment's secret holds its own role: `deploy_role_arn` for `prod`, `dev_deploy_role_arn` for `dev`. Print the current prefix with `gh api repos/misaki-inoue/kanjisurasura/actions/oidc/customization/sub`. It changes if the repository is renamed or moved. |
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
- `architecture/test/codex-approval.test.mjs` and `architecture/test/workflow-policy.test.mjs`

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
