const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nmux-home-'));
process.env.HOME = TEST_HOME;
const overlay = require('../bin/nmux-linux');

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
}

function codexDateDir(now = new Date()) {
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return path.join(TEST_HOME, '.codex', 'sessions', y, m, d);
}

test('parseGjcUserMessages extracts only user-typed messages, trimmed and ordered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gjc-test-'));
  const fp = path.join(dir, 'session.jsonl');
  const recs = [
    { type: 'session', version: 3 },
    { type: 'message', message: { role: 'user', attribution: 'user', content: [{ type: 'text', text: '첫 명령' }] } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '답변' }] } },
    { type: 'message', message: { role: 'user', attribution: 'user', content: [{ type: 'text', text: '  둘째   명령  ' }] } },
    { type: 'message', message: { role: 'user', attribution: 'toolResult', content: [{ type: 'text', text: '도구 결과' }] } },
    { type: 'message', message: { role: 'user', attribution: 'user', content: [{ type: 'text', text: '<system-reminder>무시</system-reminder>' }] } },
  ];
  fs.writeFileSync(fp, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
  const msgs = overlay.parseGjcUserMessages(fp, fs.statSync(fp));
  assert.deepEqual(msgs.map(m => m.subject), ['첫 명령', '둘째 명령']);
  assert.deepEqual(msgs.map(m => m.order), [0, 1]);
  assert.ok(msgs.every(m => m.status === 'message'));
});
test('active Codex source wins over stale GJC history', () => {
  const cwd = path.join(TEST_HOME, 'projects', 'k-pol');
  fs.mkdirSync(cwd, { recursive: true });

  const gjcDir = path.join(TEST_HOME, '.gjc', 'agent', 'sessions', overlay.gjcSlugFor(cwd));
  const gjcFile = path.join(gjcDir, 'stale.jsonl');
  writeJsonl(gjcFile, [
    { type: 'message', message: { role: 'user', attribution: 'user', content: [{ type: 'text', text: 'old gjc command' }] }, timestamp: '2026-01-01T00:00:00.000Z' },
  ]);

  const codexFile = path.join(codexDateDir(), 'rollout-2026-07-19T10-00-00-abc.jsonl');
  writeJsonl(codexFile, [
    { payload: { cwd } },
    `{"timestamp":"2026-07-19T10:00:00.000Z","name":"update_plan","arguments":${JSON.stringify(JSON.stringify({ plan: [{ step: 'current codex step', status: 'in_progress' }] }))}}`,
  ]);

  // Make stale GJC history newer than the Codex rollout so active-agent
  // selection, not mtime, is what prevents GJC from masking Codex.
  const newer = new Date(Date.now() + 1000);
  fs.utimesSync(gjcFile, newer, newer);

  const pickedForCodex = overlay.pickActiveTaskSource(cwd, null, 'codex');
  assert.match(pickedForCodex.source, /^codex · /);
  assert.deepEqual(pickedForCodex.tasks.map(t => t.subject), ['current codex step']);

  const pickedWithoutAgent = overlay.pickActiveTaskSource(cwd, null, '');
  assert.match(pickedWithoutAgent.source, /^gjc · /);
  assert.deepEqual(pickedWithoutAgent.tasks.map(t => t.subject), ['old gjc command']);
});

test('node codex wrapper is identified as Codex', () => {
  assert.equal(overlay.agentNameFromCmdline('node /home/cheol/.local/bin/codex'), 'codex');
  assert.equal(overlay.looksLikeAgent('node /home/cheol/.local/bin/codex'), true);
});

test('clipToCells truncates by terminal display width, not code-unit length', () => {
  // 10 Korean syllables = 20 cells. Fits within 24, must not be clipped.
  assert.equal(overlay.clipToCells('가나다라마바사아자차', 24), '가나다라마바사아자차');
  // Clipped result must never exceed the cell budget (wide chars + …).
  const clipped = overlay.clipToCells('가나다라마바사아자차카타파하', 12);
  const cells = [...clipped].reduce((n, ch) => {
    const cp = ch.codePointAt(0);
    return n + ((cp >= 0xac00 && cp <= 0xd7a3) ? 2 : 1);
  }, 0);
  assert.ok(cells <= 12, `clipped width ${cells} must be <= 12`);
  assert.ok(clipped.endsWith('…'));
});

