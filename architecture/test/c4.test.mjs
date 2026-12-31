import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extract } from '../extract.mjs';
import { diffModels } from '../diff.mjs';
import { R, interactivePage, staticPages, safeJson } from '../pages.mjs';
import { summaryMarkdown } from '../summary.mjs';
import { assertEdgesClear } from './geometry.mjs';
import { writeFixture } from './plan5-fixture.mjs';

const config = {
  system: { id: 'sys', name: 'Demo', desc: 'Demo system' },
  people: [{ id: 'user', name: 'User', desc: 'A user' }],
  app: { dir: 'app', entry: 'src/main.js' },
  relations: [{ from: 'user', to: 'spa', label: 'Uses' }]
};

const MAIN = `import './style.css';
import { ITEMS } from './data.js';

// ---------- state (localStorage) ----------
const KEY = 'k';
function load() {
  return JSON.parse(localStorage.getItem(KEY) || '[]');
}
function save(v) {
  localStorage.setItem(KEY, JSON.stringify(v));
}

// ---------- rendering ----------
function render() {
  document.body.textContent = ITEMS.length + load().length;
}
`;

function fixture(mainText = MAIN) {
  const root = mkdtempSync(join(tmpdir(), 'c4-test-'));
  mkdirSync(join(root, 'app/src'), { recursive: true });
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, 'app/package.json'), JSON.stringify({ scripts: { build: 'vite build' }, devDependencies: { vite: '1' } }));
  writeFileSync(join(root, 'app/src/main.js'), mainText);
  writeFileSync(join(root, 'app/src/data.js'), 'export const ITEMS = [1];\n');
  writeFileSync(join(root, 'app/src/style.css'), 'body{}\n');
  writeFileSync(join(root, '.github/workflows/ci.yml'), 'name: CI\non:\n  push:\njobs:\n  build:\n    runs-on: x\n    steps:\n      - run: npm run build\n');
  writeFileSync(join(root, '.github/workflows/codex-approval.yml'), 'name: Codex PR approval\non:\n  issue_comment:\n    types: [created, edited]\njobs:\n  approve:\n    runs-on: x\n');
  return root;
}

