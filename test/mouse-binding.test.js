'use strict';
// Regression guards for the mouse/wheel binding failures:
//   #9  pane click → "'…/nmux-linux mouseup … ' returned 127"
//   #11 wheel-up   → returned 127 + a leaked Kitty-graphics payload
//                    arriving as a garbage argument
//
// Root cause: tmux runs `run-shell` / `display-popup` / hook commands
// through /bin/sh with a minimal PATH that excludes node's directory, so
// the binaries' `#!/usr/bin/env node` shebang failed with 127. The fix
// invokes node by absolute path and stops forwarding #{pane_title} (which
// can hold arbitrary bytes) on the binding command line.
//
// These assert on the source text because the binding strings are emitted
// from deep inside the CLI's setup path and aren't independently exported.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const nmux = require('../bin/nmux-linux');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'bin', 'nmux-linux'), 'utf8');

test('node interpreter is invoked by absolute path for tmux commands (#9/#11)', () => {
  assert.match(SRC, /const NODE_BIN = process\.execPath;/,
    'NODE_BIN must be derived from process.execPath');
  assert.match(SRC, /const NMUX_RUN = `\$\{NODE_BIN\} \$\{NMUX_BIN\}`;/,
    'NMUX_RUN must prefix the script with the node interpreter');
});

test('mouse + wheel bindings run via NMUX_RUN, never the bare env-node script (#9)', () => {
  const mouseup = SRC.match(/bind-key -T root MouseUp1Pane run-shell[^\n]*/)[0];
  const wheelUp = SRC.match(/bind-key -T root WheelUpPane [^\n]*/)[0];
  const wheelDn = SRC.match(/bind-key -T root WheelDownPane [^\n]*/)[0];
  for (const [name, line] of [['MouseUp', mouseup], ['WheelUp', wheelUp], ['WheelDown', wheelDn]]) {
    assert.ok(line.includes('${NMUX_RUN}'),
      `${name} binding must invoke node via NMUX_RUN, got: ${line}`);
    assert.ok(!/\$\{NMUX_BIN\} (mouseup|wheel)/.test(line),
      `${name} binding must not invoke the bare env-node script: ${line}`);
  }
});

test('mouse + wheel bindings do not forward #{pane_title} on the command line (#11)', () => {
  const mouseup = SRC.match(/bind-key -T root MouseUp1Pane run-shell[^\n]*/)[0];
  const wheelUp = SRC.match(/bind-key -T root WheelUpPane [^\n]*/)[0];
  const wheelDn = SRC.match(/bind-key -T root WheelDownPane [^\n]*/)[0];
  for (const [name, line] of [['MouseUp', mouseup], ['WheelUp', wheelUp], ['WheelDown', wheelDn]]) {
    assert.ok(!line.includes('#{pane_title}'),
      `${name} binding must resolve the title in-process, not pass #{pane_title}: ${line}`);
    assert.ok(line.includes('#{pane_id}'),
      `${name} binding must still pass the safe #{pane_id}: ${line}`);
  }
});

test('wheel-up on the main pane enters copy-mode natively, without a node spawn', () => {
  // Perf: routing every wheel tick through `run-shell node …` cost a ~150ms
  // node cold start before copy-mode opened. Only sidebar/status panes go
  // through node now; the common panes use tmux's native copy-mode -e.
  const wheelUp = SRC.match(/bind-key -T root WheelUpPane [^\n]*/)[0];
  assert.ok(wheelUp.includes('copy-mode -e'),
    `WheelUp must fall back to native copy-mode for the hot path: ${wheelUp}`);
  assert.ok(/if-shell -F "\$\{wheelSpecialCond\}"/.test(wheelUp),
    'WheelUp must gate the node route behind the sidebar/status condition');
});

test('the new-project popup execs node by absolute path (#10)', () => {
  // The display-popup -E shell also runs with the minimal PATH, so the
  // submit `exec` must not rely on the env-node shebang either.
  assert.match(SRC,
    /exec \$\{shQuote\(NODE_BIN\)\} \$\{shQuote\(NMUX_BIN\)\} open/,
    'new-project popup must exec node by absolute path');
});

