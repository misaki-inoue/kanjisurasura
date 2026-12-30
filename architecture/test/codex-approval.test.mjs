import { test } from 'node:test';
import assert from 'node:assert/strict';
import approval from '../../.github/scripts/codex-approval.cjs';

const { run, parseReviewState, isCodexComment, isEligiblePull, hasProtectedChanges, hasApproval } = approval;

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const REPOSITORY = { id: 42 };
const REPO = { owner: 'owner', repo: 'demo' };
const ISSUE_URL = 'https://api.github.test/repos/owner/demo/issues/7';
const CODEX = { login: 'chatgpt-codex-connector[bot]', id: 199175422, type: 'Bot' };
const APPROVER = { login: 'github-actions[bot]', id: 1, type: 'Bot' };
const HUMAN = { login: 'someone', id: 5, type: 'User' };
const SUMMARY_MARKER = '<!-- codex-pull-request-review-summary -->';
const INACTIVE = { commit_sha: null, has_any_findings: null, has_unresolved_findings: null, status: null };
const CLEAN = { commit_sha: SHA, has_any_findings: false, has_unresolved_findings: false, status: 'completed' };

const stateJson = (codeReview = {}, securityReview = INACTIVE) =>
  JSON.stringify({ code_review: { ...CLEAN, ...codeReview }, security_review: securityReview });
const summary = (json = stateJson(), rest = '## Codex Review\n') =>
  `${SUMMARY_MARKER}\n<!-- codex-review-state:v1 ${json} -->\n${rest}`;

const codexComment = (overrides = {}) => ({
  id: 99,
  user: { ...CODEX },
  performed_via_github_app: { slug: 'chatgpt-codex-connector' },
  issue_url: ISSUE_URL,
  body: summary(),
  ...overrides
});

const openPull = (overrides = {}) => ({
  state: 'open',
  merged: false,
  draft: false,
  base: { ref: 'main', repo: { id: 42 } },
  head: { sha: SHA, repo: { id: 42 } },
  changed_files: 1,
  ...overrides
});

const approvalReview = (overrides = {}) => ({ state: 'APPROVED', commit_id: SHA, user: { ...APPROVER }, ...overrides });

const contextFor = ({ comment = codexComment(), payload = {}, eventName = 'issue_comment' } = {}) => ({
  eventName,
  repo: REPO,
  payload: {
    action: 'edited',
    issue: { number: 7, pull_request: {} },
    comment,
    sender: { ...CODEX },
    repository: REPOSITORY,
    ...payload
  }
});

const at = (sequence, index) => sequence[Math.min(index, sequence.length - 1)];

function fakeGithub({
  comments = [codexComment()],
  pulls = [openPull()],
  files = [{ filename: 'kanji-app/src/main.js', status: 'modified' }],
  reviews = [],
  created = approvalReview(),
  failing
} = {}) {
  const calls = [];
  const endpoint = (name, respond) => async (params) => {
    const index = calls.filter((call) => call.name === name).length;
    calls.push({ name, params });
    if (name === failing) throw new Error(`${name} failed`);
    return { data: respond(params, index) };
  };
  const paged =
    (items) =>
    ({ per_page = 30, page = 1 }) =>
      items.slice((page - 1) * per_page, page * per_page);
  const rest = {
    issues: { getComment: endpoint('getComment', (_, index) => at(comments, index)) },
    pulls: {
      get: endpoint('get', (_, index) => at(pulls, index)),
      listFiles: endpoint('listFiles', paged(files)),
      listReviews: endpoint('listReviews', paged(reviews)),
      createReview: endpoint('createReview', () => created)
    }
  };
  const paginate = async (method, params) => {
    const all = [];
    for (let page = 1; ; page++) {
      const { data } = await method({ ...params, page });
      all.push(...data);
      if (data.length < params.per_page) return all;
    }
  };
  const callsTo = (name) => calls.filter((call) => call.name === name).map((call) => call.params);
  return { rest, paginate, calls, callsTo };
}

async function assertSkipped(reason, { github: options, context: eventOptions, sha = SHA } = {}) {
  const github = fakeGithub(options);
  const result = await run({ github, context: contextFor(eventOptions) });
  assert.deepEqual(result, { outcome: 'skipped', reason, sha });
  assert.equal(github.callsTo('createReview').length, 0);
  return github;
}

const manyFiles = (count) => Array.from({ length: count }, (_, i) => ({ filename: `docs/${i}.md`, status: 'added' }));

