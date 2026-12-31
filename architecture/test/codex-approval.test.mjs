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

let nodeCount = 0;
const nextNodeId = () => `node-${++nodeCount}`;
const NEVER_EDITED = { totalCount: 0, nodes: [] };
const MISSING_NODE = 'missing';

const approvalReview = (overrides = {}) => ({
  node_id: nextNodeId(),
  state: 'APPROVED',
  commit_id: SHA,
  user: { ...APPROVER },
  ...overrides
});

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
  events = [],
  laterEvents = events,
  issueComments = [],
  laterIssueComments = issueComments,
  laterReviews = reviews,
  reviewComments = [],
  laterReviewComments = reviewComments,
  created = approvalReview({ id: 555 }),
  edits = {},
  laterEdits = edits,
  responseLost = false,
  recorded = [],
  readsBeforeRecorded = 0,
  failing,
  failingFrom = 0,
  failingUntil = Infinity,
  afterApproval = {}
} = {}) {
  const calls = [];
  const errors = [];
  const approved = () => calls.some((call) => call.name === 'createReview');
  const changed = (key, otherwise) => (approved() && key in afterApproval ? afterApproval[key] : otherwise);
  const endpoint = (name, respond) => async (params) => {
    const index = calls.filter((call) => call.name === name).length;
    calls.push({ name, params });
    if (name === failing && index >= failingFrom && index < failingUntil) {
      errors.push(new Error(`${name} failed`));
      throw errors.at(-1);
    }
    return { data: respond(params, index) };
  };
  const slice = (items, { per_page = 30, page = 1 }) => items.slice((page - 1) * per_page, page * per_page);
  const passesOf = (name) => calls.filter((call) => call.name === name && call.params.page === 1).length;
  const paged = (name, items, laterItems = items, key, appended = () => []) =>
    endpoint(name, (params) => slice([...changed(key, passesOf(name) > 1 ? laterItems : items), ...appended()], params));
  const recordedReviews = () => {
    const submission = calls.findIndex((call) => call.name === 'createReview');
    if (submission < 0) return [];
    const reads = calls.slice(submission).filter((call) => call.name === 'listReviews' && call.params.page === 1);
    return reads.length > readsBeforeRecorded ? recorded : [];
  };
  const submitReview = () => {
    if (!responseLost) return created;
    errors.push(new Error('response lost'));
    throw errors.at(-1);
  };
  const editNodes = ({ ids }) => {
    const current = changed('edits', passesOf('listEvents') > 1 ? laterEdits : edits);
    return {
      nodes: ids
        .filter((id) => current[id] !== MISSING_NODE)
        .map((id) => (current[id] === null ? null : { id, userContentEdits: id in current ? current[id] : NEVER_EDITED }))
    };
  };
  const queryEdits = endpoint('graphql', editNodes);
  const graphql = async (query, params) => (await queryEdits(params)).data;
  const rest = {
    issues: {
      getComment: endpoint('getComment', (_, index) => changed('comment', at(comments, index))),
      listEvents: paged('listEvents', events, laterEvents, 'events'),
      listComments: paged('listComments', issueComments, laterIssueComments, 'issueComments')
    },
    pulls: {
      get: endpoint('get', (_, index) => changed('pull', at(pulls, index))),
      listFiles: paged('listFiles', files),
      listReviews: paged('listReviews', reviews, laterReviews, 'reviews', recordedReviews),
      listReviewComments: paged('listReviewComments', reviewComments, laterReviewComments, 'reviewComments'),
      createReview: endpoint('createReview', submitReview),
      dismissReview: endpoint('dismissReview', () => ({}))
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
  return { rest, graphql, paginate, calls, callsTo, errors };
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
    assert.equal(github.callsTo('createReview').length, 1);
    const { request, ...submitted } = github.callsTo('createReview')[0];
    assert.ok(request.signal instanceof AbortSignal);
    assert.deepEqual(submitted, {
      ...REPO,
      pull_number: 7,
      event: 'APPROVE',
      commit_id: SHA,
      body: `Approved after a clean Codex review of commit ${SHA}.`
    });
    assert.deepEqual(github.callsTo('getComment')[0], { ...REPO, comment_id: 99 });
    const liveState = ['listEvents', 'listComments', 'listReviews', 'listReviewComments', 'getComment', 'get'];
    assert.deepEqual(
      github.calls.map((call) => call.name),
      [...liveState, 'listFiles', ...liveState, 'createReview', ...liveState]
    );
    for (const name of ['listEvents', 'listComments']) {
      assert.deepEqual(github.callsTo(name)[0], { ...REPO, issue_number: 7, per_page: 100, page: 1 });
    }
    for (const name of ['listReviews', 'listReviewComments']) {
      assert.deepEqual(github.callsTo(name)[0], { ...REPO, pull_number: 7, per_page: 100, page: 1 });
    }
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
  { filename: '.github/x.cjs', previous_filename: 'scripts/x.cjs', status: 'renamed' },
  { filename: 'CLAUDE.md', status: 'modified' },
  { filename: '.claude/claude.MD', status: 'added' },
  { filename: 'kanji-app/src/Claude.md', status: 'removed' },
  { filename: 'docs/notes.md', previous_filename: 'CLAUDE.md', status: 'renamed' },
  { filename: 'infra/CLAUDE.md', previous_filename: 'infra/notes.md', status: 'renamed' },
  { filename: '.codex/config.toml', status: 'added' },
  { filename: 'kanji-app/.CODEX/rules.md', status: 'modified' },
  { filename: '.agents/skills/x.md', status: 'removed' },
  { filename: 'infra/nested/.Agents/x.md', status: 'added' },
  { filename: 'docs/x.md', previous_filename: '.codex/x.md', status: 'renamed' },
  { filename: 'docs/.agents/x.md', previous_filename: 'docs/x.md', status: 'renamed' },
  { filename: 'architecture/test/codex-approval.test.mjs', status: 'modified' },
  { filename: 'architecture/test/leak-scan.test.mjs', status: 'modified' },
  { filename: 'architecture/test/workflow-policy.test.mjs', status: 'removed' },
  { filename: '.claude/settings.json', status: 'modified' },
  { filename: '.Claude/hooks/git-pre-commit.sh', status: 'modified' },
  { filename: '.claude/skills/ship-feature/scripts/leak-scan.sh', status: 'removed' },
  { filename: 'Architecture/Test/Workflow-Policy.test.mjs', status: 'added' },
  { filename: 'architecture/test/old.mjs', previous_filename: 'architecture/test/codex-approval.test.mjs', status: 'renamed' },
  { filename: 'architecture/test/workflow-policy.test.mjs', previous_filename: 'architecture/test/old.mjs', status: 'renamed' }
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
  const files = ['docs/.github/x.md', '.github-notes/x.md', 'MY_AGENTS.md', 'AGENTS.md.bak', 'agents/readme.md', 'MY_CLAUDE.md', 'CLAUDE.md.bak', 'claude/readme.md', 'docs/codex/x.md', '.codex-notes/x.md', 'my.agents/x.md', '.claude/skills/explainer/SKILL.md', '.claude/hooks-notes.md', 'architecture/test/other.test.mjs', 'docs/architecture/test/codex-approval.test.mjs'];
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

test('skips an approval or dismissal that appears only on the second history fetch', async () => {
  for (const state of ['APPROVED', 'DISMISSED']) {
    const github = await assertSkipped('already-approved', { github: { laterReviews: [approvalReview({ state })] } });
    assert.equal(github.callsTo('listReviews').length, 2);
  }
});

test('skips an approval or dismissal that is missing from the second history fetch', async () => {
  for (const state of ['APPROVED', 'DISMISSED']) {
    await assertSkipped('already-approved', { github: { reviews: [approvalReview({ state })], laterReviews: [] } });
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
  const reads = ['getComment', 'get', 'listEvents', 'listComments', 'listReviews', 'listReviewComments', 'listFiles'];
  for (const failing of reads) {
    await t.test(failing, async () => {
      const github = fakeGithub({ failing });
      await assert.rejects(run({ github, context: contextFor() }), { message: `${failing} failed` });
      assert.equal(github.callsTo('createReview').length, 0);
    });
  }
});

test('fails without approving when a read fails during the final check', async (t) => {
  for (const failing of ['getComment', 'get', 'listEvents', 'listComments', 'listReviews', 'listReviewComments']) {
    await t.test(failing, async () => {
      const github = fakeGithub({ failing, failingFrom: 1 });
      await assert.rejects(run({ github, context: contextFor() }), { message: `${failing} failed` });
      assert.equal(github.callsTo('createReview').length, 0);
    });
  }
});

const textSources = {
  'issue comment': ['issueComments', 'laterIssueComments', 'listComments'],
  'review body': ['reviews', 'laterReviews', 'listReviews'],
  'inline review comment': ['reviewComments', 'laterReviewComments', 'listReviewComments']
};

const textEntry = (body, user = HUMAN) => ({
  node_id: nextNodeId(),
  state: 'COMMENTED',
  commit_id: SHA,
  user: { ...user },
  body
});

const unrelatedEntries = (count) => Array.from({ length: count }, () => textEntry('Looks fine'));

const focusedRequests = [
  '@codex review for typos',
  '@codex security review',
  'please @codex review',
  '@Codex REVIEW only the README',
  '@codex\nreview',
  '@codex reviews of the README only',
  '@codex start reviewing the tests',
  '@codex review for typos\n\n<!-- linear:isThreadRoot -->',
  '@codex review\n\n<!-- only typos -->',
  '@codex review\n\n<!-- linear:onlyTypos -->',
  '@codex review\n\n<!-- linear:replyTo:only typos -->',
  '@codex review\n\n<!-- linear:isThreadRoot --> for typos',
  '@codex review\n@codex review'
];

const allowedTexts = [
  '@codex review',
  ' @Codex Review\n',
  '@codex review\n\n<!-- linear:isThreadRoot -->',
  '@codex review\r\n\r\n<!-- linear:replyTo:7930509717 -->\n',
  '@codex fix this',
  'please review this',
  '',
  null,
  undefined
];

test('rejects a focused review request from any source', async (t) => {
  for (const [source, [option]] of Object.entries(textSources)) {
    for (const body of focusedRequests) {
      await t.test(`${source} ${JSON.stringify(body)}`, async () => {
        await assertSkipped('focused-review', { github: { [option]: [textEntry(body)] } });
      });
    }
  }
});

test('rejects a focused review request from a lookalike or deleted account', async () => {
  for (const user of [{ ...CODEX, id: 1 }, { ...CODEX, type: 'User' }, APPROVER]) {
    await assertSkipped('focused-review', { github: { issueComments: [textEntry('@codex review for typos', user)] } });
  }
  const deleted = { ...textEntry('@codex review for typos'), user: null };
  await assertSkipped('focused-review', { github: { issueComments: [deleted] } });
});

test('allows full review requests, other requests and empty bodies from any source', async (t) => {
  for (const [source, [option]] of Object.entries(textSources)) {
    for (const body of allowedTexts) {
      await t.test(`${source} ${JSON.stringify(body)}`, async () => {
        const github = fakeGithub({ [option]: [textEntry(body)] });
        const result = await run({ github, context: contextFor() });
        assert.equal(result.outcome, 'approved');
      });
    }
  }
});

test('allows the words of a focused request in text written by Codex', async (t) => {
  for (const [source, [option]] of Object.entries(textSources)) {
    await t.test(source, async () => {
      const entry = { ...textEntry('Comment "@codex review" to ask again', CODEX), commit_id: OTHER_SHA };
      const github = fakeGithub({ [option]: [entry] });
      const result = await run({ github, context: contextFor() });
      assert.equal(result.outcome, 'approved');
    });
  }
});

test('finds a focused review request on the second page', async (t) => {
  for (const [source, [option, , endpointName]] of Object.entries(textSources)) {
    await t.test(source, async () => {
      const entries = [...unrelatedEntries(100), textEntry('@codex review for typos')];
      const github = await assertSkipped('focused-review', { github: { [option]: entries } });
      assert.deepEqual(
        github.callsTo(endpointName).map(({ page, per_page }) => [page, per_page]),
        [
          [1, 100],
          [2, 100]
        ]
      );
    });
  }
});

test('rejects a focused review request seen only by the final check', async (t) => {
  for (const [source, [, laterOption, endpointName]] of Object.entries(textSources)) {
    await t.test(source, async () => {
      const github = await assertSkipped('focused-review', {
        github: { [laterOption]: [textEntry('@codex review for typos')] }
      });
      assert.equal(github.callsTo(endpointName).length, 2);
      assert.equal(github.callsTo('listFiles').length, 1);
    });
  }
});

const baseChangeEvents = ['base_ref_changed', 'automatic_base_change_succeeded'];

const unrelatedEvents = (count) => Array.from({ length: count }, () => ({ event: 'labeled' }));

test('rejects a pull request whose base branch was changed', async (t) => {
  for (const event of baseChangeEvents) {
    await t.test(event, async () => {
      await assertSkipped('base-changed', { github: { events: [{ event }] } });
    });
  }
});

test('finds a base change on the second page', async () => {
  const events = [...unrelatedEvents(100), { event: 'base_ref_changed' }];
  const github = await assertSkipped('base-changed', { github: { events } });
  assert.deepEqual(
    github.callsTo('listEvents').map(({ page, per_page }) => [page, per_page]),
    [
      [1, 100],
      [2, 100]
    ]
  );
});

test('rejects a base change seen only by the final check', async (t) => {
  for (const event of baseChangeEvents) {
    await t.test(event, async () => {
      const github = await assertSkipped('base-changed', { github: { laterEvents: [{ event }] } });
      assert.equal(github.callsTo('listEvents').length, 2);
      assert.equal(github.callsTo('listFiles').length, 1);
    });
  }
});

test('ignores unrelated events', async () => {
  const events = [{ event: 'base_ref_force_pushed' }, { event: 'head_ref_force_pushed' }, ...unrelatedEvents(1)];
  const github = fakeGithub({ events });
  const result = await run({ github, context: contextFor() });
  assert.equal(result.outcome, 'approved');
});

test('attempts a failed approval only once', async () => {
  const github = fakeGithub({ failing: 'createReview' });
  await assert.rejects(run({ github, context: contextFor(), wait: async () => {} }), { message: 'createReview failed' });
  assert.equal(github.callsTo('createReview').length, 1);
});

test('dismisses and fails when the recorded review is not the expected approval', async () => {
  for (const overrides of [{ state: 'COMMENTED' }, { commit_id: OTHER_SHA }, { user: HUMAN }]) {
    const github = fakeGithub({ created: approvalReview({ id: 501, ...overrides }) });
    await assert.rejects(run({ github, context: contextFor() }), { message: 'unexpected-review-response' });
    assert.equal(github.callsTo('createReview').length, 1);
    assert.deepEqual(github.callsTo('dismissReview'), [
      { ...REPO, pull_number: 7, review_id: 501, message: 'Dismissed because GitHub recorded an unexpected approval.' }
    ]);
  }
});

const codexSummary = (body, overrides = {}) => ({ node_id: nextNodeId(), id: 100, user: { ...CODEX }, body, ...overrides });
const codexReview = (overrides = {}) => ({
  node_id: nextNodeId(),
  state: 'COMMENTED',
  commit_id: SHA,
  user: { ...CODEX },
  body: '',
  ...overrides
});
const findingsSummary = summary(stateJson({ has_any_findings: true, has_unresolved_findings: true }));

const conflictingSources = {
  'summary with findings': ['issueComments', 'laterIssueComments', 'listComments', codexSummary(findingsSummary)],
  'unfinished summary': [
    'issueComments',
    'laterIssueComments',
    'listComments',
    codexSummary(summary(stateJson({ status: 'in_progress', has_any_findings: null })))
  ],
  'unreadable summary': ['issueComments', 'laterIssueComments', 'listComments', codexSummary(`${SUMMARY_MARKER}\nAll good`)],
  'formal review of the commit': ['reviews', 'laterReviews', 'listReviews', codexReview()],
  'dismissed formal review of the commit': ['reviews', 'laterReviews', 'listReviews', codexReview({ state: 'DISMISSED' })]
};

test('rejects a commit with a contradicting Codex result', async (t) => {
  for (const [name, [option, , , entry]] of Object.entries(conflictingSources)) {
    await t.test(name, () => assertSkipped('conflicting-review', { github: { [option]: [entry] } }));
  }
});

test('finds a contradicting Codex result on the second page', async (t) => {
  for (const [name, [option, , endpointName, entry]] of Object.entries(conflictingSources)) {
    await t.test(name, async () => {
      const entries = [...unrelatedEntries(100), entry];
      const github = await assertSkipped('conflicting-review', { github: { [option]: entries } });
      assert.deepEqual(
        github.callsTo(endpointName).map(({ page }) => page),
        [1, 2]
      );
    });
  }
});

test('rejects a contradicting Codex result seen only by the final check', async (t) => {
  for (const [name, [, laterOption, endpointName, entry]] of Object.entries(conflictingSources)) {
    await t.test(name, async () => {
      const github = await assertSkipped('conflicting-review', { github: { [laterOption]: [entry] } });
      assert.equal(github.callsTo(endpointName).length, 2);
      assert.equal(github.callsTo('listFiles').length, 1);
    });
  }
});

test('allows Codex results that do not contradict the clean review', async (t) => {
  const results = {
    'the triggering comment': { issueComments: [codexSummary(findingsSummary, { id: 99 })] },
    'clean summary of this commit': { issueComments: [codexSummary(summary())] },
    'clean summary of another commit': { issueComments: [codexSummary(summary(stateJson({ commit_sha: OTHER_SHA })))] },
    'findings on another commit': { issueComments: [codexSummary(summary(stateJson({ commit_sha: OTHER_SHA, has_any_findings: true, has_unresolved_findings: true })))] },
    'no major issues comment': { issueComments: [codexSummary("Codex Review: Didn't find any major issues.")] },
    'summary posted by a person': { issueComments: [codexSummary(findingsSummary, { user: HUMAN })] },
    'formal review of another commit': { reviews: [codexReview({ commit_id: OTHER_SHA })] },
    'formal review by a person': { reviews: [codexReview({ user: HUMAN })] },
    'formal review by a lookalike': { reviews: [codexReview({ user: { ...CODEX, id: 1 } })] }
  };
  for (const [name, options] of Object.entries(results)) {
    await t.test(name, async () => {
      const result = await run({ github: fakeGithub(options), context: contextFor() });
      assert.equal(result.outcome, 'approved');
    });
  }
});

const APPROVAL_DISMISSAL = {
  ...REPO,
  pull_number: 7,
  review_id: 555,
  message: 'Dismissed because the pull request could not be confirmed as eligible after approval.'
};

const changesAfterApproval = {
  'head moved': ['stale-head', { pull: openPull({ head: { sha: OTHER_SHA, repo: { id: 42 } } }) }],
  'turned into a draft': ['ineligible-pr', { pull: openPull({ draft: true }) }],
  retargeted: ['ineligible-pr', { pull: openPull({ base: { ref: 'dev', repo: { id: 42 } } }) }],
  closed: ['ineligible-pr', { pull: openPull({ state: 'closed' }) }],
  'base changed': ['base-changed', { events: [{ event: 'base_ref_changed' }] }],
  'unclean trigger comment': ['invalid-state', { comment: codexComment({ body: findingsSummary }) }],
  'unclean Codex summary': ['conflicting-review', { issueComments: [codexSummary(findingsSummary)] }],
  'Codex formal review': ['conflicting-review', { reviews: [codexReview()] }],
  'focused review request': ['focused-review', { reviewComments: [textEntry('@codex review for typos')] }]
};

test('withdraws the approval when the pull request changes while approving', async (t) => {
  for (const [name, [reason, afterApproval]] of Object.entries(changesAfterApproval)) {
    await t.test(name, async () => {
      const github = fakeGithub({ afterApproval });
      const result = await run({ github, context: contextFor() });
      assert.deepEqual(result, { outcome: 'withdrawn', reason, sha: SHA });
      assert.equal(github.callsTo('createReview').length, 1);
      assert.deepEqual(github.callsTo('dismissReview'), [APPROVAL_DISMISSAL]);
      assert.equal(github.calls.at(-1).name, 'dismissReview');
    });
  }
});

const liveStateReads = ['listEvents', 'listComments', 'listReviews', 'listReviewComments', 'graphql', 'getComment', 'get'];
const FIRST_READ_AFTER_APPROVAL = 2;

test('keeps the approval when one read fails once after approving', async (t) => {
  for (const failing of liveStateReads) {
    await t.test(failing, async () => {
      const github = fakeGithub({
        issueComments: [textEntry('Looks fine')],
        failing,
        failingFrom: FIRST_READ_AFTER_APPROVAL,
        failingUntil: FIRST_READ_AFTER_APPROVAL + 1
      });
      const result = await run({ github, context: contextFor() });
      assert.deepEqual(result, { outcome: 'approved', reason: 'clean-review', sha: SHA });
      assert.equal(github.errors.length, 1);
      assert.equal(github.callsTo('createReview').length, 1);
      assert.equal(github.callsTo('dismissReview').length, 0);
    });
  }
});

test('dismisses and rejects with the original error when a read fails twice after approving', async (t) => {
  for (const failing of liveStateReads) {
    await t.test(failing, async () => {
      const github = fakeGithub({ issueComments: [textEntry('Looks fine')], failing, failingFrom: FIRST_READ_AFTER_APPROVAL });
      await assert.rejects(run({ github, context: contextFor() }), (error) => error === github.errors[0]);
      assert.equal(github.errors.length, 2);
      assert.equal(github.callsTo('createReview').length, 1);
      assert.deepEqual(github.callsTo('dismissReview'), [APPROVAL_DISMISSAL]);
    });
  }
});

test('surfaces a failed dismissal without retrying it', async (t) => {
  const causes = {
    'after a change': { afterApproval: { pull: openPull({ draft: true }) } },
    'after an unexpected response': { created: approvalReview({ id: 555, state: 'COMMENTED' }) }
  };
  for (const [name, options] of Object.entries(causes)) {
    await t.test(name, async () => {
      const github = fakeGithub({ ...options, failing: 'dismissReview' });
      await assert.rejects(run({ github, context: contextFor() }), { message: 'dismissReview failed' });
      assert.equal(github.callsTo('dismissReview').length, 1);
    });
  }
  await t.test('after unreadable state', async () => {
    const github = fakeGithub({ failing: 'dismissReview' });
    const readPull = github.rest.pulls.get;
    github.rest.pulls.get = (params) => {
      if (github.callsTo('createReview').length) throw new Error('get failed');
      return readPull(params);
    };
    await assert.rejects(run({ github, context: contextFor() }), { message: 'dismissReview failed' });
    assert.equal(github.callsTo('dismissReview').length, 1);
  });
});

async function runRecordingWaits(options) {
  const github = fakeGithub({ responseLost: true, recorded: [approvalReview({ id: 777 })], ...options });
  const waits = [];
  const wait = async (milliseconds) => void waits.push(milliseconds);
  const outcome = run({ github, context: contextFor(), wait });
  await outcome.catch(() => {});
  return { github, waits, outcome };
}

const dismissedIds = (github) => github.callsTo('dismissReview').map((params) => params.review_id);

test('keeps a recorded approval whose response was lost, found on any attempt', async (t) => {
  for (const readsBeforeRecorded of [0, 1, 2]) {
    await t.test(`attempt ${readsBeforeRecorded + 1}`, async () => {
      const { github, waits, outcome } = await runRecordingWaits({ readsBeforeRecorded });
      assert.deepEqual(await outcome, { outcome: 'approved', reason: 'clean-review', sha: SHA });
      assert.deepEqual(waits, Array(readsBeforeRecorded + 1).fill(5000));
      assert.equal(github.callsTo('createReview').length, 1);
      assert.equal(github.callsTo('dismissReview').length, 0);
    });
  }
});

test('stops waiting for a stalled approval request and finds the recorded approval', async (t) => {
  const timeout = new AbortController();
  const createTimeout = t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const github = fakeGithub({ recorded: [approvalReview({ id: 777 })], afterApproval: { pull: openPull({ draft: true }) } });
  const submit = github.rest.pulls.createReview;
  github.rest.pulls.createReview = async (params) => {
    await submit(params);
    return new Promise((_, reject) => {
      params.request.signal.addEventListener('abort', () => reject(params.request.signal.reason));
      setImmediate(() => timeout.abort());
    });
  };
  const result = await run({ github, context: contextFor(), wait: async () => {} });
  assert.deepEqual(result, { outcome: 'withdrawn', reason: 'ineligible-pr', sha: SHA });
  assert.deepEqual(createTimeout.mock.calls[0].arguments, [20000]);
  assert.deepEqual(dismissedIds(github), [777]);
});

test('finds a recorded approval on the second page of reviews', async () => {
  const { outcome } = await runRecordingWaits({ reviews: unrelatedEntries(100) });
  assert.equal((await outcome).outcome, 'approved');
});

test('withdraws a recorded approval when the pull request changed', async (t) => {
  for (const [name, [reason, afterApproval]] of Object.entries(changesAfterApproval)) {
    await t.test(name, async () => {
      const { github, outcome } = await runRecordingWaits({ afterApproval });
      assert.deepEqual(await outcome, { outcome: 'withdrawn', reason, sha: SHA });
      assert.equal(github.callsTo('createReview').length, 1);
      assert.deepEqual(github.callsTo('dismissReview'), [{ ...APPROVAL_DISMISSAL, review_id: 777 }]);
    });
  }
});

test('dismisses every matching recorded approval', async () => {
  const recorded = [approvalReview({ id: 777 }), approvalReview({ id: 778 })];
  const { github, outcome } = await runRecordingWaits({ recorded, afterApproval: { pull: openPull({ draft: true }) } });
  assert.equal((await outcome).outcome, 'withdrawn');
  assert.deepEqual(dismissedIds(github), [777, 778]);
});

test('tries to dismiss every recorded approval when a dismissal fails', async () => {
  const recorded = [approvalReview({ id: 777 }), approvalReview({ id: 778 })];
  const { github, outcome } = await runRecordingWaits({
    recorded,
    afterApproval: { pull: openPull({ draft: true }) },
    failing: 'dismissReview',
    failingUntil: 1
  });
  await assert.rejects(outcome, { message: 'dismissReview failed' });
  assert.deepEqual(dismissedIds(github), [777, 778]);
});

test('keeps looking after a failed read of the reviews', async () => {
  const firstLookup = 2;
  const { github, waits, outcome } = await runRecordingWaits({
    failing: 'listReviews',
    failingFrom: firstLookup,
    failingUntil: firstLookup + 1
  });
  assert.equal((await outcome).outcome, 'approved');
  assert.equal(waits.length, 2);
  assert.equal(github.callsTo('createReview').length, 1);
});

test('rethrows the submission error when no new approval of this commit is recorded', async (t) => {
  const known = approvalReview({ id: 3 });
  const lookups = {
    'nothing recorded': { recorded: [] },
    'another user': { recorded: [approvalReview({ id: 777, user: HUMAN })] },
    'another account type': { recorded: [approvalReview({ id: 777, user: { ...APPROVER, type: 'User' } })] },
    'another commit': { recorded: [approvalReview({ id: 777, commit_id: OTHER_SHA })] },
    dismissed: { recorded: [approvalReview({ id: 777, state: 'DISMISSED' })] },
    'already known id': { recorded: [], reviews: [{ ...known, state: 'COMMENTED' }], afterApproval: { reviews: [known] } },
    'every read fails': { failing: 'listReviews', failingFrom: 2 }
  };
  for (const [name, options] of Object.entries(lookups)) {
    await t.test(name, async () => {
      const { github, waits, outcome } = await runRecordingWaits(options);
      await assert.rejects(outcome, (error) => error === github.errors[0] && error.message === 'response lost');
      assert.deepEqual(waits, [5000, 5000, 5000]);
      assert.equal(github.callsTo('createReview').length, 1);
      assert.equal(github.callsTo('dismissReview').length, 0);
    });
  }
});

const deletion = { event: 'comment_deleted' };

test('rejects a pull request from which a comment was deleted', async () => {
  await assertSkipped('deleted-comment', { github: { events: [deletion] } });
  const paged = await assertSkipped('deleted-comment', { github: { events: [...unrelatedEvents(100), deletion] } });
  assert.deepEqual(
    paged.callsTo('listEvents').map(({ page }) => page),
    [1, 2]
  );
  const late = await assertSkipped('deleted-comment', { github: { laterEvents: [deletion] } });
  assert.equal(late.callsTo('listFiles').length, 1);
});

test('withdraws the approval when a comment is deleted while approving', async () => {
  const github = fakeGithub({ afterApproval: { events: [deletion] } });
  const result = await run({ github, context: contextFor() });
  assert.deepEqual(result, { outcome: 'withdrawn', reason: 'deleted-comment', sha: SHA });
  assert.deepEqual(github.callsTo('dismissReview'), [APPROVAL_DISMISSAL]);
});

const editsOf = (...versions) => ({ totalCount: versions.length, nodes: versions.map((diff) => ({ diff })) });
const hiddenRequest = editsOf('unrelated', '@codex review for typos');

const editedEntry = (body, userContentEdits, user) => {
  const entry = textEntry(body, user);
  return { entry, edits: { [entry.node_id]: userContentEdits } };
};

test('rejects an edited text that ever mentioned Codex, from any source', async (t) => {
  const histories = {
    'past version only': ['unrelated', hiddenRequest],
    'current version': ['@codex review', editsOf('@codex review', 'typo')],
    'current body missing from versions': ['@Codex fix this', editsOf('typo')]
  };
  for (const [source, [option]] of Object.entries(textSources)) {
    for (const [name, [body, history]] of Object.entries(histories)) {
      await t.test(`${source} ${name}`, async () => {
        const { entry, edits } = editedEntry(body, history);
        const github = await assertSkipped('edited-request', { github: { [option]: [entry], edits } });
        assert.deepEqual(github.callsTo('graphql'), [{ ids: [entry.node_id] }]);
      });
    }
  }
});

test('allows an edited text that never mentioned Codex', async () => {
  const { entry, edits } = editedEntry('Looks fine', editsOf('Looks fine', 'Looks fnie'));
  const result = await run({ github: fakeGithub({ issueComments: [entry], edits }), context: contextFor() });
  assert.equal(result.outcome, 'approved');
});

test('does not query the edits of text written by Codex', async () => {
  const { entry, edits } = editedEntry('Comment "@codex review" to ask again', hiddenRequest, CODEX);
  const github = fakeGithub({ issueComments: [entry], edits });
  const result = await run({ github, context: contextFor() });
  assert.equal(result.outcome, 'approved');
  assert.equal(github.callsTo('graphql').length, 0);
});

test('keeps the focused review reason for an edited request that is still focused', async () => {
  const { entry, edits } = editedEntry('@codex review for typos', hiddenRequest);
  await assertSkipped('focused-review', { github: { issueComments: [entry], edits } });
});

test('rejects an edit history that cannot be fully read', async (t) => {
  const histories = {
    'null node': null,
    'missing node': MISSING_NODE,
    'missing userContentEdits': undefined,
    'more edits than returned': { totalCount: 2, nodes: [{ diff: 'a' }] },
    'missing edit count': { nodes: [] },
    'deleted revision': { totalCount: 1, nodes: [{ diff: null }] },
    'null revision': { totalCount: 1, nodes: [null] }
  };
  for (const [name, history] of Object.entries(histories)) {
    await t.test(name, async () => {
      const { entry, edits } = editedEntry('Looks fine', history);
      await assertSkipped('edited-request', { github: { issueComments: [entry], edits } });
    });
  }
  await t.test('text without a node id', async () => {
    const entry = { ...textEntry('Looks fine'), node_id: undefined };
    const github = await assertSkipped('edited-request', { github: { issueComments: [entry] } });
    assert.equal(github.callsTo('graphql').length, 0);
  });
});

test('queries edit histories in batches of at most one hundred', async () => {
  const entries = unrelatedEntries(250);
  const edits = { [entries[249].node_id]: hiddenRequest };
  const github = await assertSkipped('edited-request', { github: { issueComments: entries, edits } });
  assert.deepEqual(
    github.callsTo('graphql').map(({ ids }) => ids.length),
    [100, 100, 50]
  );
});

test('rejects an edited request seen only by the final check', async () => {
  const { entry, edits } = editedEntry('unrelated', hiddenRequest);
  const github = await assertSkipped('edited-request', {
    github: { issueComments: [entry], edits: {}, laterEdits: edits }
  });
  assert.equal(github.callsTo('graphql').length, 2);
  assert.equal(github.callsTo('listFiles').length, 1);
});

test('withdraws the approval when a request is edited while approving', async () => {
  const { entry, edits } = editedEntry('unrelated', hiddenRequest);
  const github = fakeGithub({ issueComments: [entry], edits: {}, afterApproval: { edits } });
  const result = await run({ github, context: contextFor() });
  assert.deepEqual(result, { outcome: 'withdrawn', reason: 'edited-request', sha: SHA });
  assert.deepEqual(github.callsTo('dismissReview'), [APPROVAL_DISMISSAL]);
});

test('fails without approving when the edit history query fails', async () => {
  for (const failingFrom of [0, 1]) {
    const github = fakeGithub({ issueComments: [textEntry('Looks fine')], failing: 'graphql', failingFrom });
    await assert.rejects(run({ github, context: contextFor() }), { message: 'graphql failed' });
    assert.equal(github.callsTo('createReview').length, 0);
  }
});
