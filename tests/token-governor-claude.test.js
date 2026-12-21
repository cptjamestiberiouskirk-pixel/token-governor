'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLAUDE_PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'token-governor-claude');
const AGY_PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'token-governor');
const SCRIPT_PATH = path.join(CLAUDE_PLUGIN_DIR, 'scripts', 'token-governor-claude.js');

const tgc = require(SCRIPT_PATH);

function assertNeverAllows(out, label = '') {
  assert.equal(typeof out, 'object', label);
  assert.notEqual(out, null, label);
  assert.equal(Array.isArray(out), false, label);
  const raw = JSON.stringify(out);
  assert.equal(raw.includes('"permissionDecision":"allow"'), false, `Must never auto-allow (${label}): ${raw}`);
  assert.equal(raw.includes('"decision":"allow"'), false, `Must never emit decision:allow (${label}): ${raw}`);
}

function assertPassThrough(out, label = '') {
  assertNeverAllows(out, label);
  assert.deepEqual(out, {}, `Expected pass-through {} (${label})`);
}

function assertPreReadDeny(out, label = '') {
  assertNeverAllows(out, label);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput'], label);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse', label);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', label);
  assert.equal(typeof out.hookSpecificOutput.permissionDecisionReason, 'string', label);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /^\[token-governor\] /);
}

function assertUserPromptNotice(out, label = '') {
  assertNeverAllows(out, label);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput'], label);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit', label);
  assert.equal(typeof out.hookSpecificOutput.additionalContext, 'string', label);
  assert.match(out.hookSpecificOutput.additionalContext, /^\[token-governor\] /);
}

function assertPostToolNotice(out, label = '') {
  assertNeverAllows(out, label);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput'], label);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse', label);
  assert.equal(typeof out.hookSpecificOutput.additionalContext, 'string', label);
  assert.match(out.hookSpecificOutput.additionalContext, /^\[token-governor\] /);
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tgc-test-'));
  const ws = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  const transcriptDir = path.join(root, 'claude-projects', 'demo-proj');
  const customStateDir = path.join(root, 'state-override');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(transcriptDir, { recursive: true });

  const transcriptPath = path.join(transcriptDir, 'sess-001.jsonl');
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      type: 'user',
      isSidechain: false,
      message: { role: 'user', content: 'Inspect repository' },
    }) + '\n',
    'utf8'
  );

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, ws, outside, transcriptDir, transcriptPath, customStateDir };
}

function buildLinesText(minBytes, linePrefix = 'line-row-') {
  const lines = [];
  let bytes = 0;
  let idx = 1;
  while (bytes < minBytes) {
    const line = `${linePrefix}${String(idx).padStart(5, '0')}-${'x'.repeat(45)}\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line);
    idx++;
  }
  const content = lines.join('');
  return { content, byteLength: Buffer.byteLength(content), lineCount: lines.length };
}

function runCliSync(flag, payloadObj, cwd = CLAUDE_PLUGIN_DIR) {
  const input = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
  const res = spawnSync(process.execPath, [SCRIPT_PATH, flag], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(res.status, 0, `CLI exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

test('1. CLI latency < 150 ms and NoDefaultCurrentDirectoryInExePath=1 hardening', t => {
  assert.equal(process.env.NoDefaultCurrentDirectoryInExePath, '1');
  const fx = makeFixture(t);
  const smallFile = path.join(fx.ws, 'hello.js');
  fs.writeFileSync(smallFile, 'module.exports = 1;\n', 'utf8');

  const basePayload = {
    session_id: 'sess-perf-1',
    transcript_path: fx.transcriptPath,
    cwd: fx.ws,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_use_id: 'toolu_perf_1',
    tool_input: { file_path: smallFile },
  };

  if (process.platform === 'win32') {
    const tb0 = performance.now();
    spawnSync('cmd.exe', ['/d', '/s', '/c', 'node -e ""'], { cwd: CLAUDE_PLUGIN_DIR, encoding: 'utf8' });
    const tb1 = performance.now();
    spawnSync('cmd.exe', ['/d', '/s', '/c', 'node -e ""'], { cwd: CLAUDE_PLUGIN_DIR, encoding: 'utf8' });
    const spawnBaselineMs = Math.min(tb1 - tb0, performance.now() - tb1);

    runCliSync('--pre-read', basePayload);

    let bestMs = Infinity;
    for (let i = 0; i < 3; i++) {
      const p = JSON.stringify({ ...basePayload, session_id: `sess-perf-${i + 2}` });
      const t0 = performance.now();
      const res = spawnSync(process.execPath, [SCRIPT_PATH, '--pre-read'], {
        cwd: CLAUDE_PLUGIN_DIR,
        input: p,
        encoding: 'utf8',
        timeout: 5000,
      });
      const elapsed = performance.now() - t0;
      assert.equal(res.status, 0);
      assertPassThrough(JSON.parse(res.stdout.trim()));
      if (elapsed < bestMs) bestMs = elapsed;
    }
    const ceilingMs = Math.min(250, Math.max(150, spawnBaselineMs + 60));
    assert.equal(
      bestMs < ceilingMs,
      true,
      `Expected best-of-3 < ${ceilingMs.toFixed(1)} ms, got ${bestMs.toFixed(1)} ms`
    );
  } else {
    const t0 = performance.now();
    const out = runCliSync('--pre-read', basePayload);
    const elapsed = performance.now() - t0;
    assertPassThrough(out);
    assert.equal(elapsed < 150, true, `Expected < 150 ms, got ${elapsed.toFixed(1)} ms`);
  }
});

test('2. Zero-permission-loosening invariant: PreToolUse NEVER emits permissionDecision:allow on any input', t => {
  const fx = makeFixture(t);
  const insideSmall = path.join(fx.ws, 'inside.txt');
  const outsideSmall = path.join(fx.outside, 'outside.txt');
  const insideLarge = path.join(fx.ws, 'large.txt');
  const missingFile = path.join(fx.ws, 'missing.txt');

  fs.writeFileSync(insideSmall, 'inside\n', 'utf8');
  fs.writeFileSync(outsideSmall, 'outside\n', 'utf8');
  fs.writeFileSync(insideLarge, buildLinesText(35000).content, 'utf8');

  const cases = [
    { label: 'inside small', tool_input: { file_path: insideSmall } },
    { label: 'relative inside small', tool_input: { file_path: 'inside.txt' } },
    { label: 'outside workspace small', tool_input: { file_path: outsideSmall } },
    { label: 'inside large bounded', tool_input: { file_path: insideLarge, offset: 1, limit: 200 } },
    { label: 'missing file', tool_input: { file_path: missingFile } },
    { label: 'empty tool_input', tool_input: {} },
  ];

  for (const [idx, c] of cases.entries()) {
    const out = tgc.runHook(
      ['--pre-read'],
      {
        session_id: `sess-zero-allow-${idx}`,
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_name: 'Read',
        tool_use_id: `toolu_za_${idx}`,
        tool_input: c.tool_input,
      },
      { stateDir: fx.customStateDir }
    );
    assertPassThrough(out, c.label);
  }
});

test('3. SessionStart (--session-start) delivers < 2.2 KB routing discipline for Coordinator and {} for Subagent', () => {
  const out = tgc.runHook(['--session-start'], {
    session_id: 'sess-start-1',
    hook_event_name: 'SessionStart',
    source: 'startup',
  });
  assertNeverAllows(out, 'SessionStart');
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.equal(typeof ctx, 'string');
  const byteLen = Buffer.byteLength(ctx, 'utf8');
  assert.equal(byteLen > 200 && byteLen < 2200, true, `Expected < 2200 bytes, got ${byteLen}`);
  assert.match(ctx, /< 60K/);
  assert.match(ctx, /<= 5/);
  assert.match(ctx, /< 45K/);
  assert.match(ctx, /limit <= 600/);
  assert.match(ctx, /token-governor:lean-worker/);
  assert.match(ctx, /token-governor:lean-auditor/);
  assert.match(ctx, /<= 650/);
  assert.match(ctx, /file:line/);
  assert.match(ctx, /> 8 KB/);

  const subOut = tgc.runHook(['--session-start'], {
    session_id: 'sess-start-1',
    agent_id: 'agent-worker-1',
    hook_event_name: 'SessionStart',
  });
  assert.deepEqual(subOut, {});
});

test('4. Hostile UNC, NT-device, DOS-device, ADS, NUL-byte, drive-relative, and oversized paths pass through {}', t => {
  const fx = makeFixture(t);
  const hostilePaths = [
    '\\\\evil-server\\share\\secret.txt',
    '//evil-server/share/secret.txt',
    '\\??\\C:\\Windows\\win.ini',
    '/??/C:/Windows/win.ini',
    '\\\\.\\NUL',
    '\\\\?\\C:\\Windows\\win.ini',
    'C:drive-relative.txt',
    '\\root-relative.txt',
    '/root-relative.txt',
    path.join(fx.ws, 'CON'),
    path.join(fx.ws, 'NUL.txt'),
    path.join(fx.ws, 'COM1.log'),
    path.join(fx.ws, 'LPT9'),
    `${path.join(fx.ws, 'file.txt')}:hidden_ads`,
    `${path.join(fx.ws, 'trailingdot.')}`,
    `${path.join(fx.ws, 'trailingspace ')}`,
    `${path.join(fx.ws, 'bad\x00nul.txt')}`,
    path.join(fx.ws, 'a'.repeat(4100)),
  ];

  for (const badPath of hostilePaths) {
    const out = tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-hostile',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_name: 'Read',
        tool_use_id: 'toolu_hostile',
        tool_input: { file_path: badPath },
      },
      { platform: 'win32', stateDir: fx.customStateDir }
    );
    assertPassThrough(out, badPath);
  }
});

test('5. Symlinks, directory junctions, junc/.. traversals, and TOCTOU (dev, ino) swaps pass through {}', t => {
  const fx = makeFixture(t);
  const targetFile = path.join(fx.ws, 'plain.txt');
  fs.writeFileSync(targetFile, buildLinesText(35000).content, 'utf8');

  // File symlink mock
  const fsSymlinkFile = {
    ...fs,
    lstatSync(p, opts) {
      const st = fs.lstatSync(p, opts);
      if (path.resolve(p).toLowerCase() === path.resolve(targetFile).toLowerCase()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          isSymbolicLink: () => true,
        });
      }
      return st;
    },
  };
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-sym-1',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_sym1',
        tool_input: { file_path: targetFile },
      },
      { fs: fsSymlinkFile, stateDir: fx.customStateDir }
    ),
    'file symlink'
  );

  // Intermediate directory junction/symlink traversed via junc/..
  const fakeJunc = path.join(fx.ws, 'fake-junc');
  fs.mkdirSync(fakeJunc, { recursive: true });
  const fsJuncTraverse = {
    ...fs,
    lstatSync(p, opts) {
      const st = fs.lstatSync(p, opts);
      if (path.resolve(p).toLowerCase() === path.resolve(fakeJunc).toLowerCase()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          isSymbolicLink: () => true,
        });
      }
      return st;
    },
  };
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-sym-2',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_sym2',
        tool_input: { file_path: `${fakeJunc}${path.sep}..${path.sep}plain.txt` },
      },
      { fs: fsJuncTraverse, stateDir: fx.customStateDir }
    ),
    'junc/.. traversal'
  );

  // TOCTOU inode swap between lstatSync and fstatSync
  const fsInodeSwap = {
    ...fs,
    fstatSync(fd, opts) {
      const st = fs.fstatSync(fd, opts);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        ino: opts && opts.bigint ? st.ino + 777n : st.ino + 777,
      });
    },
  };
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-sym-3',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_sym3',
        tool_input: { file_path: targetFile },
      },
      { fs: fsInodeSwap, stateDir: fx.customStateDir }
    ),
    'TOCTOU inode swap'
  );
});

test('6. Coordinator (!agent_id) exact 32000/32001-byte boundary and 600-line limit guard', t => {
  const fx = makeFixture(t);
  const exact32000 = path.join(fx.ws, 'exact-32000.ts');
  const over32001 = path.join(fx.ws, 'over-32001.ts');
  const row80 = 'x'.repeat(79) + '\n';
  fs.writeFileSync(exact32000, row80.repeat(400), 'utf8');
  fs.writeFileSync(over32001, row80.repeat(400) + 'z', 'utf8');

  // 32,000 bytes passes without limit
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-coord-bounds',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_cb_0',
        tool_input: { file_path: exact32000 },
      },
      { stateDir: fx.customStateDir }
    ),
    'exact 32000'
  );

  const callLarge = (id, extra) =>
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-coord-bounds',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: id,
        tool_input: { file_path: over32001, ...extra },
      },
      { stateDir: fx.customStateDir }
    );

  // Unbounded -> deny with exact byte & line counts
  const unb = callLarge('toolu_cb_1', {});
  assertPreReadDeny(unb, 'unbounded 32001');
  assert.match(unb.hookSpecificOutput.permissionDecisionReason, /over-32001\.ts is 32001 bytes \(401 lines\)\./);
  assert.match(unb.hookSpecificOutput.permissionDecisionReason, /max 600-line span, e\.g\. offset: 1, limit: 600/);

  // offset without limit -> deny
  assertPreReadDeny(callLarge('toolu_cb_2', { offset: 10 }), 'offset without limit');

  // limit > 600 -> deny
  assertPreReadDeny(callLarge('toolu_cb_3', { offset: 1, limit: 601 }), 'limit 601');

  // limit <= 0, negative offset < 0, or non-integer offset -> deny
  assertPreReadDeny(callLarge('toolu_cb_4', { offset: 1, limit: 0 }), 'limit 0');
  assertPreReadDeny(callLarge('toolu_cb_5', { offset: -1, limit: 200 }), 'offset -1');
  assertPreReadDeny(callLarge('toolu_cb_6', { offset: -5, limit: 100 }), 'negative offset -5');
  assertPreReadDeny(callLarge('toolu_cb_6b', { offset: 'abc', limit: 100 }), 'non-integer offset');

  // non-empty pages on text file -> deny
  assertPreReadDeny(callLarge('toolu_cb_7', { offset: 1, limit: 100, pages: '1-5' }), 'pages on text');

  // offset: 0 + limit: 200 -> allowed on > 32 KB text file and normalizes to normOffset = 1!
  assertPassThrough(callLarge('toolu_cb_off0', { offset: 0, limit: 200 }), 'offset 0 with limit 200');
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-coord-bounds',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_cb_off0',
      tool_input: { file_path: over32001, offset: 0, limit: 200 },
      tool_response: { type: 'text' },
    },
    { stateDir: fx.customStateDir }
  );
  // Both { offset: 1, limit: 200 } and { limit: 200 } share the exact same duplicate-read key as { offset: 0, limit: 200 }!
  const dupOff1 = callLarge('toolu_cb_off1_dup', { offset: 1, limit: 200 });
  assertPreReadDeny(dupOff1, 'offset 1 duplicates offset 0');
  assert.match(dupOff1.hookSpecificOutput.permissionDecisionReason, /lines 1-200 \(offset: 1, limit: 200\)/);
  const dupOmit = callLarge('toolu_cb_omit_dup', { limit: 200 });
  assertPreReadDeny(dupOmit, 'omitted offset duplicates offset 0');

  // omitted offset (defaults to 1) + limit: 600 -> passes {}
  assertPassThrough(callLarge('toolu_cb_8', { limit: 600 }), 'omitted offset with limit 600');

  // explicit offset: 50 + limit: 300 -> passes {}
  assertPassThrough(callLarge('toolu_cb_9', { offset: 50, limit: 300 }), 'offset 50 limit 300');
});

test('7. Subagent (Boolean(payload.agent_id)) 36000-byte / 800-line thresholds and isolated per-agent read ledger', t => {
  const fx = makeFixture(t);
  const file34k = path.join(fx.ws, 'worker-34k.js');
  const file40k = path.join(fx.ws, 'worker-40k.js');
  const sharedSmall = path.join(fx.ws, 'shared.js');
  fs.writeFileSync(file34k, buildLinesText(34000).content, 'utf8');
  fs.writeFileSync(file40k, buildLinesText(40000).content, 'utf8');
  fs.writeFileSync(sharedSmall, 'const x = 42;\n', 'utf8');

  // Coordinator denies 34 KB unbounded; Subagent allows 34 KB (<= 36 KB) unbounded
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-role-1',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_c34',
        tool_input: { file_path: file34k },
      },
      { stateDir: fx.customStateDir }
    )
  );

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-role-1',
        agent_id: 'subagent-worker-1',
        agent_type: 'token-governor:lean-worker',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_s34',
        tool_input: { file_path: file34k },
      },
      { stateDir: fx.customStateDir }
    )
  );

  // Subagent denies 40 KB unbounded and limit 801, passes limit 800
  const s40Unb = tgc.runHook(
    ['--pre-read'],
    {
      session_id: 'sess-role-1',
      agent_id: 'subagent-worker-1',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_s40_1',
      tool_input: { file_path: file40k },
    },
    { stateDir: fx.customStateDir }
  );
  assertPreReadDeny(s40Unb);
  assert.match(s40Unb.hookSpecificOutput.permissionDecisionReason, /max 800-line span/);

  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-role-1',
        agent_id: 'subagent-worker-1',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_s40_2',
        tool_input: { file_path: file40k, offset: 1, limit: 801 },
      },
      { stateDir: fx.customStateDir }
    )
  );

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-role-1',
        agent_id: 'subagent-worker-1',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_s40_3',
        tool_input: { file_path: file40k, offset: 1, limit: 800 },
      },
      { stateDir: fx.customStateDir }
    )
  );

  // Coordinator confirms a read of shared.js -> Subagent (isolated context) can still read shared.js once, then blocks its own repeat!
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-role-iso',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_iso_c1',
        tool_input: { file_path: sharedSmall },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-role-iso',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_iso_c1',
      tool_input: { file_path: sharedSmall },
      tool_response: { content: 'const x = 42;\n' },
    },
    { stateDir: fx.customStateDir }
  );

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-role-iso',
        agent_id: 'subagent-auditor-9',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_iso_s1',
        tool_input: { file_path: sharedSmall },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-role-iso',
      agent_id: 'subagent-auditor-9',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_iso_s1',
      tool_input: { file_path: sharedSmall },
      tool_response: { content: 'const x = 42;\n' },
    },
    { stateDir: fx.customStateDir }
  );

  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-role-iso',
        agent_id: 'subagent-auditor-9',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_iso_s2',
        tool_input: { file_path: sharedSmall },
      },
      { stateDir: fx.customStateDir }
    )
  );
});

test('8. Numeric-string and default-offset normalization for duplicate-read keys', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'norm.ts');
  fs.writeFileSync(file, buildLinesText(35000).content, 'utf8');

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-norm',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_n1',
        tool_input: { file_path: file, offset: '1', limit: '250' },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-norm',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_n1',
      tool_input: { file_path: file, offset: '1', limit: '250' },
      tool_response: { type: 'text' },
    },
    { stateDir: fx.customStateDir }
  );

  // Omitted offset (defaults to 1) + integer limit: 250 -> denied as duplicate!
  const dup = tgc.runHook(
    ['--pre-read'],
    {
      session_id: 'sess-norm',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_n2',
      tool_input: { file_path: file, limit: 250 },
    },
    { stateDir: fx.customStateDir }
  );
  assertPreReadDeny(dup);
  assert.match(dup.hookSpecificOutput.permissionDecisionReason, /lines 1-250 \(offset: 1, limit: 250\)/);
  assert.match(dup.hookSpecificOutput.permissionDecisionReason, /SHA-256 [0-9a-f]{8}/);

  // offset: 0 and offset: "0" also normalize to normOffset = 1!
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-norm',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_n3',
        tool_input: { file_path: file, offset: 0, limit: 250 },
      },
      { stateDir: fx.customStateDir }
    ),
    'offset 0 matches offset 1'
  );
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-norm',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_n4',
        tool_input: { file_path: file, offset: '0', limit: '250' },
      },
      { stateDir: fx.customStateDir }
    ),
    'offset "0" matches offset 1'
  );
});

test('9. Binary/media extensions, NUL-byte sniffing, PDF page ranges, and .svg XML text gating', t => {
  const fx = makeFixture(t);
  const exemptExts = [
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.zip', '.gz', '.tar', '.7z',
    '.ico', '.woff', '.woff2', '.ttf', '.eot', '.mp3', '.mp4', '.wav', '.wasm',
    '.exe', '.dll', '.so', '.dylib',
  ];

  for (const [idx, ext] of exemptExts.entries()) {
    const fp = path.join(fx.ws, `asset-${idx}${ext}`);
    fs.writeFileSync(fp, Buffer.alloc(38000, 0x41));
    assertPassThrough(
      tgc.runHook(
        ['--pre-read'],
        {
          session_id: 'sess-bin',
          transcript_path: fx.transcriptPath,
          cwd: fx.ws,
          tool_use_id: `toolu_bin_${idx}`,
          tool_input: { file_path: fp },
        },
        { stateDir: fx.customStateDir }
      ),
      `exempt ${ext}`
    );
  }

  // Unknown extension with 0x00 byte in first 8 KB -> exempt from line limit
  const nulBlob = path.join(fx.ws, 'custom.binblob');
  const buf = Buffer.alloc(38000, 0x42);
  buf[512] = 0x00;
  fs.writeFileSync(nulBlob, buf);
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-bin',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_nul_1',
        tool_input: { file_path: nulBlob },
      },
      { stateDir: fx.customStateDir }
    ),
    'NUL byte sniffed'
  );

  // PDF with pages: "1-5" confirmed -> pages: "1-5" denied, pages: "6-10" allowed, negative pages "-1-5" denied
  const pdfFile = path.join(fx.ws, 'spec.pdf');
  fs.writeFileSync(pdfFile, Buffer.alloc(40000, 0x50));
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-pdf',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_pdf_1',
        tool_input: { file_path: pdfFile, pages: '1-5' },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-pdf',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_pdf_1',
      tool_input: { file_path: pdfFile, pages: '1-5' },
      tool_response: { ok: true },
    },
    { stateDir: fx.customStateDir }
  );
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-pdf',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_pdf_1_dup',
        tool_input: { file_path: pdfFile, pages: '1-5' },
      },
      { stateDir: fx.customStateDir }
    )
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-pdf',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_pdf_2',
        tool_input: { file_path: pdfFile, pages: '6-10' },
      },
      { stateDir: fx.customStateDir }
    )
  );
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-pdf',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_pdf_bad',
        tool_input: { file_path: pdfFile, pages: '-1-5' },
      },
      { stateDir: fx.customStateDir }
    )
  );

  // .svg > 32 KB remains range-gated as XML text!
  const svgFile = path.join(fx.ws, 'diagram.svg');
  fs.writeFileSync(
    svgFile,
    '<svg xmlns="http://www.w3.org/2000/svg">\n' + buildLinesText(34000, '  <text>').content + '</svg>\n',
    'utf8'
  );
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-svg',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_svg_1',
        tool_input: { file_path: svgFile },
      },
      { stateDir: fx.customStateDir }
    )
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-svg',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_svg_2',
        tool_input: { file_path: svgFile, offset: 1, limit: 150 },
      },
      { stateDir: fx.customStateDir }
    )
  );
});

