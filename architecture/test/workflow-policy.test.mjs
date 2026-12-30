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
