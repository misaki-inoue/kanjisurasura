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

const c4Workflow = workflows.find(({ name }) => name === 'c4-model.yml').text;
const jobBlock = (id) => c4Workflow.match(new RegExp(`^  ${id}:\\n(?:(?: {4}.*)?\\n)+`, 'm'))?.[0] ?? '';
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
  assert.match(commenter, /^    permissions:\n      issues: write\n    steps:$/m);
});

test('keeps repository code out of the commenting job', () => {
  const commenter = jobBlock('comment');
  assert.match(commenter, /actions\/github-script@/);
  assert.doesNotMatch(commenter, /actions\/checkout|^\s*(?:-\s+)?run:|architecture\/|\bimport\b|require\((?!'(?:fs|path)'\))/m);
  const script = commenter.slice(commenter.indexOf('script: |'));
  assert.doesNotMatch(script, /\$\{\{|\beval\b|\bFunction\(|child_process/);
});

test('hands the report over through the c4-comment-summary artifact', () => {
  assert.match(jobBlock('c4'), /name: c4-comment-summary\n\s+path: architecture\/out\/summary\.md\n/);
  assert.match(jobBlock('comment'), /actions\/download-artifact@[0-9a-f]{40}\n\s+with:\n\s+name: c4-comment-summary\n/);
});