test('no-task overlay fallback shows Korean status dashboard', () => {
  const ctx = {
    project: 'sample-b',
    status: 'idle',
    message: '',
    mainCommand: 'bash',
    mainCwd: '/tmp/sample-b',
    agent: '',
  };
  const lines = overlay.renderTaskOverlaySummaryLines(ctx, '(no source)', 50)
    .concat(overlay.renderNoTaskFallbackLines(ctx, '(no source)', 50));
  const body = lines.join('\n');
  assert.match(body, /상태판/);
  assert.match(body, /대기\(idle\)/);
  assert.match(body, /작업 목록/);
  assert.match(body, /없음/);
  assert.match(body, /TODO\.md \/ Claude \/ Codex \/ omx 작업 파일 없음/);
});

test('overlay text clipping is deterministic', () => {
  assert.equal(overlay.clipDisplayText('abcdef', 4), 'abc…');
  assert.equal(overlay.clipDisplayText('abc', 4), 'abc');
});

test('responsive layout uses compact stable widths on small screens', () => {
  const p = overlay.computeResponsiveLayout(80, 24, 26, { hasRight: true, wantSub: true });
  assert.equal(p.mode, 'small');
  assert.equal(p.sidebarWidth, 20);
  assert.equal(p.subWidth, 0);
  assert.ok(p.mainWidth >= 36);
  assert.ok(p.rightWidth >= 16);
});

test('responsive layout keeps full auxiliary column on wide screens', () => {
  const p = overlay.computeResponsiveLayout(260, 45, 26, { hasRight: true, wantSub: true });
  assert.equal(p.mode, 'wide');
  assert.equal(p.sidebarWidth, 26);
  assert.ok(p.subWidth >= 40);
  assert.ok(p.mainWidth > p.subWidth);
  assert.ok(p.rightWidth >= 24);
});

test('16:9 monitors stay 3-column (no sub pane); only ultrawide gets one', () => {
  // A normal 16:9 monitor is ~3.4-3.5:1 in terminal cells even at high
  // resolution where it spans many columns. It must NOT get a sub pane.
  assert.equal(overlay.isWideAspect(179, 52), false);   // 3.44:1, 16:9
  assert.equal(overlay.isWideAspect(240, 67), false);   // 3.58:1, high-res 16:9
  const wide169 = overlay.computeResponsiveLayout(179, 52, 26, { hasRight: true, wantSub: true });
  assert.equal(wide169.subWidth, 0, '16:9 must stay 3-column');
  assert.notEqual(wide169.mode, 'wide');

  // Genuine ultrawide (>=4.0) earns the extra far-right pane.
  assert.equal(overlay.isWideAspect(260, 45), true);    // 5.78:1, 21:9
  const ultra = overlay.computeResponsiveLayout(260, 45, 26, { hasRight: true, wantSub: true });
  assert.equal(ultra.mode, 'wide');
  assert.ok(ultra.subWidth >= 40, `expected an extra pane, got subWidth=${ultra.subWidth}`);
});

test('responsive layout collapses an existing sub pane instead of killing small-screen usability', () => {
  const p = overlay.computeResponsiveLayout(92, 28, 26, { hasRight: true, hasSub: true });
  assert.equal(p.sidebarWidth, 20);
  assert.ok(p.subWidth <= 12);
  assert.ok(p.mainWidth >= 36);
});