test('approves a clean review of the current head with exact arguments', async () => {
  for (const action of ['created', 'edited']) {
    const github = fakeGithub();
    const result = await run({ github, context: contextFor({ payload: { action } }) });
    assert.deepEqual(result, { outcome: 'approved', reason: 'clean-review', sha: SHA });
    assert.deepEqual(github.callsTo('createReview'), [
      { ...REPO, pull_number: 7, event: 'APPROVE', commit_id: SHA, body: `Approved after a clean Codex review of commit ${SHA}.` }
    ]);
    assert.deepEqual(github.callsTo('getComment')[0], { ...REPO, comment_id: 99 });
    assert.deepEqual(
      github.calls.map((call) => call.name),
      ['getComment', 'get', 'listFiles', 'listReviews', 'getComment', 'get', 'createReview']
    );
  }
});

test('skips the in-progress summary and approves once it is completed', async () => {
  const pending = codexComment({ body: summary(stateJson({ status: 'in_progress', has_any_findings: null })) });
  await assertSkipped('invalid-state', { context: { comment: pending, payload: { action: 'created' } }, sha: null });
  const github = fakeGithub();
  const result = await run({ github, context: contextFor() });
  assert.equal(result.outcome, 'approved');
});

test('accepts CRLF line endings', () => {
  assert.equal(parseReviewState(summary().replaceAll('\n', '\r\n')), SHA);
});

test('treats shell, quote and expression syntax after the state as data', async () => {
  const body = summary(stateJson(), '"\'` $(rm -rf /) ${{ github.token }} ; && | process.exit(1)\n');
  const github = fakeGithub({ comments: [codexComment({ body })] });
  const result = await run({ github, context: contextFor({ comment: codexComment({ body }) }) });
  assert.equal(result.outcome, 'approved');
  assert.equal(github.callsTo('createReview')[0].body, `Approved after a clean Codex review of commit ${SHA}.`);
});

const untrustedComments = {
  'human posting an identical body': { user: HUMAN, performed_via_github_app: null },
  'wrong bot id': { user: { ...CODEX, id: 1 } },
  'wrong login': { user: { ...CODEX, login: 'codex[bot]' } },
  'wrong type': { user: { ...CODEX, type: 'User' } },
  'wrong app': { performed_via_github_app: { slug: 'other-app' } },
  'missing app': { performed_via_github_app: null },
  'missing user': { user: null }
};

test('rejects untrusted comment identities in the event and in the fetched copy', async (t) => {
  for (const [name, overrides] of Object.entries(untrustedComments)) {
    await t.test(name, async () => {
      assert.equal(isCodexComment(codexComment(overrides)), false);
      const fromEvent = await assertSkipped('wrong-author', { context: { comment: codexComment(overrides) }, sha: null });
      assert.equal(fromEvent.calls.length, 0);
      await assertSkipped('wrong-author', { github: { comments: [codexComment(overrides)] } });
    });
  }
});

test('rejects edits by another sender', async () => {
  for (const sender of [HUMAN, { ...CODEX, id: 1 }, undefined]) {
    await assertSkipped('wrong-sender', { context: { payload: { sender } }, sha: null });
  }
});

test('rejects events that are not a created or edited pull request comment', async (t) => {
  const events = {
    'other event': { eventName: 'pull_request_target' },
    'deleted action': { payload: { action: 'deleted' } },
    'ordinary issue comment': { payload: { issue: { number: 7 } } },
    'missing pull number': { payload: { issue: { pull_request: {} } } },
    'missing comment id': { comment: codexComment({ id: undefined }) }
  };
  for (const [name, context] of Object.entries(events)) {
    await t.test(name, async () => {
      const github = await assertSkipped('wrong-event', { context, sha: null });
      assert.equal(github.calls.length, 0);
    });
  }
});

