const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');

const CODEX_USER = { login: 'chatgpt-codex-connector[bot]', id: 199175422, type: 'Bot' };
const CODEX_APP_SLUG = 'chatgpt-codex-connector';
const APPROVER = { login: 'github-actions[bot]', type: 'Bot' };
const EVENT_ACTIONS = new Set(['created', 'edited']);
const DECIDED_REVIEW_STATES = new Set(['APPROVED', 'DISMISSED']);
const INSTRUCTION_FILES = new Set(['agents.md', 'agents.override.md', 'claude.md']);
const INSTRUCTION_DIRECTORIES = new Set(['.codex', '.agents']);
const PROTECTED_FILES = new Set([
  '.claude/settings.json',
  '.claude/skills/ship-feature/scripts/leak-scan.sh',
  'architecture/test/codex-approval.test.mjs',
  'architecture/test/leak-scan.test.mjs',
  'architecture/test/workflow-policy.test.mjs'
]);
const HOOKS_DIRECTORY = '.claude/hooks/';
const BASE_CHANGE_EVENTS = new Set(['base_ref_changed', 'automatic_base_change_succeeded']);
const CODEX_MENTION = /@codex/i;
const REVIEW_WORD = /review/i;
const FULL_REVIEW_REQUEST = /^@codex review(?:\s*<!-- linear:(?:isThreadRoot|replyTo:\d+) -->)?$/i;
const LISTED_FILE_LIMIT = 3000;
const STATE_MARKER = 'codex-review-state';
const SUMMARY_MARKER = 'codex-pull-request-review-summary';
const UNCONFIRMED_APPROVAL_MESSAGE = 'Dismissed because the pull request could not be confirmed as eligible after approval.';
const UNEXPECTED_REVIEW_MESSAGE = 'Dismissed because GitHub recorded an unexpected approval.';
const SUMMARY_HEADER = /^<!-- codex-pull-request-review-summary -->\r?\n<!-- codex-review-state:v1 (\{[^\r\n]*\}) -->\r?\n/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const EDIT_QUERY_BATCH_SIZE = 100;
const EDIT_HISTORY_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Comment { id userContentEdits(first: 100) { totalCount nodes { diff } } } }
}`;
const APPROVAL_TIMEOUT_MS = 20000;
const APPROVAL_LOOKUP_ATTEMPTS = 3;
const APPROVAL_LOOKUP_DELAY_MS = 5000;

function isCodexUser(user) {
  return user?.login === CODEX_USER.login && user.id === CODEX_USER.id && user.type === CODEX_USER.type;
}

function isCodexComment(comment) {
  return isCodexUser(comment?.user) && comment.performed_via_github_app?.slug === CODEX_APP_SLUG;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function cleanState(sha) {
  return {
    code_review: { commit_sha: sha, has_any_findings: false, has_unresolved_findings: false, status: 'completed' },
    security_review: { commit_sha: null, has_any_findings: null, has_unresolved_findings: null, status: null }
  };
}

function readSummary(body) {
  if (typeof body !== 'string' || body.split(STATE_MARKER).length !== 2) return null;
  const header = SUMMARY_HEADER.exec(body);
  if (!header) return null;
  const state = parseJson(header[1]);
  const sha = state?.code_review?.commit_sha;
  if (typeof sha !== 'string' || !COMMIT_SHA.test(sha)) return null;
  return { sha, isClean: isDeepStrictEqual(state, cleanState(sha)) };
}

function parseReviewState(body) {
  const review = readSummary(body);
  return review?.isClean ? review.sha : null;
}

function isEligiblePull(pull, repository) {
  return (
    Number.isInteger(repository?.id) &&
    pull?.state === 'open' &&
    pull.merged === false &&
    pull.draft === false &&
    pull.base?.ref === 'main' &&
    pull.base.repo?.id === repository.id &&
    pull.head?.repo?.id === repository.id
  );
}

function hasBaseChange(events) {
  return events.some((event) => BASE_CHANGE_EVENTS.has(event.event));
}

function isFocusedReviewRequest(body) {
  const text = (body ?? '').trim();
  return CODEX_MENTION.test(text) && REVIEW_WORD.test(text) && !FULL_REVIEW_REQUEST.test(text);
}

function hasFocusedReviewRequest(entries) {
  return entries.some((entry) => !isCodexUser(entry.user) && isFocusedReviewRequest(entry.body));
}

function hasDeletedComment(events) {
  return events.some((event) => event.event === 'comment_deleted');
}

function isCompleteEditHistory(edits) {
  return (
    Array.isArray(edits?.nodes) &&
    Number.isInteger(edits.totalCount) &&
    edits.totalCount <= edits.nodes.length &&
    edits.nodes.every((edit) => typeof edit?.diff === 'string')
  );
}

function mayHideRequest(body, edits) {
  if (!isCompleteEditHistory(edits)) return true;
  if (edits.nodes.length === 0) return false;
  return [body, ...edits.nodes.map((edit) => edit.diff)].some((version) => CODEX_MENTION.test(version));
}

function hasEditedRequest(entries, editHistories) {
  return entries.some((entry) => mayHideRequest(entry.body, editHistories.get(entry.node_id)));
}

function isConflictingSummary(comment, sha, triggerId) {
  if (!isCodexUser(comment.user) || comment.id === triggerId || !comment.body?.includes(SUMMARY_MARKER)) return false;
  const review = readSummary(comment.body);
  return !review || (review.sha === sha && !review.isClean);
}

function hasConflictingReview({ comments, reviews }, sha, triggerId) {
  return (
    comments.some((comment) => isConflictingSummary(comment, sha, triggerId)) ||
    reviews.some((review) => isCodexUser(review.user) && review.commit_id === sha)
  );
}

function isProtectedPath(path) {
  const lowerPath = path.toLowerCase();
  const components = lowerPath.split('/');
  return (
    components[0] === '.github' ||
    PROTECTED_FILES.has(lowerPath) ||
    lowerPath.startsWith(HOOKS_DIRECTORY) ||
    components.some((component) => INSTRUCTION_FILES.has(component) || INSTRUCTION_DIRECTORIES.has(component))
  );
}

function hasProtectedChanges(files) {
  return files.some((file) => [file.filename, file.previous_filename].some((path) => path && isProtectedPath(path)));
}

function hasApproval(reviews, sha, approver) {
  return reviews.some(
    (review) =>
      DECIDED_REVIEW_STATES.has(review.state) &&
      review.commit_id === sha &&
      review.user?.login === approver.login &&
      review.user.type === approver.type
  );
}

function isListedFile(file) {
  if (typeof file?.filename !== 'string' || !file.filename) return false;
  if (file.status === 'renamed') return typeof file.previous_filename === 'string' && file.previous_filename !== '';
  return file.previous_filename === undefined || typeof file.previous_filename === 'string';
}

function isCompleteListing(files, changedFiles) {
  return (
    Number.isInteger(changedFiles) &&
    changedFiles <= LISTED_FILE_LIMIT &&
    files.length === changedFiles &&
    files.every(isListedFile)
  );
}

function readEvent({ eventName, payload }) {
  const { action, issue, comment, sender } = payload;
  const isPullComment =
    eventName === 'issue_comment' &&
    EVENT_ACTIONS.has(action) &&
    Boolean(issue?.pull_request) &&
    Number.isInteger(issue.number) &&
    Number.isInteger(comment?.id);
  if (!isPullComment) return { reason: 'wrong-event' };
  if (!isCodexComment(comment)) return { reason: 'wrong-author' };
  if (!isCodexUser(sender)) return { reason: 'wrong-sender' };
  const sha = parseReviewState(comment.body);
  if (!sha) return { reason: 'invalid-state' };
  return { sha, pullNumber: issue.number, commentId: comment.id };
}

async function readEditHistories(github, entries) {
  const ids = entries.map((entry) => entry.node_id).filter((id) => typeof id === 'string');
  const editHistories = new Map();
  for (let start = 0; start < ids.length; start += EDIT_QUERY_BATCH_SIZE) {
    const { nodes } = await github.graphql(EDIT_HISTORY_QUERY, { ids: ids.slice(start, start + EDIT_QUERY_BATCH_SIZE) });
    for (const node of nodes) {
      if (node) editHistories.set(node.id, node.userContentEdits);
    }
  }
  return editHistories;
}

async function readHistory({ github, context }, pullNumber) {
  const issueRequest = { ...context.repo, issue_number: pullNumber, per_page: 100 };
  const pullRequest = { ...context.repo, pull_number: pullNumber, per_page: 100 };
  const events = await github.paginate(github.rest.issues.listEvents, issueRequest);
  const comments = await github.paginate(github.rest.issues.listComments, issueRequest);
  const reviews = await github.paginate(github.rest.pulls.listReviews, pullRequest);
  const reviewComments = await github.paginate(github.rest.pulls.listReviewComments, pullRequest);
  const texts = [...comments, ...reviews, ...reviewComments];
  const otherTexts = texts.filter((entry) => !isCodexUser(entry.user));
  const editHistories = await readEditHistories(github, otherTexts);
  return { events, comments, reviews, texts, otherTexts, editHistories };
}

async function checkLiveState({ github, context }, { sha, pullNumber, commentId }) {
  const { owner, repo } = context.repo;
  const history = await readHistory({ github, context }, pullNumber);
  const { data: comment } = await github.rest.issues.getComment({ owner, repo, comment_id: commentId });
  if (!isCodexComment(comment)) return { reason: 'wrong-author' };
  if (!comment.issue_url?.endsWith(`/repos/${owner}/${repo}/issues/${pullNumber}`)) return { reason: 'wrong-comment-target' };
  const currentSha = parseReviewState(comment.body);
  if (!currentSha) return { reason: 'invalid-state' };
  if (currentSha !== sha) return { reason: 'changed-comment' };
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: pullNumber });
  if (!isEligiblePull(pull, context.payload.repository)) return { reason: 'ineligible-pr' };
  if (pull.head.sha !== sha) return { reason: 'stale-head' };
  if (hasBaseChange(history.events)) return { reason: 'base-changed' };
  if (hasFocusedReviewRequest(history.texts)) return { reason: 'focused-review' };
  if (hasDeletedComment(history.events)) return { reason: 'deleted-comment' };
  if (hasEditedRequest(history.otherTexts, history.editHistories)) return { reason: 'edited-request' };
  if (hasConflictingReview(history, sha, commentId)) return { reason: 'conflicting-review' };
  return { pull, reviews: history.reviews };
}

function isUnexpectedReview(review, sha) {
  return (
    (review.state && review.state !== 'APPROVED') ||
    (review.commit_id && review.commit_id !== sha) ||
    (review.user && (review.user.login !== APPROVER.login || review.user.type !== APPROVER.type))
  );
}

function skipped(reason, sha = null) {
  return { outcome: 'skipped', reason, sha };
}

async function checkLiveStateWithOneRetry(clients, event) {
  try {
    return await checkLiveState(clients, event);
  } catch (originalError) {
    try {
      return await checkLiveState(clients, event);
    } catch {
      throw originalError;
    }
  }
}

async function findWithdrawalReason(clients, event, dismiss) {
  const live = await checkLiveStateWithOneRetry(clients, event).catch(async (error) => {
    await dismiss();
    throw error;
  });
  if (live.reason) await dismiss();
  return live.reason;
}

async function findRecordedApprovals({ github, context }, { sha, pullNumber }, knownReviews, wait) {
  const request = { ...context.repo, pull_number: pullNumber, per_page: 100 };
  const knownIds = new Set(knownReviews.map((review) => review.id));
  for (let attempt = 0; attempt < APPROVAL_LOOKUP_ATTEMPTS; attempt++) {
    await wait(APPROVAL_LOOKUP_DELAY_MS);
    const reviews = await github.paginate(github.rest.pulls.listReviews, request).catch(() => []);
    const recorded = reviews.filter(
      (review) => review.state === 'APPROVED' && !knownIds.has(review.id) && hasApproval([review], sha, APPROVER)
    );
    if (recorded.length) return recorded;
  }
  return [];
}

async function submitApproval(clients, event, knownReviews, wait) {
  const { github, context } = clients;
  const { sha, pullNumber } = event;
  try {
    const { data: review } = await github.rest.pulls.createReview({
      ...context.repo,
      pull_number: pullNumber,
      event: 'APPROVE',
      commit_id: sha,
      body: `Approved after a clean Codex review of commit ${sha}.`,
      request: { signal: AbortSignal.timeout(APPROVAL_TIMEOUT_MS) }
    });
    return [review];
  } catch (submissionError) {
    const recorded = await findRecordedApprovals(clients, event, knownReviews, wait);
    if (!recorded.length) throw submissionError;
    return recorded;
  }
}

async function dismissReviews({ github, context }, pullNumber, reviews, message) {
  const request = { ...context.repo, pull_number: pullNumber };
  const results = await Promise.allSettled(
    reviews.map((review) => github.rest.pulls.dismissReview({ ...request, review_id: review.id, message }))
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function run({ github, context, wait = delay }) {
  const event = readEvent(context);
  if (event.reason) return skipped(event.reason);
  const { sha, pullNumber } = event;
  const request = { ...context.repo, pull_number: pullNumber };

  const initial = await checkLiveState({ github, context }, event);
  if (initial.reason) return skipped(initial.reason, sha);

  const files = await github.paginate(github.rest.pulls.listFiles, { ...request, per_page: 100 });
  if (!isCompleteListing(files, initial.pull.changed_files)) return skipped('incomplete-files', sha);
  if (hasProtectedChanges(files)) return skipped('protected-path', sha);

  const latest = await checkLiveState({ github, context }, event);
  if (latest.reason) return skipped(latest.reason, sha);
  const knownReviews = [...initial.reviews, ...latest.reviews];
  if (hasApproval(knownReviews, sha, APPROVER)) return skipped('already-approved', sha);

  const approvals = await submitApproval({ github, context }, event, knownReviews, wait);
  const dismiss = (message) => dismissReviews({ github, context }, pullNumber, approvals, message);
  if (approvals.some((review) => isUnexpectedReview(review, sha))) {
    await dismiss(UNEXPECTED_REVIEW_MESSAGE);
    throw new Error('unexpected-review-response');
  }
  const reason = await findWithdrawalReason({ github, context }, event, () => dismiss(UNCONFIRMED_APPROVAL_MESSAGE));
  if (reason) return { outcome: 'withdrawn', reason, sha };
  return { outcome: 'approved', reason: 'clean-review', sha };
}

module.exports = { isCodexComment, parseReviewState, isEligiblePull, hasProtectedChanges, hasApproval, run };