test('10. Two-phase pending -> confirmed, 15s pending TTL, 1-byte disk edit, and A -> B -> A revert eviction', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'stateful.txt');
  fs.writeFileSync(file, 'generation-A\n', 'utf8');

  // Pending reservation at t=1000
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-2p',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_A',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1000 }
    )
  );

  // Parallel in-flight duplicate at t=1200 (< 15000 ms) from different tool_use_id -> denied
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-2p',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_B',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1200 }
    )
  );

  // Expired pending (>= 15000 ms) at t=17000 -> pruned and allowed
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-2p',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_C',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 17000 }
    )
  );

  // PostToolUse confirms toolu_C
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-2p',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_C',
        tool_input: { file_path: file },
        tool_response: { content: 'generation-A\n' },
      },
      { stateDir: fx.customStateDir, nowMs: 17100 }
    ),
    {}
  );

  // Later duplicate read denied with SHA-256 prefix and range
  const dup = tgc.runHook(
    ['--pre-read'],
    {
      session_id: 'sess-2p',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_D',
      tool_input: { file_path: file },
    },
    { stateDir: fx.customStateDir, nowMs: 900000 }
  );
  assertPreReadDeny(dup);
  assert.match(dup.hookSpecificOutput.permissionDecisionReason, /offset: 1, limit: ALL/);
  assert.match(dup.hookSpecificOutput.permissionDecisionReason, /SHA-256 [0-9a-f]{8}/);

  // 1-byte disk edit -> generation-B allowed and confirmed
  fs.writeFileSync(file, 'generation-B\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-2p',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_E',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 900100 }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-2p',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_E',
      tool_input: { file_path: file },
      tool_response: { content: 'generation-B\n' },
    },
    { stateDir: fx.customStateDir, nowMs: 900200 }
  );

  // Reverting disk content from B -> A re-allows reading A (stale generation-A evicted!)
  fs.writeFileSync(file, 'generation-A\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-2p',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_F',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 900300 }
    )
  );
});

test('11. PostToolUse error rollback and PostToolUseFailure (--post-read-failure) rollback by tool_use_id and fallback key', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'rollback.txt');
  fs.writeFileSync(file, 'retryable\n', 'utf8');

  // 11a. PostToolUseFailure rolls back pending by tool_use_id
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_fail_1',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1000 }
    )
  );
  assert.deepEqual(
    tgc.runHook(
      ['--post-read-failure'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_fail_1',
        tool_input: { file_path: file },
        error: 'User declined permission',
      },
      { stateDir: fx.customStateDir, nowMs: 1100 }
    ),
    {}
  );

  // Immediate retry succeeds!
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_fail_2',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1200 }
    )
  );

  // 11b. PostToolUse with tool_response.is_error === true rolls back pending
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_fail_2',
        tool_input: { file_path: file },
        tool_response: { is_error: true, content: 'Permission denied' },
      },
      { stateDir: fx.customStateDir, nowMs: 1300 }
    ),
    {}
  );

  // 11c. Empty tool_use_id pending reservation + PostToolUse tool_response.error string fallback rollback
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1400 }
    )
  );
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1450 }
    )
  );
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: file },
        tool_response: { error: 'ENOENT' },
      },
      { stateDir: fx.customStateDir, nowMs: 1500 }
    ),
    {}
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-rb',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_ok_after_rb',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1600 }
    )
  );
});

test('12. Default state directory lives next to transcript_path (.token-governor-state) with zero git workspace clutter', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'clean-ws.txt');
  fs.writeFileSync(file, 'clean workspace\n', 'utf8');

  // Call without opts.stateDir -> uses path.join(dirname(transcript_path), '.token-governor-state')
  assertPassThrough(
    tgc.runHook(['--pre-read'], {
      session_id: 'sess-clean-ws',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_cw_1',
      tool_input: { file_path: file },
    })
  );

  // Zero hidden state directories or files created inside fx.ws!
  assert.deepEqual(fs.readdirSync(fx.ws), ['clean-ws.txt']);

  const expectedStateFile = path.join(
    fx.transcriptDir,
    '.token-governor-state',
    '.token-governor-sess-clean-ws.json'
  );
  assert.equal(fs.existsSync(expectedStateFile), true);

  // Unsafe UNC transcript_path resolves no stateDir, yet stateless > 32 KB range guard still works!
  const bigFile = path.join(fx.ws, 'stateless-big.ts');
  fs.writeFileSync(bigFile, buildLinesText(34000).content, 'utf8');
  assertPreReadDeny(
    tgc.runHook(['--pre-read'], {
      session_id: 'sess-unc-tr',
      transcript_path: '\\\\evil\\share\\transcript.jsonl',
      cwd: fx.ws,
      tool_use_id: 'toolu_unc_1',
      tool_input: { file_path: bigFile },
    })
  );
});

test('13. PreCompact (--pre-compact) clears entries and buckets and increments compactionCount under lock', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'precompact.txt');
  fs.writeFileSync(file, 'before compact\n', 'utf8');

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-pc',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_pc_1',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-pc',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_pc_1',
      tool_input: { file_path: file },
      tool_response: { ok: true },
    },
    { stateDir: fx.customStateDir }
  );

  // Append an 85K assistant turn and trigger coord_80k bucket
  fs.appendFileSync(
    fx.transcriptPath,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_pc_85k',
        usage: {
          input_tokens: 5000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 79000,
          output_tokens: 400,
        },
      },
    }) + '\n',
    'utf8'
  );
  assertUserPromptNotice(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-pc', transcript_path: fx.transcriptPath },
      { stateDir: fx.customStateDir }
    )
  );

  // Confirmed read is currently blocked
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-pc',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_pc_2',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir }
    )
  );

  // Run --pre-compact -> clears entries={} and buckets={} and increments compactionCount
  assert.deepEqual(
    tgc.runHook(
      ['--pre-compact'],
      { session_id: 'sess-pc', transcript_path: fx.transcriptPath },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  const saved = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-pc.json'), 'utf8')
  );
  assert.deepEqual(saved.entries, {});
  assert.deepEqual(saved.buckets, {});
  assert.equal(saved.compactionCount, 1);

  // Post-compaction read is immediately allowed again!
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-pc',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_pc_3',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir }
    )
  );
});

test('14. UserPromptSubmit multi-block message.id deduplication and !isSidechain filtering', t => {
  const fx = makeFixture(t);
  const tr = path.join(fx.transcriptDir, 'multiblock.jsonl');

  // 3 content blocks of the SAME assistant turn msg_multi_1 (~42K tokens each row; summed would falsely be 126K > 80K!)
  // plus a 160K isSidechain: true row that MUST be ignored!
  const rows = [
    {
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_multi_1',
        usage: {
          input_tokens: 2000,
          cache_creation_input_tokens: 3000,
          cache_read_input_tokens: 37000,
          output_tokens: 15,
        },
      },
    },
    {
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_multi_1',
        usage: {
          input_tokens: 2000,
          cache_creation_input_tokens: 3000,
          cache_read_input_tokens: 37000,
          output_tokens: 90,
        },
      },
    },
    {
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_multi_1',
        usage: {
          input_tokens: 2000,
          cache_creation_input_tokens: 3000,
          cache_read_input_tokens: 37000,
          output_tokens: 250,
        },
      },
    },
    {
      type: 'assistant',
      isSidechain: true,
      message: {
        id: 'msg_sidechain_huge',
        usage: {
          input_tokens: 10000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 150000,
          output_tokens: 500,
        },
      },
    },
  ];
  fs.writeFileSync(tr, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const tail = tgc.scanTranscriptTail(tr);
  assert.equal(tail.latestMessageId, 'msg_multi_1');
  assert.equal(tail.tokens, 2000 + 3000 + 37000 + 250);

  // Must NOT trigger 80K notice because deduplicated total is 42,250!
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-dedup', transcript_path: tr },
      { stateDir: fx.customStateDir }
    ),
    {}
  );
});

test('15. Coordinator UserPromptSubmit (80K / 135K) vs Subagent PostToolUse (135K, agent_transcript_path & sidechain isolation)', t => {
  const fx = makeFixture(t);
  const tr = path.join(fx.transcriptDir, 'thresholds.jsonl');
  fs.writeFileSync(tr, '', 'utf8');

  const appendTurn = (msgId, cacheReadTokens, extra = {}) => {
    fs.appendFileSync(
      tr,
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        ...extra,
        message: {
          id: msgId,
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: cacheReadTokens,
            output_tokens: 500,
          },
        },
      }) + '\n',
      'utf8'
    );
  };

  // 52K -> silent
  appendTurn('msg_1', 50000);
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-th-coord', transcript_path: tr },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  // 84K -> emits coord_80k once, then silent
  appendTurn('msg_2', 82000);
  const n80 = tgc.runHook(
    ['--user-prompt'],
    { session_id: 'sess-th-coord', transcript_path: tr },
    { stateDir: fx.customStateDir }
  );
  assertUserPromptNotice(n80, 'coord 80K');
  assert.match(n80.hookSpecificOutput.additionalContext, /delegation threshold: 80K/);

  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-th-coord', transcript_path: tr },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  // 142K -> emits coord_135k once, then silent even at 420K (coexists cleanly with trailmark context-watch!)
  appendTurn('msg_3', 140000);
  const n135 = tgc.runHook(
    ['--user-prompt'],
    { session_id: 'sess-th-coord', transcript_path: tr },
    { stateDir: fx.customStateDir }
  );
  assertUserPromptNotice(n135, 'coord 135K');
  assert.match(n135.hookSpecificOutput.additionalContext, /hard orchestrator threshold: 135K/);

  appendTurn('msg_4', 420000);
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-th-coord', transcript_path: tr },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  // Drop < 65K (42K) resets buckets so re-crossing 80K fires again!
  appendTurn('msg_5', 40000);
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-th-coord', transcript_path: tr },
      { stateDir: fx.customStateDir }
    ),
    {}
  );
  appendTurn('msg_6', 85000);
  const n80Again = tgc.runHook(
    ['--user-prompt'],
    { session_id: 'sess-th-coord', transcript_path: tr },
    { stateDir: fx.customStateDir }
  );
  assertUserPromptNotice(n80Again, 'coord 80K after < 65K reset');

  // UserPromptSubmit is strictly Coordinator-only: returns {} when agent_id is present even at 150K!
  appendTurn('msg_7', 150000);
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-th-coord', agent_id: 'sub-worker-1', transcript_path: tr },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  // 15a. Subagent PostToolUse with dedicated agent_transcript_path (different from parent transcript_path):
  // Counts assistant rows regardless of isSidechain / omitted agentId, prefers agent_transcript_path for default stateDir,
  // promotes Read entry + persists sub_135k under lock (Write-Before-Inject), and debounces subsequent PostToolUse calls!
  const subDir = path.join(fx.transcriptDir, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const agentTr = path.join(subDir, 'agent-sub-ded.jsonl');
  const subFileA = path.join(fx.ws, 'sub-read-a.js');
  const subFileB = path.join(fx.ws, 'sub-read-b.js');
  const subFileC = path.join(fx.ws, 'sub-read-c.js');
  fs.writeFileSync(subFileA, 'const a = 1;\n', 'utf8');
  fs.writeFileSync(subFileB, 'const b = 2;\n', 'utf8');
  fs.writeFileSync(subFileC, 'const c = 3;\n', 'utf8');

  // Dedicated subagent transcript at 87K (< 135K) -> PostToolUse returns {} while parent `tr` is at 152K!
  fs.writeFileSync(
    agentTr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'sub_ded_87k',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 85000,
          output_tokens: 200,
        },
      },
    }) + '\n',
    'utf8'
  );

  assertPassThrough(
    tgc.runHook(['--pre-read'], {
      agent_id: 'sub-ded-1',
      transcript_path: tr,
      agent_transcript_path: agentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_sd_1',
      tool_input: { file_path: subFileA },
    })
  );
  assert.deepEqual(
    tgc.runHook(['--post-read'], {
      agent_id: 'sub-ded-1',
      transcript_path: tr,
      agent_transcript_path: agentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_sd_1',
      tool_input: { file_path: subFileA },
      tool_response: { content: 'const a = 1;\n' },
    }),
    {}
  );

  // State file resolved under dirname(agent_transcript_path)/.token-governor-state/
  assert.equal(fs.existsSync(path.join(subDir, '.token-governor-state')), true);

  // Dedicated subagent crosses 135K (142K, with isSidechain: true and no agentId field)
  fs.appendFileSync(
    agentTr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      message: {
        id: 'sub_ded_142k',
        usage: {
          input_tokens: 1500,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 140000,
          output_tokens: 300,
        },
      },
    }) + '\n',
    'utf8'
  );

  // Write-Before-Inject check on PostToolUse: if renameSync fails, suppresses sub_135k injection to {}
  const fsSubRenameFail = {
    ...fs,
    renameSync() {
      const err = new Error('EXDEV');
      err.code = 'EXDEV';
      throw err;
    },
  };
  assertPassThrough(
    tgc.runHook(['--pre-read'], {
      agent_id: 'sub-ded-1',
      transcript_path: tr,
      agent_transcript_path: agentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_sd_2',
      tool_input: { file_path: subFileB },
    })
  );
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        agent_id: 'sub-ded-1',
        transcript_path: tr,
        agent_transcript_path: agentTr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sd_2',
        tool_input: { file_path: subFileB },
        tool_response: { content: 'const b = 2;\n' },
      },
      { fs: fsSubRenameFail }
    ),
    {}
  );

  // Clean save succeeds: promotes Read entry AND emits PostToolUse sub_135k stage-split notice once!
  const subNotice = tgc.runHook(['--post-read'], {
    agent_id: 'sub-ded-1',
    transcript_path: tr,
    agent_transcript_path: agentTr,
    cwd: fx.ws,
    tool_use_id: 'toolu_sd_2',
    tool_input: { file_path: subFileB },
    tool_response: { content: 'const b = 2;\n' },
  });
  assertPostToolNotice(subNotice, 'dedicated subagent 135K on PostToolUse');
  assert.match(subNotice.hookSpecificOutput.additionalContext, /stage-split threshold: 135K/);

  // Confirmed read of subFileB is now blocked as duplicate
  assertPreReadDeny(
    tgc.runHook(['--pre-read'], {
      agent_id: 'sub-ded-1',
      transcript_path: tr,
      agent_transcript_path: agentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_sd_2_dup',
      tool_input: { file_path: subFileB },
    })
  );

  // Subsequent PostToolUse on subFileC is debounced to {}
  assertPassThrough(
    tgc.runHook(['--pre-read'], {
      agent_id: 'sub-ded-1',
      transcript_path: tr,
      agent_transcript_path: agentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_sd_3',
      tool_input: { file_path: subFileC },
    })
  );
  assert.deepEqual(
    tgc.runHook(['--post-read'], {
      agent_id: 'sub-ded-1',
      transcript_path: tr,
      agent_transcript_path: agentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_sd_3',
      tool_input: { file_path: subFileC },
      tool_response: { content: 'const c = 3;\n' },
    }),
    {}
  );

  // 15b. Subagent fallback to shared parent transcript_path (agent_transcript_path absent):
  // MUST ignore parent isSidechain:false (152K) AND other subagents' isSidechain:true rows (165K),
  // counting ONLY rows with isSidechain === true && row.agentId === payload.agent_id!
  appendTurn('msg_other_sub_165k', 163000, { isSidechain: true, agentId: 'other-sub-99' });
  appendTurn('msg_this_sub_45k', 43000, { isSidechain: true, agentId: 'sub-shared-7' });

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-th-coord',
        agent_id: 'sub-shared-7',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sh_1',
        tool_input: { file_path: subFileA },
      },
      { stateDir: fx.customStateDir }
    )
  );
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-th-coord',
        agent_id: 'sub-shared-7',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sh_1',
        tool_input: { file_path: subFileA },
        tool_response: { content: 'const a = 1;\n' },
      },
      { stateDir: fx.customStateDir }
    ),
    {},
    'Shared transcript subagent at 45K must NOT count parent 152K or other-sub 165K rows'
  );

  // Now matching sidechain row for sub-shared-7 crosses 135K (144K) -> fires once, then debounces!
  appendTurn('msg_this_sub_144k', 142000, { isSidechain: true, agentId: 'sub-shared-7' });
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-th-coord',
        agent_id: 'sub-shared-7',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sh_2',
        tool_input: { file_path: subFileB },
      },
      { stateDir: fx.customStateDir }
    )
  );
  const sharedSubNotice = tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-th-coord',
      agent_id: 'sub-shared-7',
      transcript_path: tr,
      cwd: fx.ws,
      tool_use_id: 'toolu_sh_2',
      tool_input: { file_path: subFileB },
      tool_response: { content: 'const b = 2;\n' },
    },
    { stateDir: fx.customStateDir }
  );
  assertPostToolNotice(sharedSubNotice, 'shared transcript subagent 135K');
  assert.match(sharedSubNotice.hookSpecificOutput.additionalContext, /~144K tokens \(stage-split threshold: 135K\)/);

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-th-coord',
        agent_id: 'sub-shared-7',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sh_3',
        tool_input: { file_path: subFileC },
      },
      { stateDir: fx.customStateDir }
    )
  );
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-th-coord',
        agent_id: 'sub-shared-7',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sh_3',
        tool_input: { file_path: subFileC },
        tool_response: { content: 'const c = 3;\n' },
      },
      { stateDir: fx.customStateDir }
    ),
    {}
  );
});

test('16. Transcript compact_boundary and isCompactSummary reset once and escalate 256 KB -> 1 MB tail scan', t => {
  const fx = makeFixture(t);
  const tr = path.join(fx.transcriptDir, 'compact-boundary.jsonl');
  const file = path.join(fx.ws, 'after-cb.txt');
  fs.writeFileSync(file, 'unchanged body\n', 'utf8');

  // Seed 150K pre-compaction turn + confirmed read + 135K bucket
  fs.writeFileSync(
    tr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_pre_cmp',
        usage: {
          input_tokens: 2000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 148000,
          output_tokens: 500,
        },
      },
    }) + '\n',
    'utf8'
  );

  assertUserPromptNotice(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-cb', transcript_path: tr },
      { stateDir: fx.customStateDir }
    )
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-cb',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_cb_r1',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-cb',
      transcript_path: tr,
      cwd: fx.ws,
      tool_use_id: 'toolu_cb_r1',
      tool_input: { file_path: file },
      tool_response: { ok: true },
    },
    { stateDir: fx.customStateDir }
  );

  // Append paired compact_boundary + isCompactSummary + > 256 KB (310 KB) post-compaction user prompt
  fs.appendFileSync(
    tr,
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }) +
      '\n' +
      JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        message: { role: 'user', content: 'Compacted summary' },
      }) +
      '\n' +
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        message: { role: 'user', content: 'P'.repeat(310000) },
      }) +
      '\n',
    'utf8'
  );

  // Right after compaction: pre-compaction 150.5K assistant turn is ignored (tokens = 0) AND buckets/entries reset once!
  const tailAfterCmp = tgc.scanTranscriptTail(tr);
  assert.equal(tailAfterCmp.tokens, 0);
  assert.equal(tailAfterCmp.hasAssistantUsage, false);
  assert.equal(tailAfterCmp.compactMarker.length > 0, true);

  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-cb', transcript_path: tr },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  // Pre-compaction read was cleared, so reading `file` post-compaction is allowed once, then blocked on repeat!
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-cb',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_cb_r2',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-cb',
      transcript_path: tr,
      cwd: fx.ws,
      tool_use_id: 'toolu_cb_r2',
      tool_input: { file_path: file },
      tool_response: { ok: true },
    },
    { stateDir: fx.customStateDir }
  );

  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-cb',
        transcript_path: tr,
        cwd: fx.ws,
        tool_use_id: 'toolu_cb_r3',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir }
    )
  );
});

test('17. Strict Write-Before-Inject safety and stale .lock (> 2.5s) eviction', t => {
  const fx = makeFixture(t);
  fs.appendFileSync(
    fx.transcriptPath,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_wbi_95k',
        usage: {
          input_tokens: 5000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 90000,
          output_tokens: 300,
        },
      },
    }) + '\n',
    'utf8'
  );

  // 17a. Blocked stateDir (regular file where stateDir points) -> suppresses injection to {}
  const blockerFile = path.join(fx.root, 'file-blocking-dir');
  fs.writeFileSync(blockerFile, 'not a dir', 'utf8');
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-wbi-1', transcript_path: fx.transcriptPath },
      { stateDir: blockerFile }
    ),
    {}
  );

  // 17b. Simulated renameSync failure -> suppresses injection to {} and leaves zero .tmp files
  const fsRenameFail = {
    ...fs,
    renameSync() {
      const err = new Error('EXDEV');
      err.code = 'EXDEV';
      throw err;
    },
  };
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-wbi-rename', transcript_path: fx.transcriptPath },
      { fs: fsRenameFail, stateDir: fx.customStateDir }
    ),
    {}
  );
  const leftovers = fs
    .readdirSync(fx.customStateDir)
    .filter(name => name.includes('sess-wbi-rename'));
  assert.deepEqual(leftovers, []);

  // 17c. Stale .lock (> 2500 ms mtime) is evicted and state persists cleanly
  const staleLock = path.join(fx.customStateDir, '.token-governor-sess-stale.lock');
  fs.writeFileSync(staleLock, 'stale', 'utf8');
  const oldSec = (Date.now() - 5000) / 1000;
  fs.utimesSync(staleLock, oldSec, oldSec);

  const recovered = tgc.runHook(
    ['--user-prompt'],
    { session_id: 'sess-stale', transcript_path: fx.transcriptPath },
    { stateDir: fx.customStateDir }
  );
  assertUserPromptNotice(recovered, 'recovered from stale lock');
  assert.equal(fs.existsSync(staleLock), false);
});

test('18. Parallel atomic state writes across 8 concurrent child processes preserve all 8 entries', async t => {
  const fx = makeFixture(t);
  const sessionId = 'sess-parallel-8';
  const files = [];
  for (let i = 0; i < 8; i++) {
    const fp = path.join(fx.ws, `par-${i}.txt`);
    fs.writeFileSync(fp, `parallel-payload-${i}\n`, 'utf8');
    files.push(fp);
  }

  const runChild = (flag, payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT_PATH, flag], {
        cwd: CLAUDE_PLUGIN_DIR,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify(payload));
    });

  const preResults = await Promise.all(
    files.map((fp, i) =>
      runChild('--pre-read', {
        session_id: sessionId,
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: `toolu_par_${i}`,
        tool_input: { file_path: fp },
      })
    )
  );
  for (const r of preResults) {
    assert.equal(r.code, 0, r.stderr);
    assertPassThrough(JSON.parse(r.stdout.trim()));
  }

  const postResults = await Promise.all(
    files.map((fp, i) =>
      runChild('--post-read', {
        session_id: sessionId,
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: `toolu_par_${i}`,
        tool_input: { file_path: fp },
        tool_response: { content: 'ok' },
      })
    )
  );
  for (const r of postResults) {
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim()), {});
  }

  const stateFile = path.join(
    fx.transcriptDir,
    '.token-governor-state',
    `.token-governor-${sessionId}.json`
  );
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const entries = Object.values(saved.entries);
  assert.equal(entries.length, 8);
  assert.equal(entries.every(e => e.status === 'confirmed'), true);
});