const invalidBodies = {
  'clean prose without state': "Codex Review: Didn't find any major issues.",
  'summary marker without state': `${SUMMARY_MARKER}\nAll good`,
  'state without summary marker': `<!-- codex-review-state:v1 ${stateJson()} -->\n`,
  'quoted summary': `> ${summary()}`,
  'leading text': `hello\n${summary()}`,
  'state marker not on the second line': `${SUMMARY_MARKER}\n\n<!-- codex-review-state:v1 ${stateJson()} -->\n`,
  'unterminated state line': `${SUMMARY_MARKER}\n<!-- codex-review-state:v1 ${stateJson()} -->`,
  'duplicate state marker': summary(stateJson(), `<!-- codex-review-state:v1 ${stateJson()} -->\n`),
  'second marker of another version': summary(stateJson(), '<!-- codex-review-state:v2 {} -->\n'),
  'wrong version': summary().replace(':v1', ':v2'),
  'invalid JSON': summary('{"code_review":}'),
  'empty object': summary('{}'),
  'null review': summary(JSON.stringify({ code_review: null, security_review: INACTIVE })),
  'missing security review': summary(JSON.stringify({ code_review: CLEAN })),
  'missing field': summary(stateJson({ has_unresolved_findings: undefined })),
  'extra field': summary(stateJson({ verdict: 'clean' })),
  'extra top-level field': summary(stateJson().replace(/}$/, ',"other":1}')),
  'null sha': summary(stateJson({ commit_sha: null })),
  'short sha': summary(stateJson({ commit_sha: 'a'.repeat(39) })),
  'uppercase sha': summary(stateJson({ commit_sha: 'A'.repeat(40) })),
  'sha inside an array': summary(stateJson({ commit_sha: [SHA] })),
  'null findings': summary(stateJson({ has_any_findings: null })),
  'string boolean': summary(stateJson({ has_any_findings: 'false' })),
  'findings': summary(stateJson({ has_any_findings: true, has_unresolved_findings: true })),
  'resolved findings': summary(stateJson({ has_any_findings: true })),
  'unresolved findings only': summary(stateJson({ has_unresolved_findings: true })),
  'pending review': summary(stateJson({ status: 'pending' })),
  'failed review': summary(stateJson({ status: 'failed' })),
  'active security review': summary(stateJson({}, CLEAN)),
  'contradictory security review': summary(stateJson({}, { ...INACTIVE, has_any_findings: false }))
};

test('rejects every body that is not the confirmed clean state', async (t) => {
  for (const [name, body] of Object.entries(invalidBodies)) {
    await t.test(name, async () => {
      assert.equal(parseReviewState(body), null);
      const fromEvent = await assertSkipped('invalid-state', { context: { comment: codexComment({ body }) }, sha: null });
      assert.equal(fromEvent.calls.length, 0);
      await assertSkipped('invalid-state', { github: { comments: [codexComment({ body })] } });
    });
  }
  assert.equal(parseReviewState(undefined), null);
});

const ineligiblePulls = {
  closed: { state: 'closed' },
  merged: { merged: true },
  draft: { draft: true },
  'other base branch': { base: { ref: 'release', repo: { id: 42 } } },
  'other base repository': { base: { ref: 'main', repo: { id: 43 } } },
  fork: { head: { sha: SHA, repo: { id: 43 } } },
  'deleted head repository': { head: { sha: SHA, repo: null } }
};

test('rejects ineligible pull requests', async (t) => {
  for (const [name, overrides] of Object.entries(ineligiblePulls)) {
    await t.test(name, async () => {
      assert.equal(isEligiblePull(openPull(overrides), REPOSITORY), false);
      await assertSkipped('ineligible-pr', { github: { pulls: [openPull(overrides)] } });
    });
  }
  assert.equal(isEligiblePull(openPull({ base: { ref: 'main' }, head: { sha: SHA } }), {}), false);
});

test('rejects a review of an earlier head', async () => {
  await assertSkipped('stale-head', { github: { pulls: [openPull({ head: { sha: OTHER_SHA, repo: { id: 42 } } })] } });
});

test('rejects a head change seen only by the second fetch', async () => {
  const moved = openPull({ head: { sha: OTHER_SHA, repo: { id: 42 } } });
  const github = await assertSkipped('stale-head', { github: { pulls: [openPull(), moved] } });
  assert.equal(github.callsTo('get').length, 2);
});

test('rejects changes seen only by the second fetch', async (t) => {
  const changes = {
    'turned into a draft': ['ineligible-pr', { pulls: [openPull(), openPull({ draft: true })] }],
    'findings added': [
      'invalid-state',
      { comments: [codexComment(), codexComment({ body: summary(stateJson({ has_any_findings: true })) })] }
    ],
    'reviewed commit replaced': [
      'changed-comment',
      { comments: [codexComment(), codexComment({ body: summary(stateJson({ commit_sha: OTHER_SHA })) })] }
    ],
    'author changed': ['wrong-author', { comments: [codexComment(), codexComment({ user: HUMAN })] }]
  };
  for (const [name, [reason, options]] of Object.entries(changes)) {
    await t.test(name, async () => {
      const github = await assertSkipped(reason, { github: options });
      assert.equal(github.callsTo('getComment').length, 2);
    });
  }
});

test('rejects a comment that belongs to another pull request', async () => {
  for (const issue_url of [`${ISSUE_URL}7`, ISSUE_URL.replace('demo', 'other'), undefined]) {
    await assertSkipped('wrong-comment-target', { github: { comments: [codexComment({ issue_url })] } });
  }
});

