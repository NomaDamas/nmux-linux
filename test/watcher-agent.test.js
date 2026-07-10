'use strict';
// Regression guard for issue #23: a project window whose main pane runs
// `gjc` (or `gjc --resume <session-id>`) must be classified as an active
// coding agent so the watcher keeps @nmuxlinux_status fresh and the sidebar
// shows the running/coding badge.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { looksLikeAgent, findAgentPidsInPane } = require('../bin/nmux-linux');

test('looksLikeAgent recognizes gjc and gjc --resume', () => {
  assert.equal(looksLikeAgent('gjc'), true);
  assert.equal(looksLikeAgent('gjc --resume 019f4e18-3b38-7000-87e7-e18fccd4570a'), true);
  assert.equal(looksLikeAgent('/usr/local/bin/gjc'), true);
  assert.equal(looksLikeAgent('node /usr/local/lib/gjc'), true);
});

test('looksLikeAgent keeps recognizing existing agents and rejects others', () => {
  for (const bin of ['claude', 'codex', 'omx', 'gemini', 'aider', 'continue', 'cursor']) {
    assert.equal(looksLikeAgent(bin), true, `${bin} should be an agent`);
  }
  assert.equal(looksLikeAgent('bash'), false);
  assert.equal(looksLikeAgent(''), false);
  assert.equal(looksLikeAgent(null), false);
});

test('findAgentPidsInPane detects a main-pane gjc descendant', () => {
  // Shape mirrors the watcher: root pane process spawns a gjc descendant.
  const proc = {
    commands: new Map([
      ['3565692', '-bash'],
      ['1302720', 'gjc --resume 019f4e18-3b38-7000-87e7-e18fccd4570a'],
    ]),
    children: new Map([
      ['3565692', ['1302720']],
    ]),
  };
  assert.deepEqual(findAgentPidsInPane('3565692', proc), ['1302720']);
});

test('findAgentPidsInPane detects gjc as the pane root process', () => {
  const proc = {
    commands: new Map([['277', 'gjc']]),
    children: new Map(),
  };
  assert.deepEqual(findAgentPidsInPane('277', proc), ['277']);
});