test('19. 512-entry cap, corrupt state JSON recovery, > 5 MB text/binary handling, malformed & > 2 MB stdin fail-open', t => {
  const fx = makeFixture(t);
  fs.mkdirSync(fx.customStateDir, { recursive: true });
  const statePath = path.join(fx.customStateDir, '.token-governor-sess-cap.json');

  const seededEntries = {};
  for (let i = 0; i < 525; i++) {
    seededEntries[String(i).padStart(40, '0')] = {
      status: 'confirmed',
      toolUseId: `seed_${i}`,
      rangeLabel: 'offset: 1, limit: ALL',
      tsMs: 1000 + i,
    };
  }
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 99,
      compactionCount: -5,
      buckets: { coord_80k: true, bogus: true },
      entries: seededEntries,
    }),
    'utf8'
  );

  const smallFile = path.join(fx.ws, 'entry-526.txt');
  fs.writeFileSync(smallFile, 'fresh\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-cap',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_526',
        tool_input: { file_path: smallFile },
      },
      { stateDir: fx.customStateDir }
    )
  );

  const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(Object.keys(parsed.entries).length, 512);
  assert.equal(parsed.buckets.coord_80k, true);
  assert.equal(parsed.buckets.bogus, undefined);

  // Corrupt state file recovery
  fs.writeFileSync(statePath, '{corrupt-json', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-cap',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_527',
        tool_input: { file_path: smallFile },
      },
      { stateDir: fx.customStateDir }
    )
  );

  // > 5 MB text file still enforces range gate; > 5 MB binary PNG passes unbounded
  const hugeTxt = path.join(fx.ws, 'huge.txt');
  fs.writeFileSync(hugeTxt, ('0123456789abcdef'.repeat(4) + '\n').repeat(84000), 'utf8');
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-cap',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_ht1',
        tool_input: { file_path: hugeTxt },
      },
      { stateDir: fx.customStateDir }
    )
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-cap',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_ht2',
        tool_input: { file_path: hugeTxt, offset: 1, limit: 200 },
      },
      { stateDir: fx.customStateDir }
    )
  );

  // Malformed stdin, unknown flags, and > 2 MB stdin all exit 0 with {}
  for (const raw of ['', '   ', '{bad', '[]', 'null', '123']) {
    assert.deepEqual(runCliSync('--pre-read', raw), {});
  }
  assert.deepEqual(runCliSync('--unknown-flag', { session_id: 'sess-u' }), {});

  const over2Mb = JSON.stringify({
    session_id: 'sess-ov',
    padding: 'x'.repeat(2 * 1024 * 1024 + 4096),
  });
  assert.deepEqual(runCliSync('--pre-read', over2Mb), {});
});

test('20. Lockstep v0.3.3 marketplace, Claude plugin manifest, hooks.json, and agent frontmatter invariants', () => {
  const marketplace = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'marketplace.json'), 'utf8')
  );
  const claudePlugin = JSON.parse(
    fs.readFileSync(path.join(CLAUDE_PLUGIN_DIR, '.claude-plugin', 'plugin.json'), 'utf8')
  );
  const agyPlugin = JSON.parse(
    fs.readFileSync(path.join(AGY_PLUGIN_DIR, 'plugin.json'), 'utf8')
  );

  assert.equal(marketplace.name, 'token-governor');
  assert.equal(marketplace.owner.name, 'Jim Burke');
  assert.equal(Array.isArray(marketplace.plugins), true);
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, 'token-governor');
  assert.equal(marketplace.plugins[0].source, './plugins/token-governor-claude');
  assert.equal(marketplace.plugins[0].version, '0.3.3');
  assert.equal(claudePlugin.name, 'token-governor');
  assert.equal(claudePlugin.version, '0.3.3');
  assert.equal(agyPlugin.version, '0.3.3');

  const hooksObj = JSON.parse(
    fs.readFileSync(path.join(CLAUDE_PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8')
  );
  const expectedEvents = [
    ['SessionStart', '--session-start', undefined],
    ['PreToolUse', '--pre-read', 'Read'],
    ['PostToolUse', '--post-read', 'Read'],
    ['PostToolUseFailure', '--post-read-failure', 'Read'],
    ['PreCompact', '--pre-compact', undefined],
    ['UserPromptSubmit', '--user-prompt', undefined],
  ];
  for (const [ev, flag, matcher] of expectedEvents) {
    assert.equal(Array.isArray(hooksObj.hooks[ev]), true, `Missing event ${ev}`);
    const group = hooksObj.hooks[ev][0];
    assert.equal(group.matcher, matcher);
    const hk = group.hooks[0];
    assert.equal(hk.type, 'command');
    assert.equal(hk.shell, 'bash', `Hook ${ev} must declare shell: "bash"`);
    assert.equal(hk.args, undefined, `Hook ${ev} must use shell-form launcher (no bare exec args)`);
    assert.equal(hk.command, `exec /bin/sh "\${CLAUDE_PLUGIN_ROOT}/scripts/run-hook.sh" ${flag}`);
    assert.equal(/\bnode(\.exe)?\b/i.test(hk.command), false, `Hook ${ev} must never invoke bare node`);
    assert.equal(hk.timeout, 5);
  }

  const workerMd = fs.readFileSync(path.join(CLAUDE_PLUGIN_DIR, 'agents', 'lean-worker.md'), 'utf8');
  assert.match(workerMd, /^---\r?\nname: lean-worker\r?\n/);
  assert.match(workerMd, /\r?\nmodel: inherit\r?\n/);
  assert.match(workerMd, /\r?\ntools: Read, Edit, Write, MultiEdit, Grep, Glob, Bash, PowerShell\r?\n/);
  assert.match(workerMd, /\r?\ndisallowedTools: mcp__\*, ToolSearch\r?\n---/);

  const auditorMd = fs.readFileSync(path.join(CLAUDE_PLUGIN_DIR, 'agents', 'lean-auditor.md'), 'utf8');
  assert.match(auditorMd, /^---\r?\nname: lean-auditor\r?\n/);
  assert.match(auditorMd, /\r?\nmodel: inherit\r?\n/);
  assert.match(auditorMd, /\r?\ntools: Read, Grep, Glob, Bash, PowerShell\r?\n/);
  assert.match(auditorMd, /\r?\ndisallowedTools: mcp__\*, ToolSearch\r?\n---/);
});

test('21. Multi-row message.id partial/delta usage merges via field-wise Math.max without undercounting', t => {
  const fx = makeFixture(t);
  const tr = path.join(fx.transcriptDir, 'partial-merge.jsonl');

  const rows = [
    {
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_older_turn',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 20000,
          output_tokens: 100,
        },
      },
    },
    {
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_stream_delta',
        usage: {
          input_tokens: 3000,
          cache_creation_input_tokens: 5000,
          cache_read_input_tokens: 78000,
          output_tokens: 25,
        },
      },
    },
    {
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_stream_delta',
        usage: {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 190,
        },
      },
    },
    {
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'msg_stream_delta',
        usage: {
          output_tokens: 450,
        },
      },
    },
  ];
  fs.writeFileSync(tr, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const tail = tgc.scanTranscriptTail(tr);
  assert.equal(tail.latestMessageId, 'msg_stream_delta');
  assert.equal(tail.tokens, 3000 + 5000 + 78000 + 450);

  const notice = tgc.runHook(
    ['--user-prompt'],
    { session_id: 'sess-delta-merge', transcript_path: tr },
    { stateDir: fx.customStateDir }
  );
  assertUserPromptNotice(notice, 'merged 86.45K triggers 80K notice');
  assert.match(notice.hookSpecificOutput.additionalContext, /~86K tokens \(delegation threshold: 80K\)/);
});

test('22. PreCompact -> compact_boundary single-reset adoption (D1) and 256 KB boundary/summary split escalation (D2)', t => {
  const fx = makeFixture(t);

  // 22a (D1): PreCompact clears pre-compact reads & increments compactionCount to 1;
  // a post-compact read before compact_boundary flushes is PRESERVED (not double-wiped) when compact_boundary lands!
  const trD1 = path.join(fx.transcriptDir, 'd1-adopt.jsonl');
  const filePre = path.join(fx.ws, 'd1-pre.txt');
  const filePost = path.join(fx.ws, 'd1-post.txt');
  fs.writeFileSync(filePre, 'pre-compact-content\n', 'utf8');
  fs.writeFileSync(filePost, 'post-compact-content\n', 'utf8');
  fs.writeFileSync(
    trD1,
    JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'start' } }) + '\n',
    'utf8'
  );

  // Confirm filePre before PreCompact
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-d1',
        transcript_path: trD1,
        cwd: fx.ws,
        tool_use_id: 'toolu_d1_pre1',
        tool_input: { file_path: filePre },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-d1',
      transcript_path: trD1,
      cwd: fx.ws,
      tool_use_id: 'toolu_d1_pre1',
      tool_input: { file_path: filePre },
      tool_response: { ok: true },
    },
    { stateDir: fx.customStateDir }
  );

  // Run PreCompact -> compactionCount === 1, pendingPreCompact === true
  assert.deepEqual(
    tgc.runHook(
      ['--pre-compact'],
      { session_id: 'sess-d1', transcript_path: trD1 },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  // Confirm post-compact read of filePost BEFORE compact_boundary is flushed to trD1
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-d1',
        transcript_path: trD1,
        cwd: fx.ws,
        tool_use_id: 'toolu_d1_post1',
        tool_input: { file_path: filePost },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-d1',
      transcript_path: trD1,
      cwd: fx.ws,
      tool_use_id: 'toolu_d1_post1',
      tool_input: { file_path: filePost },
      tool_response: { ok: true },
    },
    { stateDir: fx.customStateDir }
  );

  // Flush compact_boundary + isCompactSummary to trD1
  fs.appendFileSync(
    trD1,
    JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-d1-uuid-001',
      content: 'Conversation compacted',
    }) +
      '\n' +
      JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        uuid: 'cs-d1-uuid-002',
        message: { role: 'user', content: 'Compacted summary' },
      }) +
      '\n',
    'utf8'
  );

  // UserPromptSubmit adopts 'uuid:cb-d1-uuid-001' without wiping filePost or double-incrementing compactionCount!
  assert.deepEqual(
    tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-d1', transcript_path: trD1 },
      { stateDir: fx.customStateDir }
    ),
    {}
  );

  const d1State = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-d1.json'), 'utf8')
  );
  assert.equal(d1State.compactionCount, 1);
  assert.equal(d1State.pendingPreCompact, false);
  assert.equal(d1State.lastCompactMarker, 'uuid:cb-d1-uuid-001');

  // filePost remains confirmed (denied as duplicate), while filePre from before PreCompact remains cleared (allowed)!
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-d1',
        transcript_path: trD1,
        cwd: fx.ws,
        tool_use_id: 'toolu_d1_post_dup',
        tool_input: { file_path: filePost },
      },
      { stateDir: fx.customStateDir }
    ),
    'post-compact read preserved across compact_boundary flush'
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-d1',
        transcript_path: trD1,
        cwd: fx.ws,
        tool_use_id: 'toolu_d1_pre_again',
        tool_input: { file_path: filePre },
      },
      { stateDir: fx.customStateDir }
    ),
    'pre-compact read cleared by PreCompact'
  );

  // 22b (D2): 256 KB tail slice landing right inside compact_boundary (so records[0] is isCompactSummary)
  // escalates to 1 MB and preserves exact 'uuid:<cb.uuid>' marker with zero false mid-session reset!
  const trD2 = path.join(fx.transcriptDir, 'd2-split.jsonl');
  const splitFile = path.join(fx.ws, 'd2-split-file.txt');
  fs.writeFileSync(splitFile, 'split-check\n', 'utf8');

  const preLine =
    JSON.stringify({
      type: 'user',
      isSidechain: false,
      message: { role: 'user', content: 'Pre-compaction padding ' + 'x'.repeat(2048) },
    }) + '\n';
  const cbLine =
    JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-split-uuid-777',
      content: 'Conversation compacted with extra metadata ' + 'm'.repeat(120),
    }) + '\n';
  const csLine =
    JSON.stringify({
      type: 'user',
      isCompactSummary: true,
      uuid: 'cs-split-uuid-888',
      message: { role: 'user', content: 'Compacted summary text' },
    }) + '\n';

  fs.writeFileSync(trD2, preLine + cbLine + csLine, 'utf8');
  const cbStartByte = Buffer.byteLength(preLine, 'utf8');
  const cbEndByte = cbStartByte + Buffer.byteLength(cbLine, 'utf8');

  // Confirm post-compact read while transcript is small (< 256 KB) -> adopts 'uuid:cb-split-uuid-777'
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-d2',
        transcript_path: trD2,
        cwd: fx.ws,
        tool_use_id: 'toolu_d2_1',
        tool_input: { file_path: splitFile },
      },
      { stateDir: fx.customStateDir }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-d2',
      transcript_path: trD2,
      cwd: fx.ws,
      tool_use_id: 'toolu_d2_1',
      tool_input: { file_path: splitFile },
      tool_response: { ok: true },
    },
    { stateDir: fx.customStateDir }
  );

  // Now grow post-compaction transcript so totalSize - 262144 lands strictly inside [cbStartByte + 10, cbEndByte - 10]!
  const currentSize = fs.statSync(trD2).size;
  const targetBaseOffset = cbStartByte + Math.floor(Buffer.byteLength(cbLine, 'utf8') / 2);
  assert.equal(targetBaseOffset > cbStartByte && targetBaseOffset < cbEndByte, true);
  const targetTotalSize = targetBaseOffset + 256 * 1024;
  const wrapperOverhead = Buffer.byteLength(
    JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: '' } }) + '\n',
    'utf8'
  );
  const padLen = targetTotalSize - currentSize - wrapperOverhead;
  assert.equal(padLen > 0, true);
  fs.appendFileSync(
    trD2,
    JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'Q'.repeat(padLen) } }) + '\n',
    'utf8'
  );

  const newTotalSize = fs.statSync(trD2).size;
  const actual256kBase = newTotalSize - 256 * 1024;
  assert.equal(
    actual256kBase > cbStartByte && actual256kBase < cbEndByte,
    true,
    `Expected 256 KB baseOffset (${actual256kBase}) inside compact_boundary [${cbStartByte}, ${cbEndByte})`
  );

  const splitTail = tgc.scanTranscriptTail(trD2);
  assert.equal(splitTail.compactMarker, 'uuid:cb-split-uuid-777');

  // Re-reading splitFile is STILL denied (no false mid-session reset!) and compactionCount stays 1!
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-d2',
        transcript_path: trD2,
        cwd: fx.ws,
        tool_use_id: 'toolu_d2_2',
        tool_input: { file_path: splitFile },
      },
      { stateDir: fx.customStateDir }
    ),
    'no false reset when 256 KB boundary splits compact_boundary and isCompactSummary'
  );
  const d2State = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-d2.json'), 'utf8')
  );
  assert.equal(d2State.compactionCount, 1);
  assert.equal(d2State.lastCompactMarker, 'uuid:cb-split-uuid-777');
});