const protectedFiles = [
  { filename: '.github/workflows/ci.yml', status: 'modified' },
  { filename: '.GitHub/scripts/new.cjs', status: 'added' },
  { filename: '.github/CODEOWNERS', status: 'removed' },
  { filename: 'AGENTS.md', status: 'added' },
  { filename: 'kanji-app/agents.MD', status: 'removed' },
  { filename: 'infra/nested/AGENTS.override.md', status: 'modified' },
  { filename: 'docs/old-rules.md', previous_filename: 'AGENTS.md', status: 'renamed' },
  { filename: 'docs/AGENTS.override.md', previous_filename: 'docs/rules.md', status: 'renamed' },
  { filename: 'scripts/x.cjs', previous_filename: '.github/scripts/x.cjs', status: 'renamed' },
  { filename: '.github/x.cjs', previous_filename: 'scripts/x.cjs', status: 'renamed' }
];

test('rejects protected paths found on later pages', async (t) => {
  for (const file of protectedFiles) {
    await t.test(`${file.status} ${file.filename}`, async () => {
      const files = [...manyFiles(150), file];
      const github = await assertSkipped('protected-path', { github: { files, pulls: [openPull({ changed_files: 151 })] } });
      assert.deepEqual(
        github.callsTo('listFiles').map(({ page, per_page }) => [page, per_page]),
        [
          [1, 100],
          [2, 100]
        ]
      );
    });
  }
});

test('does not protect lookalike paths', () => {
  const files = ['docs/.github/x.md', '.github-notes/x.md', 'MY_AGENTS.md', 'AGENTS.md.bak', 'agents/readme.md'];
  assert.equal(hasProtectedChanges(files.map((filename) => ({ filename }))), false);
});

test('rejects truncated or malformed file listings', async (t) => {
  const listings = {
    'fewer files than changed': { files: manyFiles(2), pulls: [openPull({ changed_files: 3 })] },
    'more files than changed': { files: manyFiles(2) },
    'missing changed_files': { pulls: [openPull({ changed_files: undefined })] },
    'capped listing': { files: manyFiles(3000), pulls: [openPull({ changed_files: 3001 })] },
    'above the listing limit': { files: manyFiles(3001), pulls: [openPull({ changed_files: 3001 })] },
    'missing filename': { files: [{ status: 'modified' }] },
    'rename without previous name': { files: [{ filename: 'a.md', status: 'renamed' }] },
    'non-string previous name': { files: [{ filename: 'a.md', previous_filename: 1 }] }
  };
  for (const [name, options] of Object.entries(listings)) {
    await t.test(name, () => assertSkipped('incomplete-files', { github: options }));
  }
});

test('skips a commit the approver already approved or had dismissed, on any page', async () => {
  const comments = Array.from({ length: 120 }, () => approvalReview({ state: 'COMMENTED' }));
  for (const state of ['APPROVED', 'DISMISSED']) {
    const reviews = [...comments, approvalReview({ state })];
    assert.equal(hasApproval(reviews, SHA, APPROVER), true);
    await assertSkipped('already-approved', { github: { reviews } });
  }
});

test('ignores approvals of an earlier commit or by other reviewers', async () => {
  const reviews = [
    approvalReview({ commit_id: OTHER_SHA }),
    approvalReview({ user: HUMAN }),
    approvalReview({ user: { ...APPROVER, type: 'User' } }),
    approvalReview({ user: null }),
    approvalReview({ state: 'COMMENTED' })
  ];
  const github = fakeGithub({ reviews });
  const result = await run({ github, context: contextFor() });
  assert.equal(result.outcome, 'approved');
  assert.equal(github.callsTo('createReview').length, 1);
});

test('fails without approving when a read fails or the comment is deleted', async (t) => {
  for (const failing of ['getComment', 'get', 'listFiles', 'listReviews']) {
    await t.test(failing, async () => {
      const github = fakeGithub({ failing });
      await assert.rejects(run({ github, context: contextFor() }), { message: `${failing} failed` });
      assert.equal(github.callsTo('createReview').length, 0);
    });
  }
});

test('attempts a failed approval only once', async () => {
  const github = fakeGithub({ failing: 'createReview' });
  await assert.rejects(run({ github, context: contextFor() }), { message: 'createReview failed' });
  assert.equal(github.callsTo('createReview').length, 1);
});

test('fails when the recorded review is not the expected approval', async () => {
  for (const overrides of [{ state: 'COMMENTED' }, { commit_id: OTHER_SHA }, { user: HUMAN }]) {
    const github = fakeGithub({ created: approvalReview(overrides) });
    await assert.rejects(run({ github, context: contextFor() }), { message: 'unexpected-review-response' });
    assert.equal(github.callsTo('createReview').length, 1);
  }
});
