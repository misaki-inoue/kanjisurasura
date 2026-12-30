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