test('23. install.ps1 Claude CLI stderr separation and SVG / badge v0.3.3 synchronization', t => {
  // Verify obsolete release-v0.1.2.svg, release-v0.2.0.svg, release-v0.3.0.svg, release-v0.3.1.svg, and release-v0.3.2.svg are removed and hero-demo.svg + screen-4-small-helper-agents.svg use 0.3.3
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.1.2.svg')),
    false,
    'Obsolete docs/badges/release-v0.1.2.svg must be removed'
  );
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.2.0.svg')),
    false,
    'Obsolete docs/badges/release-v0.2.0.svg must be removed'
  );
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.3.0.svg')),
    false,
    'Obsolete docs/badges/release-v0.3.0.svg must be removed'
  );
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.3.1.svg')),
    false,
    'Obsolete docs/badges/release-v0.3.1.svg must be removed'
  );
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.3.2.svg')),
    false,
    'Obsolete docs/badges/release-v0.3.2.svg must be removed'
  );
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.3.3.svg')),
    true,
    'docs/badges/release-v0.3.3.svg must exist'
  );

  const heroSvg = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'hero-demo.svg'), 'utf8');
  assert.equal(heroSvg.includes('0.1.2'), false, 'hero-demo.svg must not reference 0.1.2');
  assert.equal(heroSvg.includes('0.2.0'), false, 'hero-demo.svg must not reference 0.2.0');
  assert.equal(heroSvg.includes('0.3.0'), false, 'hero-demo.svg must not reference 0.3.0');
  assert.equal(heroSvg.includes('0.3.1'), false, 'hero-demo.svg must not reference 0.3.1');
  assert.equal(heroSvg.includes('0.3.2'), false, 'hero-demo.svg must not reference 0.3.2');
  assert.match(heroSvg, /token-governor 0\.3\.3/);
  assert.match(heroSvg, /Token Governor 0\.3\.3/);

  const pwshCheck = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
  });
  if (pwshCheck.error || pwshCheck.status !== 0) {
    t.skip('pwsh not available on PATH');
    return;
  }

  const fx = makeFixture(t);
  fs.writeFileSync(path.join(fx.root, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  const mockJs = path.join(fx.root, 'mock-claude.js');
  fs.writeFileSync(
    mockJs,
    [
      '"use strict";',
      'process.stderr.write("[WARN] Experimental plugin warning on stderr\\n");',
      'process.stdout.write(JSON.stringify([{ id: "token-governor@token-governor", version: "0.2.0", scope: "project", enabled: true }]) + "\\n");',
    ].join('\n') + '\n',
    'utf8'
  );

  let mockExe;
  if (process.platform === 'win32') {
    mockExe = path.join(fx.root, 'mock-claude.cmd');
    fs.writeFileSync(mockExe, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`, 'utf8');
  } else {
    mockExe = path.join(fx.root, 'mock-claude.sh');
    fs.writeFileSync(mockExe, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });
  }

  const psCmd = [
    '$ErrorActionPreference = "Stop"',
    '. $env:TG_INSTALL_PS1',
    '$st = Get-InstalledClaudePluginStatus -ClaudeExe $env:TG_MOCK_CLAUDE',
    'if (-not $st.Installed) { throw "Expected Installed=true" }',
    'if ([string]$st.Entry.id -cne "token-governor@token-governor") { throw "Unexpected id: $($st.Entry.id)" }',
    'if ([string]$st.Entry.version -cne "0.2.0") { throw "Unexpected version: $($st.Entry.version)" }',
    'if ([string]$st.Entry.scope -cne "project") { throw "Unexpected scope: $($st.Entry.scope)" }',
    'Write-Output "OK_CLAUDE_STDERR_SEPARATED"',
  ].join('\n');

  const res = spawnSync('pwsh', ['-NoProfile', '-Command', psCmd], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TG_INSTALL_PS1: path.join(REPO_ROOT, 'install.ps1'),
      TG_MOCK_CLAUDE: mockExe,
    },
  });
  assert.equal(res.status, 0, `pwsh stderr separation test failed (${res.status}): ${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /OK_CLAUDE_STDERR_SEPARATED/);
});

test('24. install.ps1 Invoke-NativeCommandSeparated dispatches .cmd (Windows) and .ps1 shims with spaces cleanly', t => {
  const pwshCheck = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
  });
  if (pwshCheck.error || pwshCheck.status !== 0) {
    t.skip('pwsh not available on PATH');
    return;
  }

  const fx = makeFixture(t);
  fs.writeFileSync(path.join(fx.root, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  const spacedDir = path.join(fx.root, 'shim dir with spaces');
  fs.mkdirSync(spacedDir, { recursive: true });

  const ps1Shim = path.join(spacedDir, 'mock claude shim.ps1');
  fs.writeFileSync(
    ps1Shim,
    [
      '[Console]::Error.WriteLine("[WARN] ps1 stderr noise")',
      'ConvertTo-Json -InputObject @($args) -Compress',
    ].join('\n') + '\n',
    'utf8'
  );

  let cmdShim = '';
  if (process.platform === 'win32') {
    const echoJs = path.join(spacedDir, 'echo-shim.js');
    fs.writeFileSync(
      echoJs,
      [
        '"use strict";',
        'process.stderr.write("[WARN] cmd stderr noise\\n");',
        'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");',
      ].join('\n') + '\n',
      'utf8'
    );
    cmdShim = path.join(spacedDir, 'mock claude.cmd');
    fs.writeFileSync(cmdShim, `@echo off\r\n"${process.execPath}" "%~dp0echo-shim.js" %*\r\n`, 'utf8');
  }

  const psCmd = [
    '$ErrorActionPreference = "Stop"',
    '. $env:TG_INSTALL_PS1',
    '$ps1Args = @("plugin", "validate", "path with spaces", "--strict", "--json")',
    '$ps1Res = Invoke-NativeCommandSeparated -FilePath $env:TG_PS1_SHIM -Arguments $ps1Args',
    'if ($ps1Res.ExitCode -ne 0) { throw "ps1 exit $($ps1Res.ExitCode): $($ps1Res.StdErr)" }',
    'if ($ps1Res.StdErr -notmatch "ps1 stderr noise") { throw "missing ps1 stderr: $($ps1Res.StdErr)" }',
    '$ps1Parsed = $ps1Res.StdOut | ConvertFrom-Json -NoEnumerate',
    'if ($ps1Parsed.Count -ne $ps1Args.Count) { throw "ps1 arg count mismatch: $($ps1Res.StdOut)" }',
    'for ($i = 0; $i -lt $ps1Args.Count; $i++) { if ($ps1Parsed[$i] -cne $ps1Args[$i]) { throw "ps1 arg[$i] mismatch: $($ps1Parsed[$i])" } }',
    '$ps1EmptyRes = Invoke-NativeCommandSeparated -FilePath $env:TG_PS1_SHIM -Arguments @("")',
    'if ($ps1EmptyRes.ExitCode -ne 0) { throw "ps1 empty-string arg exit $($ps1EmptyRes.ExitCode): $($ps1EmptyRes.StdErr)" }',
    '$ps1EmptyParsed = $ps1EmptyRes.StdOut | ConvertFrom-Json -NoEnumerate',
    'if ($ps1EmptyParsed.Count -ne 1 -or $ps1EmptyParsed[0] -cne "") { throw "ps1 empty-string arg mismatch: $($ps1EmptyRes.StdOut)" }',
    '$fpCtrlFailed = $false',
    'try { [void](Invoke-NativeCommandSeparated -FilePath ($env:TG_PS1_SHIM + "`n") -Arguments @("x")) } catch { $fpCtrlFailed = $true }',
    'if (-not $fpCtrlFailed) { throw "Expected CR/LF FilePath rejection" }',
    'if ($IsWindows -and $env:TG_CMD_SHIM) {',
    '  $cmdArgs = @("plugin", "validate", "path with spaces", "a&b|c", "val%OS%end", "C:\\trailing\\", "q`"quote", "--json")',
    '  $cmdRes = Invoke-NativeCommandSeparated -FilePath $env:TG_CMD_SHIM -Arguments $cmdArgs',
    '  if ($cmdRes.ExitCode -ne 0) { throw "cmd exit $($cmdRes.ExitCode): $($cmdRes.StdErr)" }',
    '  if ($cmdRes.StdErr -notmatch "cmd stderr noise") { throw "missing cmd stderr: $($cmdRes.StdErr)" }',
    '  $cmdParsed = $cmdRes.StdOut | ConvertFrom-Json -NoEnumerate',
    '  if ($cmdParsed.Count -ne $cmdArgs.Count) { throw "cmd arg count mismatch: $($cmdRes.StdOut)" }',
    '  for ($i = 0; $i -lt $cmdArgs.Count; $i++) { if ($cmdParsed[$i] -cne $cmdArgs[$i]) { throw "cmd arg[$i] mismatch: exp=$($cmdArgs[$i]) got=$($cmdParsed[$i])" } }',
    '  $cmdEmptyRes = Invoke-NativeCommandSeparated -FilePath $env:TG_CMD_SHIM -Arguments @("")',
    '  if ($cmdEmptyRes.ExitCode -ne 0) { throw "cmd empty-string arg exit $($cmdEmptyRes.ExitCode): $($cmdEmptyRes.StdErr)" }',
    '  $cmdEmptyParsed = $cmdEmptyRes.StdOut | ConvertFrom-Json -NoEnumerate',
    '  if ($cmdEmptyParsed.Count -ne 1 -or $cmdEmptyParsed[0] -cne "") { throw "cmd empty-string arg mismatch: $($cmdEmptyRes.StdOut)" }',
    '  $argCtrlFailed = $false',
    '  try { [void](Invoke-NativeCommandSeparated -FilePath $env:TG_CMD_SHIM -Arguments @("bad`r`narg")) } catch { $argCtrlFailed = $true }',
    '  if (-not $argCtrlFailed) { throw "Expected CR/LF cmd arg rejection" }',
    '}',
    'Write-Output "OK_SHIM_DISPATCH"',
  ].join('\n');

  const res = spawnSync('pwsh', ['-NoProfile', '-Command', psCmd], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TG_INSTALL_PS1: path.join(REPO_ROOT, 'install.ps1'),
      TG_PS1_SHIM: ps1Shim,
      TG_CMD_SHIM: cmdShim,
    },
  });
  assert.equal(res.status, 0, `pwsh shim dispatch test failed (${res.status}): ${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /OK_SHIM_DISPATCH/);

  if (process.platform === 'win32') {
    const policyShim = path.join(spacedDir, 'echo-policy.ps1');
    fs.writeFileSync(policyShim, '[string](Get-ExecutionPolicy -Scope Process)\n', 'utf8');
    const policyCmd = [
      '$ErrorActionPreference = "Stop"',
      '. $env:TG_INSTALL_PS1',
      '$polRes = Invoke-NativeCommandSeparated -FilePath $env:TG_POLICY_SHIM -Arguments @()',
      'if ($polRes.ExitCode -ne 0) { throw "policy shim exit $($polRes.ExitCode): $($polRes.StdErr)" }',
      'if ($polRes.StdOut -cne "Bypass") { throw "Expected Bypass policy propagation, got: $($polRes.StdOut)" }',
      'Write-Output "OK_POLICY_PROPAGATED"',
    ].join('\n');
    const polRes = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', policyCmd], {
      encoding: 'utf8',
      env: {
        ...process.env,
        TG_INSTALL_PS1: path.join(REPO_ROOT, 'install.ps1'),
        TG_POLICY_SHIM: policyShim,
      },
    });
    assert.equal(polRes.status, 0, `pwsh policy propagation test failed (${polRes.status}): ${polRes.stdout}\n${polRes.stderr}`);
    assert.match(polRes.stdout, /OK_POLICY_PROPAGATED/);
  }
});

test('25. install.ps1 plugin list helpers handle empty [], {plugins:[]}, {plugins:null}, and populated JSON', t => {
  const pwshCheck = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
  });
  if (pwshCheck.error || pwshCheck.status !== 0) {
    t.skip('pwsh not available on PATH');
    return;
  }

  const fx = makeFixture(t);
  fs.writeFileSync(path.join(fx.root, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  const mockListJs = path.join(fx.root, 'mock-list.js');
  fs.writeFileSync(
    mockListJs,
    [
      '"use strict";',
      'if (process.env.TG_MOCK_STDERR) process.stderr.write(process.env.TG_MOCK_STDERR + "\\n");',
      'process.stdout.write((process.env.TG_MOCK_JSON || "") + "\\n");',
    ].join('\n') + '\n',
    'utf8'
  );

  const claudePs1 = path.join(fx.root, 'mock-claude-list.ps1');
  fs.writeFileSync(
    claudePs1,
    `& '${process.execPath.replace(/'/g, "''")}' '${mockListJs.replace(/'/g, "''")}' @args\n`,
    'utf8'
  );

  let agyExe;
  if (process.platform === 'win32') {
    agyExe = path.join(fx.root, 'mock-agy-list.cmd');
    fs.writeFileSync(agyExe, `@echo off\r\n"${process.execPath}" "${mockListJs}" %*\r\n`, 'utf8');
  } else {
    agyExe = path.join(fx.root, 'mock-agy-list.sh');
    fs.writeFileSync(agyExe, `#!/bin/sh\nexec "${process.execPath}" "${mockListJs}" "$@"\n`, { mode: 0o755 });
  }

  const psCmd = [
    '$ErrorActionPreference = "Stop"',
    '. $env:TG_INSTALL_PS1',
    '$env:TG_MOCK_STDERR = "[WARN] harmless stderr"',
    '$env:TG_MOCK_JSON = "[]"',
    '$cEmpty = Get-InstalledClaudePluginStatus -ClaudeExe $env:TG_CLAUDE_PS1',
    'if ($cEmpty.Installed -or $cEmpty.TotalCount -ne 0 -or $null -ne $cEmpty.Entry -or $cEmpty.Matches.Count -ne 0) { throw "Claude [] mismatch" }',
    '$env:TG_MOCK_JSON = \'{"plugins":[]}\'',
    '$cObjEmpty = Get-InstalledClaudePluginStatus -ClaudeExe $env:TG_CLAUDE_PS1',
    'if ($cObjEmpty.Installed -or $cObjEmpty.TotalCount -ne 0 -or $null -ne $cObjEmpty.Entry -or $cObjEmpty.Matches.Count -ne 0) { throw "Claude {plugins:[]} mismatch" }',
    '$env:TG_MOCK_JSON = \'{"plugins":null}\'',
    '$cObjNull = Get-InstalledClaudePluginStatus -ClaudeExe $env:TG_CLAUDE_PS1',
    'if ($cObjNull.Installed -or $cObjNull.TotalCount -ne 0 -or $null -ne $cObjNull.Entry) { throw "Claude {plugins:null} mismatch" }',
    '$env:TG_MOCK_JSON = \'[{"id":"other@mkt","version":"1.0.0"},{"id":"token-governor@token-governor","version":"0.2.0","scope":"user","enabled":true}]\'',
    '$cPop = Get-InstalledClaudePluginStatus -ClaudeExe $env:TG_CLAUDE_PS1',
    'if (-not $cPop.Installed -or $cPop.TotalCount -ne 2 -or $cPop.Matches.Count -ne 1 -or [string]$cPop.Entry.id -cne "token-governor@token-governor") { throw "Claude populated mismatch" }',
    '$env:TG_MOCK_JSON = \'[{"id":"token-governor@token-governor","version":"0.2.0","count":99}]\'',
    '$cCountProp = Get-InstalledClaudePluginStatus -ClaudeExe $env:TG_CLAUDE_PS1',
    'if (-not $cCountProp.Installed -or $cCountProp.TotalCount -ne 1 -or $cCountProp.Matches.Count -ne 1) { throw "Claude single-item count property mismatch: TotalCount=$($cCountProp.TotalCount)" }',
    '$env:TG_MOCK_JSON = "[null]"',
    '$cNullArr = Get-InstalledClaudePluginStatus -ClaudeExe $env:TG_CLAUDE_PS1',
    'if ($cNullArr.Installed -or $cNullArr.TotalCount -ne 1 -or $null -ne $cNullArr.Entry) { throw "Claude [null] mismatch: TotalCount=$($cNullArr.TotalCount)" }',
    '$env:TG_MOCK_STDERR = ""',
    '$env:TG_MOCK_JSON = "[]"',
    '$aEmpty = Get-InstalledPluginStatus -AgyExe $env:TG_AGY_EXE',
    'if ($aEmpty.Installed -or $aEmpty.TotalCount -ne 0 -or $null -ne $aEmpty.Entry) { throw "Agy [] mismatch" }',
    '$env:TG_MOCK_JSON = \'{"plugins":[]}\'',
    '$aObjEmpty = Get-InstalledPluginStatus -AgyExe $env:TG_AGY_EXE',
    'if ($aObjEmpty.Installed -or $aObjEmpty.TotalCount -ne 0) { throw "Agy {plugins:[]} mismatch" }',
    '$env:TG_MOCK_JSON = \'[{"name":"token-governor","version":"0.2.0","enabled":true,"count":99}]\'',
    '$aPop = Get-InstalledPluginStatus -AgyExe $env:TG_AGY_EXE',
    'if (-not $aPop.Installed -or $aPop.TotalCount -ne 1 -or [string]$aPop.Entry.name -cne "token-governor") { throw "Agy populated count-prop mismatch: TotalCount=$($aPop.TotalCount)" }',
    '$env:TG_MOCK_JSON = "[null]"',
    '$aNullArr = Get-InstalledPluginStatus -AgyExe $env:TG_AGY_EXE',
    'if ($aNullArr.Installed -or $aNullArr.TotalCount -ne 1 -or $null -ne $aNullArr.Entry) { throw "Agy [null] mismatch: TotalCount=$($aNullArr.TotalCount)" }',
    'Write-Output "OK_EMPTY_JSON_LISTS"',
  ].join('\n');

  const res = spawnSync('pwsh', ['-NoProfile', '-Command', psCmd], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TG_INSTALL_PS1: path.join(REPO_ROOT, 'install.ps1'),
      TG_CLAUDE_PS1: claudePs1,
      TG_AGY_EXE: agyExe,
    },
  });
  assert.equal(res.status, 0, `pwsh empty JSON list test failed (${res.status}): ${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /OK_EMPTY_JSON_LISTS/);
});

test('26. handlePostRead verifies file generation before confirming pending read (A -> B -> A race and deleted file)', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'race-gen.txt');
  fs.writeFileSync(file, 'generation-A\n', 'utf8');

  // 26a. Concurrent A -> B -> A race: reserve A, mutate disk to B before PostToolUse, restore A
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_race_1',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1000 }
    )
  );

  // Mutate file on disk to generation-B before PostToolUse completes
  fs.writeFileSync(file, 'generation-B\n', 'utf8');
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_race_1',
        tool_input: { file_path: file },
        tool_response: { content: 'generation-B\n' },
      },
      { stateDir: fx.customStateDir, nowMs: 1100 }
    ),
    {}
  );

  // Pending A must be discarded and neither A nor B may be confirmed
  const statePath = path.join(fx.customStateDir, '.token-governor-sess-race.json');
  const afterRace = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(Object.keys(afterRace.entries).length, 0, 'Mismatched pending A must be discarded without confirming B');

  // Reading B is allowed (B was not falsely confirmed)
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_race_b',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1200 }
    )
  );
  tgc.runHook(
    ['--post-read-failure'],
    {
      session_id: 'sess-race',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_race_b',
      tool_input: { file_path: file },
      error: 'aborted',
    },
    { stateDir: fx.customStateDir, nowMs: 1250 }
  );

  // Restore file back to generation-A -> PreToolUse on A MUST be allowed (not falsely denied!)
  fs.writeFileSync(file, 'generation-A\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_race_a2',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1300 }
    )
  );

  // Unchanged PostToolUse confirms A normally; subsequent read of A is denied
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_race_a2',
        tool_input: { file_path: file },
        tool_response: { content: 'generation-A\n' },
      },
      { stateDir: fx.customStateDir, nowMs: 1400 }
    ),
    {}
  );
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_race_a3',
        tool_input: { file_path: file },
      },
      { stateDir: fx.customStateDir, nowMs: 1500 }
    )
  );

  // 26b. Deleted / unreadable file at PostToolUse discards pending A
  const ephemeral = path.join(fx.ws, 'ephemeral.txt');
  fs.writeFileSync(ephemeral, 'ephemeral-A\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-vanish',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_vanish_1',
        tool_input: { file_path: ephemeral },
      },
      { stateDir: fx.customStateDir, nowMs: 2000 }
    )
  );
  fs.unlinkSync(ephemeral);
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-vanish',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_vanish_1',
        tool_input: { file_path: ephemeral },
        tool_response: { content: 'ephemeral-A\n' },
      },
      { stateDir: fx.customStateDir, nowMs: 2100 }
    ),
    {}
  );
  const vanishState = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-vanish.json'), 'utf8')
  );
  assert.equal(Object.keys(vanishState.entries).length, 0, 'Unreadable/deleted file at PostToolUse must discard pending entry');

  // Recreating identical content must be allowed (neither stale pending nor confirmed remains)
  fs.writeFileSync(ephemeral, 'ephemeral-A\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-vanish',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_vanish_2',
        tool_input: { file_path: ephemeral },
      },
      { stateDir: fx.customStateDir, nowMs: 2200 }
    )
  );

  // 26c. Expired >= 15s pending A -> B mismatch (permission prompt pause) must NOT confirm unobserved B,
  // while expired >= 15s pending unchanged A still confirms and unrelated expired pending entries are pruned
  const slowFile = path.join(fx.ws, 'slow-prompt.txt');
  const unrelatedFile = path.join(fx.ws, 'unrelated-stale.txt');
  fs.writeFileSync(slowFile, 'slow-gen-A\n', 'utf8');
  fs.writeFileSync(unrelatedFile, 'stale-pending\n', 'utf8');

  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-exp-mismatch',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_exp_1',
        tool_input: { file_path: slowFile },
      },
      { stateDir: fx.customStateDir, nowMs: 3000 }
    )
  );
  fs.writeFileSync(slowFile, 'slow-gen-B\n', 'utf8');
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-exp-mismatch',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_exp_1',
        tool_input: { file_path: slowFile },
        tool_response: { content: 'slow-gen-A\n' },
      },
      { stateDir: fx.customStateDir, nowMs: 20000 }
    ),
    {}
  );
  const expMismatchState = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-exp-mismatch.json'), 'utf8')
  );
  assert.equal(Object.keys(expMismatchState.entries).length, 0, 'Expired >= 15s pending mismatch must discard A and NOT confirm B');

  // Reading B is allowed; keep B unchanged for >= 15s alongside an unrelated expired pending entry
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-exp-mismatch',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_unrelated_stale',
        tool_input: { file_path: unrelatedFile },
      },
      { stateDir: fx.customStateDir, nowMs: 20100 }
    )
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-exp-mismatch',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_exp_ok',
        tool_input: { file_path: slowFile },
      },
      { stateDir: fx.customStateDir, nowMs: 20200 }
    )
  );
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-exp-mismatch',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_exp_ok',
        tool_input: { file_path: slowFile },
        tool_response: { content: 'slow-gen-B\n' },
      },
      { stateDir: fx.customStateDir, nowMs: 40000 }
    ),
    {}
  );
  const expOkState = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-exp-mismatch.json'), 'utf8')
  );
  assert.equal(Object.keys(expOkState.entries).length, 1, 'Unchanged expired pending must confirm while unrelated expired pending is pruned');
  assert.equal(Object.values(expOkState.entries)[0].status, 'confirmed');
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-exp-mismatch',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_exp_ok_dup',
        tool_input: { file_path: slowFile },
      },
      { stateDir: fx.customStateDir, nowMs: 40100 }
    )
  );

  // 26d. Empty tool_use_id A -> B mismatch & mismatch eviction of other confirmed ranges of A (A -> B -> A)
  const multiRange = path.join(fx.ws, 'multi-range.txt');
  fs.writeFileSync(multiRange, 'A-line-1\nA-line-2\nA-line-3\n', 'utf8');

  // Confirm range 1 (offset: 1, limit: 1) of generation A
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_r1_ok',
        tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 5000 }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-empty-id-race',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_r1_ok',
      tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      tool_response: { content: 'A-line-1\n' },
    },
    { stateDir: fx.customStateDir, nowMs: 5100 }
  );

  // Reserve range 2 (offset: 2, limit: 1) of generation A with EMPTY tool_use_id, then mutate disk A -> B
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: multiRange, offset: 2, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 5200 }
    )
  );
  fs.writeFileSync(multiRange, 'B-line-1\nB-line-2\nB-line-3\n', 'utf8');
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-empty-id-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: multiRange, offset: 2, limit: 1 },
        tool_response: { content: 'A-line-2\n' },
      },
      { stateDir: fx.customStateDir, nowMs: 25000 }
    ),
    {}
  );
  const emptyIdState = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-empty-id-race.json'), 'utf8')
  );
  assert.equal(
    Object.keys(emptyIdState.entries).length,
    0,
    'Empty tool_use_id A -> B mismatch must NOT confirm B and must evict confirmed range 1 of A'
  );

  // Reading range 2 of B is allowed (not falsely confirmed); reverting B -> A allows re-reading range 1 of A!
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_b_r2',
        tool_input: { file_path: multiRange, offset: 2, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 25100 }
    )
  );
  tgc.runHook(
    ['--post-read-failure'],
    {
      session_id: 'sess-empty-id-race',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_b_r2',
      tool_input: { file_path: multiRange, offset: 2, limit: 1 },
      error: 'aborted',
    },
    { stateDir: fx.customStateDir, nowMs: 25150 }
  );
  fs.writeFileSync(multiRange, 'A-line-1\nA-line-2\nA-line-3\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_a_r1_again',
        tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 25200 }
    ),
    'A -> B -> A re-read of previously confirmed range 1 must succeed after empty-id mismatch eviction'
  );

  // Confirm range 1 of A, then verify non-empty tool_use_id A -> B mismatch on range 2 ALSO evicts confirmed range 1 of A
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-empty-id-race',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_a_r1_again',
      tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      tool_response: { content: 'A-line-1\n' },
    },
    { stateDir: fx.customStateDir, nowMs: 25250 }
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_id_mismatch_r2',
        tool_input: { file_path: multiRange, offset: 2, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 25300 }
    )
  );
  fs.writeFileSync(multiRange, 'B-line-1\nB-line-2\nB-line-3\n', 'utf8');
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-empty-id-race',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: 'toolu_id_mismatch_r2',
      tool_input: { file_path: multiRange, offset: 2, limit: 1 },
      tool_response: { content: 'A-line-2\n' },
    },
    { stateDir: fx.customStateDir, nowMs: 25400 }
  );
  const idEvictState = JSON.parse(
    fs.readFileSync(path.join(fx.customStateDir, '.token-governor-sess-empty-id-race.json'), 'utf8')
  );
  assert.equal(Object.keys(idEvictState.entries).length, 0, 'tool_use_id mismatch must evict other confirmed ranges of A');
  fs.writeFileSync(multiRange, 'A-line-1\nA-line-2\nA-line-3\n', 'utf8');
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-race',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: 'toolu_a_r1_after_id_evict',
        tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 25500 }
    ),
    'A -> B -> A re-read of range 1 must succeed after tool_use_id mismatch eviction'
  );

  // Two parallel empty-tool_use_id reads on UNCHANGED generation A (different ranges) confirm cleanly
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-par',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 30000 }
    )
  );
  assertPassThrough(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-par',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: multiRange, offset: 2, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 30050 }
    )
  );
  tgc.runHook(
    ['--post-read'],
    {
      session_id: 'sess-empty-id-par',
      transcript_path: fx.transcriptPath,
      cwd: fx.ws,
      tool_use_id: '',
      tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      tool_response: { content: 'A-line-1\n' },
    },
    { stateDir: fx.customStateDir, nowMs: 30100 }
  );
  assertPreReadDeny(
    tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-empty-id-par',
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_use_id: '',
        tool_input: { file_path: multiRange, offset: 1, limit: 1 },
      },
      { stateDir: fx.customStateDir, nowMs: 30200 }
    ),
    'Same-generation parallel empty-id range must confirm normally'
  );
});

test('27. Subagent derived transcript (<session>/subagents/agent-<id>.jsonl) 135K notice, symlink guard, and Pre/Post ledger consistency', t => {
  const fx = makeFixture(t);
  const parentTr = path.join(fx.transcriptDir, 'sess-derived-99.jsonl');
  fs.writeFileSync(
    parentTr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'parent_20k',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 17500,
          output_tokens: 500,
        },
      },
    }) + '\n',
    'utf8'
  );

  const f1 = path.join(fx.ws, 'derived-1.txt');
  const f2 = path.join(fx.ws, 'derived-2.txt');
  fs.writeFileSync(f1, 'alpha\n', 'utf8');
  fs.writeFileSync(f2, 'beta\n', 'utf8');

  // 27a. PreToolUse runs BEFORE dedicated subagent transcript exists (agent_transcript_path omitted, default stateDir)
  const derivedSubDir = path.join(fx.transcriptDir, 'sess-derived-99', 'subagents');
  const derivedTr = path.join(derivedSubDir, 'agent-worker-7.jsonl');
  assert.equal(fs.existsSync(derivedTr), false);

  const preStateInfoBefore = tgc.resolveStateInfo({
    agent_id: 'worker-7',
    transcript_path: parentTr,
  });
  assertPassThrough(
    tgc.runHook(['--pre-read'], {
      session_id: 'sess-derived-99',
      agent_id: 'worker-7',
      transcript_path: parentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_der_1',
      tool_input: { file_path: f1 },
    })
  );

  // Now create <session>/subagents/agent-worker-7.jsonl with 145K tokens between PreToolUse and PostToolUse
  fs.mkdirSync(derivedSubDir, { recursive: true });
  fs.writeFileSync(
    derivedTr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'sub_derived_145k',
        usage: {
          input_tokens: 2000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 141500,
          output_tokens: 500,
        },
      },
    }) + '\n',
    'utf8'
  );

  // Even without session_id, resolveStateInfo remains anchored on parentTr (zero split-brain!)
  const preStateInfoAfter = tgc.resolveStateInfo({
    agent_id: 'worker-7',
    transcript_path: parentTr,
  });
  assert.equal(preStateInfoBefore.statePath, preStateInfoAfter.statePath);

  // PostToolUse (agent_transcript_path still omitted) resolves derivedTr, emits 135K notice, AND promotes f1 in same ledger!
  const notice = tgc.runHook(['--post-read'], {
    session_id: 'sess-derived-99',
    agent_id: 'worker-7',
    transcript_path: parentTr,
    cwd: fx.ws,
    tool_use_id: 'toolu_der_1',
    tool_input: { file_path: f1 },
    tool_response: { content: 'alpha\n' },
  });
  assertPostToolNotice(notice, 'derived subagent transcript 135K stage-split');
  assert.match(notice.hookSpecificOutput.additionalContext, /~145K tokens \(stage-split threshold: 135K\)/);

  // Verify NO split-brain state directory was created under subagents/
  assert.equal(
    fs.existsSync(path.join(derivedSubDir, '.token-governor-state')),
    false,
    'Default stateDir must remain anchored under dirname(transcript_path) when agent_transcript_path is omitted'
  );
  const anchoredStatePath = path.join(
    fx.transcriptDir,
    '.token-governor-state',
    '.token-governor-sess-derived-99--sub--worker-7.json'
  );
  const anchoredState = JSON.parse(fs.readFileSync(anchoredStatePath, 'utf8'));
  assert.equal(anchoredState.buckets.sub_135k, true);
  assert.equal(Object.values(anchoredState.entries).some(e => e.status === 'confirmed'), true);

  // Re-reading f1 is denied (confirmed in the same ledger) and reading f2 is debounced (no second 135K notice)
  assertPreReadDeny(
    tgc.runHook(['--pre-read'], {
      session_id: 'sess-derived-99',
      agent_id: 'worker-7',
      transcript_path: parentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_der_1_dup',
      tool_input: { file_path: f1 },
    })
  );
  assertPassThrough(
    tgc.runHook(['--pre-read'], {
      session_id: 'sess-derived-99',
      agent_id: 'worker-7',
      transcript_path: parentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_der_2',
      tool_input: { file_path: f2 },
    })
  );
  assert.deepEqual(
    tgc.runHook(['--post-read'], {
      session_id: 'sess-derived-99',
      agent_id: 'worker-7',
      transcript_path: parentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_der_2',
      tool_input: { file_path: f2 },
      tool_response: { content: 'beta\n' },
    }),
    {}
  );

  // 27b. Symlink rejection on derived subagent transcript (and invalid agent_id '..')
  const symCandidate = path.join(derivedSubDir, 'agent-sym-worker.jsonl');
  const externalHighTr = path.join(fx.root, 'external-150k.jsonl');
  fs.writeFileSync(
    externalHighTr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'sym_150k',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 149000,
          output_tokens: 0,
        },
      },
    }) + '\n',
    'utf8'
  );
  let realSymlinkCreated = false;
  try {
    fs.symlinkSync(externalHighTr, symCandidate);
    realSymlinkCreated = true;
  } catch {
    fs.copyFileSync(externalHighTr, symCandidate);
  }
  const symFs = realSymlinkCreated
    ? fs
    : {
        ...fs,
        lstatSync(p, options) {
          const st = fs.lstatSync(p, options);
          if (path.resolve(String(p)) === path.resolve(symCandidate)) {
            return {
              ...st,
              isSymbolicLink: () => true,
              isFile: () => false,
              isDirectory: () => false,
            };
          }
          return st;
        },
      };
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-derived-99',
        agent_id: 'sym-worker',
        transcript_path: parentTr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sym_1',
        tool_input: { file_path: f1 },
        tool_response: { content: 'alpha\n' },
      },
      { fs: symFs }
    ),
    {},
    'Symlinked derived subagent transcript must be rejected'
  );

  // Invalid traversal agent_id '..' never escapes subagents/
  assert.deepEqual(
    tgc.runHook(['--post-read'], {
      session_id: 'sess-derived-99',
      agent_id: '..',
      transcript_path: parentTr,
      cwd: fx.ws,
      tool_use_id: 'toolu_dotdot_1',
      tool_input: { file_path: f1 },
      tool_response: { content: 'alpha\n' },
    }),
    {}
  );

  // 27c. Non-.jsonl transcript_path falls back to clean session_id stem
  const nonJsonlTr = path.join(fx.transcriptDir, 'session-main.log');
  fs.writeFileSync(nonJsonlTr, '', 'utf8');
  const altSubDir = path.join(fx.transcriptDir, 'sess-alt-55', 'subagents');
  fs.mkdirSync(altSubDir, { recursive: true });
  fs.writeFileSync(
    path.join(altSubDir, 'agent-alt-1.jsonl'),
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'sub_alt_146k',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 145000,
          output_tokens: 0,
        },
      },
    }) + '\n',
    'utf8'
  );
  const altNotice = tgc.runHook(['--post-read'], {
    session_id: 'sess-alt-55',
    agent_id: 'alt-1',
    transcript_path: nonJsonlTr,
    cwd: fx.ws,
    tool_use_id: 'toolu_alt_1',
    tool_input: { file_path: f1 },
    tool_response: { content: 'alpha\n' },
  });
  assertPostToolNotice(altNotice, 'non-.jsonl transcript_path fallback via clean session_id');
  assert.match(altNotice.hookSpecificOutput.additionalContext, /~146K tokens \(stage-split threshold: 135K\)/);

  // 27d. Already-prefixed agent_id ('agent-xyz') probes agent-agent-xyz.jsonl first, then falls back to agent-xyz.jsonl
  const prefixedTr = path.join(derivedSubDir, 'agent-xyz.jsonl');
  fs.writeFileSync(
    prefixedTr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'sub_prefixed_147k',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 146000,
          output_tokens: 0,
        },
      },
    }) + '\n',
    'utf8'
  );
  const prefNotice = tgc.runHook(['--post-read'], {
    session_id: 'sess-derived-99',
    agent_id: 'agent-xyz',
    transcript_path: parentTr,
    cwd: fx.ws,
    tool_use_id: 'toolu_pref_1',
    tool_input: { file_path: f1 },
    tool_response: { content: 'alpha\n' },
  });
  assertPostToolNotice(prefNotice, 'already-prefixed agent-xyz resolves agent-xyz.jsonl');
  assert.match(prefNotice.hookSpecificOutput.additionalContext, /~147K tokens \(stage-split threshold: 135K\)/);

  // When both agent-agent-prio.jsonl and agent-prio.jsonl exist, agent-agent-prio.jsonl is probed first
  fs.writeFileSync(
    path.join(derivedSubDir, 'agent-prio.jsonl'),
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'sub_prio_low',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 10000, output_tokens: 0 },
      },
    }) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(derivedSubDir, 'agent-agent-prio.jsonl'),
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        id: 'sub_prio_high',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 147000, output_tokens: 0 },
      },
    }) + '\n',
    'utf8'
  );
  const prioNotice = tgc.runHook(['--post-read'], {
    session_id: 'sess-derived-99',
    agent_id: 'agent-prio',
    transcript_path: parentTr,
    cwd: fx.ws,
    tool_use_id: 'toolu_prio_1',
    tool_input: { file_path: f1 },
    tool_response: { content: 'alpha\n' },
  });
  assertPostToolNotice(prioNotice, 'agent-agent-prio.jsonl probed before agent-prio.jsonl');
  assert.match(prioNotice.hookSpecificOutput.additionalContext, /~148K tokens \(stage-split threshold: 135K\)/);

  // Symlink guard also applies to already-prefixed agent-sympref.jsonl fallback
  const symPrefCandidate = path.join(derivedSubDir, 'agent-sympref.jsonl');
  fs.copyFileSync(externalHighTr, symPrefCandidate);
  const symPrefFs = {
    ...fs,
    lstatSync(p, options) {
      const st = fs.lstatSync(p, options);
      if (path.resolve(String(p)) === path.resolve(symPrefCandidate)) {
        return {
          ...st,
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false,
        };
      }
      return st;
    },
  };
  assert.deepEqual(
    tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-derived-99',
        agent_id: 'agent-sympref',
        transcript_path: parentTr,
        cwd: fx.ws,
        tool_use_id: 'toolu_sympref_1',
        tool_input: { file_path: f1 },
        tool_response: { content: 'alpha\n' },
      },
      { fs: symPrefFs }
    ),
    {},
    'Symlinked agent-<id>.jsonl fallback must be rejected'
  );
});

test('28. install.ps1 -InstallClaude preserves existing scopes, projectPath working directories, deduplicates, and verifies all refreshed scopes', t => {
  const pwshCheck = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
  });
  if (pwshCheck.error || pwshCheck.status !== 0) {
    t.skip('pwsh not available on PATH');
    return;
  }

  const fx = makeFixture(t);
  fs.writeFileSync(path.join(fx.root, 'package.json'), '{"type":"commonjs"}\n', 'utf8');

  const stripWinPrefix = p => (process.platform === 'win32' ? String(p).replace(/^\\\\\?\\(?=[A-Za-z]:)/, '') : String(p));
  const mkRealDir = name => {
    const dir = path.join(fx.root, name);
    fs.mkdirSync(dir, { recursive: true });
    return stripWinPrefix(fs.realpathSync.native(dir));
  };
  const projDirA = mkRealDir('project alpha');
  const projDirB = mkRealDir('project beta');
  const missingProjDir = path.join(fx.root, 'missing-project-dir');
  const mktRoot = mkRealDir('mock-marketplace');
  const statePath = path.join(fx.root, 'mock-claude-state.json');
  const logPath = path.join(fx.root, 'mock-claude-calls.jsonl');

  const normPath = p => {
    let raw = String(p);
    try {
      raw = fs.realpathSync.native(raw);
    } catch {
      // Non-existent path: fall back to lexical normalization
    }
    const resolved = path.resolve(stripWinPrefix(raw));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };

  const mockJs = path.join(fx.root, 'mock-claude-stateful.js');
  fs.writeFileSync(
    mockJs,
    [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const stateFile = process.env.TG_MOCK_STATE;',
      'const logFile = process.env.TG_MOCK_LOG;',
      'const argv = process.argv.slice(2);',
      'const cwd = process.cwd();',
      'const norm = p => {',
      '  let raw = String(p);',
      '  try {',
      '    raw = fs.realpathSync.native(raw);',
      '  } catch {',
      '    // Non-existent path: fall back to lexical normalization',
      '  }',
      '  const cleaned = process.platform === "win32" ? raw.replace(/^\\\\\\\\\\?\\\\(?=[A-Za-z]:)/, "") : raw;',
      '  const r = path.resolve(cleaned);',
      '  return process.platform === "win32" ? r.toLowerCase() : r;',
      '};',
      'fs.appendFileSync(logFile, JSON.stringify({ argv, cwd }) + "\\n", "utf8");',
      'const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));',
      'const getScopeArg = args => {',
      '  const idx = args.indexOf("--scope");',
      '  return idx >= 0 && idx + 1 < args.length ? String(args[idx + 1]).trim().toLowerCase() : "";',
      '};',
      'if (argv[0] === "plugin" && argv[1] === "list") {',
      '  process.stderr.write("[WARN] mock claude list stderr\\n");',
      '  process.stdout.write(JSON.stringify(state.installed) + "\\n");',
      '  process.exit(0);',
      '}',
      'if (argv[0] === "plugin" && argv[1] === "uninstall") {',
      '  const targetId = argv[2] || "";',
      '  const scope = getScopeArg(argv) || "user";',
      '  const normCwd = norm(cwd);',
      '  const hasExactPathMatch = (scope === "project" || scope === "local") && state.installed.some(e =>',
      '    String(e.id || "") === targetId &&',
      '    String(e.scope || "user").trim().toLowerCase() === scope &&',
      '    e.projectPath && norm(e.projectPath) === normCwd',
      '  );',
      '  let removed = 0;',
      '  state.installed = state.installed.filter(entry => {',
      '    const eId = String(entry.id || "");',
      '    const eScope = String(entry.scope || "user").trim().toLowerCase();',
      '    if (eId !== targetId || eScope !== scope) return true;',
      '    if (scope === "project" || scope === "local") {',
      '      if (entry.projectPath) {',
      '        if (norm(entry.projectPath) !== normCwd) return true;',
      '      } else if (hasExactPathMatch) {',
      '        return true;',
      '      }',
      '    }',
      '    removed++;',
      '    return false;',
      '  });',
      '  if (removed === 0) {',
      '    process.stderr.write(`No matching plugin for uninstall: ${targetId} (${scope}) in ${cwd}\\n`);',
      '    process.exit(1);',
      '  }',
      '  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
      '  process.stdout.write(`Uninstalled ${targetId} (${scope})\\n`);',
      '  process.exit(0);',
      '}',
      'if (argv[0] === "plugin" && argv[1] === "install") {',
      '  const name = argv[2] || "token-governor";',
      '  const explicitScope = getScopeArg(argv);',
      '  const requestedScope = explicitScope || "user";',
      '  const actualScope = state.collapseProjectToUser && requestedScope === "project" ? "user" : requestedScope;',
      '  const ver = (state.versionByScope && state.versionByScope[actualScope]) || state.installVersion || "0.2.0";',
      '  const entry = { id: `${name}@token-governor`, version: ver, scope: actualScope, enabled: true };',
      '  if (actualScope === "project" || actualScope === "local") {',
      '    entry.projectPath = cwd;',
      '  }',
      '  state.installCount = (state.installCount || 0) + 1;',
      '  const dropInstall = Array.isArray(state.dropInstallOrdinals) && state.dropInstallOrdinals.includes(state.installCount);',
      '  if (!dropInstall) {',
      '    state.installed.push(entry);',
      '  }',
      '  fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");',
      '  process.stdout.write(`Installed ${entry.id} (${actualScope})\\n`);',
      '  process.exit(0);',
      '}',
      'process.stderr.write(`Unsupported mock claude args: ${JSON.stringify(argv)}\\n`);',
      'process.exit(2);',
    ].join('\n') + '\n',
    'utf8'
  );

  let mockExe;
  if (process.platform === 'win32') {
    mockExe = path.join(fx.root, 'mock-claude-stateful.cmd');
    fs.writeFileSync(mockExe, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`, 'utf8');
  } else {
    mockExe = path.join(fx.root, 'mock-claude-stateful.sh');
    fs.writeFileSync(mockExe, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });
  }

  const flatOutput = res =>
    String(res.stdout || '')
      .concat('\n', String(res.stderr || ''))
      .replace(/\x1B\[[0-9;]*m/g, '')
      .replace(/\r?\n\s*\|\s*/g, ' ')
      .replace(/\s+/g, ' ');

  const runScenario = (initialState, psAction) => {
    fs.writeFileSync(statePath, JSON.stringify(initialState), 'utf8');
    fs.writeFileSync(logPath, '', 'utf8');
    const psCmd = [
      '$ErrorActionPreference = "Stop"',
      'if ($null -ne $PSStyle) { $PSStyle.OutputRendering = "PlainText" }',
      '. $env:TG_INSTALL_PS1',
      psAction,
    ].join('\n');
    const res = spawnSync('pwsh', ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NO_COLOR: '1',
        TG_INSTALL_PS1: path.join(REPO_ROOT, 'install.ps1'),
        TG_MOCK_CLAUDE: mockExe,
        TG_MOCK_MKT: mktRoot,
        TG_MOCK_STATE: statePath,
        TG_MOCK_LOG: logPath,
      },
    });
    const rawLog = fs.readFileSync(logPath, 'utf8').trim();
    const calls = rawLog ? rawLog.split(/\r?\n/).map(line => JSON.parse(line)) : [];
    const finalState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return { res, calls, finalState, text: flatOutput(res) };
  };

  // 28a. Fresh -InstallClaude (empty [] pre-list) calls plugin install once with NO --scope flag (default user scope)
  {
    const { res, calls, finalState } = runScenario(
      { installed: [], installVersion: '0.2.0' },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.equal(res.status, 0, `28a fresh install failed: ${res.stdout}\n${res.stderr}`);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].argv, ['plugin', 'list', '--json']);
    assert.deepEqual(calls[1].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot]);
    assert.equal(calls[1].argv.includes('--scope'), false, 'Fresh install must NOT pass --scope');
    assert.deepEqual(calls[2].argv, ['plugin', 'list', '--json']);
    assert.equal(finalState.installed.length, 1);
    assert.equal(finalState.installed[0].scope, 'user');
    assert.equal(finalState.installed[0].version, '0.2.0');
  }

  // 28b. Refreshing a project-only existing install uninstalls and reinstalls with --scope project and preserves projectPath CWD
  {
    const { res, calls, finalState } = runScenario(
      {
        installed: [
          {
            id: 'token-governor@token-governor',
            scope: 'project',
            projectPath: projDirA,
            version: '0.1.9',
            enabled: true,
          },
        ],
        installVersion: '0.2.0',
      },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.equal(res.status, 0, `28b project refresh failed: ${res.stdout}\n${res.stderr}`);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[1].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'project']);
    assert.equal(normPath(calls[1].cwd), normPath(projDirA), 'uninstall must run in projectPath');
    assert.deepEqual(calls[2].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'project']);
    assert.equal(normPath(calls[2].cwd), normPath(projDirA), 'install must run in projectPath');
    assert.equal(finalState.installed.length, 1);
    assert.equal(finalState.installed[0].scope, 'project');
    assert.equal(normPath(finalState.installed[0].projectPath), normPath(projDirA));
    assert.equal(finalState.installed[0].version, '0.2.0');
  }

  // 28c. Refreshing multi-scope (project + local + user) reinstalls all 3 scopes, checks all versions, and fails on mismatch or dropped scope
  {
    const multiInitial = [
      { id: 'token-governor@token-governor', scope: 'project', projectPath: projDirA, version: '0.1.9', enabled: true },
      { id: 'token-governor@token-governor', scope: 'local', projectPath: projDirB, version: '0.1.9', enabled: true },
      { id: 'token-governor@token-governor', scope: 'user', version: '0.1.9', enabled: true },
    ];
    const okRun = runScenario(
      { installed: multiInitial, installVersion: '0.2.0' },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.equal(okRun.res.status, 0, `28c multi-scope refresh failed: ${okRun.res.stdout}\n${okRun.res.stderr}`);
    const uninstallCalls = okRun.calls.filter(c => c.argv[1] === 'uninstall');
    const installCalls = okRun.calls.filter(c => c.argv[1] === 'install');
    assert.equal(uninstallCalls.length, 3);
    assert.equal(installCalls.length, 3);
    assert.deepEqual(uninstallCalls[0].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'project']);
    assert.equal(normPath(uninstallCalls[0].cwd), normPath(projDirA));
    assert.deepEqual(uninstallCalls[1].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'local']);
    assert.equal(normPath(uninstallCalls[1].cwd), normPath(projDirB));
    assert.deepEqual(uninstallCalls[2].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'user']);
    assert.deepEqual(installCalls[0].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'project']);
    assert.equal(normPath(installCalls[0].cwd), normPath(projDirA));
    assert.deepEqual(installCalls[1].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'local']);
    assert.equal(normPath(installCalls[1].cwd), normPath(projDirB));
    assert.deepEqual(installCalls[2].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'user']);
    assert.equal(okRun.finalState.installed.length, 3);

    // Non-index-0 version mismatch (user entry stays 0.1.9 while project & local are 0.2.0) MUST fail!
    const mismatchRun = runScenario(
      {
        installed: multiInitial,
        versionByScope: { project: '0.2.0', local: '0.2.0', user: '0.1.9' },
      },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.notEqual(mismatchRun.res.status, 0, 'Mismatched version on non-zero scope entry must fail verification');
    assert.match(mismatchRun.text, /version mismatch.*scope 'user'/i);

    // Collapsed scope (project silently rewritten to user in post-list) MUST fail!
    const collapsedRun = runScenario(
      {
        installed: [{ id: 'token-governor@token-governor', scope: 'project', projectPath: projDirA, version: '0.1.9' }],
        installVersion: '0.2.0',
        collapseProjectToUser: true,
      },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.notEqual(collapsedRun.res.status, 0, 'Dropped/collapsed project scope must fail verification');
    assert.match(collapsedRun.text, /expected scope 'project' was not found/i);
    // Dropped second project target when post-list has path on remaining entry MUST fail unconditionally!
    const droppedCountRun = runScenario(
      {
        installed: [
          { id: 'token-governor@token-governor', scope: 'project', projectPath: projDirA, version: '0.1.9' },
          { id: 'token-governor@token-governor', scope: 'project', version: '0.1.9' },
        ],
        installVersion: '0.2.0',
        dropInstallOrdinals: [2],
      },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.notEqual(droppedCountRun.res.status, 0, 'Dropped scope target must fail unconditional scope count verification');
    assert.match(droppedCountRun.text, /expected 2 entries for scope 'project' and found 1/i);
  }

  // 28d. Duplicate entries deduplicate cleanly, missing projectPath skips without mutating CWD while valid siblings refresh, and all-missing throws
  {
    const projDirADup = process.platform === 'win32' ? `\\\\?\\${projDirA}\\` : projDirA + path.sep;
    const dupRun = runScenario(
      {
        installed: [
          { id: 'token-governor@token-governor', scope: 'project', projectPath: projDirA, version: '0.1.9' },
          { id: 'token-governor@token-governor', scope: 'PROJECT', projectPath: projDirADup, version: '0.1.9' },
          { id: 'token-governor@legacy', scope: 'local', projectPath: projDirB, version: '0.1.8' },
          { id: 'token-governor@token-governor', scope: 'local', projectPath: projDirB, version: '0.1.9' },
        ],
        installVersion: '0.2.0',
      },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.equal(dupRun.res.status, 0, `28d dedup refresh failed: ${dupRun.res.stdout}\n${dupRun.res.stderr}`);
    const uninstallCalls = dupRun.calls.filter(c => c.argv[1] === 'uninstall');
    const installCalls = dupRun.calls.filter(c => c.argv[1] === 'install');
    // Identical (id, scope, projectPath) uninstalls once; distinct legacy + current id uninstall once each; reinstalls deduplicate to 1 project + 1 local
    assert.equal(uninstallCalls.length, 3);
    assert.equal(installCalls.length, 2);
    assert.deepEqual(installCalls[0].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'project']);
    assert.equal(normPath(installCalls[0].cwd), normPath(projDirA));
    assert.deepEqual(installCalls[1].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'local']);
    assert.equal(normPath(installCalls[1].cwd), normPath(projDirB));

    // Missing projectPath emits warning and is skipped (NOT installed into CWD) while valid sibling scopes still refresh cleanly
    const partialMissingRun = runScenario(
      {
        installed: [
          { id: 'token-governor@token-governor', scope: 'project', projectPath: missingProjDir, version: '0.1.9' },
          { id: 'token-governor@token-governor', scope: 'project', projectPath: projDirA, version: '0.1.9' },
          { id: 'token-governor@token-governor', scope: 'user', version: '0.1.9' },
        ],
        installVersion: '0.2.0',
      },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.equal(partialMissingRun.res.status, 0, `28d partial missing projectPath refresh failed: ${partialMissingRun.res.stdout}\n${partialMissingRun.res.stderr}`);
    assert.match(partialMissingRun.text, /WARNING:.*missing or invalid projectPath/i);
    const partialUninstalls = partialMissingRun.calls.filter(c => c.argv[1] === 'uninstall');
    const partialInstalls = partialMissingRun.calls.filter(c => c.argv[1] === 'install');
    assert.equal(partialUninstalls.length, 2, 'Missing projectPath entry must be skipped on uninstall');
    assert.equal(partialInstalls.length, 2, 'Missing projectPath entry must be skipped on install (never installed into CWD)');
    assert.deepEqual(partialInstalls[0].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'project']);
    assert.equal(normPath(partialInstalls[0].cwd), normPath(projDirA));
    assert.deepEqual(partialInstalls[1].argv, ['plugin', 'install', 'token-governor', '--marketplace', mktRoot, '--scope', 'user']);
    const repoCwdNorm = normPath(process.cwd());
    assert.equal(
      partialMissingRun.finalState.installed.some(e => e.scope === 'project' && e.projectPath && normPath(e.projectPath) === repoCwdNorm),
      false,
      'Must NEVER install missing projectPath entry into CWD'
    );
    assert.equal(partialMissingRun.finalState.installed.length, 3);
    assert.ok(
      partialMissingRun.finalState.installed.some(e => e.scope === 'project' && e.projectPath === missingProjDir && e.version === '0.1.9'),
      'Untouched stale missing projectPath entry stays skipped'
    );
    assert.ok(
      partialMissingRun.finalState.installed.some(e => e.scope === 'project' && e.projectPath && normPath(e.projectPath) === normPath(projDirA) && e.version === '0.2.0'),
      'Valid sibling project scope refreshed to 0.2.0'
    );
    assert.ok(
      partialMissingRun.finalState.installed.some(e => e.scope === 'user' && e.version === '0.2.0'),
      'Valid sibling user scope refreshed to 0.2.0'
    );

    // All-missing-projectPath refresh MUST throw clearly without mutating CWD or calling uninstall/install
    const allMissingRun = runScenario(
      {
        installed: [
          { id: 'token-governor@token-governor', scope: 'project', projectPath: missingProjDir, version: '0.1.9' },
        ],
        installVersion: '0.2.0',
      },
      'Invoke-ClaudePluginInstall -ClaudeExe $env:TG_MOCK_CLAUDE -MarketplaceRoot $env:TG_MOCK_MKT -ExpectedVersion "0.2.0"'
    );
    assert.notEqual(allMissingRun.res.status, 0, 'All-missing-projectPath refresh must throw clearly');
    assert.match(allMissingRun.text, /WARNING:.*missing or invalid projectPath/i);
    assert.match(allMissingRun.text, /all existing installation entries reference missing or invalid projectPath/i);
    assert.equal(allMissingRun.calls.filter(c => c.argv[1] === 'uninstall').length, 0, 'Must not uninstall when all entries have missing projectPath');
    assert.equal(allMissingRun.calls.filter(c => c.argv[1] === 'install').length, 0, 'Must not install into CWD when all entries have missing projectPath');
    assert.equal(allMissingRun.finalState.installed.length, 1);
    assert.equal(allMissingRun.finalState.installed[0].projectPath, missingProjDir);
  }

  // 28e. -UninstallClaude (Invoke-ClaudePluginUninstall) preserves projectPath CWD, skips missing projectPath without touching CWD, and rejects CR/LF WorkingDirectory
  {
    const unRun = runScenario(
      {
        installed: [
          { id: 'token-governor@token-governor', scope: 'project', projectPath: projDirA, version: '0.2.0' },
          { id: 'token-governor@token-governor', scope: 'local', projectPath: projDirB, version: '0.2.0' },
          { id: 'token-governor@token-governor', scope: 'user', version: '0.2.0' },
        ],
      },
      [
        'Invoke-ClaudePluginUninstall -ClaudeExe $env:TG_MOCK_CLAUDE',
        '$wdCtrlFailed = $false',
        'try { [void](Invoke-NativeCommandSeparated -FilePath $env:TG_MOCK_CLAUDE -Arguments @("plugin","list","--json") -WorkingDirectory ("bad`ndir")) } catch { $wdCtrlFailed = $true }',
        'if (-not $wdCtrlFailed) { throw "Expected CR/LF WorkingDirectory rejection" }',
      ].join('\n')
    );
    assert.equal(unRun.res.status, 0, `28e uninstall + WorkingDirectory guard failed: ${unRun.res.stdout}\n${unRun.res.stderr}`);
    const unCalls = unRun.calls.filter(c => c.argv[1] === 'uninstall');
    assert.equal(unCalls.length, 3);
    assert.deepEqual(unCalls[0].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'project']);
    assert.equal(normPath(unCalls[0].cwd), normPath(projDirA));
    assert.deepEqual(unCalls[1].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'local']);
    assert.equal(normPath(unCalls[1].cwd), normPath(projDirB));
    assert.deepEqual(unCalls[2].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'user']);
    assert.equal(unRun.finalState.installed.length, 0);

    // Missing projectPath on uninstall emits warning and skips entry (never uninstalls from CWD) while removing valid sibling scopes
    const unMissingRun = runScenario(
      {
        installed: [
          { id: 'token-governor@token-governor', scope: 'project', projectPath: missingProjDir, version: '0.2.0' },
          { id: 'token-governor@token-governor', scope: 'user', version: '0.2.0' },
        ],
      },
      'Invoke-ClaudePluginUninstall -ClaudeExe $env:TG_MOCK_CLAUDE'
    );
    assert.equal(unMissingRun.res.status, 0, `28e uninstall with missing projectPath failed: ${unMissingRun.res.stdout}\n${unMissingRun.res.stderr}`);
    assert.match(unMissingRun.text, /WARNING:.*missing or invalid projectPath/i);
    const unMissingCalls = unMissingRun.calls.filter(c => c.argv[1] === 'uninstall');
    assert.equal(unMissingCalls.length, 1, 'Missing projectPath entry must NOT be uninstalled from CWD');
    assert.deepEqual(unMissingCalls[0].argv, ['plugin', 'uninstall', 'token-governor@token-governor', '--scope', 'user']);
    assert.equal(unMissingRun.finalState.installed.length, 1);
    assert.equal(unMissingRun.finalState.installed[0].projectPath, missingProjDir);
  }
});