test('sanitizeTitle drops kitty-graphics APC blobs that leak into pane_title', () => {
  // Bare kitty-graphics payload (issue #7): collapses to empty so it can't
  // be mis-routed or echoed back as a wall of garbage.
  assert.equal(overlay.sanitizeTitle('Gm=0;CCGEEMKQNieEEEAAAA=='), '');
  assert.equal(overlay.sanitizeTitle('Ga=T,f=100,s=10;iVBORw0KGgo='), '');
  // Wrapped APC escape sequence is stripped entirely.
  assert.equal(overlay.sanitizeTitle('\x1b_Gm=0;AAAA\x1b\\'), '');
  // Raw control bytes are removed.
  assert.equal(overlay.sanitizeTitle('foo\x07\x1b[31mbar'), 'foobar');
  // Legitimate titles are preserved untouched.
  assert.equal(overlay.sanitizeTitle('nmux-linux-sidebar'), 'nmux-linux-sidebar');
  assert.equal(overlay.sanitizeTitle('myproject-status'), 'myproject-status');
  assert.equal(overlay.sanitizeTitle(''), '');
});

test('graphics-blob title resolves to main pane, not a reserved role', () => {
  const garbage = overlay.sanitizeTitle('Gm=0;x2XSXhJCCCGEEDK');
  // Empty after sanitizing → paneRoleOf returns null → treated as the main pane.
  assert.equal(overlay.paneRoleOf(garbage), null);
  // Trusted titles still route correctly.
  assert.equal(overlay.paneRoleOf('nmux-linux-sidebar'), 'sidebar');
  assert.equal(overlay.paneRoleOf('proj-status'), 'status');
});

function pane(pid, title, width, paneCmd = 'bash', extra = {}) {
  return { pid, title, width, paneCmd, ppid: pid.replace('%', ''), isSidebar: false, ...extra };
}

test('pickMainPane chooses widest role-less pane when agent overwrites main title', () => {
  const panes = [
    pane('%282', 'nmux-linux-sidebar', 26, 'node', { isSidebar: true }),
    pane('%304', '', 1),
    pane('%281', 'π: Benchmark Status Report', 120, 'gjc'),
    pane('%283', 'proj-status', 38, 'node'),
    pane('%284', 'proj-bash', 38),
    pane('%642', 'proj-sub', 189),
  ];
  assert.equal(overlay.pickMainPane(panes).pid, '%281');
});

test('orphanPanesToReap removes only collapsed idle role-less shell slivers', () => {
  const info = { panes: [
    pane('%282', 'nmux-linux-sidebar', 26, 'node', { isSidebar: true }),
    pane('%281', 'π: Benchmark Status Report', 120, 'gjc'),
    pane('%283', 'proj-status', 38, 'node'),
    pane('%284', 'proj-bash', 38),
    pane('%304', '', 1),
    pane('%777', 'scratch', 40),
    pane('%778', '', 2, 'vim'),
  ] };
  assert.deepEqual(overlay.orphanPanesToReap(info).map(p => p.pid), ['%304']);
});

test('idle bare shell detection keeps shells with child processes', () => {
  const shell = pane('%304', '', 1, 'bash', { ppid: '304' });
  const proc = {
    commands: new Map([['400', 'sleep 100']]),
    children: new Map([['304', ['400']]]),
  };
  assert.equal(overlay.paneLooksIdleBareShell(shell, proc), false);
});
test('layout lock serializes overlapping fix-layout hook runs', () => {
  let nestedRan = false;
  const outer = overlay.withLayoutLock(() => {
    assert.equal(overlay.withLayoutLock(() => { nestedRan = true; }), false);
  });
  assert.equal(outer, true);
  assert.equal(nestedRan, false, 'second reconciliation must not run while lock is held');
});


test('stale layout lock is reclaimed after interrupted fix-layout', () => {
  const before = Date.now;
  const staleNow = 1_000_000;
  Date.now = () => staleNow;
  try {
    const home = TEST_HOME;
    const lockDir = path.join(home, '.config', 'nmux-linux', '.fix-layout.lock');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.utimesSync(lockDir,
      new Date(staleNow - overlay.LAYOUT_LOCK_STALE_MS - 1),
      new Date(staleNow - overlay.LAYOUT_LOCK_STALE_MS - 1));
    let ran = false;
    assert.equal(overlay.withLayoutLock(() => { ran = true; }), true);
    assert.equal(ran, true);
    assert.equal(fs.existsSync(lockDir), false, 'lock directory should be removed after release');
  } finally {
    Date.now = before;
  }
});