test('finishing a manual border drag re-pins the fixed panes via fix-layout (#13)', () => {
  // Sidebar / right (progress) / sub widths are fixed; only main is meant to
  // be user-resizable. A border-drag-end must converge the layout so the
  // auxiliary text areas do not stay shifted after a drag. MouseDragEnd1Border
  // is a one-shot user gesture (fix-layout's own resize-pane never emits it),
  // so it cannot recurse into a hook-storm the way after-resize-pane would.
  const drag = SRC.match(/bind-key -T root MouseDragEnd1Border[^\n]*/);
  assert.ok(drag, 'a MouseDragEnd1Border binding must exist');
  assert.ok(drag[0].includes('${NMUX_RUN}') && drag[0].includes('fix-layout'),
    `border-drag binding must run fix-layout via NMUX_RUN: ${drag[0]}`);
  assert.doesNotMatch(SRC, /set-hook -g after-resize-pane/,
    'after-resize-pane must not be hooked (it storms from fix-layout resizes)');
});

test('watcher classifies gjc as an active coding agent (#23)', () => {
  assert.equal(nmux.looksLikeAgent('gjc'), true);
  assert.equal(nmux.looksLikeAgent('/home/cheol/.local/bin/gjc --resume abc'), true);
  assert.equal(nmux.agentNameFromCmdline('gjc --resume abc'), 'gjc');
});

test('watcher classifies supported coding agents, not only gjc', () => {
  for (const [cmdline, name] of [
    ['claude --resume abc', 'claude'],
    ['/usr/local/bin/codex exec task', 'codex'],
    ['omx resume xyz', 'omx'],
    ['gemini -p prompt', 'gemini'],
    ['aider --model foo', 'aider'],
    ['continue --help', 'continue'],
    ['cursor --wait .', 'cursor'],
  ]) {
    assert.equal(nmux.looksLikeAgent(cmdline), true, `${cmdline} should be recognized`);
    assert.equal(nmux.agentNameFromCmdline(cmdline), name);
  }
});

test('watcher samples agent CPU before prompt-ready heuristics', () => {
  const cpuLoop = SRC.indexOf('CPU delta on any recognized coding-agent process');
  const promptGate = SRC.indexOf('const promptReady = gjcPromptReadyInWindow');
  assert.ok(cpuLoop >= 0, 'CPU activity block must be present');
  assert.ok(promptGate > cpuLoop, 'prompt-ready heuristic must run after CPU activity sampling');
  assert.match(SRC, /PROMPT_READY_CPU_ACTIVE_THRESHOLD = 180/,
    'prompt-ready panes need a stronger CPU signal to avoid heartbeat false-running');
});

test('gjc prompt-ready detection ignores idle status redraw but not active work', () => {
  assert.equal(nmux.isGjcPromptReadyText(`
 gajae
 작업 끝.
 ┌────────────────────────┐
 │ > Type your message... │
 └────────────────────────┘
`), true);

  assert.equal(nmux.isGjcPromptReadyText(`
 ⏳ Bash: $ sleep 180
 ┌────────────────────────┐
 │ > Type your message... │
 └────────────────────────┘
`), false);

  assert.equal(nmux.isGjcPromptReadyText(`
 ⠙ Read the bash-rejection test. ⟦esc⟧
 ┌────────────────────────┐
 │ > Type your message... │
 └────────────────────────┘
`), false);
});

test('gjc prompt-ready ignores stale active markers before latest forge banner', () => {
  const text = `
 ⠹ Auto-handoff… (esc to cancel)
 │ > Type your message... │

╭─── gjc v0.4.3 · GJC forge ─────────────────────╮
│ [ ⬢ Claude Opus 4.8 via Nomadamas ]            │
╰────────────────────────────────────────────────╯

 gajae
 I do not have any previous task to resume.
 ⬢ Opus 4.8 via Nomadamas · ◒ med / 📁 ~/projects/x ─ ◫ 11.1%/300K ⟲
┌────────────────────────┐
│ > Type your message... │
└────────────────────────┘
`;
  assert.equal(nmux.currentGjcScreenText(text).includes('Auto-handoff…'), false);
  assert.equal(nmux.isGjcPromptReadyText(text), true);
});