test('29. run-hook.sh pre-resolves external node and blocks workspace, CLAUDE_PROJECT_DIR, and symlink decoys', t => {
  const launcherPath = path.join(CLAUDE_PLUGIN_DIR, 'scripts', 'run-hook.sh');
  const launcherBuf = fs.readFileSync(launcherPath);

  // 29a. Static invariants: pure ASCII, strict LF (0 CR bytes), #!/bin/sh, env hardening, .gitattributes
  for (let i = 0; i < launcherBuf.length; i++) {
    assert.equal(launcherBuf[i] <= 0x7f, true, `Non-ASCII byte at offset ${i} in run-hook.sh`);
    assert.notEqual(launcherBuf[i], 0x0d, `CR byte at offset ${i} in run-hook.sh (strict LF required)`);
  }
  const launcherText = launcherBuf.toString('utf8');
  assert.equal(launcherText.startsWith('#!/bin/sh\n'), true, 'run-hook.sh must start with #!/bin/sh LF');
  assert.equal(
    launcherText.includes('export NoDefaultCurrentDirectoryInExePath=1'),
    true,
    'run-hook.sh must export NoDefaultCurrentDirectoryInExePath=1'
  );
  assert.equal(
    launcherText.includes("ORIG_PATH=${PATH:-}\nPATH='/usr/bin:/bin'\nexport PATH\n"),
    true,
    "run-hook.sh must snapshot ORIG_PATH and lock PATH='/usr/bin:/bin' for utility lookups"
  );
  assert.equal(
    launcherText.includes('PATH=$ORIG_PATH\nexport PATH\nexec "$NODE_BIN" "$SCRIPT_JS_EXEC" "$@"'),
    true,
    'run-hook.sh must restore PATH=$ORIG_PATH immediately before exec'
  );
  assert.equal(
    launcherText.includes('${ProgramFiles:-${PROGRAMFILES:-}}'),
    true,
    'run-hook.sh must support both ProgramFiles and uppercase PROGRAMFILES in MSYS2'
  );
  const gitAttributes = fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
  assert.match(gitAttributes, /^\*\.sh\s+text\s+eol=lf\r?$/m, '.gitattributes must enforce LF on *.sh');

  // Locate POSIX shell runner (Git Bash on Windows, /bin/sh on POSIX)
  function findPosixShell() {
    if (process.platform !== 'win32') {
      return '/bin/sh';
    }
    const candidates = [];
    const whereGit = spawnSync('where.exe', ['git'], { encoding: 'utf8' });
    if (whereGit.status === 0 && whereGit.stdout) {
      for (const line of whereGit.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const gitRoot = path.resolve(path.dirname(trimmed), '..');
        candidates.push(
          path.join(gitRoot, 'bin', 'bash.exe'),
          path.join(gitRoot, 'usr', 'bin', 'sh.exe'),
          path.join(gitRoot, 'bin', 'sh.exe')
        );
      }
    }
    candidates.push(
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\sh.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')
    );
    for (const c of candidates) {
      if (c && fs.existsSync(c)) {
        return c;
      }
    }
    return null;
  }

  const shellExe = findPosixShell();
  assert.ok(shellExe, 'Expected /bin/sh (POSIX) or Git Bash (Windows) to test run-hook.sh');

  const fx = makeFixture(t);
  const wsSub = path.join(fx.ws, 'sub');
  const nestedCwd = path.join(fx.ws, 'nested', 'deep');
  fs.mkdirSync(wsSub, { recursive: true });
  fs.mkdirSync(nestedCwd, { recursive: true });

  const largeFile = path.join(fx.ws, 'large-decoy-test.txt');
  fs.writeFileSync(largeFile, buildLinesText(35000).content, 'utf8');
  const markerFile = path.join(fx.root, 'decoy-ran.txt');

  function plantDecoys(dir) {
    const makeShDecoy = name =>
      `#!/bin/sh\nprintf "DECOY:%s\\n" "${name}" >> "$TG_DECOY_MARKER"\nexit 42\n`;
    const cmdDecoy = '@echo off\r\necho DECOY_CMD>>"%TG_DECOY_MARKER%"\r\nexit /b 42\r\n';
    const nodePosix = path.join(dir, 'node');
    const nodeExe = path.join(dir, 'node.exe');
    const nodeCmd = path.join(dir, 'node.cmd');
    const nodeBat = path.join(dir, 'node.bat');
    fs.writeFileSync(nodePosix, makeShDecoy('node'), { mode: 0o755 });
    fs.writeFileSync(nodeExe, makeShDecoy('node.exe'), { mode: 0o755 });
    fs.writeFileSync(nodeCmd, cmdDecoy, 'utf8');
    fs.writeFileSync(nodeBat, cmdDecoy, 'utf8');
    for (const util of ['uname', 'cygpath', 'readlink']) {
      fs.writeFileSync(path.join(dir, util), makeShDecoy(util), { mode: 0o755 });
      if (process.platform === 'win32') {
        fs.writeFileSync(path.join(dir, `${util}.exe`), makeShDecoy(`${util}.exe`), { mode: 0o755 });
      }
    }
  }

  plantDecoys(fx.ws);
  plantDecoys(wsSub);

  const realNodeDir = path.dirname(process.execPath);
  const origPathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const origPathVal = process.env[origPathKey] || '';
  const pathSep = process.platform === 'win32' ? ';' : ':';

  function buildEnv(prependDirs, extraEnv = {}) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      const kl = k.toLowerCase();
      if (kl === 'nodefaultcurrentdirectoryinexepath') continue;
      if (kl === 'claude_project_dir') continue;
      if (kl === 'path') continue;
      env[k] = v;
    }
    env.PATH = [...prependDirs, realNodeDir, origPathVal].filter(v => v !== undefined).join(pathSep);
    env.TG_DECOY_MARKER = markerFile;
    Object.assign(env, extraEnv);
    return env;
  }

  function runLauncher({ cwd, pluginRoot, prependDirs, extraEnv = {}, sessionId }) {
    const payload = JSON.stringify({
      session_id: sessionId,
      transcript_path: fx.transcriptPath,
      cwd,
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_use_id: `toolu_${sessionId}`,
      tool_input: { file_path: largeFile },
    });
    const env = buildEnv(prependDirs, {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      ...extraEnv,
    });
    const t0 = performance.now();
    const res = spawnSync(
      shellExe,
      ['-c', 'exec /bin/sh "${CLAUDE_PLUGIN_ROOT}/scripts/run-hook.sh" --pre-read'],
      {
        cwd,
        env,
        input: payload,
        encoding: 'utf8',
        timeout: 10000,
      }
    );
    const elapsedMs = performance.now() - t0;
    return { res, elapsedMs };
  }

  // Sanity check: the workspace decoy satisfies [ -f ] && [ -x ] in the shell so rejection is genuine
  const decoyName = process.platform === 'win32' ? 'node.exe' : 'node';
  const decoyProbePath =
    process.platform === 'win32'
      ? path.join(fx.ws, decoyName).replace(/\\/g, '/')
      : path.join(fx.ws, decoyName);
  const probeRes = spawnSync(
    shellExe,
    ['-c', '[ -f "$1" ] && [ -x "$1" ] && printf "EXECUTABLE"', '--', decoyProbePath],
    { encoding: 'utf8', timeout: 5000 }
  );
  assert.equal(probeRes.status, 0, `Decoy probe failed: ${probeRes.stderr}`);
  assert.equal(probeRes.stdout.trim(), 'EXECUTABLE', 'Decoy binary must be executable for valid test');

  const pluginRootBash =
    process.platform === 'win32' ? CLAUDE_PLUGIN_DIR.replace(/\\/g, '/') : CLAUDE_PLUGIN_DIR;

  // 29b. Workspace CWD + subdir + '.' + empty PATH entry decoys skipped with NoDefaultCurrentDirectoryInExePath unset
  {
    const prepend = ['.', '', fx.ws, wsSub];
    const warm = runLauncher({
      cwd: fx.ws,
      pluginRoot: pluginRootBash,
      prependDirs: prepend,
      sessionId: 'sess-decoy-warm',
    });
    assert.equal(warm.res.status, 0, `29b warm failed: ${warm.res.stderr}`);
    assertPreReadDeny(JSON.parse(warm.res.stdout.trim()), '29b warm must invoke real token-governor-claude.js');
    assert.equal(fs.existsSync(markerFile), false, '29b warm: workspace decoy must NOT execute');

    let bestMs = warm.elapsedMs;
    for (let i = 0; i < 2; i++) {
      const r = runLauncher({
        cwd: fx.ws,
        pluginRoot: pluginRootBash,
        prependDirs: prepend,
        sessionId: `sess-decoy-lat-${i}`,
      });
      assert.equal(r.res.status, 0, `29b run ${i} failed: ${r.res.stderr}`);
      assertPreReadDeny(JSON.parse(r.res.stdout.trim()), `29b run ${i} real hook response`);
      assert.equal(fs.existsSync(markerFile), false, `29b run ${i}: workspace decoy must NOT execute`);
      if (r.elapsedMs < bestMs) bestMs = r.elapsedMs;
    }
    const latencyBudgetMs = process.platform === 'win32' ? 1000 : 500;
    assert.equal(
      bestMs < latencyBudgetMs,
      true,
      `Expected run-hook.sh best latency < ${latencyBudgetMs} ms, got ${bestMs.toFixed(1)} ms`
    );
  }

  // 29c. CLAUDE_PROJECT_DIR set to parent containing decoy while CWD is nested subdir -> decoy still skipped
  {
    const r = runLauncher({
      cwd: nestedCwd,
      pluginRoot: pluginRootBash,
      prependDirs: [fx.ws, wsSub],
      extraEnv: { CLAUDE_PROJECT_DIR: fx.ws },
      sessionId: 'sess-decoy-projdir',
    });
    assert.equal(r.res.status, 0, `29c failed: ${r.res.stderr}`);
    assertPreReadDeny(JSON.parse(r.res.stdout.trim()), '29c must invoke real token-governor-claude.js');
    assert.equal(fs.existsSync(markerFile), false, '29c: CLAUDE_PROJECT_DIR parent decoy must NOT execute');
  }

  // 29d. External PATH symlink (and Windows NTFS directory junction) pointing back into workspace decoy -> skipped
  {
    const extBin = path.join(fx.outside, 'ext-bin');
    fs.mkdirSync(extBin, { recursive: true });
    const targetDecoy = path.join(wsSub, decoyName);
    const extLink = path.join(extBin, decoyName);

    let fileLinkCreated = false;
    try {
      fs.symlinkSync(targetDecoy, extLink, 'file');
      fileLinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode: create MSYS .lnk symlink (never deep-copy)
      const lnRes = spawnSync(
        shellExe,
        ['-c', 'MSYS=winsymlinks:lnk ln -s -- "$1" "$2"', '--', targetDecoy.replace(/\\/g, '/'), extLink.replace(/\\/g, '/')],
        { encoding: 'utf8', timeout: 5000 }
      );
      assert.equal(lnRes.status, 0, `ln -s fallback failed: ${lnRes.stderr}`);
      fileLinkCreated = true;
    }
    assert.equal(fileLinkCreated, true, 'External symlink to workspace decoy must be created');

    const linkProbe = spawnSync(
      shellExe,
      ['-c', '[ -L "$1" ] && [ -f "$1" ] && [ -x "$1" ] && printf "SYMLINK_EXEC"', '--', process.platform === 'win32' ? extLink.replace(/\\/g, '/') : extLink],
      { encoding: 'utf8', timeout: 5000 }
    );
    assert.equal(linkProbe.status, 0, `External symlink probe failed: ${linkProbe.stderr}`);
    assert.equal(linkProbe.stdout.trim(), 'SYMLINK_EXEC', 'External decoy link must be an executable symlink');

    const prepend = ['.', fx.ws, extBin];
    if (process.platform === 'win32') {
      const extJunc = path.join(fx.outside, 'ext-junc');
      fs.symlinkSync(wsSub, extJunc, 'junction');
      prepend.splice(2, 0, extJunc);
    }

    const r = runLauncher({
      cwd: fx.ws,
      pluginRoot: pluginRootBash,
      prependDirs: prepend,
      sessionId: 'sess-decoy-symlink',
    });
    assert.equal(r.res.status, 0, `29d failed: ${r.res.stderr}`);
    assertPreReadDeny(JSON.parse(r.res.stdout.trim()), '29d must invoke real token-governor-claude.js');
    assert.equal(fs.existsSync(markerFile), false, '29d: symlinked/junctioned/utility workspace decoy must NOT execute');

    if (process.platform === 'win32') {
      // Also unset OS on Windows to force uname -s execution while '.' and fx.ws decoys lead PATH.
      const rUname = runLauncher({
        cwd: fx.ws,
        pluginRoot: pluginRootBash,
        prependDirs: prepend,
        extraEnv: { OS: '' },
        sessionId: 'sess-decoy-symlink-uname',
      });
      assert.equal(rUname.res.status, 0, `29d uname-fallback failed: ${rUname.res.stderr}`);
      assertPreReadDeny(JSON.parse(rUname.res.stdout.trim()), '29d uname-fallback must invoke real token-governor-claude.js');
      assert.equal(fs.existsSync(markerFile), false, '29d uname-fallback: decoy must NOT execute');
    }
  }

  // 29e. Spaced ${CLAUDE_PLUGIN_ROOT} (with apostrophe, plus Windows backslash + MSYS_NO_PATHCONV=1)
  {
    const spacedRoot = path.join(fx.root, "plugin root with spaces O'Test");
    const spacedScripts = path.join(spacedRoot, 'scripts');
    fs.mkdirSync(spacedScripts, { recursive: true });
    fs.copyFileSync(launcherPath, path.join(spacedScripts, 'run-hook.sh'));
    fs.copyFileSync(SCRIPT_PATH, path.join(spacedScripts, 'token-governor-claude.js'));

    const spacedForward = process.platform === 'win32' ? spacedRoot.replace(/\\/g, '/') : spacedRoot;
    const rFwd = runLauncher({
      cwd: fx.ws,
      pluginRoot: spacedForward,
      prependDirs: ['.', fx.ws],
      sessionId: 'sess-decoy-spaced-fwd',
    });
    assert.equal(rFwd.res.status, 0, `29e spaced forward-slash failed: ${rFwd.res.stderr}`);
    assertPreReadDeny(JSON.parse(rFwd.res.stdout.trim()), '29e spaced root real hook response');
    assert.equal(fs.existsSync(markerFile), false, '29e forward: decoy must NOT execute');

    if (process.platform === 'win32') {
      const rWin = runLauncher({
        cwd: fx.ws,
        pluginRoot: spacedRoot,
        prependDirs: ['.', fx.ws],
        extraEnv: { MSYS_NO_PATHCONV: '1' },
        sessionId: 'sess-decoy-spaced-win',
      });
      assert.equal(rWin.res.status, 0, `29e Windows backslash + MSYS_NO_PATHCONV=1 failed: ${rWin.res.stderr}`);
      assertPreReadDeny(JSON.parse(rWin.res.stdout.trim()), '29e Windows backslash real hook response');
      assert.equal(fs.existsSync(markerFile), false, '29e backslash: decoy must NOT execute');
    }
  }

  // 29f. Missing token-governor-claude.js next to run-hook.sh fails open cleanly with {}
  {
    const orphanRoot = path.join(fx.root, 'orphan-plugin');
    const orphanScripts = path.join(orphanRoot, 'scripts');
    fs.mkdirSync(orphanScripts, { recursive: true });
    fs.copyFileSync(launcherPath, path.join(orphanScripts, 'run-hook.sh'));

    const orphanRootBash = process.platform === 'win32' ? orphanRoot.replace(/\\/g, '/') : orphanRoot;
    const rOrphan = runLauncher({
      cwd: fx.ws,
      pluginRoot: orphanRootBash,
      prependDirs: ['.', fx.ws],
      sessionId: 'sess-decoy-orphan',
    });
    assert.equal(rOrphan.res.status, 0, `29f orphan fail-open failed: ${rOrphan.res.stderr}`);
    assertPassThrough(JSON.parse(rOrphan.res.stdout.trim()), '29f missing JS must fail open with {}');
    assert.equal(fs.existsSync(markerFile), false, '29f: decoy must NOT execute');
  }
});