test('extracts containers, sections and relationships', () => {
  const root = fixture();
  try {
    const m = extract(root, config);
    const ids = m.elements.map((e) => e.id);
    for (const id of ['sys', 'user', 'spa', 'storage', 'build', 'ci', 'spa/state', 'spa/rendering', 'spa/data', 'spa/style', 'ci/ci']) assert.ok(ids.includes(id), id);
    const keys = m.rels.map((r) => r.key);
    assert.ok(keys.includes('spa/state>storage'));
    assert.ok(keys.includes('spa/rendering>spa/data'));
    assert.ok(keys.includes('spa/rendering>spa/state'));
    assert.ok(keys.includes('ci/ci>build/script-build'));
    assert.ok(keys.includes('user>spa'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('models a comment-triggered workflow as a CI component', () => {
  const root = fixture();
  try {
    const approval = extract(root, config).elements.find((e) => e.id === 'ci/codex-approval');
    assert.equal(approval.parent, 'ci');
    assert.match(approval.desc, /^On issue_comment\./);
    assert.ok(approval.facts.includes('job approve'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('extraction is deterministic', () => {
  const root = fixture();
  try {
    assert.deepEqual(extract(root, config), extract(root, config));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('diff marks added, removed, changed and edited-inside', () => {
  const a = fixture();
  const b = fixture(
    MAIN.replace('// ---------- rendering ----------', 'function exportAll() {\n  return load();\n}\n\n// ---------- sharing ----------\nfunction share() {\n  return exportAll();\n}\n\n// ---------- rendering ----------').replace('ITEMS.length +', 'ITEMS.length * 2 +')
  );
  try {
    const base = extract(a, config);
    const head = extract(b, config);
    const d = diffModels(base, head);
    const by = Object.fromEntries(d.elements.map((e) => [e.id, e]));
    assert.equal(by['spa/sharing'].change, 'added');
    assert.equal(by['spa/state'].change, 'changed');
    assert.ok(by['spa/state'].details.some((x) => x.includes('exportAll')));
    assert.equal(by['spa/rendering'].change, 'touched');
    assert.equal(by['spa'].change, null);
    assert.ok(by['spa'].below.added >= 1);

    const reverse = diffModels(head, base);
    const rby = Object.fromEntries(reverse.elements.map((e) => [e.id, e]));
    assert.equal(rby['spa/sharing'].change, 'removed');
    assert.ok(reverse.rels.some((r) => r.change === 'removed'));
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('comment-only edits are not reported', () => {
  const a = fixture();
  const b = fixture(MAIN.replace('function load() {', '// reads saved data\nfunction load() {'));
  try {
    const d = diffModels(extract(a, config), extract(b, config));
    assert.equal(d.counts.added + d.counts.changed + d.counts.removed + d.counts.touched, 0);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('every layer renders with no overlapping boxes and changes visible', () => {
  const a = fixture();
  const b = fixture(MAIN.replace('// ---------- rendering ----------', '// ---------- sharing ----------\nfunction share() {\n  return load();\n}\n\n// ---------- rendering ----------'));
  try {
    const model = diffModels(extract(a, config), extract(b, config));
    const views = R.viewList(model);
    assert.ok(views.length >= 3);
    for (const v of views) {
      const view = R.buildView(model, v.id);
      for (const n of view.nodes) {
        assert.ok(n.x >= 0 && n.y >= 0 && n.x + n.w <= view.width, `${v.id}:${n.id} inside canvas`);
        for (const o of view.nodes) {
          if (o === n) continue;
          const overlap = n.x < o.x + o.w && n.x + n.w > o.x && n.y < o.y + o.h && n.y + n.h > o.y;
          assert.ok(!overlap, `${v.id}: ${n.id} overlaps ${o.id}`);
        }
      }
      assertEdgesClear(view);
      const svg = R.svg(view, { legend: true });
      assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
    }
    const comp = R.svg(R.buildView(model, 'c:spa'), {});
    assert.match(comp, /chg-added/);
    const pages = staticPages(model, 'Demo');
    assert.ok(pages['index.html'] && pages['context.html'] && pages['containers.html'] && pages['components-spa.svg']);
    assert.match(pages['containers.html'], /href="components-spa\.html"/);
    const html = interactivePage(model, 'Demo');
    assert.match(html, /id="c4-model"/);
    assert.ok(!/<\/script>[^<]*<\/script>/.test(html.slice(0, 200)));
    const md = summaryMarkdown(model, { title: 'Demo' });
    assert.match(md, /sharing/);
    assert.match(md, /```mermaid/);
    const mm = md.split('```mermaid')[1].split('```')[0];
    const subgraphs = [...mm.matchAll(/subgraph (\w+)/g)].map((m) => m[1]);
    const nodes = [...mm.matchAll(/^\s+(\w+)\[/gm)].map((m) => m[1]);
    for (const sg of subgraphs) assert.ok(!nodes.includes(sg), `${sg} is both a node and a subgraph`);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('embedded JSON cannot close the script tag', () => {
  assert.ok(!safeJson({ x: '</script><!--' }).includes('<'));
});

test('no base means no highlights', () => {
  const a = fixture();
  try {
    const d = diffModels(null, extract(a, config));
    assert.equal(d.hasBase, false);
    assert.ok(d.elements.every((e) => e.change === null));
    assert.match(summaryMarkdown(d, { title: 'Demo' }), /No comparison base/);
  } finally {
    rmSync(a, { recursive: true, force: true });
  }
});

test('GitHub Pages serves the app only when its workflow builds it', () => {
  const root = fixture();
  const pagesWorkflow = (step) => `name: Pages\non:\n  push:\njobs:\n  deploy:\n    runs-on: x\n    steps:\n      - run: ${step}\n      - uses: actions/deploy-pages@v5\n`;
  const keysFor = (step) => {
    writeFileSync(join(root, '.github/workflows/pages.yml'), pagesWorkflow(step));
    return extract(root, config).rels.map((r) => r.key);
  };
  try {
    const app = keysFor('npm run build');
    assert.ok(app.includes('ci/pages>github-pages'));
    assert.ok(app.includes('github-pages>spa'));
    const redirect = keysFor('cp redirect.html _site/index.html');
    assert.ok(redirect.includes('ci/pages>github-pages'));
    assert.ok(!redirect.includes('github-pages>spa'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const HERE = 'const here = dirname(fileURLToPath(import.meta.url));\n';

function toolRels(files) {
  const root = writeFixture(Object.fromEntries(Object.entries(files).map(([name, text]) => [`tools/${name}`, text])), 'c4-tools-');
  try {
    const m = extract(root, { system: { id: 'sys', name: 'Demo', desc: '' }, tooling: [{ id: 'tools', name: 'Tools', dir: 'tools' }] });
    return m.rels.map((r) => `${r.key} ${r.label}`).sort();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('links tooling modules to files they require', () => {
  const rels = toolRels({
    'direct.mjs': "const R = createRequire(import.meta.url)('./lib.cjs');\n",
    'named.mjs': "const require = createRequire(import.meta.url);\nconst R = require('./lib.cjs');\n",
    'plain.cjs': "const R = require('./lib');\n",
    'other.mjs': "const R = createRequire(somewhere)('./lib.cjs');\n// createRequire(import.meta.url)('./lib.cjs')\n",
    'inline.mjs': "const s = ' // '; const R = require('./lib.cjs');\n",
    'lib.cjs': 'module.exports = {};\n'
  });
  assert.deepEqual(rels, ['tools/direct>tools/lib Imports', 'tools/inline>tools/lib Imports', 'tools/named>tools/lib Imports', 'tools/plain>tools/lib Imports']);
});

test('links tooling modules to files next to them that they read', () => {
  const rels = toolRels({
    'esm.mjs': `${HERE}readFileSync(join(here, 'view.js'), 'utf8');\n`,
    'cjs.cjs': "fs.readFileSync(path.join(__dirname, 'view.js'));\n",
    'both.mjs': `${HERE}readFileSync(join(here, 'lib.cjs'), 'utf8');\ncreateRequire(import.meta.url)('./lib.cjs');\n`,
    'lib.cjs': 'module.exports = {};\n',
    'view.js': 'show();\n',
    'sub/view.js': 'show();\n',
    'inline.mjs': `${HERE}const s = ' // '; readFileSync(join(here, 'view.js'));\n`,
    'esmdir.mjs': "const __dirname = dirname(fileURLToPath(import.meta.url));\nreadFileSync(join(__dirname, 'view.js'));\n"
  });
  assert.deepEqual(rels, ['tools/both>tools/lib Imports', 'tools/cjs>tools/view Reads', 'tools/esm>tools/view Reads', 'tools/esmdir>tools/view Reads', 'tools/inline>tools/view Reads']);
});

test('does not guess at reads it cannot place next to the module', () => {
  const rels = toolRels({
    'a.mjs': `${HERE}const root = process.cwd();
readFileSync(join(root, 'view.js'));
readFileSync(join(here, name));
readFileSync(join(here, 'sub', 'view.js'));
readFileSync(join(here, 'sub/view.js'));
readFileSync(join(here, 'view'));
readFileSync(join(here, 'notes.txt'));
readFileSync(join(here, 'a.mjs'));
// readFileSync(join(here, 'view.js'));
`,
    'b.mjs': "const here = resolve('elsewhere');\nreadFileSync(join(here, 'view.js'));\n",
    'c.mjs': "const __dirname = path.resolve();\nreadFileSync(path.join(__dirname, 'view.js'));\n",
    'notes.txt': 'notes\n',
    'view.js': 'show();\n'
  });
  assert.deepEqual(rels, []);
});

test('the model of this repository links pages.mjs to render.cjs and viewer.js', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const model = diffModels(null, extract(root, JSON.parse(readFileSync(join(root, 'architecture/c4.config.json'), 'utf8'))));
  const from = model.rels.filter((r) => r.from === 'architecture/pages').map((r) => `${r.to} ${r.label}`).sort();
  assert.deepEqual(from, ['architecture/render Imports', 'architecture/viewer Reads']);
  assertEdgesClear(R.buildView(model, 'c:architecture'));
});

test('links app source files through createRequire too', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, 'app/src/loader.js'), "const D = createRequire(import.meta.url)('./data.js');\n");
    assert.ok(extract(root, config).rels.some((r) => r.key === 'spa/loader>spa/data' && r.label === 'Imports'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
