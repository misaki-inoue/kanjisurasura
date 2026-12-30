import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const workflowDir = new URL('../../.github/workflows/', import.meta.url);
const workflows = readdirSync(workflowDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, text: readFileSync(new URL(name, workflowDir), 'utf8') }));

const usesRefs = workflows.flatMap(({ name, text }) =>
  [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((match) => ({ name, ref: match[1] })));

test('pins every external action to a full commit SHA', () => {
  assert.ok(workflows.length > 0, 'no workflows found');
  assert.ok(usesRefs.length > 0, 'no uses: references found');
  const unpinned = usesRefs.filter(({ ref }) => !ref.startsWith('./') && !/@[0-9a-f]{40}$/.test(ref));
  assert.deepEqual(unpinned, []);
});

test('grants no workflow write access to repository contents', () => {
  assert.ok(workflows.length > 0, 'no workflows found');
  const offenders = workflows
    .filter(({ text }) => /\bcontents["']?\s*:\s*["']?write\b|\bwrite-all\b/.test(text))
    .map(({ name }) => name);
  assert.deepEqual(offenders, []);
});

const workflowText = (file) => workflows.find(({ name }) => name === file).text;
const jobIn = (text, id) => text.match(new RegExp(`^  ${id}:\\n(?:(?: {4}.*)?\\n)+`, 'm'))?.[0] ?? '';
const c4Workflow = workflowText('c4-model.yml');
const jobBlock = (id) => jobIn(c4Workflow, id);
const sameRepositoryPullRequest =
  "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository";

test('gives the C4 generator no write permission', () => {
  assert.match(c4Workflow, /^permissions:\n  contents: read\n\n/m);
  const generator = jobBlock('c4');
  assert.match(generator, /node architecture\/build\.mjs/);
  assert.match(generator, /persist-credentials: false/);
  assert.doesNotMatch(generator, /permissions:|:\s*write\b/);
});

test('comments only after c4 succeeds on a same-repository pull request', () => {
  const commenter = jobBlock('comment');
  assert.match(commenter, /^    needs: c4$/m);
  assert.ok(commenter.includes(`\n    if: ${sameRepositoryPullRequest}\n`));
  assert.match(commenter, /^    permissions:\n      pull-requests: write\n    steps:$/m);
});

test('keeps repository code out of the commenting job', () => {
  const commenter = jobBlock('comment');
  assert.match(commenter, /actions\/github-script@/);
  assert.doesNotMatch(commenter, /actions\/checkout|^\s*(?:-\s+)?run:|architecture\/|\bimport\b|require\((?!'(?:fs|path)'\))/m);
  const script = commenter.slice(commenter.indexOf('script: |'));
  assert.doesNotMatch(script, /\$\{\{|\beval\b|\bFunction\(|child_process/);
});

test('runs exactly the download and comment steps in the commenting job', () => {
  const steps = jobBlock('comment').split(/^    steps:\n/m)[1];
  assert.equal(steps.match(/^ *- /gm).length, 2);
  assert.match(steps, /^      - uses: actions\/download-artifact@[0-9a-f]{40}\n[\s\S]*^      - name: Comment on the pull request\n        uses: actions\/github-script@[0-9a-f]{40}\n/m);
  assert.equal(steps.match(/\buses\b/g).length, 2);
  assert.equal(steps.match(/\bscript\b["']?\s*:/g).length, 1);
});

test('calls only the comment endpoints in the commenting job', () => {
  const script = jobBlock('comment').slice(jobBlock('comment').indexOf('script: |'));
  const calls = [...script.matchAll(/github\.(?!paginate\b)[\w.]+/g)].map(([call]) => call);
  assert.deepEqual(calls, ['github.rest.issues.listComments', 'github.rest.issues.updateComment', 'github.rest.issues.createComment']);
  assert.equal(script.match(/\bgithub\b(?!-actions\[bot\])/g).length, calls.length + 1);
  assert.doesNotMatch(script, /octokit|\b(?:fetch|core|exec|io|glob|globalThis|global|arguments|__original_require__)\b/i);
});

test('hands the report over through the c4-comment-summary artifact', () => {
  assert.match(jobBlock('c4'), /name: c4-comment-summary\n\s+path: architecture\/out\/summary\.md\n/);
  assert.match(jobBlock('comment'), /actions\/download-artifact@[0-9a-f]{40}\n\s+with:\n\s+name: c4-comment-summary\n/);
});

test('grants pull request write access to the approval and C4 comment jobs only', () => {
  const writeAccess = /\bpull-requests["']?\s*:\s*["']?write\b|\bwrite-all\b/g;
  const grants = workflows
    .map(({ name, text }) => ({ name, count: [...text.matchAll(writeAccess)].length }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(grants, [{ name: 'c4-model.yml', count: 1 }, { name: 'codex-approval.yml', count: 1 }]);
  assert.equal([...jobBlock('comment').matchAll(writeAccess)].length, 1);
  assert.equal([...approvalJob().matchAll(writeAccess)].length, 1);
});

test('uses no pull_request_target trigger', () => {
  const offenders = workflows.filter(({ text }) => text.includes('pull_request_target')).map(({ name }) => name);
  assert.deepEqual(offenders, []);
});

const approvalWorkflow = () => workflowText('codex-approval.yml');
const approvalJob = () => jobIn(approvalWorkflow(), 'approve');
const approvalScript = () => approvalJob().slice(approvalJob().indexOf('script: |'));

test('runs approval only for created or edited issue comments', () => {
  assert.match(approvalWorkflow(), /^on:\n  issue_comment:\n    types: \[created, edited\]\n\n/m);
  assert.deepEqual(approvalWorkflow().match(/^  [\w-]+:$/gm), ['  issue_comment:', '  approve:']);
});

test('starts approval only for a Codex summary on a pull request', () => {
  const guard = approvalJob().match(/^    if: >-\n((?: {6}.*\n)+)/m)?.[1].trim().split(/\s*\n\s*&& /);
  assert.deepEqual(guard, [
    'github.event.issue.pull_request',
    "github.event.repository.default_branch == 'main'",
    'github.event.comment.user.id == 199175422',
    'github.event.sender.id == 199175422',
    "contains(github.event.comment.body, '<!-- codex-pull-request-review-summary -->')"
  ]);
});

test('limits approval permissions and serializes runs per pull request', () => {
  assert.match(approvalWorkflow(), /^permissions: \{\}\n/m);
  assert.doesNotMatch(approvalWorkflow(), /^concurrency:/m);
  assert.match(approvalJob(), /^    concurrency:\n      group: codex-approval-\$\{\{ github\.event\.issue\.number \}\}\n      cancel-in-progress: false\n/m);
  assert.match(approvalJob(), /^    permissions:\n      contents: read\n      issues: read\n      pull-requests: write\n    steps:$/m);
});

test('checks out only the approval module from the current main', () => {
  const job = approvalJob();
  assert.equal(job.match(/actions\/checkout@/g).length, 1);
  assert.match(job, /actions\/checkout@[0-9a-f]{40}\n        with:\n          ref: main\n          persist-credentials: false\n          sparse-checkout: \.github\/scripts\/codex-approval\.cjs\n          sparse-checkout-cone-mode: false\n/);
  assert.doesNotMatch(job, /pull_request\.head|head\.sha|head_ref|refs\/pull/);
});

test('runs nothing but the trusted module in the approval job', () => {
  const job = approvalJob();
  assert.deepEqual(job.match(/(?<=uses: )[^@\s]+/g), ['actions/checkout', 'actions/github-script']);
  assert.doesNotMatch(job, /^\s*(?:-\s+)?run:|\bnpm\b|architecture\/|download-artifact/m);
  assert.deepEqual(approvalScript().match(/require\([^)]*\)/g), ["require('./.github/scripts/codex-approval.cjs')"]);
  assert.doesNotMatch(approvalScript(), /\$\{\{|context\.payload|\beval\b|\bFunction\(|child_process|\bimport\b/);
});