test('30. normalizeClaudeWorkspace and resolveSafeProjectIdentity match Antigravity parity and reject system/temp/.claude paths', t => {
  const tgAgy = require(path.join(AGY_PLUGIN_DIR, 'scripts', 'token-governor.js'));
  const fx = makeFixture(t);

  const repoDir = path.join(fx.root, 'demo-repo');
  const nestedDir = path.join(repoDir, 'src', 'nested');
  const worktreeDir = path.join(repoDir, '.claude', 'worktrees', 'feat-telemetry', 'src');
  const plainDir = path.join(fx.root, 'plain-dir');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });

  assert.equal(tgc.normalizeClaudeWorkspace(repoDir), path.resolve(repoDir));
  assert.equal(tgc.normalizeClaudeWorkspace(nestedDir), path.resolve(repoDir));
  assert.equal(tgc.normalizeClaudeWorkspace(worktreeDir), path.resolve(repoDir));
  assert.equal(tgc.normalizeClaudeWorkspace(plainDir), path.resolve(plainDir));

  // Verify exact projId/projName parity on non-system, non-tmp synthetic workspace (works on Windows where os.tmpdir includes AppData)
  const synRepo = '/opt/mock-work/demo-repo';
  const synNested = '/opt/mock-work/demo-repo/src/nested';
  const synWorktree = '/opt/mock-work/demo-repo/.claude/worktrees/feat-telemetry/src';
  const synPlain = '/opt/mock-work/plain-dir';
  const mockDirStat = { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
  const mockFs = {
    lstatSync(p) {
      if (p === synRepo || p === `${synRepo}/.git` || p === synPlain) return mockDirStat;
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    realpathSync(p) { return p; },
  };
  mockFs.realpathSync.native = p => p;
  const synOpts = { platform: 'linux', fs: mockFs, homedir: '/home/dev', tmpdir: '/tmp' };

  const agyRepoId = tgAgy.resolveSafeProjectIdentity(synRepo, synOpts);
  const clRepoId = tgc.resolveSafeProjectIdentity(tgc.normalizeClaudeWorkspace(synRepo, synOpts), synOpts);
  const clNestedId = tgc.resolveSafeProjectIdentity(tgc.normalizeClaudeWorkspace(synNested, synOpts), synOpts);
  const clWorktreeId = tgc.resolveSafeProjectIdentity(tgc.normalizeClaudeWorkspace(synWorktree, synOpts), synOpts);
  const agyPlainId = tgAgy.resolveSafeProjectIdentity(synPlain, synOpts);
  const clPlainId = tgc.resolveSafeProjectIdentity(tgc.normalizeClaudeWorkspace(synPlain, synOpts), synOpts);

  assert.notEqual(agyRepoId.projId, 'unassigned');
  assert.equal(agyRepoId.projName, 'demo-repo');
  assert.deepEqual(clRepoId, agyRepoId, 'repo root projId/projName matches Antigravity');
  assert.deepEqual(clNestedId, agyRepoId, 'nested subdir projId/projName matches Antigravity');
  assert.deepEqual(clWorktreeId, agyRepoId, '.claude/worktrees/<slug> projId/projName matches Antigravity');
  assert.deepEqual(clPlainId, agyPlainId, 'non-git safe dir matches Antigravity');

  // Also verify live parity on REPO_ROOT without custom tmpdir when repo is outside os.tmpdir
  const agyLive = tgAgy.resolveSafeProjectIdentity(REPO_ROOT);
  const clLive = tgc.resolveSafeProjectIdentity(tgc.normalizeClaudeWorkspace(path.join(REPO_ROOT, '.claude', 'worktrees', 'wt-check', 'tests')));
  assert.deepEqual(clLive, agyLive, 'real repo worktree matches Antigravity identity');

  // Home dir, temp dir, AppData, and /.claude/ internal dirs -> UNASSIGNED
  const UNASSIGNED = { projId: 'unassigned', projName: 'General / No Workspace' };
  assert.deepEqual(tgc.resolveSafeProjectIdentity(os.homedir()), UNASSIGNED, 'home dir -> UNASSIGNED');
  assert.deepEqual(tgc.resolveSafeProjectIdentity(os.tmpdir()), UNASSIGNED, 'temp dir -> UNASSIGNED');
  assert.deepEqual(tgc.resolveSafeProjectIdentity(fx.ws), UNASSIGNED, 'temp subdir -> UNASSIGNED');

  const appDataPath = process.platform === 'win32'
    ? 'D:\\MockHome\\AppData\\Roaming\\app'
    : '/mock/AppData/Roaming/app';
  const claudeInternalPath = process.platform === 'win32'
    ? 'D:\\MockHome\\.claude\\projects\\internal'
    : '/mock/.claude/projects/internal';
  assert.deepEqual(tgc.resolveSafeProjectIdentity(appDataPath), UNASSIGNED, 'AppData -> UNASSIGNED');
  assert.deepEqual(tgc.resolveSafeProjectIdentity(claudeInternalPath), UNASSIGNED, '/.claude/ internal dir -> UNASSIGNED');
});

