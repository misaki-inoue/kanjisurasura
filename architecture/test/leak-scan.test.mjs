import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../.claude/skills/ship-feature/scripts/leak-scan.sh', import.meta.url));
const NOREPLY = '0+example@users.noreply.github.com';
const PERSONAL = 'personal@example.com';

const sandbox = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'leak-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cwd = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(cwd);
  const baseEnv = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const exec = (command, args, env = {}) =>
    spawnSync(command, args, { cwd, env: { ...baseEnv, ...env }, encoding: 'utf8' });
  const git = (args, env) => {
    const result = exec('git', args, env);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const scan = (args = [], env) => {
    const result = exec('bash', [SCRIPT, ...args], env);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const stage = (text) => {
    writeFileSync(join(cwd, 'notes.txt'), text);
    git(['add', 'notes.txt']);
  };
  const commit = (env) => git(['commit', '-q', '--allow-empty', '-m', 'change'], env);
  git(['init', '-q']);
  git(['config', 'user.name', 'Example']);
  git(['config', 'user.email', NOREPLY]);
  commit();
  return { git, scan, stage, commit, base: git(['rev-parse', 'HEAD']) };
};

const assertBlocked = ({ status, output }, rule) => {
  assert.equal(status, 1, output);
  assert.match(output, rule);
  assert.ok(!output.toLowerCase().includes(PERSONAL), 'printed the personal address');
};

test('blocks every private email in files without printing it', (t) => {
  const { git, scan, stage } = sandbox(t);
  for (const value of ['', 'other@example.com', PERSONAL]) {
    git(['config', '--add', 'leakscan.privateEmail', value]);
  }
  stage('nothing personal\n');
  assert.equal(scan().status, 0);
  stage('first\nwrite to Personal@Example.com\n');
  assertBlocked(scan(), /^BLOCK your private email +notes\.txt:2$/m);
});

test('scans added lines that look like diff file headers', (t) => {
  const { git, scan, stage } = sandbox(t);
  git(['config', 'leakscan.privateEmail', PERSONAL]);
  stage(`first\n++ ${PERSONAL}\n${PERSONAL}\n`);
  const result = scan();
  assertBlocked(result, /^BLOCK your private email +notes\.txt:2$/m);
  assert.match(result.output, /^BLOCK your private email +notes\.txt:3$/m);
});

test('keeps scanning after bytes that are not valid UTF-8', (t) => {
  const { git, scan, stage } = sandbox(t);
  git(['config', 'leakscan.privateEmail', PERSONAL]);
  stage(Buffer.concat([Buffer.from([0x93, 0xfa, 0x0a]), Buffer.from(`${PERSONAL}\n`)]));
  assertBlocked(scan([], { LC_ALL: 'en_US.UTF-8' }), /^BLOCK your private email +notes\.txt:2$/m);
});

test('says when no private email is configured', (t) => {
  const { git, scan, stage } = sandbox(t);
  git(['config', 'leakscan.privateEmail', '']);
  stage('nothing personal\n');
  const { status, output } = scan();
  assert.equal(status, 0);
  assert.match(output, /^WARN +private email check is off +leakscan\.privateEmail is not set/m);
  assert.doesNotMatch(output, /leak-scan: clean/);
});

test('still blocks a personal user.email in files', (t) => {
  const { git, scan, stage } = sandbox(t);
  git(['config', 'user.email', PERSONAL]);
  stage(`${PERSONAL}\n`);
  assertBlocked(scan(), /^BLOCK your git email +notes\.txt:1$/m);
});

test('blocks the next commit when its author or committer is not noreply', (t) => {
  const { scan } = sandbox(t);
  assert.equal(scan().status, 0);
  assertBlocked(scan([], { GIT_AUTHOR_EMAIL: PERSONAL }), /^BLOCK author email not noreply +next commit$/m);
  assert.match(scan([], { GIT_AUTHOR_EMAIL: PERSONAL }).output, /commit again/);
  assertBlocked(scan([], { GIT_COMMITTER_EMAIL: PERSONAL }), /^BLOCK committer email not noreply +next commit$/m);
});

test('blocks a range with a personal author or committer, even in empty commits', (t) => {
  for (const [variable, role] of [['GIT_AUTHOR_EMAIL', 'author'], ['GIT_COMMITTER_EMAIL', 'committer']]) {
    const { git, scan, commit, base } = sandbox(t);
    commit({ [variable]: PERSONAL });
    const sha = git(['rev-parse', '--short', 'HEAD']);
    commit();
    assertBlocked(scan([`${base}..HEAD`]), new RegExp(`^BLOCK ${role} email not noreply +commit ${sha}$`, 'm'));
    assert.match(scan([`${base}..HEAD`]).output, /if they are unpushed/);
    assert.equal(scan(['HEAD~1..HEAD']).status, 0);
  }
});

test('accepts only GitHub noreply addresses', (t) => {
  const { scan } = sandbox(t);
  const accepted = [
    NOREPLY,
    'example@users.noreply.github.com',
    '0+example[bot]@users.noreply.github.com',
    '0+Example@Users.NoReply.GitHub.com',
    'noreply@github.com'
  ];
  const rejected = [
    'example@users.noreply.github.com.example.com',
    'example@usersXnoreply.github.com',
    'example@evil-users.noreply.github.com',
    '@users.noreply.github.com',
    'xnoreply@github.com',
    'noreply@github.com.example.com'
  ];
  for (const email of accepted) assert.equal(scan([], { GIT_AUTHOR_EMAIL: email }).status, 0, email);
  for (const email of rejected) assert.equal(scan([], { GIT_AUTHOR_EMAIL: email }).status, 1, email);
});

test('fails on a range it cannot read', (t) => {
  const { scan } = sandbox(t);
  assert.equal(scan(['missing..HEAD']).status, 2);
  assert.equal(scan(['HEAD']).status, 2);
});
