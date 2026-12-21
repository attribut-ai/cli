'use strict';

// CODEX COLLECTOR TEST — the hook-context path for Codex: buildCodexEnvelopeFromHook
// tags openai/codex, resolves the rollout from transcript_path, stamps device_uuid
// + reason, and validates; and the CLI dry-run path suppresses a subagent child.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { spawnSync } = require('node:child_process');

process.env.ATTRIBUT_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'attribut-codex-'));

const collector = require('../src/collector.cjs');

const FIX_DIR = path.join(__dirname, 'fixtures', 'codex');
const PARENT = path.join(FIX_DIR, 'rollout.jsonl');
const CHILD = path.join(FIX_DIR, 'subagent.jsonl');
const COLLECTOR = path.resolve(__dirname, '..', 'src', 'collector.cjs');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test('agentForProvider maps openai → codex', () => {
  assert.strictEqual(collector.agentForProvider('openai'), 'codex');
});

test('buildCodexEnvelopeFromHook produces a valid openai/codex envelope', () => {
  const prev = process.env.CODEX_SESSIONS_DIR;
  process.env.CODEX_SESSIONS_DIR = FIX_DIR;
  try {
    const hook = {
      hook_event_name: 'Stop',
      session_id: '00000000-0000-7000-8000-000000000001',
      transcript_path: PARENT,
      cwd: '/hook/cwd/repo',
      reason: 'end_turn',
    };
    const env = collector.buildCodexEnvelopeFromHook(hook, { trigger: 'stop', source: 'cli' });
    assert.strictEqual(env.provider, 'openai');
    assert.strictEqual(env.tool, 'codex');
    assert.strictEqual(env._trigger, 'stop');
    assert.strictEqual(env.payload.sessionId, '00000000-0000-7000-8000-000000000001');
    assert.strictEqual(env.payload.repo, '/hook/cwd/repo'); // hook cwd overrides
    assert.strictEqual(env.payload.codex.reason, 'end_turn');
    assert.strictEqual(env.payload.codex.remoteSessionId, null);
    assert.strictEqual(env._isCloud, false);
    assert.ok(UUID_RE.test(env.payload.device_uuid));
    // subagent folded in (CODEX_SESSIONS_DIR points at the fixtures dir)
    assert.strictEqual(env.payload.codex.subagents.length, 1);
  } finally {
    if (prev === undefined) delete process.env.CODEX_SESSIONS_DIR;
    else process.env.CODEX_SESSIONS_DIR = prev;
  }
});

// Spawn the collector CLI with a hook JSON on stdin (mirrors e2e.test.cjs).
function run(args, { input, env = {} }) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cli-'));
  return spawnSync('node', [COLLECTOR, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ATTRIBUT_CONFIG_DIR: configDir, CODEX_SESSIONS_DIR: FIX_DIR, ...env },
  });
}

test('dry-run Stop builds a codex envelope on stdout', () => {
  const hook = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: '00000000-0000-7000-8000-000000000001',
    transcript_path: PARENT,
    cwd: '/repo',
  });
  const res = run(['--provider', 'openai', '--dry-run'], { input: hook });
  assert.strictEqual(res.status, 0);
  const env = JSON.parse(res.stdout);
  assert.strictEqual(env.provider, 'openai');
  assert.strictEqual(env.tool, 'codex');
  assert.strictEqual(env.payload.tokens_in, 4600); // parent 600 + child 4000
});

test('a subagent child hook is SUPPRESSED (no post) on the hot path', () => {
  // Non-dry-run, no token → if it tried to post it would log a token error. A
  // suppressed child returns 0 with the suppression log and never builds/POSTs.
  const hook = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: '00000000-0000-7000-8000-000000000002',
    transcript_path: CHILD,
    cwd: '/repo',
  });
  const res = run(['--provider', 'openai'], { input: hook });
  assert.strictEqual(res.status, 0);
  assert.match(res.stderr, /suppressing codex subagent child/);
  assert.ok(!/could not build codex envelope/.test(res.stderr));
});

test('unresolvable rollout fails quietly (exit 0), never blocks the session', () => {
  const hook = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: 'no-such-session-id-anywhere',
    cwd: '/repo',
  });
  const res = run(['--provider', 'openai'], { input: hook, env: { CODEX_SESSIONS_DIR: os.tmpdir() } });
  assert.strictEqual(res.status, 0);
  assert.match(res.stderr, /could not resolve codex rollout/);
});

const codexParser = require('../src/parser/codex.cjs');