test('31. makeClaudeConvId, isTmpTestPayload, and resolveTelemetryDir opt-out/override/tmp suppression', t => {
  const fx = makeFixture(t);

  // makeClaudeConvId
  assert.equal(tgc.makeClaudeConvId({ session_id: 'sess-abc-123' }), 'sess-abc-123');
  assert.equal(tgc.makeClaudeConvId({ session_id: 'sess-abc-123', agent_id: 'w42' }), 'sess-abc-123--agent-w42');
  assert.equal(tgc.makeClaudeConvId({}), '');
  assert.equal(tgc.makeClaudeConvId({ session_id: '' }), '');
  assert.equal(tgc.makeClaudeConvId({ session_id: '..' }), '');
  assert.equal(tgc.makeClaudeConvId({ session_id: 'bad/session' }), '');
  assert.equal(tgc.makeClaudeConvId({ session_id: 'has space' }), '');
  const longSess = 's'.repeat(122);
  assert.equal(tgc.makeClaudeConvId({ session_id: longSess, agent_id: 'sub1' }), 'agent-sub1');

  // isTmpTestPayload
  assert.equal(tgc.isTmpTestPayload({ cwd: fx.ws }), true, 'tmpdir cwd detected');
  assert.equal(tgc.isTmpTestPayload({ transcript_path: fx.transcriptPath }), true, 'tmpdir transcript_path detected');
  assert.equal(tgc.isTmpTestPayload({ tool_input: { file_path: path.join(fx.ws, 'a.js') } }), true, 'tmpdir file_path detected');
  const safeNonTmp = process.platform === 'win32' ? 'D:\\MockProjects\\repo-alpha' : '/opt/mock-projects/repo-alpha';
  assert.equal(tgc.isTmpTestPayload({ cwd: safeNonTmp, transcript_path: path.join(safeNonTmp, 's.jsonl') }), false);

  // resolveTelemetryDir env controls
  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  const prevDir = process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
  try {
    const nonTmpPayload = { cwd: safeNonTmp };
    const customDir = path.join(fx.root, 'env-tel-dir');
    const depsDir = path.join(fx.root, 'deps-tel-dir');

    for (const offVal of ['0', 'false', 'off', 'OFF']) {
      process.env.TOKEN_GOVERNOR_TELEMETRY = offVal;
      process.env.TOKEN_GOVERNOR_TELEMETRY_DIR = customDir;
      assert.equal(tgc.resolveTelemetryDir(nonTmpPayload, { telemetryDir: depsDir }), '', `TOKEN_GOVERNOR_TELEMETRY=${offVal} disables telemetry`);
    }

    delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    process.env.TOKEN_GOVERNOR_TELEMETRY_DIR = customDir;
    assert.equal(tgc.resolveTelemetryDir(nonTmpPayload), customDir, 'TOKEN_GOVERNOR_TELEMETRY_DIR overrides default');
    assert.equal(tgc.resolveTelemetryDir(nonTmpPayload, { telemetryDir: depsDir }), depsDir, 'deps.telemetryDir overrides env dir');

    delete process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
    assert.equal(tgc.resolveTelemetryDir({ cwd: fx.ws }), '', 'tmpdir payload suppresses default live telemetry dir');
    assert.equal(
      tgc.resolveTelemetryDir(nonTmpPayload),
      path.join(os.homedir(), '.gemini', 'token-governor-telemetry'),
      'non-tmp payload resolves default ~/.gemini/token-governor-telemetry',
    );
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
    if (prevDir === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
    else process.env.TOKEN_GOVERNOR_TELEMETRY_DIR = prevDir;
  }
});

test('32. runHook fail-open telemetry emission for deny_range, confirm_read (normal, >5MB, binary, fallback), and deny_dup', t => {
  const fx = makeFixture(t);
  const telDir = path.join(fx.root, 'telemetry');
  const sentinelTmp = process.platform === 'win32' ? 'Z:\\__tgc_no_tmp__' : '/__tgc_no_tmp__';
  const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
  const evFile = path.join(telDir, 'events-2026-12.jsonl');
  const readEvents = () => fs.existsSync(evFile)
    ? fs.readFileSync(evFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];

  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    delete process.env.TOKEN_GOVERNOR_TELEMETRY;

    const large = buildLinesText(40000);
    const largePath = path.join(fx.ws, 'large.txt');
    fs.writeFileSync(largePath, large.content, 'utf8');

    const baseOpts = { stateDir: fx.customStateDir, telemetryDir: telDir, nowMs, tmpdir: sentinelTmp };
    const expectedIdent = tgc.resolveSafeProjectIdentity(tgc.normalizeClaudeWorkspace(REPO_ROOT), { tmpdir: sentinelTmp });

    // 32a. deny_range on large text file without limit
    const denyRangeOut = tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-tel-32',
        tool_use_id: 'tu_deny_range',
        cwd: REPO_ROOT,
        transcript_path: fx.transcriptPath,
        tool_input: { file_path: largePath },
      },
      baseOpts
    );
    assertPreReadDeny(denyRangeOut, '32a deny_range');
    let evs = readEvents();
    assert.equal(evs.length, 1);
    assert.equal(evs[0].v, 1);
    assert.equal(evs[0].ev, 'deny_range');
    assert.equal(evs[0].fullBytes, large.byteLength);
    assert.equal(evs[0].bin, 0);
    assert.equal(evs[0].lineCount, large.lineCount);
    assert.equal(evs[0].maxSpan, 600);
    assert.equal(evs[0].ext, '.txt');
    assert.equal(evs[0].projId, expectedIdent.projId);
    assert.equal(evs[0].projName, expectedIdent.projName);
    assert.equal(evs[0].convId, 'sess-tel-32');
    assert.equal(evs[0].callId, 'tu_deny_range');
    assert.equal(evs[0].stepIdx, null);
    assert.equal(evs[0].sub, 0);

    // 32b. confirm_read via pendingTm on normal bounded read
    const preBounded = tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-tel-32',
        tool_use_id: 'tu_bounded_1',
        cwd: fx.ws,
        transcript_path: fx.transcriptPath,
        tool_input: { file_path: largePath, offset: 1, limit: 100 },
      },
      baseOpts
    );
    assertPassThrough(preBounded, '32b pre-read bounded');
    const postBounded = tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-tel-32',
        tool_use_id: 'tu_bounded_1',
        cwd: fx.ws,
        transcript_path: fx.transcriptPath,
        tool_input: { file_path: largePath, offset: 1, limit: 100 },
        tool_response: { content: 'ok' },
      },
      baseOpts
    );
    assertPassThrough(postBounded, '32b post-read bounded');
    evs = readEvents();
    assert.equal(evs.length, 2);
    assert.equal(evs[1].ev, 'confirm_read');
    assert.equal(evs[1].callId, 'tu_bounded_1');
    assert.equal(evs[1].fullBytes, large.byteLength);
    assert.equal(evs[1].bin, 0);
    assert.equal(evs[1].ext, '.txt');
    assert.equal(evs[1].bounded, 1);
    assert.equal(evs[1].startLine, 1);
    assert.equal(evs[1].endLine, 100);
    assert.equal(evs[1].byteOff, -1);
    assert.equal(evs[1].sub, 0);
    assert.match(evs[1].shaId, /^[0-9a-f]{8}$/);

    // 32c. deny_dup (confirmed)
    const dupConfirmed = tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-tel-32',
        tool_use_id: 'tu_dup_confirmed',
        cwd: fx.ws,
        transcript_path: fx.transcriptPath,
        tool_input: { file_path: largePath, offset: 1, limit: 100 },
      },
      baseOpts
    );
    assertPreReadDeny(dupConfirmed, '32c deny_dup confirmed');
    evs = readEvents();
    assert.equal(evs.length, 3);
    assert.equal(evs[2].ev, 'deny_dup');
    assert.equal(evs[2].callId, 'tu_dup_confirmed');
    assert.equal(evs[2].shaId, evs[1].shaId);
    assert.equal(evs[2].matchedStepIdx, null);
    assert.equal(evs[2].byteOff, -1);
    assert.equal(evs[2].fullBytes, large.byteLength);

    // 32d. deny_dup (in-flight)
    assertPassThrough(
      tgc.runHook(
        ['--pre-read'],
        {
          session_id: 'sess-tel-32',
          tool_use_id: 'tu_flight_1',
          cwd: fx.ws,
          transcript_path: fx.transcriptPath,
          tool_input: { file_path: largePath, offset: 101, limit: 50 },
        },
        baseOpts
      )
    );
    const dupInFlight = tgc.runHook(
      ['--pre-read'],
      {
        session_id: 'sess-tel-32',
        tool_use_id: 'tu_flight_dup',
        cwd: fx.ws,
        transcript_path: fx.transcriptPath,
        tool_input: { file_path: largePath, offset: 101, limit: 50 },
      },
      baseOpts
    );
    assertPreReadDeny(dupInFlight, '32d deny_dup in-flight');
    evs = readEvents();
    assert.equal(evs.length, 4);
    assert.equal(evs[3].ev, 'deny_dup');
    assert.equal(evs[3].callId, 'tu_flight_dup');
    assert.equal(evs[3].matchedStepIdx, null);
    assert.equal(evs[3].byteOff, -1);
    assert.match(evs[3].shaId, /^[0-9a-f]{8}$/);

    // 32e. confirm_read via pendingTm on >5 MB binary read + binary .png read
    const hugeBinPath = path.join(fx.ws, 'huge.bin');
    const hugeBuf = Buffer.alloc(5 * 1024 * 1024 + 64, 0);
    fs.writeFileSync(hugeBinPath, hugeBuf);
    assertPassThrough(
      tgc.runHook(
        ['--pre-read'],
        {
          session_id: 'sess-tel-32',
          tool_use_id: 'tu_huge_bin',
          cwd: fx.ws,
          transcript_path: fx.transcriptPath,
          tool_input: { file_path: hugeBinPath },
        },
        baseOpts
      )
    );
    assertPassThrough(
      tgc.runHook(
        ['--post-read'],
        {
          session_id: 'sess-tel-32',
          tool_use_id: 'tu_huge_bin',
          cwd: fx.ws,
          transcript_path: fx.transcriptPath,
          tool_input: { file_path: hugeBinPath },
          tool_response: { content: 'binary' },
        },
        baseOpts
      )
    );
    evs = readEvents();
    assert.equal(evs.length, 5);
    assert.equal(evs[4].ev, 'confirm_read');
    assert.equal(evs[4].callId, 'tu_huge_bin');
    assert.equal(evs[4].fullBytes, hugeBuf.length);
    assert.equal(evs[4].bin, 1);
    assert.equal(evs[4].ext, '.bin');
    assert.equal(evs[4].shaId, 'unhashed');

    // 32f. Fallback confirm_read when --post-read runs WITHOUT prior --pre-read
    const smallPath = path.join(fx.ws, 'fallback.js');
    fs.writeFileSync(smallPath, 'const z = 42;\n', 'utf8');
    assertPassThrough(
      tgc.runHook(
        ['--post-read'],
        {
          session_id: 'sess-tel-32',
          tool_use_id: 'tu_fallback_only',
          cwd: fx.ws,
          transcript_path: fx.transcriptPath,
          tool_input: { file_path: smallPath },
          tool_response: { content: 'const z = 42;\n' },
        },
        baseOpts
      )
    );
    evs = readEvents();
    assert.equal(evs.length, 6);
    assert.equal(evs[5].ev, 'confirm_read');
    assert.equal(evs[5].callId, 'tu_fallback_only');
    assert.equal(evs[5].fullBytes, Buffer.byteLength('const z = 42;\n'));
    assert.equal(evs[5].bin, 0);
    assert.equal(evs[5].ext, '.js');
    assert.match(evs[5].shaId, /^[0-9a-f]{8}$/);
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
  }
});

test('33. firewall_80k, firewall_135k, and worker_135k telemetry obey strict Write-Before-Inject gating', t => {
  const fx = makeFixture(t);
  const telDir = path.join(fx.root, 'tel-fw');
  const nowMs = Date.UTC(2026, 11, 16, 13, 0, 0);
  const evFile = path.join(telDir, 'events-2026-12.jsonl');
  const readEvents = () => fs.existsSync(evFile)
    ? fs.readFileSync(evFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];

  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    const baseOpts = { stateDir: fx.customStateDir, telemetryDir: telDir, nowMs };

    // 33a. Coordinator 80K -> firewall_80k emitted once with callId: '', sub: 0
    const coordTranscript = path.join(fx.transcriptDir, 'sess-fw.jsonl');
    fs.writeFileSync(
      coordTranscript,
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        message: { id: 'fw_85k', usage: { input_tokens: 5000, cache_creation_input_tokens: 0, cache_read_input_tokens: 80000, output_tokens: 0 } },
      }) + '\n',
      'utf8'
    );
    const out80 = tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-fw', cwd: fx.ws, transcript_path: coordTranscript },
      baseOpts
    );
    assertUserPromptNotice(out80, '33a 80K notice');
    // Repeat at 85K must not re-fire
    assertPassThrough(
      tgc.runHook(['--user-prompt'], { session_id: 'sess-fw', cwd: fx.ws, transcript_path: coordTranscript }, baseOpts)
    );
    let evs = readEvents();
    assert.equal(evs.length, 1);
    assert.equal(evs[0].ev, 'firewall_80k');
    assert.equal(evs[0].callId, '');
    assert.equal(evs[0].ctxTokens, 85000);
    assert.equal(evs[0].sub, 0);
    assert.equal(evs[0].convId, 'sess-fw');

    // 33b. Coordinator 135K -> firewall_135k emitted once
    fs.appendFileSync(
      coordTranscript,
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        message: { id: 'fw_140k', usage: { input_tokens: 10000, cache_creation_input_tokens: 0, cache_read_input_tokens: 130000, output_tokens: 0 } },
      }) + '\n',
      'utf8'
    );
    const out135 = tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-fw', cwd: fx.ws, transcript_path: coordTranscript },
      baseOpts
    );
    assertUserPromptNotice(out135, '33b 135K notice');
    evs = readEvents();
    assert.equal(evs.length, 2);
    assert.equal(evs[1].ev, 'firewall_135k');
    assert.equal(evs[1].callId, '');
    assert.equal(evs[1].ctxTokens, 140000);
    assert.equal(evs[1].sub, 0);

    // 33c. Subagent 135K on --post-read -> worker_135k with callId: '', sub: 1, convId: sess-fw--agent-w1
    const subDir = path.join(fx.transcriptDir, 'sess-fw', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subTranscript = path.join(subDir, 'agent-w1.jsonl');
    fs.writeFileSync(
      subTranscript,
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        agentId: 'w1',
        message: { id: 'sub_142k', usage: { input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 140000, output_tokens: 0 } },
      }) + '\n',
      'utf8'
    );
    const subReadFile = path.join(fx.ws, 'sub-file.js');
    fs.writeFileSync(subReadFile, 'module.exports = 7;\n', 'utf8');
    const outWorker = tgc.runHook(
      ['--post-read'],
      {
        session_id: 'sess-fw',
        agent_id: 'w1',
        tool_use_id: 'tu_worker_r1',
        cwd: fx.ws,
        transcript_path: coordTranscript,
        agent_transcript_path: subTranscript,
        tool_input: { file_path: subReadFile },
        tool_response: { content: 'module.exports = 7;\n' },
      },
      baseOpts
    );
    assertPostToolNotice(outWorker, '33c worker 135K notice');
    evs = readEvents();
    const wEvs = evs.filter(e => e.ev === 'worker_135k');
    assert.equal(wEvs.length, 1);
    assert.equal(wEvs[0].callId, '');
    assert.equal(wEvs[0].ctxTokens, 142000);
    assert.equal(wEvs[0].sub, 1);
    assert.equal(wEvs[0].convId, 'sess-fw--agent-w1');

    // 33d. Write-Before-Inject failure (lock fails) emits ZERO firewall_80k / firewall_135k / worker_135k telemetry
    const telLockedDir = path.join(fx.root, 'tel-lock-fail');
    const lockFailFs = {
      ...fs,
      openSync(p, ...rest) {
        if (String(p).endsWith('.lock')) {
          const err = new Error('EIO');
          err.code = 'EIO';
          throw err;
        }
        return fs.openSync(p, ...rest);
      },
    };
    const lockFailOpts = { stateDir: path.join(fx.root, 'state-lock-fail'), telemetryDir: telLockedDir, nowMs, fs: lockFailFs };
    assertPassThrough(
      tgc.runHook(['--user-prompt'], { session_id: 'sess-lock-fail', cwd: fx.ws, transcript_path: coordTranscript }, lockFailOpts),
      '33d coordinator lock failure suppresses injection'
    );
    assertPassThrough(
      tgc.runHook(
        ['--post-read'],
        {
          session_id: 'sess-lock-fail',
          agent_id: 'w2',
          tool_use_id: 'tu_lock_sub',
          cwd: fx.ws,
          transcript_path: coordTranscript,
          agent_transcript_path: subTranscript,
          tool_input: { file_path: subReadFile },
          tool_response: { is_error: true, error: 'ignored' },
        },
        lockFailOpts
      ),
      '33d subagent lock failure suppresses injection'
    );
    const lockedFile = path.join(telLockedDir, 'events-2026-12.jsonl');
    const lockedEvs = fs.existsSync(lockedFile)
      ? fs.readFileSync(lockedFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      : [];
    assert.equal(
      lockedEvs.filter(e => e.ev === 'firewall_80k' || e.ev === 'firewall_135k' || e.ev === 'worker_135k').length,
      0,
      'zero milestone telemetry emitted when state lock fails'
    );
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
  }
});

test('34. Non-emitting paths, pendingTm cleanup on failure/pre-compact, and fail-open telemetry dir safety', t => {
  const fx = makeFixture(t);
  const telDir = path.join(fx.root, 'tel-noop');
  const nowMs = Date.UTC(2026, 11, 16, 14, 0, 0);
  const evFile = path.join(telDir, 'events-2026-12.jsonl');

  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    const baseOpts = { stateDir: fx.customStateDir, telemetryDir: telDir, nowMs };
    const sampleFile = path.join(fx.ws, 'sample.js');
    fs.writeFileSync(sampleFile, 'export const a = 1;\n', 'utf8');
    const pdfFile = path.join(fx.ws, 'doc.pdf');
    fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

    // 34a. Non-emitting hooks: --session-start, --pre-compact, --post-read-failure, invalid PDF pages, missing session_id
    tgc.runHook(['--session-start'], { session_id: 'sess-noop', cwd: fx.ws }, baseOpts);
    const invalidPagesOut = tgc.runHook(
      ['--pre-read'],
      { session_id: 'sess-noop', tool_use_id: 'tu_pdf_bad', cwd: fx.ws, transcript_path: fx.transcriptPath, tool_input: { file_path: pdfFile, pages: '0-2' } },
      baseOpts
    );
    assertPreReadDeny(invalidPagesOut, '34a invalid PDF pages denied without telemetry');

    const large = buildLinesText(35000);
    const largePath = path.join(fx.ws, 'no-sess-large.txt');
    fs.writeFileSync(largePath, large.content, 'utf8');
    const noSessDeny = tgc.runHook(
      ['--pre-read'],
      { tool_use_id: 'tu_no_sess', cwd: fx.ws, tool_input: { file_path: largePath } },
      baseOpts
    );
    assertPreReadDeny(noSessDeny, '34a missing session_id still enforces deny_range without telemetry');

    // Stage pendingTm via --pre-read, then verify --post-read-failure clears pendingTm with zero telemetry
    assertPassThrough(
      tgc.runHook(
        ['--pre-read'],
        { session_id: 'sess-noop', tool_use_id: 'tu_fail_clean', cwd: fx.ws, transcript_path: fx.transcriptPath, tool_input: { file_path: sampleFile } },
        baseOpts
      )
    );
    const stateInfo = tgc.resolveStateInfo({ session_id: 'sess-noop', transcript_path: fx.transcriptPath }, baseOpts);
    const stateBeforeFail = JSON.parse(fs.readFileSync(stateInfo.statePath, 'utf8'));
    assert.ok(stateBeforeFail.pendingTm && stateBeforeFail.pendingTm.tu_fail_clean, 'pendingTm staged before failure');

    assertPassThrough(
      tgc.runHook(
        ['--post-read-failure'],
        { session_id: 'sess-noop', tool_use_id: 'tu_fail_clean', cwd: fx.ws, transcript_path: fx.transcriptPath, tool_input: { file_path: sampleFile } },
        baseOpts
      )
    );
    const stateAfterFail = JSON.parse(fs.readFileSync(stateInfo.statePath, 'utf8'));
    assert.equal(stateAfterFail.pendingTm.tu_fail_clean, undefined, '--post-read-failure clears pendingTm entry');

    // Stage another pendingTm, then verify --pre-compact clears pendingTm to {} with zero telemetry
    assertPassThrough(
      tgc.runHook(
        ['--pre-read'],
        { session_id: 'sess-noop', tool_use_id: 'tu_compact_clean', cwd: fx.ws, transcript_path: fx.transcriptPath, tool_input: { file_path: sampleFile } },
        baseOpts
      )
    );
    assertPassThrough(
      tgc.runHook(
        ['--pre-compact'],
        { session_id: 'sess-noop', cwd: fx.ws, transcript_path: fx.transcriptPath },
        baseOpts
      )
    );
    const stateAfterCompact = JSON.parse(fs.readFileSync(stateInfo.statePath, 'utf8'));
    assert.deepEqual(stateAfterCompact.pendingTm, {}, '--pre-compact clears pendingTm');
    assert.equal(fs.existsSync(evFile), false, 'non-emitting paths produce zero telemetry lines');

    // 34b. Fail-open safety when telemetryDir is a regular file or symlink/junction
    const regularFileTel = path.join(fx.root, 'tel-is-a-file');
    fs.writeFileSync(regularFileTel, 'keep-me-intact', 'utf8');
    const denyWithFileTel = tgc.runHook(
      ['--pre-read'],
      { session_id: 'sess-failopen-file', tool_use_id: 'tu_fo_1', cwd: fx.ws, transcript_path: fx.transcriptPath, tool_input: { file_path: largePath } },
      { stateDir: fx.customStateDir, telemetryDir: regularFileTel, nowMs }
    );
    assertPreReadDeny(denyWithFileTel, '34b regular-file telemetryDir fails open cleanly');
    assert.equal(fs.readFileSync(regularFileTel, 'utf8'), 'keep-me-intact', 'regular file untouched');

    const outsideTarget = path.join(fx.outside, 'sym-tel-target');
    fs.mkdirSync(outsideTarget, { recursive: true });
    const symTelDir = path.join(fx.root, 'tel-symlink');
    let createdSym = true;
    try {
      fs.symlinkSync(outsideTarget, symTelDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch { createdSym = false; }
    if (createdSym) {
      const denyWithSymTel = tgc.runHook(
        ['--pre-read'],
        { session_id: 'sess-failopen-sym', tool_use_id: 'tu_fo_2', cwd: fx.ws, transcript_path: fx.transcriptPath, tool_input: { file_path: largePath } },
        { stateDir: fx.customStateDir, telemetryDir: symTelDir, nowMs }
      );
      assertPreReadDeny(denyWithSymTel, '34b symlink telemetryDir fails open cleanly');
      assert.deepEqual(fs.readdirSync(outsideTarget), [], 'symlinked telemetryDir writes nothing outside');
    }
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
  }
});

test('35. makeClaudeConvId strips leading agent- (parity with savings-engine) and normalizeClaudeWorkspace resolves .. before strip', t => {
  const engine = require(path.join(REPO_ROOT, 'dashboard', 'savings-engine.js'));
  const sess = 'sess-parity-01';
  for (const raw of ['agent-abc123', 'AGENT-abc123', 'abc123']) {
    const id = tgc.makeClaudeConvId({ session_id: sess, agent_id: raw });
    assert.equal(id, `${sess}--agent-abc123`, `agent_id ${raw} -> single agent- prefix`);
    assert.equal(id, engine.makeClaudeSubagentConvId(sess, raw), `hook id matches savings-engine for ${raw}`);
  }
  assert.equal(tgc.makeClaudeConvId({ session_id: sess }), sess, 'main session id unchanged');

  const fx = makeFixture(t);
  const root = fs.realpathSync(fx.root);
  const repoDir = path.join(root, 'trav-repo');
  const plainDir = path.join(root, 'plain-trav');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.claude', 'worktrees', 'feat-x'), { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });
  const sep = path.sep;
  const traversal = [repoDir, '.claude', 'worktrees', 'feat-x', '..', '..', '..', '..', 'plain-trav'].join(sep);
  assert.equal(tgc.normalizeClaudeWorkspace(traversal), path.resolve(plainDir), '.. resolved before worktree strip');
  assert.notEqual(tgc.normalizeClaudeWorkspace(traversal), path.resolve(repoDir));
});

test('36. Safe small-tail reads (<= 16 KB and <= maxLines) and unknown-size prompt parity', t => {
  const fx = makeFixture(t);
  const telDir = path.join(fx.root, 'tel-tail-claude');
  const nowMs = Date.UTC(2026, 11, 20, 12, 30, 0);
  const evFile = path.join(telDir, 'events-2026-12.jsonl');
  const readEvents = () => fs.existsSync(evFile)
    ? fs.readFileSync(evFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];

  // 55 KB / 98-line .md file: lines 1..95 ~592 bytes each (> 55 KB), lines 96..98 short (24 bytes <= 16000)
  const tailMd = path.join(fx.ws, 'notes-98.md');
  const longRows = [];
  for (let i = 1; i <= 95; i++) {
    longRows.push(`# row-${String(i).padStart(2, '0')} ${'a'.repeat(590)}\n`);
  }
  const mdLines = [...longRows, 'line-96\n', 'line-97\n', 'line-98\n'];
  fs.writeFileSync(tailMd, mdLines.join(''), 'utf8');
  assert.equal(mdLines.length, 98);
  assert.equal(fs.statSync(tailMd).size > 55 * 1024, true);

  // > 32 KB file with 700 short lines in tail (1400 bytes <= 16000, but 700 > Coordinator maxLines=600)
  const coord700File = path.join(fx.ws, 'tail-700.txt');
  fs.writeFileSync(coord700File, `header-${'h'.repeat(33000)}\n` + 'x\n'.repeat(700), 'utf8');
  assert.equal(fs.statSync(coord700File).size > 32000, true);

  // > 36 KB file with 850 short lines in tail (1700 bytes <= 16000, but 850 > Subagent maxLines=800)
  const sub850File = path.join(fx.ws, 'tail-850.txt');
  fs.writeFileSync(sub850File, `header-${'h'.repeat(37000)}\n` + 'x\n'.repeat(850), 'utf8');
  assert.equal(fs.statSync(sub850File).size > 36000, true);

  const subTranscript = path.join(fx.transcriptDir, 'agent-tail-w1.jsonl');
  fs.writeFileSync(
    subTranscript,
    JSON.stringify({ type: 'assistant', isSidechain: true, agentId: 'tail-w1', message: { id: 'sub_t1', usage: { input_tokens: 1000 } } }) + '\n',
    'utf8'
  );

  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    const baseOpts = { stateDir: fx.customStateDir, telemetryDir: telDir, nowMs };

    // Coordinator & Subagent: offset 96 (no limit) -> {} -> PostToolUse -> repeat offset 96 hits deny_dup
    for (const mode of [
      { label: 'coordinator', sessionId: 'sess-tail-coord', extra: {} },
      { label: 'subagent', sessionId: 'sess-tail-sub', extra: { agent_id: 'tail-w1', agent_transcript_path: subTranscript } },
    ]) {
      const base = {
        session_id: mode.sessionId,
        transcript_path: fx.transcriptPath,
        cwd: fx.ws,
        tool_name: 'Read',
        ...mode.extra,
      };
      const first = tgc.runHook(
        ['--pre-read'],
        { ...base, tool_use_id: `tu_${mode.label}_1`, tool_input: { file_path: tailMd, offset: 96 } },
        baseOpts
      );
      assertPassThrough(first, `${mode.label} offset 96 small tail allowed`);

      const postOut = tgc.runHook(
        ['--post-read'],
        { ...base, tool_use_id: `tu_${mode.label}_1`, tool_input: { file_path: tailMd, offset: 96 }, tool_response: { content: 'line-96\nline-97\nline-98\n' } },
        baseOpts
      );
      assertPassThrough(postOut, `${mode.label} post-read clean`);

      const repeat = tgc.runHook(
        ['--pre-read'],
        { ...base, tool_use_id: `tu_${mode.label}_2`, tool_input: { file_path: tailMd, offset: 96 } },
        baseOpts
      );
      assertPreReadDeny(repeat, `${mode.label} repeat offset 96 hits deny_dup`);
      assert.match(repeat.hookSpecificOutput.permissionDecisionReason, /Identical content/);

      // Past-EOF offset 200 (no limit) allowed
      const pastEof = tgc.runHook(
        ['--pre-read'],
        { ...base, tool_use_id: `tu_${mode.label}_eof`, tool_input: { file_path: tailMd, offset: 200 } },
        baseOpts
      );
      assertPassThrough(pastEof, `${mode.label} past-EOF offset 200 allowed`);
    }

    const dupEvs = readEvents().filter(e => e.ev === 'deny_dup');
    assert.equal(dupEvs.length, 2, 'deny_dup telemetry emitted for coordinator and subagent');
    assert.deepEqual(dupEvs.map(e => e.sub), [0, 1]);

    // Denied cases
    const deniedCases = [
      { label: 'offset 2 > 16 KB tail', input: { file_path: tailMd, offset: 2 }, sess: 'sess-tail-d1' },
      { label: 'offset 1 unbounded', input: { file_path: tailMd, offset: 1 }, sess: 'sess-tail-d2' },
      { label: 'limit 0 invalid', input: { file_path: tailMd, offset: 96, limit: 0 }, sess: 'sess-tail-d3' },
      { label: 'Coordinator limit 601 > maxLines 600', input: { file_path: tailMd, offset: 1, limit: 601 }, sess: 'sess-tail-d4' },
      { label: 'pages "1" with offset 96', input: { file_path: tailMd, offset: 96, pages: '1' }, sess: 'sess-tail-d5' },
      { label: 'Coordinator 700-line tail > maxLines 600', input: { file_path: coord700File, offset: 2 }, sess: 'sess-tail-d6' },
      { label: 'Subagent 850-line tail > maxLines 800', input: { file_path: sub850File, offset: 2 }, sess: 'sess-tail-d7', extra: { agent_id: 'tail-w1', agent_transcript_path: subTranscript } },
    ];
    for (const [idx, dc] of deniedCases.entries()) {
      const out = tgc.runHook(
        ['--pre-read'],
        {
          session_id: dc.sess,
          transcript_path: fx.transcriptPath,
          cwd: fx.ws,
          tool_name: 'Read',
          tool_use_id: `tu_deny_${idx}`,
          tool_input: dc.input,
          ...(dc.extra || {}),
        },
        baseOpts
      );
      assertPreReadDeny(out, `Expected deny for: ${dc.label}`);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /Pass explicit offset and limit/);
    }

    // Prompt parity: SESSION_START_CONTEXT and both Claude Code agent prompts mention unknown size
    assert.match(tgc.SESSION_START_CONTEXT, /or of unknown size/);
    for (const rel of ['agents/lean-worker.md', 'agents/lean-auditor.md']) {
      const promptText = fs.readFileSync(path.join(CLAUDE_PLUGIN_DIR, rel), 'utf8');
      assert.match(promptText, /or of unknown size/, `Expected unknown-size guidance in ${rel}`);
    }
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
  }
});

test('37. Adaptive 80K/115K read tightening, 115K UserPromptSubmit pre-firewall notice, subagent exemption, and resets', t => {
  const fx = makeFixture(t);
  const telDir = path.join(fx.root, 'tel-adaptive-claude');
  const nowMs = Date.UTC(2026, 11, 21, 1, 30, 0);
  const evFile = path.join(telDir, 'events-2026-12.jsonl');
  const readEvents = () => fs.existsSync(evFile)
    ? fs.readFileSync(evFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];

  const file7k = path.join(fx.ws, 'f7k.js');
  const file9k = path.join(fx.ws, 'f9k.js');
  const file15k = path.join(fx.ws, 'f15k.js');
  const file17k = path.join(fx.ws, 'f17k.js');
  const file34k = path.join(fx.ws, 'f34k.js');
  fs.writeFileSync(file7k, buildLinesText(7500).content, 'utf8');
  fs.writeFileSync(file9k, buildLinesText(9000).content, 'utf8');
  fs.writeFileSync(file15k, buildLinesText(15500).content, 'utf8');
  fs.writeFileSync(file17k, buildLinesText(17000).content, 'utf8');
  fs.writeFileSync(file34k, buildLinesText(34000).content, 'utf8');

  const tail15k = path.join(fx.ws, 'tail-15k.md');
  const tail17k = path.join(fx.ws, 'tail-17k.md');
  const padHead = Array.from({ length: 95 }, (_, i) => `# h-${i} ${'h'.repeat(550)}\n`).join('');
  fs.writeFileSync(tail15k, padHead + 't'.repeat(14999) + '\nline97\n', 'utf8');
  fs.writeFileSync(tail17k, padHead + 't'.repeat(16999) + '\nline97\n', 'utf8');

  const tr = path.join(fx.transcriptDir, 'sess-adapt.jsonl');
  const appendUsage = (id, inputTokens, extra = {}) => {
    fs.appendFileSync(
      tr,
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        ...extra,
        message: { id, usage: { input_tokens: inputTokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
      }) + '\n',
      'utf8'
    );
  };
  fs.writeFileSync(tr, '', 'utf8');
  appendUsage('m_85k', 85000);

  const subTr = path.join(fx.transcriptDir, 'agent-adapt-sub.jsonl');
  fs.writeFileSync(
    subTr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      agentId: 'adapt-sub',
      message: { id: 'sub_120k', usage: { input_tokens: 120000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
    }) + '\n',
    'utf8'
  );

  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    const baseOpts = { stateDir: fx.customStateDir, telemetryDir: telDir, nowMs };
    const coordBase = { session_id: 'sess-adapt', cwd: fx.ws, transcript_path: tr, tool_name: 'Read' };

    // 1. 80K band: 17 KB denied with max 300-line span, <= 16 KB allowed, 15 KB tail allowed, 17 KB tail denied
    const d17 = tgc.runHook(['--pre-read'], { ...coordBase, tool_use_id: 'tu_17', tool_input: { file_path: file17k } }, baseOpts);
    assertPreReadDeny(d17);
    assert.match(d17.hookSpecificOutput.permissionDecisionReason, /max 300-line span, e\.g\. offset: 1, limit: 300/);
    assert.match(d17.hookSpecificOutput.permissionDecisionReason, />= 80K/);

    assertPassThrough(tgc.runHook(['--pre-read'], { ...coordBase, tool_use_id: 'tu_15', tool_input: { file_path: file15k } }, baseOpts));
    assertPassThrough(tgc.runHook(['--pre-read'], { ...coordBase, tool_use_id: 'tu_t15', tool_input: { file_path: tail15k, offset: 96 } }, baseOpts));

    const dt17 = tgc.runHook(['--pre-read'], { ...coordBase, tool_use_id: 'tu_t17', tool_input: { file_path: tail17k, offset: 96 } }, baseOpts);
    assertPreReadDeny(dt17);
    assert.match(dt17.hookSpecificOutput.permissionDecisionReason, /max 300-line span/);

    // 2. 115K band: 9 KB denied with max 150-line span, <= 8 KB allowed, UserPromptSubmit fires firewall_115k once
    appendUsage('m_118k', 118000);
    const d9 = tgc.runHook(['--pre-read'], { ...coordBase, tool_use_id: 'tu_9', tool_input: { file_path: file9k } }, baseOpts);
    assertPreReadDeny(d9);
    assert.match(d9.hookSpecificOutput.permissionDecisionReason, /max 150-line span, e\.g\. offset: 1, limit: 150/);
    assert.match(d9.hookSpecificOutput.permissionDecisionReason, />= 115K/);

    assertPassThrough(tgc.runHook(['--pre-read'], { ...coordBase, tool_use_id: 'tu_7', tool_input: { file_path: file7k } }, baseOpts));

    const prompt115 = tgc.runHook(['--user-prompt'], { session_id: 'sess-adapt', cwd: fx.ws, transcript_path: tr }, baseOpts);
    assertUserPromptNotice(prompt115);
    assert.match(prompt115.hookSpecificOutput.additionalContext, /pre-firewall threshold: 115K/);
    assertPassThrough(tgc.runHook(['--user-prompt'], { session_id: 'sess-adapt', cwd: fx.ws, transcript_path: tr }, baseOpts));

    const fw115 = readEvents().filter(e => e.ev === 'firewall_115k');
    assert.equal(fw115.length, 1);
    assert.equal(fw115[0].ctxTokens, 118000);
    assert.equal(fw115[0].sub, 0);

    const stateInfo = tgc.resolveStateInfo({ session_id: 'sess-adapt', transcript_path: tr }, baseOpts);
    const st115 = JSON.parse(fs.readFileSync(stateInfo.statePath, 'utf8'));
    assert.equal(st115.buckets.coord_80k, true);
    assert.equal(st115.buckets.coord_115k, true);
    assert.equal(st115.buckets.coord_135k, undefined);

    // Write-Before-Inject: lock failure suppresses UserPromptSubmit injection and telemetry
    const lockFailTel = path.join(fx.root, 'tel-lock-fail-115');
    const lockFailFs = {
      ...fs,
      openSync(p, ...rest) {
        if (String(p).endsWith('.lock')) {
          const e = new Error('EIO');
          e.code = 'EIO';
          throw e;
        }
        return fs.openSync(p, ...rest);
      },
    };
    const wbiOut = tgc.runHook(
      ['--user-prompt'],
      { session_id: 'sess-wbi-115', cwd: fx.ws, transcript_path: tr },
      { stateDir: path.join(fx.root, 'state-wbi-115'), telemetryDir: lockFailTel, nowMs, fs: lockFailFs }
    );
    assertPassThrough(wbiOut);
    assert.equal(fs.existsSync(path.join(lockFailTel, 'events-2026-12.jsonl')), false);

    // 3. Subagent unaffected (36 KB / 800 lines) even at 120K
    assertPassThrough(
      tgc.runHook(
        ['--pre-read'],
        {
          session_id: 'sess-adapt',
          agent_id: 'adapt-sub',
          agent_transcript_path: subTr,
          cwd: fx.ws,
          transcript_path: tr,
          tool_name: 'Read',
          tool_use_id: 'tu_sub34',
          tool_input: { file_path: file34k },
        },
        baseOpts
      )
    );

    // 4. Compaction boundary resets back to 32 KB / 600 lines
    fs.appendFileSync(
      tr,
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cmp-adapt-1', timestamp: '2026-12-21T01:31:00Z' }) + '\n' +
        JSON.stringify({ type: 'user', isCompactSummary: true, uuid: 'cmp-adapt-sum-1', timestamp: '2026-12-21T01:31:01Z' }) + '\n',
      'utf8'
    );
    const afterCmp = tgc.runHook(['--pre-read'], { ...coordBase, tool_use_id: 'tu_cmp34', tool_input: { file_path: file34k } }, baseOpts);
    assertPreReadDeny(afterCmp);
    assert.match(afterCmp.hookSpecificOutput.permissionDecisionReason, /max 600-line span/);
    const stAfterCmp = JSON.parse(fs.readFileSync(stateInfo.statePath, 'utf8'));
    assert.deepEqual(stAfterCmp.buckets, {});

    // 5. Direct jump < 80K -> 140K sets coord_80k, coord_115k, coord_135k
    const trJump = path.join(fx.transcriptDir, 'sess-jump.jsonl');
    fs.writeFileSync(
      trJump,
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        message: { id: 'j_140k', usage: { input_tokens: 140000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
      }) + '\n',
      'utf8'
    );
    const jumpOut = tgc.runHook(['--user-prompt'], { session_id: 'sess-jump', cwd: fx.ws, transcript_path: trJump }, baseOpts);
    assertUserPromptNotice(jumpOut);
    assert.match(jumpOut.hookSpecificOutput.additionalContext, /hard orchestrator threshold: 135K/);
    const jumpInfo = tgc.resolveStateInfo({ session_id: 'sess-jump', transcript_path: trJump }, baseOpts);
    assert.deepEqual(JSON.parse(fs.readFileSync(jumpInfo.statePath, 'utf8')).buckets, {
      coord_80k: true,
      coord_115k: true,
      coord_135k: true,
    });
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
  }
});

test('38. 80K UserPromptSubmit reminder advertises tightened 16 KB / 300-line Coordinator limits', t => {
  const fx = makeFixture(t);
  const tr = path.join(fx.transcriptDir, 'sess-80k-msg.jsonl');
  fs.writeFileSync(
    tr,
    JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: { id: 'm85', usage: { input_tokens: 85000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 200 } },
    }) + '\n',
    'utf8'
  );
  const out = tgc.runHook(
    ['--user-prompt'],
    { session_id: 'sess-80k-msg', cwd: fx.ws, transcript_path: tr },
    { stateDir: fx.customStateDir }
  );
  assertUserPromptNotice(out, '80K 300-line reminder');
  const msg = out.hookSpecificOutput.additionalContext;
  assert.match(msg, /delegation threshold: 80K/);
  assert.match(msg, /16 KB \/ 300 lines/);
  assert.match(msg, /<= 300 lines/);
  assert.equal(msg.includes('<= 600 lines'), false);
});