test('guardian/other subagent rollouts are classified as subagents and skipped by listSessionRollouts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-guardian-'));
  const prevS = process.env.CODEX_SESSIONS_DIR;
  const prevA = process.env.CODEX_ARCHIVED_SESSIONS_DIR;
  process.env.CODEX_SESSIONS_DIR = dir;
  delete process.env.CODEX_ARCHIVED_SESSIONS_DIR;
  try {
    const guardianFile = path.join(dir, 'rollout-guardian.jsonl');
    const mainFile = path.join(dir, 'rollout-main.jsonl');
    fs.writeFileSync(
      guardianFile,
      [
        JSON.stringify({
          timestamp: '2026-12-21T10:00:00.000Z',
          type: 'session_meta',
          payload: { id: 'g-1', cwd: '/repo', source: { subagent: { other: 'guardian' } } },
        }),
      ].join('\n')
    );
    fs.writeFileSync(
      mainFile,
      [
        JSON.stringify({
          timestamp: '2026-12-21T10:00:00.000Z',
          type: 'session_meta',
          payload: { id: 'm-1', cwd: '/repo', source: 'vscode' },
        }),
      ].join('\n')
    );
    assert.strictEqual(codexParser.isCodexSubagentRollout(guardianFile), true);
    assert.strictEqual(codexParser.isCodexSubagentRollout(mainFile), false);
    const listed = codexParser.listSessionRollouts();
    assert.deepStrictEqual(
      listed.map((r) => r.sessionId),
      ['m-1']
    );
  } finally {
    if (prevS === undefined) delete process.env.CODEX_SESSIONS_DIR;
    else process.env.CODEX_SESSIONS_DIR = prevS;
    if (prevA === undefined) delete process.env.CODEX_ARCHIVED_SESSIONS_DIR;
    else process.env.CODEX_ARCHIVED_SESSIONS_DIR = prevA;
  }
});

test('response_item agent_message counts num_turns without double-counting event_msg', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-turns-'));
  const desktopFile = path.join(dir, 'desktop.jsonl');
  fs.writeFileSync(
    desktopFile,
    [
      JSON.stringify({
        timestamp: '2026-12-21T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'd-1', cwd: '/repo', source: 'vscode' },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T10:00:01.000Z',
        type: 'response_item',
        payload: { type: 'agent_message' },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T10:00:02.000Z',
        type: 'response_item',
        payload: { type: 'agent_message' },
      }),
    ].join('\n')
  );
  const parsedDesktop = codexParser.parseCodexRollout(desktopFile, { withSubagents: false });
  assert.strictEqual(parsedDesktop.num_turns, 2);

  const bothFile = path.join(dir, 'both.jsonl');
  fs.writeFileSync(
    bothFile,
    [
      JSON.stringify({
        timestamp: '2026-12-21T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'b-1', cwd: '/repo', source: 'cli' },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T10:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message' },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T10:00:02.000Z',
        type: 'response_item',
        payload: { type: 'agent_message' },
      }),
      JSON.stringify({
        timestamp: '2026-12-21T10:00:03.000Z',
        type: 'response_item',
        payload: { type: 'agent_message' },
      }),
    ].join('\n')
  );
  const parsedBoth = codexParser.parseCodexRollout(bothFile, { withSubagents: false });
  assert.strictEqual(parsedBoth.num_turns, 1);
});

test('archived sessions dir is discovered, folded into parent subagents, and resolved', () => {
  const activeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-active-'));
  const archDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-arch-'));
  const prevS = process.env.CODEX_SESSIONS_DIR;
  const prevA = process.env.CODEX_ARCHIVED_SESSIONS_DIR;
  process.env.CODEX_SESSIONS_DIR = activeDir;
  process.env.CODEX_ARCHIVED_SESSIONS_DIR = archDir;
  try {
    const parentFile = path.join(archDir, 'rollout-parent-123.jsonl');
    const childFile = path.join(archDir, 'rollout-child-456.jsonl');
    fs.writeFileSync(
      parentFile,
      [
        JSON.stringify({
          timestamp: '2026-12-21T10:00:00.000Z',
          type: 'session_meta',
          payload: { id: 'parent-123', cwd: '/repo', source: 'vscode' },
        }),
        JSON.stringify({
          timestamp: '2026-12-21T10:00:01.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra' },
        }),
        JSON.stringify({
          timestamp: '2026-12-21T10:00:02.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50 },
            },
          },
        }),
      ].join('\n')
    );
    fs.writeFileSync(
      childFile,
      [
        JSON.stringify({
          timestamp: '2026-12-21T10:00:03.000Z',
          type: 'session_meta',
          payload: {
            id: 'child-456',
            cwd: '/repo',
            source: {
              subagent: {
                thread_spawn: { parent_thread_id: 'parent-123', depth: 1, agent_nickname: 'Rawls' },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-21T10:00:04.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 25 },
            },
          },
        }),
      ].join('\n')
    );

    const listed = codexParser.listSessionRollouts();
    assert.deepStrictEqual(
      listed.map((r) => r.sessionId),
      ['parent-123']
    );
    assert.strictEqual(
      codexParser.resolveRolloutPath({ sessionId: 'parent-123' }),
      parentFile
    );
    const parsed = codexParser.parseCodexRollout(parentFile);
    assert.strictEqual(parsed.codex.subagents.length, 1);
    assert.strictEqual(parsed.tokens_in, 1200); // parent 800 + child 400
    assert.strictEqual(parsed.tokens_out, 75); // parent 50 + child 25
  } finally {
    if (prevS === undefined) delete process.env.CODEX_SESSIONS_DIR;
    else process.env.CODEX_SESSIONS_DIR = prevS;
    if (prevA === undefined) delete process.env.CODEX_ARCHIVED_SESSIONS_DIR;
    else process.env.CODEX_ARCHIVED_SESSIONS_DIR = prevA;
  }
});
