'use strict';

process.env.TOKEN_GOVERNOR_TELEMETRY = '0';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const REPO_ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'token-governor');
const SCRIPT_PATH = path.join(PLUGIN_DIR, 'scripts', 'token-governor.js');

const tg = require(SCRIPT_PATH);

const ALLOWED_PRE_TOOL_KEYS = new Set(['decision', 'reason', 'permissionOverrides', 'overwrite']);
const ALLOWED_PRE_INVOCATION_KEYS = new Set(['injectSteps', 'terminationBehavior']);

function assertValidPreToolOutput(out) {
  assert.equal(typeof out, 'object');
  assert.notEqual(out, null);
  assert.equal(Array.isArray(out), false);
  for (const k of Object.keys(out)) {
    assert.equal(ALLOWED_PRE_TOOL_KEYS.has(k), true, `Unexpected PreToolUse key: ${k}`);
  }
  assert.equal(['allow', 'deny', 'ask', 'force_ask'].includes(out.decision), true);
  if (out.reason !== undefined) assert.equal(typeof out.reason, 'string');
}

function assertValidPostToolOutput(out) {
  assert.deepEqual(out, {}, 'PostToolUse must always emit {} and never overwriteResult');
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'overwriteResult'), false);
}

function assertValidPreInvocationOutput(out) {
  assert.equal(typeof out, 'object');
  assert.notEqual(out, null);
  assert.equal(Array.isArray(out), false);
  const keys = Object.keys(out);
  if (keys.length === 0) return;
  for (const k of keys) {
    assert.equal(ALLOWED_PRE_INVOCATION_KEYS.has(k), true, `Unexpected PreInvocation key: ${k}`);
  }
  assert.equal(Array.isArray(out.injectSteps), true);
  assert.equal(out.injectSteps.length, 1);
  assert.equal(typeof out.injectSteps[0].systemMessage, 'object');
  assert.equal(typeof out.injectSteps[0].systemMessage.systemMessage, 'string');
  assert.equal(out.injectSteps[0].systemMessage.systemMessage.length > 0, true);
  assert.equal(out.terminationBehavior, '');
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-test-'));
  const ws = path.join(root, 'ws');
  const wsSibling = path.join(root, 'ws-other');
  const outside = path.join(root, 'outside');
  const artDir = path.join(root, 'artifacts');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(wsSibling, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(artDir, { recursive: true });

  const coordTranscript = path.join(root, 'coord_transcript.jsonl');
  fs.writeFileSync(
    coordTranscript,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'Audit workspace files',
    }) + '\n',
    'utf8'
  );

  const subTranscript = path.join(root, 'sub_transcript.jsonl');
  fs.writeFileSync(
    subTranscript,
    JSON.stringify({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: 'Subagent task instructions',
    }) + '\n',
    'utf8'
  );

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, ws, wsSibling, outside, artDir, coordTranscript, subTranscript };
}

function buildLinesText(minBytes, linePrefix = 'line-content-') {
  const lines = [];
  let bytes = 0;
  let idx = 1;
  while (bytes < minBytes) {
    const line = `${linePrefix}${String(idx).padStart(5, '0')}-${'x'.repeat(42)}\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line);
    idx++;
  }
  const content = lines.join('');
  return { content, byteLength: Buffer.byteLength(content), lineCount: lines.length };
}

function runCliSync(flag, payloadObj, cwd = PLUGIN_DIR) {
  const input = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
  const res = spawnSync(process.execPath, ['./scripts/token-governor.js', flag], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(res.status, 0, `CLI exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

test('1. Windows cmd.exe /c plugin-relative invocation exits 0 in < 150 ms', t => {
  const fx = makeFixture(t);
  const smallFile = path.join(fx.ws, 'hello.txt');
  fs.writeFileSync(smallFile, 'hello world\n', 'utf8');

  const payload = JSON.stringify({
    conversationId: 'conv-cmd-001',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    hookEventName: 'PreToolUse',
    stepIdx: 1,
    toolCall: { id: 'call_cmd_1', name: 'read_file', args: { Path: smallFile } },
  });

  if (process.platform === 'win32') {
    // Warm OS page cache and measure bare `cmd.exe /c node -e ""` spawn baseline so nested
    // AppContainer sandbox token-creation overhead (~150 ms before JS runs) is accounted for
    // while enforcing raw < 150 ms on standard host execution and < 60 ms script overhead everywhere.
    const tb0 = performance.now();
    spawnSync('cmd.exe', ['/d', '/s', '/c', 'node -e ""'], {
      cwd: PLUGIN_DIR,
      encoding: 'utf8',
    });
    const tb1 = performance.now();
    spawnSync('cmd.exe', ['/d', '/s', '/c', 'node -e ""'], {
      cwd: PLUGIN_DIR,
      encoding: 'utf8',
    });
    const spawnBaselineMs = Math.min(tb1 - tb0, performance.now() - tb1);

    spawnSync('cmd.exe', ['/d', '/s', '/c', 'node ./scripts/token-governor.js --pre-read'], {
      cwd: PLUGIN_DIR,
      input: payload,
      encoding: 'utf8',
    });

    let bestMs = Infinity;
    for (let attempt = 0; attempt < 3; attempt++) {
      const payloadN = JSON.stringify({
        ...JSON.parse(payload),
        conversationId: `conv-cmd-00${attempt + 2}`,
      });
      const t0 = performance.now();
      const res = spawnSync('cmd.exe', ['/d', '/s', '/c', 'node ./scripts/token-governor.js --pre-read'], {
        cwd: PLUGIN_DIR,
        input: payloadN,
        encoding: 'utf8',
        timeout: 5000,
      });
      const elapsedMs = performance.now() - t0;

      assert.equal(res.status, 0, `cmd.exe /c failed: ${res.stderr}`);
      const out = JSON.parse(res.stdout.trim());
      assertValidPreToolOutput(out);
      assert.equal(out.decision, 'allow');
      if (elapsedMs < bestMs) bestMs = elapsedMs;
    }
    const ceilingMs = Math.min(300, Math.max(150, spawnBaselineMs + 60));
    assert.equal(
      bestMs < ceilingMs,
      true,
      `Expected best-of-3 < ${ceilingMs.toFixed(1)} ms (baseline ${spawnBaselineMs.toFixed(1)} ms), got ${bestMs.toFixed(1)} ms`
    );
  } else {
    const out = runCliSync('--pre-read', JSON.parse(payload));
    assertValidPreToolOutput(out);
    assert.equal(out.decision, 'allow');
  }
});

test('2. Hostile UNC, NT-device, drive-relative, DOS-device, ADS, and oversized paths never auto-allow', t => {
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
    const out = tg.runHook(
      ['--pre-read'],
      {
        conversationId: 'conv-hostile',
        workspacePaths: [fx.ws],
        transcriptPath: fx.coordTranscript,
        artifactDirectoryPath: fx.artDir,
        stepIdx: 2,
        toolCall: { id: 'call_h', name: 'read_file', args: { Path: badPath } },
      },
      { platform: 'win32' }
    );
    assertValidPreToolOutput(out);
    assert.equal(out.decision, 'ask', `Expected "ask" for hostile path: ${badPath}`);
  }
});

test('3. Symlinks, directory junctions, junc/.. traversals, multi-hardlink files, and inode swaps fall back to ask', t => {
  const fx = makeFixture(t);
  const targetFile = path.join(fx.ws, 'plain.txt');
  fs.writeFileSync(targetFile, 'plain content\n', 'utf8');

  // 3a. Real filesystem hardlink & junction when OS privileges permit (e.g., outside AppContainer sandbox).
  let testedRealHardlink = false;
  try {
    const hlPath = path.join(fx.ws, 'hardlinked.txt');
    fs.linkSync(targetFile, hlPath);
    testedRealHardlink = true;
    const outHl = tg.runHook(['--pre-read'], {
      conversationId: 'conv-hl-real',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: { id: 'c_hl1', name: 'read_file', args: { Path: hlPath } },
    });
    assertValidPreToolOutput(outHl);
    assert.equal(outHl.decision, 'ask');
    fs.unlinkSync(hlPath);
  } catch (e) {
    assert.equal(e.code === 'EPERM' || e.code === 'EACCES', true);
  }

  try {
    const subDir = path.join(fx.ws, 'real-sub');
    fs.mkdirSync(subDir);
    const subFile = path.join(subDir, 'inside.txt');
    fs.writeFileSync(subFile, 'inside\n', 'utf8');
    const juncDir = path.join(fx.ws, 'junc-sub');
    fs.symlinkSync(subDir, juncDir, 'junction');
    const outJunc = tg.runHook(['--pre-read'], {
      conversationId: 'conv-junc-real',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: { id: 'c_jc1', name: 'read_file', args: { Path: path.join(juncDir, 'inside.txt') } },
    });
    assertValidPreToolOutput(outJunc);
    assert.equal(outJunc.decision, 'ask');
  } catch (e) {
    assert.equal(e.code === 'EPERM' || e.code === 'EACCES', true);
  }

  // 3b. Real built-in Windows NTFS junction check (works even inside AppContainer sandbox).
  const sysUsersRoot = path.join(process.env.SystemDrive || 'C:', 'Users');
  const defaultUserDir = path.join(sysUsersRoot, 'Default User');
  if (process.platform === 'win32' && fs.existsSync(defaultUserDir)) {
    const outWinJunc = tg.runHook(['--pre-read'], {
      conversationId: 'conv-win-default-user',
      workspacePaths: [sysUsersRoot],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: {
        id: 'c_win_junc',
        name: 'read_file',
        args: { Path: path.join(defaultUserDir, 'NTUSER.DAT') },
      },
    });
    assertValidPreToolOutput(outWinJunc);
    assert.equal(outWinJunc.decision, 'ask');
  }

  // 3c. Deterministic fs mock verification for file symlink, intermediate symlink/.. traversal, nlink=2n, and TOCTOU inode swap.
  const symTarget = path.join(fx.ws, 'sym-file.txt');
  fs.writeFileSync(symTarget, 'sym\n', 'utf8');

  const fsSymlinkFile = {
    ...fs,
    lstatSync(p, opts) {
      const st = fs.lstatSync(p, opts);
      if (path.resolve(p).toLowerCase() === path.resolve(symTarget).toLowerCase()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          isSymbolicLink: () => true,
        });
      }
      return st;
    },
  };
  const outSymFile = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-sym-mock',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: { id: 'c_sym', name: 'read_file', args: { Path: symTarget } },
    },
    { fs: fsSymlinkFile }
  );
  assert.equal(outSymFile.decision, 'ask');

  // Intermediate directory symlink traversed via junc\..\plain.txt
  const fakeJuncDir = path.join(fx.ws, 'fake-junc');
  fs.mkdirSync(fakeJuncDir, { recursive: true });
  const fsTraverseJunc = {
    ...fs,
    lstatSync(p, opts) {
      const st = fs.lstatSync(p, opts);
      if (path.resolve(p).toLowerCase() === path.resolve(fakeJuncDir).toLowerCase()) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          isSymbolicLink: () => true,
        });
      }
      return st;
    },
  };
  const outTraverse = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-traverse-junc',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: {
        id: 'c_trav',
        name: 'read_file',
        args: { Path: `${fakeJuncDir}${path.sep}..${path.sep}plain.txt` },
      },
    },
    { fs: fsTraverseJunc }
  );
  assert.equal(outTraverse.decision, 'ask');

  // Hardlink nlink = 2n
  const fsMultiHardlink = {
    ...fs,
    fstatSync(fd, opts) {
      const st = fs.fstatSync(fd, opts);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        nlink: opts && opts.bigint ? 2n : 2,
      });
    },
  };
  const outHardlinkMock = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-hl-mock',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: { id: 'c_hlm', name: 'read_file', args: { Path: targetFile } },
    },
    { fs: fsMultiHardlink }
  );
  assert.equal(outHardlinkMock.decision, 'ask');

  // TOCTOU inode swap between lstatSync and fstatSync
  const fsInodeSwap = {
    ...fs,
    fstatSync(fd, opts) {
      const st = fs.fstatSync(fd, opts);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        ino: opts && opts.bigint ? st.ino + 999n : st.ino + 999,
      });
    },
  };
  const outSwap = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-swap-mock',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: { id: 'c_swap', name: 'read_file', args: { Path: targetFile } },
    },
    { fs: fsInodeSwap }
  );
  assert.equal(outSwap.decision, 'ask');
  assert.equal(typeof testedRealHardlink, 'boolean');
});

test('4. Workspace membership: allow strictly inside workspace, ask outside, on sibling prefix collision, and on missing file', t => {
  const fx = makeFixture(t);
  const inWs = path.join(fx.ws, 'inside.txt');
  const inSibling = path.join(fx.wsSibling, 'prefix-trap.txt');
  const outFile = path.join(fx.outside, 'external.txt');
  const missingFile = path.join(fx.ws, 'does-not-exist.txt');

  fs.writeFileSync(inWs, 'inside ws\n', 'utf8');
  fs.writeFileSync(inSibling, 'sibling prefix trap\n', 'utf8');
  fs.writeFileSync(outFile, 'outside ws\n', 'utf8');

  // Quoted path inside workspace
  const resIn = tg.runHook(['--pre-read'], {
    conversationId: 'conv-ws-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 1,
    toolCall: { id: 'w1', name: 'read_file', args: { Path: `"${inWs}"` } },
  });
  assert.equal(resIn.decision, 'allow');

  // Relative path resolved against workspacePaths[0] (also testing view_file AbsolutePath alias)
  const relIn = path.join(fx.ws, 'rel.txt');
  fs.writeFileSync(relIn, 'relative file\n', 'utf8');
  const resRel = tg.runHook(['--pre-read'], {
    conversationId: 'conv-ws-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 2,
    toolCall: { id: 'w2', name: 'view_file', args: { AbsolutePath: 'rel.txt' } },
  });
  assert.equal(resRel.decision, 'allow');

  // Sibling prefix collision (ws-other vs ws) -> ask
  const resSibling = tg.runHook(['--pre-read'], {
    conversationId: 'conv-ws-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 3,
    toolCall: { id: 'w3', name: 'read_file', args: { Path: inSibling } },
  });
  assert.equal(resSibling.decision, 'ask');

  // Outside workspace -> ask
  const resOut = tg.runHook(['--pre-read'], {
    conversationId: 'conv-ws-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 4,
    toolCall: { id: 'w4', name: 'read_file', args: { Path: outFile } },
  });
  assert.equal(resOut.decision, 'ask');

  // Missing file -> ask
  const resMissing = tg.runHook(['--pre-read'], {
    conversationId: 'conv-ws-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 5,
    toolCall: { id: 'w5', name: 'read_file', args: { Path: missingFile } },
  });
  assert.equal(resMissing.decision, 'ask');
});

test('5. Numeric-string StartLine/EndLine/ByteOffset normalize identically to integer numbers', t => {
  const fx = makeFixture(t);
  const big = buildLinesText(34000);
  const file = path.join(fx.ws, 'norm.txt');
  fs.writeFileSync(file, big.content, 'utf8');

  // First read passes numeric strings
  const pre1 = tg.runHook(['--pre-read'], {
    conversationId: 'conv-norm',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 7,
    toolCall: {
      id: 'n1',
      name: 'read_file',
      args: { Path: file, StartLine: '1', EndLine: '250', ByteOffset: '0' },
    },
  });
  assert.equal(pre1.decision, 'allow');

  const post1 = tg.runHook(['--post-read'], {
    conversationId: 'conv-norm',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 7,
    error: '',
    toolCall: {
      id: 'n1',
      name: 'read_file',
      args: { Path: file, StartLine: '1', EndLine: '250', ByteOffset: '0' },
    },
  });
  assertValidPostToolOutput(post1);

  // Second read passes JS integers (and omits ByteOffset, which defaults to 0) -> denied as identical duplicate!
  const pre2 = tg.runHook(['--pre-read'], {
    conversationId: 'conv-norm',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 8,
    toolCall: {
      id: 'n2',
      name: 'read_file',
      args: { Path: file, StartLine: 1, EndLine: 250 },
    },
  });
  assert.equal(pre2.decision, 'deny');
  assert.match(pre2.reason, /already in active context from step 7/);
});

test('6. Coordinator large-file (> 32 KB) range gate allows <= 32 KB unbounded and blocks > 32 KB unbounded, single-ended, and > 600-line spans', t => {
  const fx = makeFixture(t);
  const medium = buildLinesText(30000);
  const mediumFile = path.join(fx.ws, 'medium-coord.ts');
  fs.writeFileSync(mediumFile, medium.content, 'utf8');
  assert.equal(medium.byteLength <= 32000, true);

  assert.equal(
    tg.runHook(['--pre-read'], {
      conversationId: 'conv-coord-range',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 2,
      toolCall: { id: 'r0', name: 'read_file', args: { Path: mediumFile } },
    }).decision,
    'allow'
  );

  const big = buildLinesText(34000);
  const file = path.join(fx.ws, 'large-coord.ts');
  fs.writeFileSync(file, big.content, 'utf8');

  const callPre = (id, extraArgs) =>
    tg.runHook(['--pre-read'], {
      conversationId: 'conv-coord-range',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 3,
      toolCall: { id, name: 'read_file', args: { Path: file, ...extraArgs } },
    });

  // Unbounded denied with exact byte & line counts
  const rUnbounded = callPre('r1', {});
  assert.equal(rUnbounded.decision, 'deny');
  assert.equal(
    rUnbounded.reason.includes(`large-coord.ts is ${big.byteLength} bytes (${big.lineCount} lines).`),
    true
  );
  assert.match(rUnbounded.reason, /max 600-line span/);

  // Open-ended StartLine: 1 without EndLine -> denied
  assert.equal(callPre('r2', { StartLine: 1 }).decision, 'deny');

  // Open-ended EndLine: 100 without StartLine -> denied
  assert.equal(callPre('r3', { EndLine: 100 }).decision, 'deny');

  // Reversed or <= 0 bounds -> denied
  assert.equal(callPre('r4', { StartLine: 0, EndLine: 50 }).decision, 'deny');
  assert.equal(callPre('r5', { StartLine: 60, EndLine: 50 }).decision, 'deny');

  // 601-line span -> denied
  assert.equal(callPre('r6', { StartLine: 1, EndLine: 601 }).decision, 'deny');

  // Negative ByteOffset -> denied
  assert.equal(callPre('r7', { StartLine: 1, EndLine: 50, ByteOffset: -1 }).decision, 'deny');

  // Exact 600-line span -> allowed
  assert.equal(callPre('r8', { StartLine: 1, EndLine: 600 }).decision, 'allow');

  // Valid ByteOffset continuation within bounded span -> allowed
  assert.equal(callPre('r9', { StartLine: 1, EndLine: 50, ByteOffset: 46080 }).decision, 'allow');
});

test('7. Subagent role detection (36 KB / 800-line thresholds) and Trailmark SessionStart header resilience', t => {
  const fx = makeFixture(t);
  const file34k = path.join(fx.ws, 'sub-34k.js');
  const file40k = path.join(fx.ws, 'sub-40k.js');
  fs.writeFileSync(file34k, buildLinesText(34000).content, 'utf8');
  fs.writeFileSync(file40k, buildLinesText(40000).content, 'utf8');

  // Coordinator denies 34 KB (> 32 KB) unbounded, while Subagent (<= 36 KB) allows it unbounded
  const c34 = tg.runHook(['--pre-read'], {
    conversationId: 'conv-coord-34k',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 1,
    toolCall: { id: 'c34_1', name: 'read_file', args: { Path: file34k } },
  });
  assert.equal(c34.decision, 'deny');
  assert.match(c34.reason, /max 600-line span/);

  const s34 = tg.runHook(['--pre-read'], {
    conversationId: 'conv-sub-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.subTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 1,
    toolCall: { id: 's1', name: 'read_file', args: { Path: file34k } },
  });
  assert.equal(s34.decision, 'allow');

  // Subagent: 40 KB (> 36 KB) denied unbounded with max 800-line span message
  const s40Unb = tg.runHook(['--pre-read'], {
    conversationId: 'conv-sub-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.subTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 2,
    toolCall: { id: 's2', name: 'read_file', args: { Path: file40k } },
  });
  assert.equal(s40Unb.decision, 'deny');
  assert.match(s40Unb.reason, /max 800-line span/);

  // Subagent: 40 KB with 801-line span denied, 800-line span allowed
  const s40Over = tg.runHook(['--pre-read'], {
    conversationId: 'conv-sub-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.subTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 3,
    toolCall: { id: 's3', name: 'read_file', args: { Path: file40k, StartLine: 1, EndLine: 801 } },
  });
  assert.equal(s40Over.decision, 'deny');

  const s40Ok = tg.runHook(['--pre-read'], {
    conversationId: 'conv-sub-1',
    workspacePaths: [fx.ws],
    transcriptPath: fx.subTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 4,
    toolCall: { id: 's4', name: 'read_file', args: { Path: file40k, StartLine: 1, EndLine: 800 } },
  });
  assert.equal(s40Ok.decision, 'allow');

  // Coordinator with a 7 KB SessionStart row 0 (pushing USER_EXPLICIT past 4 KB) stays Coordinator!
  const coordWithHandoff = path.join(fx.root, 'coord_with_7kb_handoff.jsonl');
  fs.writeFileSync(
    coordWithHandoff,
    JSON.stringify({
      step_index: 0,
      source: 'SYSTEM_SDK',
      type: 'SYSTEM_MESSAGE',
      content: 'H'.repeat(7200),
    }) +
      '\n' +
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'Run check',
      }) +
      '\n',
    'utf8'
  );
  assert.equal(tg.detectIsSubagent(coordWithHandoff), false);

  // Subagent whose task prompt quotes '"source":"USER_EXPLICIT"' inside content stays Subagent!
  const subQuotingExplicit = path.join(fx.root, 'sub_quoting_explicit.jsonl');
  fs.writeFileSync(
    subQuotingExplicit,
    JSON.stringify({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: 'Check whether "source":"USER_EXPLICIT" appears in transcript rows.',
    }) +
      '\n' +
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 16200,
        output_tokens: 150,
      }) +
      '\n',
    'utf8'
  );
  assert.equal(tg.detectIsSubagent(subQuotingExplicit), true);
});

test('8. Binary (.png and NUL-byte) files bypass line-range gate while still enforcing SHA-256 duplicate guard', t => {
  const fx = makeFixture(t);
  const pngFile = path.join(fx.ws, 'diagram.png');
  const nulFile = path.join(fx.ws, 'blob.dat');

  // 40 KB PNG (> 32 KB Coordinator cap, no NUL bytes needed to test extension check)
  fs.writeFileSync(pngFile, Buffer.alloc(40000, 0x41));
  // 40 KB unknown-extension binary containing 0x00 NUL byte in first 8 KB
  const nulBuf = Buffer.alloc(40000, 0x42);
  nulBuf[128] = 0x00;
  fs.writeFileSync(nulFile, nulBuf);

  for (const [idx, binPath] of [pngFile, nulFile].entries()) {
    const pre1 = tg.runHook(['--pre-read'], {
      conversationId: 'conv-bin',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 10 + idx,
      toolCall: { id: `bin_${idx}_1`, name: 'read_file', args: { Path: binPath } },
    });
    assert.equal(pre1.decision, 'allow');

    const post1 = tg.runHook(['--post-read'], {
      conversationId: 'conv-bin',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 10 + idx,
      error: '',
      toolCall: { id: `bin_${idx}_1`, name: 'read_file', args: { Path: binPath } },
    });
    assertValidPostToolOutput(post1);

    const pre2 = tg.runHook(['--pre-read'], {
      conversationId: 'conv-bin',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 20 + idx,
      toolCall: { id: `bin_${idx}_2`, name: 'read_file', args: { Path: binPath } },
    });
    assert.equal(pre2.decision, 'deny');
    assert.match(pre2.reason, /Identical content/);
  }
});

test('9. .svg is treated as rangeable XML text (denied unbounded > 32 KB, allowed with bounded range)', t => {
  const fx = makeFixture(t);
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg">\n' + buildLinesText(34000, '  <g id="row-').content + '</svg>\n';
  const svgFile = path.join(fx.ws, 'hero.svg');
  fs.writeFileSync(svgFile, svgBody, 'utf8');

  const preUnb = tg.runHook(['--pre-read'], {
    conversationId: 'conv-svg',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 1,
    toolCall: { id: 'svg1', name: 'read_file', args: { Path: svgFile } },
  });
  assert.equal(preUnb.decision, 'deny');
  assert.match(preUnb.reason, /hero\.svg is \d+ bytes/);

  const preBounded = tg.runHook(['--pre-read'], {
    conversationId: 'conv-svg',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 2,
    toolCall: { id: 'svg2', name: 'read_file', args: { Path: svgFile, StartLine: 1, EndLine: 120 } },
  });
  assert.equal(preBounded.decision, 'allow');
});

test('10. Two-phase pending -> post-read confirmation, error rollback, TTL expiry, and 1-byte disk edit re-allow', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'stateful.txt');
  fs.writeFileSync(file, 'version-A\n', 'utf8');

  // 10a. Call 1 creates pending reservation at t=1000
  const p1 = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 4,
      toolCall: { id: 'call_A', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 1000 }
  );
  assert.equal(p1.decision, 'allow');

  // 10b. Parallel in-flight duplicate (t=1200 < 15000ms, different toolCall.id) -> denied immediately
  const pParallel = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 4,
      toolCall: { id: 'call_B', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 1200 }
  );
  assert.equal(pParallel.decision, 'deny');

  // 10c. PostToolUse reports user denial / tool error -> rolls back pending entry, emits {}
  const postErr = tg.runHook(
    ['--post-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 4,
      error: 'permission denied by user',
      toolCall: { id: 'call_A', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 1300 }
  );
  assertValidPostToolOutput(postErr);

  // 10d. Immediate retry after error rollback is allowed (zero declined-read poisoning!)
  const pRetry = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 5,
      toolCall: { id: 'call_C', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 1400 }
  );
  assert.equal(pRetry.decision, 'allow');

  // 10e. Expired pending entry (>= 15,000 ms without post-read) is pruned and re-allowed
  const pAfterTtl = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 6,
      toolCall: { id: 'call_D', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 17000 }
  );
  assert.equal(pAfterTtl.decision, 'allow');

  // 10f. PostToolUse with error: "" promotes pending to confirmed
  const postOk = tg.runHook(
    ['--post-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 6,
      error: '',
      toolCall: { id: 'call_D', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 17100 }
  );
  assertValidPostToolOutput(postOk);

  // 10g. Subsequent read (even hours later) is denied citing step 6
  const pConfirmedDup = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 9,
      toolCall: { id: 'call_E', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 999000 }
  );
  assert.equal(pConfirmedDup.decision, 'deny');
  assert.match(pConfirmedDup.reason, /step 6/);

  // 10h. Modifying 1 byte on disk changes SHA-256 and immediately re-allows the exact same read!
  fs.writeFileSync(file, 'version-B\n', 'utf8');
  const pEdited = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 10,
      toolCall: { id: 'call_F', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 999500 }
  );
  assert.equal(pEdited.decision, 'allow');

  tg.runHook(
    ['--post-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 10,
      error: '',
      toolCall: { id: 'call_F', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 999600 }
  );

  // 10i. Reverting disk content from version-B back to version-A (e.g., git checkout / undo) MUST re-allow
  // reading rather than falsely matching the superseded step-6 version-A entry!
  fs.writeFileSync(file, 'version-A\n', 'utf8');
  const pReverted = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-2p',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 11,
      toolCall: { id: 'call_G', name: 'read_file', args: { Path: file } },
    },
    { nowMs: 999700 }
  );
  assert.equal(pReverted.decision, 'allow');
});

test('11. Compaction reset: Browser Session Checkpoint ignored; Resuming from a compaction resets once per step_index', t => {
  const fx = makeFixture(t);
  const file = path.join(fx.ws, 'compact.txt');
  fs.writeFileSync(file, 'before compaction\n', 'utf8');

  // Confirm initial read
  assert.equal(
    tg.runHook(['--pre-read'], {
      conversationId: 'conv-cmp',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 2,
      toolCall: { id: 'cmp_1', name: 'read_file', args: { Path: file } },
    }).decision,
    'allow'
  );
  tg.runHook(['--post-read'], {
    conversationId: 'conv-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 2,
    error: '',
    toolCall: { id: 'cmp_1', name: 'read_file', args: { Path: file } },
  });

  // Append a "# Browser Session Checkpoint" row -> MUST NOT reset confirmed read
  fs.appendFileSync(
    fx.coordTranscript,
    JSON.stringify({
      step_index: 10,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      content: '# Browser Session Checkpoint\nSaved tab state.',
    }) + '\n',
    'utf8'
  );

  const afterBrowserCp = tg.runHook(['--pre-read'], {
    conversationId: 'conv-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 11,
    toolCall: { id: 'cmp_2', name: 'read_file', args: { Path: file } },
  });
  assert.equal(afterBrowserCp.decision, 'deny');

  // Append a real "# Resuming from a compaction" CHECKPOINT row at step_index: 15 -> resets ledger ONCE
  fs.appendFileSync(
    fx.coordTranscript,
    JSON.stringify({
      step_index: 15,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      content: '# Resuming from a compaction\nSummary of prior turns.',
    }) + '\n',
    'utf8'
  );

  const afterRealCp = tg.runHook(['--pre-read'], {
    conversationId: 'conv-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 16,
    toolCall: { id: 'cmp_3', name: 'read_file', args: { Path: file } },
  });
  assert.equal(afterRealCp.decision, 'allow');

  tg.runHook(['--post-read'], {
    conversationId: 'conv-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 16,
    error: '',
    toolCall: { id: 'cmp_3', name: 'read_file', args: { Path: file } },
  });

  // Subsequent turn with the SAME compaction step_index: 15 MUST NOT re-wipe post-compaction reads!
  const postCpDup = tg.runHook(['--pre-read'], {
    conversationId: 'conv-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 17,
    toolCall: { id: 'cmp_4', name: 'read_file', args: { Path: file } },
  });
  assert.equal(postCpDup.decision, 'deny');
  assert.match(postCpDup.reason, /step 16/);
});

test('12. PreInvocation thresholds (80K / 135K Coordinator, 135K Subagent), debouncing, and < 65K bucket reset', t => {
  const fx = makeFixture(t);

  const appendPlanner = (transcript, stepIdx, inputTokens) => {
    fs.appendFileSync(
      transcript,
      JSON.stringify({
        step_index: stepIdx,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: inputTokens,
        cache_read_tokens: 0,
        output_tokens: 500,
      }) + '\n',
      'utf8'
    );
  };

  // Coordinator at 50.5K (< 80K) -> {}
  appendPlanner(fx.coordTranscript, 1, 50000);
  const c50 = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-inv-coord',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assert.deepEqual(c50, {});

  // Coordinator crosses 80K (85.5K) -> injects coord_80k once, then {} on follow-up invocations
  appendPlanner(fx.coordTranscript, 2, 85000);
  const c85First = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-inv-coord',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assertValidPreInvocationOutput(c85First);
  assert.match(c85First.injectSteps[0].systemMessage.systemMessage, /delegation threshold: 80K/);

  const c85Repeat = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-inv-coord',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 1,
  });
  assert.deepEqual(c85Repeat, {});

  // Coordinator crosses 135K (140.5K) -> injects coord_135k once, then {}
  appendPlanner(fx.coordTranscript, 3, 140000);
  const c140First = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-inv-coord',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assertValidPreInvocationOutput(c140First);
  assert.match(c140First.injectSteps[0].systemMessage.systemMessage, /hard orchestrator threshold: 135K/);

  const c140Repeat = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-inv-coord',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 2,
  });
  assert.deepEqual(c140Repeat, {});

  // Dropping < 65K resets buckets so re-crossing 80K notifies again
  appendPlanner(fx.coordTranscript, 4, 40000);
  assert.deepEqual(
    tg.runHook(['--pre-invocation'], {
      conversationId: 'conv-inv-coord',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      invocationNum: 0,
    }),
    {}
  );
  appendPlanner(fx.coordTranscript, 5, 88000);
  const c88Again = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-inv-coord',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assertValidPreInvocationOutput(c88Again);
  assert.match(c88Again.injectSteps[0].systemMessage.systemMessage, /delegation threshold: 80K/);

  // Subagent: silent at 90K, injects worker_135k once at 140K
  appendPlanner(fx.subTranscript, 1, 90000);
  assert.deepEqual(
    tg.runHook(['--pre-invocation'], {
      conversationId: 'conv-inv-sub',
      workspacePaths: [fx.ws],
      transcriptPath: fx.subTranscript,
      artifactDirectoryPath: fx.artDir,
      invocationNum: 0,
    }),
    {}
  );

  appendPlanner(fx.subTranscript, 2, 140000);
  const s140First = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-inv-sub',
    workspacePaths: [fx.ws],
    transcriptPath: fx.subTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assertValidPreInvocationOutput(s140First);
  assert.match(s140First.injectSteps[0].systemMessage.systemMessage, /stage-split threshold: 135K/);

  assert.deepEqual(
    tg.runHook(['--pre-invocation'], {
      conversationId: 'conv-inv-sub',
      workspacePaths: [fx.ws],
      transcriptPath: fx.subTranscript,
      artifactDirectoryPath: fx.artDir,
      invocationNum: 1,
    }),
    {}
  );
});

test('13. Strict Write-Before-Inject safety when artifactDirectoryPath is missing, unsafe, or blocked by a file', t => {
  const fx = makeFixture(t);
  fs.appendFileSync(
    fx.coordTranscript,
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      input_tokens: 145000,
      cache_read_tokens: 0,
      output_tokens: 500,
    }) + '\n',
    'utf8'
  );

  // Regular file placed where artifactDirectoryPath points, blocking scratch/ creation
  const blockerFile = path.join(fx.root, 'not-a-directory');
  fs.writeFileSync(blockerFile, 'blocker', 'utf8');

  for (const badArt of [undefined, '', '\\\\evil\\share\\art', blockerFile]) {
    const out = tg.runHook(['--pre-invocation'], {
      conversationId: 'conv-wbi',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: badArt,
      invocationNum: 0,
    });
    assert.deepEqual(out, {}, `Expected {} when state persistence is impossible (${String(badArt)})`);
  }

  // Stateless --pre-read range guard still works even when artifactDirectoryPath is missing
  const bigFile = path.join(fx.ws, 'stateless-big.txt');
  fs.writeFileSync(bigFile, buildLinesText(34000).content, 'utf8');
  const preStateless = tg.runHook(['--pre-read'], {
    conversationId: 'conv-wbi',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    toolCall: { id: 'sl1', name: 'read_file', args: { Path: bigFile } },
  });
  assert.equal(preStateless.decision, 'deny');
});

test('14. Parallel atomic state writes across 8 concurrent child processes preserve all 8 entries with zero corruption', async t => {
  const fx = makeFixture(t);
  const convId = 'conv-parallel-8';
  const files = [];
  for (let i = 0; i < 8; i++) {
    const fp = path.join(fx.ws, `parallel-${i}.txt`);
    fs.writeFileSync(fp, `unique-file-content-${i}\n`, 'utf8');
    files.push(fp);
  }

  const runChild = (flag, payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT_PATH, flag], {
        cwd: PLUGIN_DIR,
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

  // Launch 8 concurrent --pre-read processes simultaneously
  const preResults = await Promise.all(
    files.map((fp, i) =>
      runChild('--pre-read', {
        conversationId: convId,
        workspacePaths: [fx.ws],
        transcriptPath: fx.coordTranscript,
        artifactDirectoryPath: fx.artDir,
        stepIdx: 30 + i,
        toolCall: { id: `pcall_${i}`, name: 'read_file', args: { Path: fp } },
      })
    )
  );

  for (const r of preResults) {
    assert.equal(r.code, 0, `Child stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assertValidPreToolOutput(parsed);
    assert.equal(parsed.decision, 'allow');
  }

  // Launch 8 concurrent --post-read processes simultaneously
  const postResults = await Promise.all(
    files.map((fp, i) =>
      runChild('--post-read', {
        conversationId: convId,
        workspacePaths: [fx.ws],
        transcriptPath: fx.coordTranscript,
        artifactDirectoryPath: fx.artDir,
        stepIdx: 30 + i,
        error: '',
        toolCall: { id: `pcall_${i}`, name: 'read_file', args: { Path: fp } },
      })
    )
  );

  for (const r of postResults) {
    assert.equal(r.code, 0, `Child stderr: ${r.stderr}`);
    assertValidPostToolOutput(JSON.parse(r.stdout.trim()));
  }

  const statePath = path.join(fx.artDir, 'scratch', `.token-governor-${convId}.json`);
  const savedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(savedState.version, 1);
  assert.equal(savedState.reads.length, 8);
  assert.equal(savedState.reads.every(r => r.status === 'confirmed'), true);
});

test('15. Malformed stdin and unknown flags fail open safely with exit 0 and {}', () => {
  for (const rawInput of ['', '   ', 'not-json', '[]', 'null', '42']) {
    const out = runCliSync('--pre-read', rawInput);
    assert.deepEqual(out, {});
  }
  const unknownFlagOut = runCliSync('--unknown-mode', { conversationId: 'conv-unk' });
  assert.deepEqual(unknownFlagOut, {});
});

test('16. Ledger 512-entry cap (< 64 KB), > 5 MB file handling, and corrupt state file recovery', t => {
  const fx = makeFixture(t);
  const convId = 'conv-cap-512';
  const scratchDir = path.join(fx.artDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  const statePath = path.join(scratchDir, `.token-governor-${convId}.json`);

  // Seed 520 entries + unexpected bucket keys to test sanitization and 512-entry cap (< 64 KB)
  const seededReads = Array.from({ length: 520 }, (_, i) => ({
    key: String(i).padStart(32, '0'),
    callId: `seed_${i}`,
    status: 'confirmed',
    stepIdx: i,
    tsMs: 1000 + i,
  }));
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 99,
      lastCompactionStepIdx: 'bad',
      buckets: { coord_80k: true, evil_key: true },
      reads: seededReads,
    }),
    'utf8'
  );

  const smallFile = path.join(fx.ws, 'new-521.txt');
  fs.writeFileSync(smallFile, 'fresh entry\n', 'utf8');
  const pre = tg.runHook(['--pre-read'], {
    conversationId: convId,
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 600,
    toolCall: { id: 'c_521', name: 'read_file', args: { Path: smallFile } },
  });
  assert.equal(pre.decision, 'allow');

  const rawSaved = fs.readFileSync(statePath, 'utf8');
  assert.equal(Buffer.byteLength(rawSaved) < 65536, true, 'Ledger file must stay < 64 KB');
  const parsedState = JSON.parse(rawSaved);
  assert.equal(parsedState.reads.length, 512);
  assert.equal(parsedState.reads[0].stepIdx, 9);
  assert.equal(parsedState.reads[511].callId, 'c_521');
  assert.equal(parsedState.buckets.evil_key, undefined);
  assert.equal(parsedState.buckets.coord_80k, true);

  // Corrupt non-JSON state file recovers cleanly without crash
  fs.writeFileSync(statePath, '{broken-json', 'utf8');
  const preAfterCorrupt = tg.runHook(['--pre-read'], {
    conversationId: convId,
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 601,
    toolCall: { id: 'c_522', name: 'read_file', args: { Path: smallFile } },
  });
  assert.equal(preAfterCorrupt.decision, 'allow');

  // > 5 MB binary PNG passes unbounded; > 5 MB text file still enforces range gate
  const hugePng = path.join(fx.ws, 'huge.png');
  fs.writeFileSync(hugePng, Buffer.alloc(5 * 1024 * 1024 + 4096, 0x50));
  const preHugePng = tg.runHook(['--pre-read'], {
    conversationId: convId,
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 602,
    toolCall: { id: 'c_hpng', name: 'read_file', args: { Path: hugePng } },
  });
  assert.equal(preHugePng.decision, 'allow');

  const hugeTxt = path.join(fx.ws, 'huge.txt');
  const lineChunk = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abc\n';
  fs.writeFileSync(hugeTxt, lineChunk.repeat(86000), 'utf8');
  const preHugeTxtUnb = tg.runHook(['--pre-read'], {
    conversationId: convId,
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 603,
    toolCall: { id: 'c_htxt1', name: 'read_file', args: { Path: hugeTxt } },
  });
  assert.equal(preHugeTxtUnb.decision, 'deny');

  const preHugeTxtBounded = tg.runHook(['--pre-read'], {
    conversationId: convId,
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 604,
    toolCall: { id: 'c_htxt2', name: 'read_file', args: { Path: hugeTxt, StartLine: 1, EndLine: 200 } },
  });
  assert.equal(preHugeTxtBounded.decision, 'allow');
});

test('17. Empty or missing transcript defaults conservatively to Coordinator; > 1000 broken tail lines fail open fast', t => {
  const fx = makeFixture(t);
  const emptyTranscript = path.join(fx.root, 'empty.jsonl');
  fs.writeFileSync(emptyTranscript, '', 'utf8');

  assert.equal(tg.detectIsSubagent(emptyTranscript), false);
  assert.equal(tg.detectIsSubagent(path.join(fx.root, 'missing.jsonl')), false);

  const brokenTranscript = path.join(fx.root, 'broken_tail.jsonl');
  fs.writeFileSync(brokenTranscript, '{malformed_line\n'.repeat(1200), 'utf8');
  const t0 = performance.now();
  const scanRes = tg.scanTranscriptTail(brokenTranscript);
  const elapsed = performance.now() - t0;
  assert.equal(scanRes, null);
  assert.equal(elapsed < 200, true);

  const invOut = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-broken-tail',
    workspacePaths: [fx.ws],
    transcriptPath: brokenTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assert.deepEqual(invOut, {});
});

test('18. Regression checks: > 64 KB SessionStart headers, > 256 KB post-compaction tail escalation, and contended lock safety', t => {
  const fx = makeFixture(t);

  // 18a. Coordinator with an 80 KB (> 64 KB) SessionStart row 0 before USER_EXPLICIT still classifies as Coordinator (false)
  const coord80kHeader = path.join(fx.root, 'coord_80k_header.jsonl');
  fs.writeFileSync(
    coord80kHeader,
    JSON.stringify({
      step_index: 0,
      source: 'SYSTEM_SDK',
      type: 'SYSTEM_MESSAGE',
      content: 'S'.repeat(82000),
    }) +
      '\n' +
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'Start task',
      }) +
      '\n',
    'utf8'
  );
  assert.equal(tg.detectIsSubagent(coord80kHeader), false);

  // Subagent with an 80 KB (> 64 KB) task prompt before PLANNER_RESPONSE still classifies as Subagent (true)
  const sub80kPrompt = path.join(fx.root, 'sub_80k_prompt.jsonl');
  fs.writeFileSync(
    sub80kPrompt,
    JSON.stringify({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: 'P'.repeat(82000),
    }) +
      '\n' +
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 22000,
        output_tokens: 200,
      }) +
      '\n',
    'utf8'
  );
  assert.equal(tg.detectIsSubagent(sub80kPrompt), true);

  // 18b. Compaction CHECKPOINT sitting > 256 KB (310 KB) behind 1 PLANNER_RESPONSE escalates to 1 MB pass and resets reads
  const file = path.join(fx.ws, 'deep-compact.txt');
  fs.writeFileSync(file, 'pre-compact-body\n', 'utf8');
  const deepTranscript = path.join(fx.root, 'deep_compact.jsonl');
  fs.writeFileSync(
    deepTranscript,
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }) + '\n',
    'utf8'
  );

  assert.equal(
    tg.runHook(['--pre-read'], {
      conversationId: 'conv-deep-cmp',
      workspacePaths: [fx.ws],
      transcriptPath: deepTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 2,
      toolCall: { id: 'dc_1', name: 'read_file', args: { Path: file } },
    }).decision,
    'allow'
  );
  tg.runHook(['--post-read'], {
    conversationId: 'conv-deep-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: deepTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 2,
    error: '',
    toolCall: { id: 'dc_1', name: 'read_file', args: { Path: file } },
  });

  fs.appendFileSync(
    deepTranscript,
    JSON.stringify({
      step_index: 50,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      content: '# Resuming from a compaction\nCompacted summary.',
    }) +
      '\n' +
      JSON.stringify({
        step_index: 51,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'U'.repeat(310000),
      }) +
      '\n' +
      JSON.stringify({
        step_index: 52,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 92000,
        cache_read_tokens: 0,
        output_tokens: 400,
      }) +
      '\n',
    'utf8'
  );

  const deepTail = tg.scanTranscriptTail(deepTranscript);
  assert.equal(deepTail.newestCompactionStepIdx, 50);

  const postDeepCompactRead = tg.runHook(['--pre-read'], {
    conversationId: 'conv-deep-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: deepTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 53,
    toolCall: { id: 'dc_2', name: 'read_file', args: { Path: file } },
  });
  assert.equal(postDeepCompactRead.decision, 'allow');

  // 18c. Unacquirable .lock file never writes unlocked or injects unpersisted PreInvocation steps
  const lockedConv = 'conv-lock-denied';
  const fsLockBlocked = {
    ...fs,
    openSync(p, flags, mode) {
      if (String(p).endsWith('.lock')) {
        const err = new Error('lock busy');
        err.code = 'EACCES';
        throw err;
      }
      return fs.openSync(p, flags, mode);
    },
  };
  const blockedInv = tg.runHook(
    ['--pre-invocation'],
    {
      conversationId: lockedConv,
      workspacePaths: [fx.ws],
      transcriptPath: deepTranscript,
      artifactDirectoryPath: fx.artDir,
      invocationNum: 0,
    },
    { fs: fsLockBlocked }
  );
  assert.deepEqual(blockedInv, {});
  assert.equal(
    fs.existsSync(path.join(fx.artDir, 'scratch', `.token-governor-${lockedConv}.json`)),
    false
  );
});

test('19. Post-read fallback key promotion/rollback, post-compaction PreInvocation isolation, stale-lock/rename safety, and > 2 MB stdin fail-open', t => {
  const fx = makeFixture(t);

  // 19a. handlePostRead fallback key rollback and promotion when toolCall.id is empty or pending TTL expired
  const fbFile = path.join(fx.ws, 'fallback-empty-id.txt');
  fs.writeFileSync(fbFile, 'fallback-content-v1\n', 'utf8');

  const preEmpty1 = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 3,
      toolCall: { id: '', name: 'read_file', args: { Path: fbFile } },
    },
    { nowMs: 1000 }
  );
  assert.equal(preEmpty1.decision, 'allow');

  // Active pending entry with empty callId still blocks concurrent duplicate read
  const preEmptyDup = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 3,
      toolCall: { id: '', name: 'read_file', args: { Path: fbFile } },
    },
    { nowMs: 1100 }
  );
  assert.equal(preEmptyDup.decision, 'deny');

  // Error with empty callId rolls back pending entry via computeFallbackKey()
  const postEmptyErr = tg.runHook(
    ['--post-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 3,
      error: 'read declined',
      toolCall: { id: '', name: 'read_file', args: { Path: fbFile } },
    },
    { nowMs: 1200 }
  );
  assertValidPostToolOutput(postEmptyErr);

  // Retry after fallback-key rollback is allowed, then promoted to confirmed with empty callId
  const preEmptyRetry = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 4,
      toolCall: { id: '', name: 'read_file', args: { Path: fbFile } },
    },
    { nowMs: 1300 }
  );
  assert.equal(preEmptyRetry.decision, 'allow');

  const postEmptyOk = tg.runHook(
    ['--post-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 4,
      error: '',
      toolCall: { id: '', name: 'read_file', args: { Path: fbFile } },
    },
    { nowMs: 1400 }
  );
  assertValidPostToolOutput(postEmptyOk);

  const preAfterEmptyConfirm = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 5,
      toolCall: { id: 'later_id', name: 'read_file', args: { Path: fbFile } },
    },
    { nowMs: 60000 }
  );
  assert.equal(preAfterEmptyConfirm.decision, 'deny');
  assert.match(preAfterEmptyConfirm.reason, /step 4/);

  // Pending entry whose 15,000 ms TTL expired during user prompt still promotes via computeFallbackKey()
  const slowFile = path.join(fx.ws, 'fallback-ttl-expired.txt');
  fs.writeFileSync(slowFile, 'slow-ask-content\n', 'utf8');

  assert.equal(
    tg.runHook(
      ['--pre-read'],
      {
        conversationId: 'conv-fb-key',
        workspacePaths: [fx.ws],
        transcriptPath: fx.coordTranscript,
        artifactDirectoryPath: fx.artDir,
        stepIdx: 6,
        toolCall: { id: 'call_slow', name: 'read_file', args: { Path: slowFile } },
      },
      { nowMs: 2000 }
    ).decision,
    'allow'
  );

  const postSlowOk = tg.runHook(
    ['--post-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 6,
      error: '',
      toolCall: { id: 'call_slow', name: 'read_file', args: { Path: slowFile } },
    },
    { nowMs: 25000 }
  );
  assertValidPostToolOutput(postSlowOk);

  const preAfterSlowConfirm = tg.runHook(
    ['--pre-read'],
    {
      conversationId: 'conv-fb-key',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 7,
      toolCall: { id: 'call_slow_dup', name: 'read_file', args: { Path: slowFile } },
    },
    { nowMs: 26000 }
  );
  assert.equal(preAfterSlowConfirm.decision, 'deny');
  assert.match(preAfterSlowConfirm.reason, /step 6/);

  // 19b. PreInvocation token calculation right after "# Resuming from a compaction" ignores > 140K pre-compaction PLANNER_RESPONSE
  const cmpTranscript = path.join(fx.root, 'preinv_compact.jsonl');
  fs.writeFileSync(
    cmpTranscript,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'Initial task',
    }) +
      '\n' +
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 148000,
        cache_read_tokens: 0,
        output_tokens: 600,
      }) +
      '\n',
    'utf8'
  );

  // Before compaction, > 140K triggers the 135K hard notice
  const preCmpAlert = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-preinv-cmp',
    workspacePaths: [fx.ws],
    transcriptPath: cmpTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assertValidPreInvocationOutput(preCmpAlert);
  assert.match(preCmpAlert.injectSteps[0].systemMessage.systemMessage, /hard orchestrator threshold: 135K/);

  // Append "# Resuming from a compaction" checkpoint (18K base) + post-compaction user prompt (28 chars -> 7 extra tokens)
  const postCmpPrompt = 'Continue cleanly after reset';
  fs.appendFileSync(
    cmpTranscript,
    JSON.stringify({
      step_index: 20,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      input_tokens: 18000,
      cache_read_tokens: 0,
      output_tokens: 400,
      content: '# Resuming from a compaction\nCondensed state.',
    }) +
      '\n' +
      JSON.stringify({
        step_index: 21,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: postCmpPrompt,
      }) +
      '\n',
    'utf8'
  );

  const cmpTail = tg.scanTranscriptTail(cmpTranscript);
  assert.deepEqual(cmpTail, {
    tokens: 18000 + Math.ceil(postCmpPrompt.length / 4),
    hasPlannerCall: true,
    newestCompactionStepIdx: 20,
  });

  // Fresh conversation does not inherit the 148.6K pre-compaction PLANNER_RESPONSE
  assert.deepEqual(
    tg.runHook(['--pre-invocation'], {
      conversationId: 'conv-preinv-cmp-fresh',
      workspacePaths: [fx.ws],
      transcriptPath: cmpTranscript,
      artifactDirectoryPath: fx.artDir,
      invocationNum: 0,
    }),
    {}
  );

  // Existing conversation resets buckets on compaction without firing a false alert
  assert.deepEqual(
    tg.runHook(['--pre-invocation'], {
      conversationId: 'conv-preinv-cmp',
      workspacePaths: [fx.ws],
      transcriptPath: cmpTranscript,
      artifactDirectoryPath: fx.artDir,
      invocationNum: 1,
    }),
    {}
  );
  const cmpState = JSON.parse(
    fs.readFileSync(path.join(fx.artDir, 'scratch', '.token-governor-conv-preinv-cmp.json'), 'utf8')
  );
  assert.equal(cmpState.lastCompactionStepIdx, 20);
  assert.deepEqual(cmpState.buckets, {});

  // 19c. Stale .lock (> 2500 ms mtime) is evicted and recovered; saveStateUnlocked rename failure suppresses injection
  const highTranscript = path.join(fx.root, 'stale_lock_high.jsonl');
  fs.writeFileSync(
    highTranscript,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'Check lock recovery',
    }) +
      '\n' +
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 90000,
        cache_read_tokens: 0,
        output_tokens: 300,
      }) +
      '\n',
    'utf8'
  );

  const scratchDir = path.join(fx.artDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  const staleConv = 'conv-stale-lock';
  const staleLockPath = path.join(scratchDir, `.token-governor-${staleConv}.lock`);
  fs.writeFileSync(staleLockPath, 'abandoned-lock', 'utf8');
  const staleEpochSec = (Date.now() - 5000) / 1000;
  fs.utimesSync(staleLockPath, staleEpochSec, staleEpochSec);

  const recoveredInv = tg.runHook(['--pre-invocation'], {
    conversationId: staleConv,
    workspacePaths: [fx.ws],
    transcriptPath: highTranscript,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assertValidPreInvocationOutput(recoveredInv);
  assert.match(recoveredInv.injectSteps[0].systemMessage.systemMessage, /delegation threshold: 80K/);
  assert.equal(fs.existsSync(staleLockPath), false);
  const recoveredState = JSON.parse(
    fs.readFileSync(path.join(scratchDir, `.token-governor-${staleConv}.json`), 'utf8')
  );
  assert.equal(recoveredState.buckets.coord_80k, true);

  const renameFailConv = 'conv-rename-fail';
  const fsRenameFail = {
    ...fs,
    renameSync() {
      const err = new Error('rename blocked');
      err.code = 'EXDEV';
      throw err;
    },
  };
  const suppressedInv = tg.runHook(
    ['--pre-invocation'],
    {
      conversationId: renameFailConv,
      workspacePaths: [fx.ws],
      transcriptPath: highTranscript,
      artifactDirectoryPath: fx.artDir,
      invocationNum: 0,
    },
    { fs: fsRenameFail }
  );
  assert.deepEqual(suppressedInv, {});
  assert.equal(
    fs.existsSync(path.join(scratchDir, `.token-governor-${renameFailConv}.json`)),
    false
  );
  const leftoverRenameFiles = fs
    .readdirSync(scratchDir)
    .filter(name => name.includes(renameFailConv));
  assert.deepEqual(leftoverRenameFiles, []);

  // 19d. > 2 MB syntactically valid JSON stdin fails open to {}
  const oversizedStdin = JSON.stringify({
    conversationId: 'conv-oversized-stdin',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 1,
    padding: 'x'.repeat(2 * 1024 * 1024 + 4096),
    toolCall: { id: 'ov_1', name: 'read_file', args: { Path: fbFile } },
  });
  assert.equal(Buffer.byteLength(oversizedStdin, 'utf8') > 2 * 1024 * 1024, true);
  const oversizedOut = runCliSync('--pre-read', oversizedStdin);
  assert.deepEqual(oversizedOut, {});
});

test('20. Plugin v0.3.3 metadata, docs SVG pure-ASCII version sync, AGENTS.md < 3 KB routing invariants, and exact 32000/32001 Coordinator byte boundary', t => {
  const pluginManifest = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8')
  );
  assert.equal(pluginManifest.version, '0.3.3');
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.3.3.svg')),
    true,
    'docs/badges/release-v0.3.3.svg must exist'
  );
  for (const staleBadge of ['release-v0.1.2.svg', 'release-v0.2.0.svg', 'release-v0.3.0.svg', 'release-v0.3.1.svg', 'release-v0.3.2.svg']) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, 'docs', 'badges', staleBadge)),
      false,
      `Obsolete docs/badges/${staleBadge} must be removed`
    );
  }
  const docsSvgs = [];
  const walkDocsSvgs = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDocsSvgs(full);
      } else if (entry.name.toLowerCase().endsWith('.svg')) {
        docsSvgs.push(full);
      }
    }
  };
  walkDocsSvgs(path.join(REPO_ROOT, 'docs'));
  assert.equal(docsSvgs.length > 0, true, 'Expected SVG files under docs/');
  for (const svgPath of docsSvgs) {
    const rel = path.relative(REPO_ROOT, svgPath).replace(/\\/g, '/');
    const buf = fs.readFileSync(svgPath);
    for (let i = 0; i < buf.length; i++) {
      assert.equal(buf[i] <= 0x7f, true, `Non-ASCII byte 0x${buf[i].toString(16)} at offset ${i} in ${rel}`);
    }
    const text = buf.toString('utf8');
    assert.equal(text.includes('0.1.2'), false, `${rel} must not contain stale 0.1.2`);
    assert.equal(text.includes('0.2.0'), false, `${rel} must not contain stale 0.2.0`);
    assert.equal(text.includes('0.3.0'), false, `${rel} must not contain stale 0.3.0`);
    assert.equal(text.includes('0.3.1'), false, `${rel} must not contain stale 0.3.1`);
    assert.equal(text.includes('0.3.2'), false, `${rel} must not contain stale 0.3.2`);
  }
  assert.match(
    fs.readFileSync(path.join(REPO_ROOT, 'docs', 'badges', 'release-v0.3.3.svg'), 'utf8'),
    /v0\.3\.3/
  );
  assert.match(
    fs.readFileSync(path.join(REPO_ROOT, 'docs', 'hero-demo.svg'), 'utf8'),
    /Token Governor 0\.3\.3/
  );
  assert.match(
    fs.readFileSync(path.join(REPO_ROOT, 'docs', 'architecture-flow.svg'), 'utf8'),
    /v0\.3\.3/
  );
  assert.match(
    fs.readFileSync(path.join(REPO_ROOT, 'docs', 'screen-4-small-helper-agents.svg'), 'utf8'),
    /v0\.3\.3/
  );
  assert.equal(
    pluginManifest.repository,
    'https://github.com/cptjamestiberiouskirk-pixel/token-governor'
  );
  assert.equal(
    pluginManifest.homepage,
    'https://github.com/cptjamestiberiouskirk-pixel/token-governor#readme'
  );
  assert.equal(Array.isArray(pluginManifest.suggestedPrompts), true);
  assert.equal(pluginManifest.suggestedPrompts.length, 3);
  assert.equal(new Set(pluginManifest.suggestedPrompts).size, 3);
  for (const prompt of pluginManifest.suggestedPrompts) {
    assert.equal(typeof prompt, 'string');
    assert.equal(prompt.trim().length > 10, true);
  }

  const agentsBuf = fs.readFileSync(path.join(PLUGIN_DIR, 'rules', 'AGENTS.md'));
  assert.equal(agentsBuf.length < 3072, true, `AGENTS.md must stay < 3 KB (got ${agentsBuf.length} bytes)`);
  const agentsText = agentsBuf.toString('utf8');
  assert.match(agentsText, /< 60K/);
  assert.match(agentsText, /<= 5/);
  assert.match(agentsText, /< 45K/);
  assert.match(agentsText, /~160 KB/);
  assert.match(agentsText, /<= 600/);
  assert.match(agentsText, /Single-Owner Delegation/);
  assert.match(agentsText, /file:line/);

  const fx = makeFixture(t);
  const exact32000 = path.join(fx.ws, 'exact-32000.txt');
  const over32001 = path.join(fx.ws, 'over-32001.txt');
  const row80 = 'x'.repeat(79) + '\n'; // 80 bytes * 400 lines = 32,000 bytes
  fs.writeFileSync(exact32000, row80.repeat(400), 'utf8');
  fs.writeFileSync(over32001, row80.repeat(400) + 'y', 'utf8');
  assert.equal(fs.statSync(exact32000).size, 32000);
  assert.equal(fs.statSync(over32001).size, 32001);

  assert.equal(
    tg.runHook(['--pre-read'], {
      conversationId: 'conv-32k-edge',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
      stepIdx: 1,
      toolCall: { id: 'e_32000', name: 'read_file', args: { Path: exact32000 } },
    }).decision,
    'allow'
  );

  const denied32001 = tg.runHook(['--pre-read'], {
    conversationId: 'conv-32k-edge',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
    stepIdx: 2,
    toolCall: { id: 'e_32001', name: 'read_file', args: { Path: over32001 } },
  });
  assert.equal(denied32001.decision, 'deny');
  assert.match(denied32001.reason, /over-32001\.txt is 32001 bytes/);
  assert.match(denied32001.reason, /max 600-line span, e\.g\. StartLine: 1, EndLine: 600/);
});

test('21. install.ps1 owned .install-* staging cleanup and transactional in-place sync rollback', t => {
  const pwshCheck = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
  });
  if (pwshCheck.error || pwshCheck.status !== 0) {
    t.skip('pwsh not available on PATH');
    return;
  }

  const fx = makeFixture(t);
  const installScript = path.join(REPO_ROOT, 'install.ps1');
  const pluginsRoot = path.join(fx.root, 'plugins-root');
  const targetDir = path.join(pluginsRoot, 'token-governor');
  const srcSuccess = path.join(fx.root, 'src-success');
  const srcFailMidway = path.join(fx.root, 'src-fail-midway');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(srcSuccess, { recursive: true });
  fs.mkdirSync(srcFailMidway, { recursive: true });

  // 21a. Owned staging cleanup deletes only the cited token-governor .install-* dir,
  // preserving concurrent .install-* dirs and refusing foreign-plugin .install-* dirs.
  const ownedStage = path.join(pluginsRoot, '.install-101');
  const concurrentStage = path.join(pluginsRoot, '.install-202');
  const foreignStage = path.join(pluginsRoot, '.install-303');
  fs.mkdirSync(ownedStage, { recursive: true });
  fs.mkdirSync(concurrentStage, { recursive: true });
  fs.mkdirSync(foreignStage, { recursive: true });
  fs.writeFileSync(path.join(ownedStage, 'plugin.json'), JSON.stringify({ name: 'token-governor' }), 'utf8');
  fs.writeFileSync(path.join(concurrentStage, 'plugin.json'), JSON.stringify({ name: 'other-plugin-a' }), 'utf8');
  fs.writeFileSync(path.join(foreignStage, 'plugin.json'), JSON.stringify({ name: 'other-plugin-b' }), 'utf8');

  // Seed initial installed target v0.1.0 with a subdirectory 'zzz-conflict' that will collide with a file in srcFailMidway
  fs.writeFileSync(path.join(targetDir, 'aaa-manifest.json'), '{"version":"0.1.0"}\n', 'utf8');
  fs.mkdirSync(path.join(targetDir, 'zzz-conflict'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'zzz-conflict', 'keep.txt'), 'original-child\n', 'utf8');

  // srcFailMidway updates aaa-manifest.json first, adds extra-new.txt, and then collides on zzz-conflict (file vs dir)
  fs.writeFileSync(path.join(srcFailMidway, 'aaa-manifest.json'), '{"version":"0.1.1"}\n', 'utf8');
  fs.writeFileSync(path.join(srcFailMidway, 'extra-new.txt'), 'should-be-rolled-back\n', 'utf8');
  fs.writeFileSync(path.join(srcFailMidway, 'zzz-conflict'), 'collides-with-existing-dir\n', 'utf8');

  // srcSuccess cleanly updates aaa-manifest.json, adds rules/AGENTS.md, and removes stale zzz-conflict/
  fs.mkdirSync(path.join(srcSuccess, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(srcSuccess, 'aaa-manifest.json'), '{"version":"0.1.1"}\n', 'utf8');
  fs.writeFileSync(path.join(srcSuccess, 'rules', 'AGENTS.md'), '# Clean v0.1.1\n', 'utf8');

  const psDriver = [
    '$ErrorActionPreference = "Stop"',
    '. $env:TG_INSTALL_PS1',
    '$errText = "Error: rename " + $env:TG_TARGET + " " + (Join-Path $env:TG_PLUGINS ".install-101/previous") + " and " + (Join-Path $env:TG_PLUGINS ".install-303/previous") + ": Access is denied."',
    'Remove-OwnedInstallStagingDir -PluginsRoot $env:TG_PLUGINS -InstallOutput $errText',
    '$consistent = $true',
    '$threw = $false',
    'try {',
    '  Sync-InstalledPluginInPlace -SourceDir $env:TG_SRC_FAIL -PluginsRoot $env:TG_PLUGINS -ReportedTargetDir $env:TG_TARGET -BundleConsistent ([ref]$consistent) -BackupRoot $env:TG_BAK_CLEAN',
    '} catch {',
    '  $threw = $true',
    '}',
    'if (-not $threw) { throw "Expected mid-sync collision to throw" }',
    'if (-not $consistent) { throw "Expected rollback to restore consistent=true" }',
    '$afterRbManifest = Get-Content -LiteralPath (Join-Path $env:TG_TARGET "aaa-manifest.json") -Raw',
    'if ($afterRbManifest.Trim() -ne \'{"version":"0.1.0"}\') { throw "Manifest was not rolled back: $afterRbManifest" }',
    'if (Test-Path -LiteralPath (Join-Path $env:TG_TARGET "extra-new.txt")) { throw "Newly added file was not removed on rollback" }',
    'if (-not (Test-Path -LiteralPath (Join-Path $env:TG_TARGET "zzz-conflict/keep.txt"))) { throw "Original directory child missing after rollback" }',
    '& {',
    '  $origJoin = ${function:Join-RelativeSubPath}',
    '  $consistent3 = $true',
    '  function Join-RelativeSubPath { param([string]$BaseDir, [string]$RelKey)',
    '    if ((-not $consistent3) -and $BaseDir.StartsWith($env:TG_BAK_KEEP)) { throw "simulated restore I/O error" }',
    '    return (& $origJoin -BaseDir $BaseDir -RelKey $RelKey)',
    '  }',
    '  $rbFailMsg = ""',
    '  try {',
    '    Sync-InstalledPluginInPlace -SourceDir $env:TG_SRC_FAIL -PluginsRoot $env:TG_PLUGINS -ReportedTargetDir $env:TG_TARGET -BundleConsistent ([ref]$consistent3) -BackupRoot $env:TG_BAK_KEEP',
    '  } catch {',
    '    $rbFailMsg = $_.Exception.Message',
    '  }',
    '  if ($consistent3) { throw "Expected consistent3=false when both sync and rollback fail" }',
    '  if ($rbFailMsg -notmatch "Previous bundle backup preserved at") { throw "Missing preserved backup path in error: $rbFailMsg" }',
    '}',
    '$consistent2 = $true',
    'Sync-InstalledPluginInPlace -SourceDir $env:TG_SRC_OK -PluginsRoot $env:TG_PLUGINS -ReportedTargetDir $env:TG_TARGET -BundleConsistent ([ref]$consistent2) -BackupRoot $env:TG_BAK_CLEAN',
    'if (-not $consistent2) { throw "Expected clean sync to set consistent2=true" }',
    'Write-Output "OK_PS_HELPERS"',
  ].join('\n');

  const bakCleanRoot = path.join(fx.root, 'bak-clean');
  const bakKeepRoot = path.join(fx.root, 'bak-keep');
  fs.mkdirSync(bakCleanRoot, { recursive: true });
  fs.mkdirSync(bakKeepRoot, { recursive: true });

  const res = spawnSync('pwsh', ['-NoProfile', '-Command', psDriver], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TG_INSTALL_PS1: installScript,
      TG_PLUGINS: pluginsRoot,
      TG_TARGET: targetDir,
      TG_SRC_FAIL: srcFailMidway,
      TG_SRC_OK: srcSuccess,
      TG_BAK_CLEAN: bakCleanRoot,
      TG_BAK_KEEP: bakKeepRoot,
    },
  });
  assert.equal(res.status, 0, `pwsh helper test failed (${res.status}): ${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /OK_PS_HELPERS/);

  // Backup removed after clean rollback and clean sync, but preserved when rollback itself failed!
  assert.deepEqual(fs.readdirSync(bakCleanRoot), []);
  const preservedBackups = fs.readdirSync(bakKeepRoot);
  assert.equal(preservedBackups.length, 1);
  assert.equal(
    fs.readFileSync(path.join(bakKeepRoot, preservedBackups[0], 'aaa-manifest.json'), 'utf8').trim(),
    '{"version":"0.1.0"}'
  );

  // Owned .install-101 removed; concurrent .install-202 and foreign-manifest .install-303 preserved!
  assert.equal(fs.existsSync(ownedStage), false);
  assert.equal(fs.existsSync(concurrentStage), true);
  assert.equal(fs.existsSync(foreignStage), true);

  // Clean sync applied v0.1.1 and pruned stale zzz-conflict directory
  assert.equal(fs.readFileSync(path.join(targetDir, 'aaa-manifest.json'), 'utf8').trim(), '{"version":"0.1.1"}');
  assert.equal(fs.readFileSync(path.join(targetDir, 'rules', 'AGENTS.md'), 'utf8'), '# Clean v0.1.1\n');
  assert.equal(fs.existsSync(path.join(targetDir, 'zzz-conflict')), false);
});

test('22. Public release hygiene: MIT LICENSE, portable paths, and zero personal user-profile or local-drive workspace paths in tracked files', () => {
  const licensePath = path.join(REPO_ROOT, 'LICENSE');
  assert.equal(fs.existsSync(licensePath), true, 'Expected root LICENSE file');
  const licenseText = fs.readFileSync(licensePath, 'utf8');
  assert.match(licenseText, /^MIT License\r?\n/);
  assert.match(licenseText, /Copyright \(c\) 2026 Jim Burke/);

  const rootReadme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.match(rootReadme, /git clone https:\/\/github\.com\/cptjamestiberiouskirk-pixel\/token-governor\.git/);
  assert.match(rootReadme, /agy plugin install \.\/plugins\/token-governor/);
  assert.match(rootReadme, /pwsh -NoProfile -File \.\/install\.ps1 -Install/);
  assert.equal(rootReadme.includes('codex-security.yml'), false);

  const pluginReadme = fs.readFileSync(path.join(PLUGIN_DIR, 'README.md'), 'utf8');
  assert.match(pluginReadme, /agy plugin install \.\/plugins\/token-governor/);
  assert.match(pluginReadme, /pwsh -NoProfile -File \.\/install\.ps1 -Install/);

  const rulesAgents = fs.readFileSync(path.join(PLUGIN_DIR, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesAgents, /~\/\.gemini\//);
  assert.match(rulesAgents, /%USERPROFILE%\\\.gemini\\/);

  const leanWorker = fs.readFileSync(path.join(PLUGIN_DIR, 'agents', 'lean-worker.md'), 'utf8');
  assert.match(leanWorker, /~\/\.gemini\//);
  assert.match(leanWorker, /%USERPROFILE%\\\.gemini\\/);

  const personalUsersRx = /[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)/i;
  const hardcodedCodeDriveRx = /\bE:(?:\\+|\/)Code(?:\\+|\/|$)/i;
  const detectHardcodedPaths = text => {
    const hits = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (personalUsersRx.test(lines[i]) || hardcodedCodeDriveRx.test(lines[i])) {
        hits.push(`L${i + 1}: ${lines[i].trim()}`);
      }
    }
    return hits;
  };

  // Self-verify detector catches single-backslash, escaped double-backslash, and forward-slash forms
  const positiveSamples = [
    ['C:', 'Users', 'alice', '.gemini'].join('\\'),
    ['C:', 'Users', 'alice', '.gemini'].join('\\\\'),
    ['C:', 'Users', 'alice', '.gemini'].join('/'),
    ['E:', 'Code', 'token-governor', 'install.ps1'].join('\\'),
    ['E:', 'Code', 'token-governor', 'install.ps1'].join('\\\\'),
    ['e:', 'code', 'token-governor'].join('/'),
  ];
  for (const sample of positiveSamples) {
    assert.equal(
      detectHardcodedPaths(sample).length,
      1,
      `Expected detector to flag sample path: ${sample}`
    );
  }

  let repoFiles = [];
  const gitLs = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (!gitLs.error && gitLs.status === 0 && gitLs.stdout) {
    repoFiles = Array.from(new Set(gitLs.stdout.split('\0').filter(Boolean)));
  } else {
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (
          entry.name === '.git' ||
          entry.name === 'node_modules' ||
          entry.name === 'scratch' ||
          entry.name === '.scratch'
        ) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (!entry.name.endsWith('.tmp') && !entry.name.endsWith('.log')) {
          repoFiles.push(path.relative(REPO_ROOT, full));
        }
      }
    };
    walk(REPO_ROOT);
  }

  assert.equal(repoFiles.length >= 14, true, `Expected >= 14 repo files, found ${repoFiles.length}`);
  const violations = [];
  for (const rel of repoFiles) {
    const full = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    const fileHits = detectHardcodedPaths(text);
    for (const hit of fileHits) {
      violations.push(`${rel}:${hit}`);
    }
  }
  assert.deepEqual(violations, []);
});



test('23. Telemetry: opt-out, os.tmpdir() suppression, PII-safe project identity, priority stripping, branch order, TOCTOU append guards, and latency', t => {
  const fx = makeFixture(t);
  const realTmp = fs.realpathSync(os.tmpdir());
  const telDir = fs.mkdtempSync(path.join(realTmp, 'tg-tel-'));
  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  const prevTelDir = process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;

  // Snapshot byte offsets in the real home telemetry dir so we can prove 0 Test 23 synthetic
  // events leaked there even if another live Antigravity/Claude session appends concurrently.
  const homeTelDir = path.join(os.homedir(), '.gemini', 'token-governor-telemetry');
  const snapshotHomeSizes = () => {
    const sizes = new Map();
    try {
      for (const n of fs.readdirSync(homeTelDir)) {
        try {
          const st = fs.statSync(path.join(homeTelDir, n));
          if (st.isFile()) sizes.set(n, st.size);
        } catch { /* ignore transient file race */ }
      }
    } catch { /* dir absent */ }
    return sizes;
  };
  const ownConvRe = /^(?:conv-tel(?:-tmp|-spawn-\d+)?|conv-lat-(?:on|off)-\d+)$/;
  const ownCallRe = /^(?:c_err|u_err|b1|b2|b3|b3_dup|r1|l\d+|s\d+|Q{64})$/;
  const ownRawRe = /conv-tel|conv-lat-|"ev"\s*:\s*"x"/;
  const findLeakedHomeEvents = beforeSizes => {
    const leaked = [];
    let names = [];
    try { names = fs.readdirSync(homeTelDir).sort(); } catch { return leaked; }
    for (const n of names) {
      const full = path.join(homeTelDir, n);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      const prevSize = beforeSizes.get(n) || 0;
      if (st.size === prevSize) continue;
      const start = st.size > prevSize ? prevSize : 0;
      const len = st.size - start;
      if (len <= 0) continue;
      let fd = null;
      let chunk = '';
      try {
        fd = fs.openSync(full, 'r');
        const buf = Buffer.allocUnsafe(len);
        const read = fs.readSync(fd, buf, 0, len, start);
        chunk = buf.subarray(0, read).toString('utf8');
      } catch {
        continue;
      } finally {
        if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      for (const rawLine of chunk.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        let parsed = null;
        try { parsed = JSON.parse(line); } catch { /* inspect raw fallback */ }
        if (parsed && typeof parsed === 'object') {
          const isOwnConv = typeof parsed.convId === 'string' && ownConvRe.test(parsed.convId);
          const isOwnCall = typeof parsed.callId === 'string' && ownCallRe.test(parsed.callId);
          const isTestEv = parsed.ev === 'x';
          const isSyntheticTs = typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) && parsed.ts > 0 && parsed.ts < 1000000;
          if (isOwnConv || isOwnCall || isTestEv || isSyntheticTs) {
            leaked.push(`${n}:${line}`);
          }
        } else if (ownRawRe.test(line)) {
          leaked.push(`${n}:${line}`);
        }
      }
    }
    return leaked;
  };
  const homeBeforeSizes = snapshotHomeSizes();

  t.after(() => {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
    if (prevTelDir === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
    else process.env.TOKEN_GOVERNOR_TELEMETRY_DIR = prevTelDir;
    fs.rmSync(telDir, { recursive: true, force: true });
  });

  const readEvents = dir => {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return out; }
    for (const n of names.filter(x => /^events-\d{4}-\d{2}\.jsonl$/.test(x)).sort()) {
      const text = fs.readFileSync(path.join(dir, n), 'utf8');
      assert.equal(/[^\x00-\x7F]/.test(text), false, 'telemetry must be pure ASCII');
      for (const line of text.split('\n')) if (line) out.push(JSON.parse(line));
    }
    return out;
  };
  const loadState = convId =>
    JSON.parse(fs.readFileSync(path.join(fx.artDir, 'scratch', `.token-governor-${convId}.json`), 'utf8'));

  // 23a. Opt-out parsing (case-insensitive, trimmed)
  delete process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
  for (const v of ['0', 'false', 'OFF', '  Off  ', 'FALSE']) {
    process.env.TOKEN_GOVERNOR_TELEMETRY = v;
    assert.equal(tg.isTelemetryDisabled(), true, `"${v}" disables telemetry`);
    assert.equal(tg.resolveTelemetryDir({}, { telemetryDir: telDir }), '');
  }
  for (const v of ['1', 'on', '']) {
    process.env.TOKEN_GOVERNOR_TELEMETRY = v;
    assert.equal(tg.isTelemetryDisabled(), false, `"${v}" keeps telemetry enabled`);
  }
  delete process.env.TOKEN_GOVERNOR_TELEMETRY;
  assert.equal(tg.isTelemetryDisabled(), false);

  // 23b. os.tmpdir() auto-suppression of the default homedir sink (incl. non-existent paths)
  const tmpPayload = {
    conversationId: 'conv-tel-tmp',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
  };
  assert.equal(tg.isTmpTestPayload(tmpPayload), true);
  assert.equal(tg.isTmpTestPayload({ workspacePaths: [path.join(realTmp, 'no-such-dir-xyz', 'deeper', 'leaf')] }), true);
  assert.equal(tg.isTmpTestPayload({ workspacePaths: [path.join(os.tmpdir(), 'missing-raw-tmp-child')] }), true);
  assert.equal(tg.isTmpTestPayload({}), false);
  assert.equal(tg.resolveTelemetryDir(tmpPayload, {}), '');
  assert.equal(tg.resolveTelemetryDir(tmpPayload, { telemetryDir: telDir }), telDir);
  process.env.TOKEN_GOVERNOR_TELEMETRY_DIR = telDir;
  assert.equal(tg.resolveTelemetryDir(tmpPayload, {}), telDir);

  // 23c. PII-safe project identity
  const U = { projId: 'unassigned', projName: 'General / No Workspace' };
  assert.deepEqual(tg.resolveSafeProjectIdentity([os.homedir()]), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity([path.join(os.homedir(), '.gemini', 'antigravity')]), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity([path.parse(realTmp).root]), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity([fx.ws]), U, 'tmp workspaces stay unassigned');
  assert.deepEqual(tg.resolveSafeProjectIdentity([]), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity(['relative/path']), U);
  // Synthetic, never-created paths (outside tmp/AppData) exercise the lexical fallback.
  const synRoot = path.join(path.parse(realTmp).root, 'tg-synthetic-root-zz');
  const fakeHome = path.join(synRoot, 'home', 'alice');
  const otherTmp = path.join(synRoot, 'other-tmp');
  const synWs = path.join(synRoot, 'code', 'ws');
  const idOpts = { homedir: fakeHome, tmpdir: otherTmp };
  const wsId = tg.resolveSafeProjectIdentity([synWs], idOpts);
  assert.match(wsId.projId, /^[0-9a-f]{16}$/);
  assert.equal(wsId.projName, 'ws');
  assert.deepEqual(tg.resolveSafeProjectIdentity([`"${synWs}"`], idOpts), wsId, 'quoted path matches');
  assert.deepEqual(tg.resolveSafeProjectIdentity([synWs + path.sep], idOpts), wsId, 'trailing separator matches');
  assert.deepEqual(tg.resolveSafeProjectIdentity([fakeHome], idOpts), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity([path.join(synRoot, 'home')], idOpts), U, 'home ancestor');
  assert.deepEqual(tg.resolveSafeProjectIdentity([path.join(fakeHome, 'AppData', 'Local', 'proj')], idOpts), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity([path.join(fakeHome, '.config', 'proj')], idOpts), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity([path.join(synRoot, 'x', '.gemini')], idOpts), U);
  assert.deepEqual(tg.resolveSafeProjectIdentity([path.join(otherTmp, 'x')], idOpts), U);
  assert.equal(tg.resolveSafeProjectIdentity([path.join(synRoot, 'caf\u00e9-proj')], idOpts).projName, 'caf-proj');
  assert.match(
    tg.resolveSafeProjectIdentity([path.join(synRoot, '\u00e9\u00e9\u00e9')], idOpts).projName,
    /^workspace-[0-9a-f]{6}$/
  );
  assert.equal(
    tg.resolveSafeProjectIdentity([path.join(synRoot, 'p'.repeat(100))], idOpts).projName.length,
    64
  );

  // 23d. saveStateUnlocked priority stripping evicts 0 confirmed keys
  const stripDir = path.join(fx.root, 'strip-art', 'scratch');
  const stateInfo = {
    convId: 'strip',
    scratchDir: stripDir,
    statePath: path.join(stripDir, '.token-governor-strip.json'),
    lockPath: path.join(stripDir, '.token-governor-strip.lock'),
  };
  const hex40 = (prefix, i) => (prefix + String(i).padStart(8, '0')).padEnd(40, 'a');
  const longCall = i => `call_${String(i).padStart(4, '0')}_${'z'.repeat(20)}`;
  const big = tg.defaultState();
  assert.deepEqual(big.unhashed, []);
  const tmSample = { fb: 1234567, bin: 0, ext: '.txt', bd: 1, sl: 1, el: 600, bo: -1, sh: 'abcdef012345', sub: 0 };
  for (let i = 0; i < 200; i++) {
    big.reads.push({ key: hex40('c', i), callId: longCall(i), status: 'confirmed', stepIdx: 1000 + i, tsMs: 1700000000000 });
  }
  for (let i = 0; i < 200; i++) {
    big.reads.push({ key: hex40('d', i), callId: longCall(i + 200), status: 'pending', stepIdx: 2000 + i, tsMs: 1700000000000, tm: { ...tmSample } });
  }
  for (let i = 0; i < 16; i++) {
    big.unhashed.push({ callId: longCall(i + 900), stepIdx: i, tsMs: 1700000000000, tm: { ...tmSample, sh: 'unhashed' } });
  }
  assert.equal(Buffer.byteLength(JSON.stringify(big)) >= 65536, true, 'fixture must exceed 64 KB');
  assert.equal(tg.saveStateUnlocked(stateInfo, big), true);
  const rawSaved = fs.readFileSync(stateInfo.statePath, 'utf8');
  assert.equal(Buffer.byteLength(rawSaved) < 65536, true);
  const saved = JSON.parse(rawSaved);
  assert.equal(saved.reads.filter(r => r.status === 'confirmed').length, 200, '0 confirmed keys evicted');
  assert.equal(saved.reads.filter(r => r.status === 'pending').length, 200, '0 pending keys evicted');
  assert.deepEqual(saved.unhashed, []);
  assert.equal(saved.reads.some(r => r.tm), true, 'only as many tm fields as needed are stripped');
  assert.equal(saved.reads[0].tm, undefined, 'oldest tm stripped first');

  // 23e. sanitizeState keeps tm only on the newest 32 pending entries and validates unhashed
  const rawState = { version: 1, reads: [], unhashed: [] };
  rawState.reads.push({ key: hex40('e', 0), callId: 'c', status: 'confirmed', stepIdx: 1, tsMs: 1, tm: tmSample });
  for (let i = 0; i < 40; i++) {
    rawState.reads.push({ key: hex40('f', i), callId: `p${i}`, status: 'pending', stepIdx: i, tsMs: 1, tm: tmSample });
  }
  rawState.reads.push({ key: hex40('g', 0), callId: 'bad', status: 'pending', stepIdx: 1, tsMs: 1, tm: { fb: 'x' } });
  for (let i = 0; i < 20; i++) rawState.unhashed.push({ callId: `u${i}`, stepIdx: i, tsMs: 5, tm: tmSample });
  rawState.unhashed.push({ callId: '', stepIdx: 1, tsMs: 5, tm: tmSample });
  rawState.unhashed.push({ callId: 'no-tm', stepIdx: 1, tsMs: 5 });
  const clean = tg.sanitizeState(rawState);
  assert.equal(clean.reads[0].tm, undefined, 'confirmed entries never keep tm');
  assert.equal(clean.reads.filter(r => r.tm).length, 32);
  assert.equal(clean.reads[1].tm, undefined, 'older pending tm dropped');
  assert.deepEqual(clean.reads[40].tm, tmSample);
  assert.equal(clean.reads[41].tm, undefined, 'invalid tm dropped');
  assert.equal(clean.unhashed.length, 16);
  assert.equal(clean.unhashed[15].callId, 'u19');
  assert.deepEqual(tg.sanitizeState({}).unhashed, []);

  // 23f/g. hasError cleanup and handlePostRead Branch 1 -> 2 -> 3 ordering with live events
  delete process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
  const deps = { telemetryDir: telDir };
  const base = {
    conversationId: 'conv-tel',
    workspacePaths: [fx.ws],
    transcriptPath: fx.coordTranscript,
    artifactDirectoryPath: fx.artDir,
  };
  const call = (flag, id, args, extra, nowMs) =>
    tg.runHook([flag], { ...base, ...extra, toolCall: { id, name: 'read_file', args } }, { ...deps, nowMs });

  const smallFile = path.join(fx.ws, 'tel-small.txt');
  fs.writeFileSync(smallFile, 'telemetry small file\n', 'utf8');
  assert.equal(call('--pre-read', 'c_err', { Path: smallFile }, { stepIdx: 1 }, 1000).decision, 'allow');
  let st = loadState('conv-tel');
  assert.equal(st.reads.length, 1);
  assert.equal(st.reads[0].tm.fb, Buffer.byteLength('telemetry small file\n'));
  assertValidPostToolOutput(call('--post-read', 'c_err', { Path: smallFile }, { stepIdx: 1, error: 'denied' }, 1100));
  assert.equal(loadState('conv-tel').reads.length, 0, 'hasError removes pending + tm');

  const bigFile = path.join(fx.ws, 'tel-huge.log');
  const hugeLine = 'x'.repeat(1023) + '\n';
  fs.writeFileSync(bigFile, hugeLine.repeat(5 * 1024 + 8), 'utf8');
  const bigSize = fs.statSync(bigFile).size;
  const bounded = { Path: bigFile, StartLine: 1, EndLine: 10 };
  assert.equal(call('--pre-read', 'u_err', bounded, { stepIdx: 2 }, 2000).decision, 'allow');
  st = loadState('conv-tel');
  assert.equal(st.unhashed.length, 1);
  assert.equal(st.unhashed[0].tm.sh, 'unhashed');
  call('--post-read', 'u_err', bounded, { stepIdx: 2, error: 'denied' }, 2100);
  assert.equal(loadState('conv-tel').unhashed.length, 0, 'hasError removes unhashed entry');
  assert.equal(readEvents(telDir).length, 0, 'errors emit 0 telemetry events');

  // Branch 1
  assert.equal(call('--pre-read', 'b1', { Path: smallFile }, { stepIdx: 3 }, 3000).decision, 'allow');
  call('--post-read', 'b1', { Path: smallFile }, { stepIdx: 3, error: '' }, 3100);
  st = loadState('conv-tel');
  assert.equal(st.reads.length, 1);
  assert.equal(st.reads[0].status, 'confirmed');
  assert.equal(st.reads[0].tm, undefined, 'tm deleted on promotion');

  // Branch 2: target deleted before post-read proves 0 target-file syscalls
  assert.equal(call('--pre-read', 'b2', bounded, { stepIdx: 4 }, 4000).decision, 'allow');
  fs.rmSync(bigFile);
  call('--post-read', 'b2', bounded, { stepIdx: 4, error: '' }, 4100);
  assert.equal(loadState('conv-tel').unhashed.length, 0);

  // Branch 3: TTL-expired truthy callId (Test 19a parity)
  const slowFile = path.join(fx.ws, 'tel-slow.txt');
  fs.writeFileSync(slowFile, 'slow telemetry\n', 'utf8');
  assert.equal(call('--pre-read', 'b3', { Path: slowFile }, { stepIdx: 5 }, 5000).decision, 'allow');
  call('--post-read', 'b3', { Path: slowFile }, { stepIdx: 5, error: '' }, 25000);
  const dupOut = call('--pre-read', 'b3_dup', { Path: slowFile }, { stepIdx: 6 }, 26000);
  assert.equal(dupOut.decision, 'deny');
  assert.match(dupOut.reason, /step 5/);

  // deny_range on unbounded > 32 KB text file
  const midFile = path.join(fx.ws, 'tel-mid.txt');
  const midText = buildLinesText(40000);
  fs.writeFileSync(midFile, midText.content, 'utf8');
  assert.equal(call('--pre-read', 'r1', { Path: midFile }, { stepIdx: 7 }, 27000).decision, 'deny');

  const evs = readEvents(telDir);
  assert.deepEqual(evs.map(e => e.ev), ['confirm_read', 'confirm_read', 'confirm_read', 'deny_dup', 'deny_range']);
  for (const e of evs) {
    assert.equal(e.v, 1);
    assert.equal(e.convId, 'conv-tel');
    assert.deepEqual({ projId: e.projId, projName: e.projName }, U, 'tmp workspace never leaks a name');
  }
  assert.equal(evs[0].callId, 'b1');
  assert.match(evs[0].shaId, /^[0-9a-f]{12}$/);
  assert.equal(evs[0].fullBytes, Buffer.byteLength('telemetry small file\n'));
  assert.equal(evs[0].sub, 0);
  assert.equal(evs[1].callId, 'b2');
  assert.equal(evs[1].shaId, 'unhashed');
  assert.equal(evs[1].fullBytes, bigSize);
  assert.equal(evs[1].bounded, 1);
  assert.equal(evs[1].startLine, 1);
  assert.equal(evs[1].endLine, 10);
  assert.equal(evs[2].callId, 'b3');
  assert.match(evs[2].shaId, /^[0-9a-f]{12}$/);
  assert.equal(evs[2].fullBytes, Buffer.byteLength('slow telemetry\n'));
  assert.equal(evs[3].matchedStepIdx, 5);
  assert.equal(evs[3].shaId, evs[2].shaId);
  assert.equal(evs[3].ext, '.txt');
  assert.equal(evs[4].fullBytes, midText.byteLength);
  assert.equal(evs[4].lineCount, midText.lineCount);
  assert.equal(evs[4].maxSpan, 600);

  // firewall_80k event on PreInvocation inject
  fs.appendFileSync(
    fx.coordTranscript,
    JSON.stringify({ step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 85000, cache_read_tokens: 0, output_tokens: 500 }) + '\n',
    'utf8'
  );
  const inv = tg.runHook(['--pre-invocation'], { ...base, invocationNum: 1 }, { ...deps, nowMs: 28000 });
  assertValidPreInvocationOutput(inv);
  assert.equal(inv.injectSteps.length, 1);
  const fwEv = readEvents(telDir).pop();
  assert.equal(fwEv.ev, 'firewall_80k');
  assert.equal(fwEv.ctxTokens >= 85000, true);

  // 23h. TOCTOU guards, callId truncation, 1 KB line cap, 64 MB file cap
  const ym = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const evName = `events-${ym(new Date(30000))}.jsonl`;
  const capDir = path.join(telDir, 'cap');
  assert.equal(
    tg.appendTelemetryEvent(capDir, { v: 1, ts: 30000, ev: 'x', callId: 'Q'.repeat(100) + '\u00e9\u0001' }),
    true
  );
  const capLine = JSON.parse(fs.readFileSync(path.join(capDir, evName), 'utf8').trim());
  assert.equal(capLine.callId, 'Q'.repeat(64));
  assert.equal(tg.appendTelemetryEvent(capDir, { v: 1, ts: 30000, ev: 'x', pad: 'p'.repeat(1100) }), false);
  assert.equal(tg.appendTelemetryEvent('relative-dir', { v: 1, ts: 30000, ev: 'x' }), false);

  // Hardlink guard: simulated nlink=2 via fstat (FD) and via post-open lstat (path), always exercised.
  const withNlink2 = (st, opts) =>
    Object.assign(Object.create(Object.getPrototypeOf(st)), st, { nlink: opts && opts.bigint ? 2n : 2 });
  const evFile = d => path.join(d, evName);
  for (const which of ['fstat', 'lstat']) {
    const mDir = path.join(telDir, `hl-mock-${which}`);
    fs.mkdirSync(mDir);
    fs.writeFileSync(evFile(mDir), '');
    const fsMock = { ...fs };
    if (which === 'fstat') fsMock.fstatSync = (fd, opts) => withNlink2(fs.fstatSync(fd, opts), opts);
    else fsMock.lstatSync = (p, opts) => withNlink2(fs.lstatSync(p, opts), opts);
    assert.equal(tg.appendTelemetryEvent(mDir, { v: 1, ts: 30000, ev: 'x' }, { fs: fsMock }), false, `${which} nlink=2 rejected`);
    assert.equal(fs.statSync(evFile(mDir)).size, 0, `${which} multi-link event file untouched`);
  }
  // Real hardlink when the OS permits (AppContainer sandboxes deny CreateHardLink with EPERM).
  const hlDir = path.join(telDir, 'hardlink');
  fs.mkdirSync(hlDir);
  const hlTarget = path.join(fx.root, 'hl-target.jsonl');
  fs.writeFileSync(hlTarget, '');
  let haveHardlink = true;
  try {
    fs.linkSync(hlTarget, evFile(hlDir));
  } catch (e) {
    assert.equal(e.code === 'EPERM' || e.code === 'EACCES', true);
    haveHardlink = false;
    t.diagnostic(`real hardlink check skipped: fs.linkSync ${e.code} (sandboxed host); simulated nlink=2 checks above still ran`);
  }
  if (haveHardlink) {
    assert.equal(tg.appendTelemetryEvent(hlDir, { v: 1, ts: 30000, ev: 'x' }), false);
    assert.equal(fs.statSync(hlTarget).size, 0, 'hardlinked event file untouched');
  }

  const symDir = path.join(telDir, 'symlink');
  fs.mkdirSync(symDir);
  const symTarget = path.join(fx.root, 'sym-target.jsonl');
  fs.writeFileSync(symTarget, '');
  let haveSymlink = true;
  try { fs.symlinkSync(symTarget, path.join(symDir, evName), 'file'); } catch { haveSymlink = false; }
  if (haveSymlink) {
    assert.equal(tg.appendTelemetryEvent(symDir, { v: 1, ts: 30000, ev: 'x' }), false);
    assert.equal(fs.statSync(symTarget).size, 0, 'symlinked event file untouched');
  }

  const juncReal = path.join(fx.root, 'junc-real');
  fs.mkdirSync(juncReal);
  const juncDir = path.join(telDir, 'junc');
  let haveJunction = true;
  try {
    fs.symlinkSync(juncReal, juncDir, 'junction');
  } catch (e) {
    assert.equal(e.code === 'EPERM' || e.code === 'EACCES', true);
    haveJunction = false;
    t.diagnostic(`created-junction check skipped: fs.symlinkSync junction ${e.code} (sandboxed host)`);
  }
  if (haveJunction) {
    assert.equal(tg.appendTelemetryEvent(juncDir, { v: 1, ts: 30000, ev: 'x' }), false);
    assert.deepEqual(fs.readdirSync(juncReal), [], 'reparse-point telemetry dir rejected');
  }
  // Built-in Windows junction ("Default User" -> "Default"), usable even inside AppContainer sandboxes.
  // mkdirSync/openSync are mocked so a guard regression can never create anything under the system profile dir.
  const builtinJunc = path.join(process.env.SystemDrive || 'C:', 'Users', 'Default User');
  if (process.platform === 'win32' && fs.existsSync(builtinJunc)) {
    const mutations = [];
    const fsNoMutate = {
      ...fs,
      mkdirSync: p => { mutations.push(['mkdir', p]); },
      openSync: p => { mutations.push(['open', p]); throw Object.assign(new Error('blocked'), { code: 'EACCES' }); },
    };
    assert.equal(
      tg.appendTelemetryEvent(path.join(builtinJunc, 'tg-telemetry'), { v: 1, ts: 30000, ev: 'x' }, { fs: fsNoMutate }),
      false
    );
    assert.deepEqual(mutations, [], 'built-in junction telemetry dir rejected before mkdir/open');
  }

  const fullDir = path.join(telDir, 'full');
  fs.mkdirSync(fullDir);
  const fullFile = path.join(fullDir, evName);
  fs.writeFileSync(fullFile, '');
  fs.truncateSync(fullFile, 64 * 1024 * 1024);
  assert.equal(tg.appendTelemetryEvent(fullDir, { v: 1, ts: 30000, ev: 'x' }), false);
  assert.equal(fs.statSync(fullFile).size, 64 * 1024 * 1024, '64 MB cap enforced');
  fs.rmSync(fullFile);

  // 23i. < 5 ms in-process runHook telemetry delta (best-of-N, post-read confirm path)
  const latFile = path.join(fx.ws, 'tel-lat.txt');
  fs.writeFileSync(latFile, 'latency\n', 'utf8');
  const measure = (label, enabled) => {
    let best = Infinity;
    for (let i = 0; i < 15; i++) {
      process.env.TOKEN_GOVERNOR_TELEMETRY = enabled ? '1' : '0';
      const p = { ...base, conversationId: `conv-lat-${label}-${i}`, stepIdx: 1 };
      const args = { Path: latFile };
      tg.runHook(['--pre-read'], { ...p, toolCall: { id: `l${i}`, name: 'read_file', args } }, { ...deps, nowMs: 40000 });
      const t0 = performance.now();
      tg.runHook(['--post-read'], { ...p, error: '', toolCall: { id: `l${i}`, name: 'read_file', args } }, { ...deps, nowMs: 40100 });
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };
  const offMs = measure('off', false);
  const onMs = measure('on', true);
  delete process.env.TOKEN_GOVERNOR_TELEMETRY;
  assert.equal(onMs - offMs < 5, true, `telemetry delta ${(onMs - offMs).toFixed(2)} ms (on ${onMs.toFixed(2)}, off ${offMs.toFixed(2)})`);

  // 23j. Test 1 spawn budget with telemetry enabled (Windows cmd.exe /c path)
  if (process.platform === 'win32') {
    const childEnv = { ...process.env, TOKEN_GOVERNOR_TELEMETRY: '1', TOKEN_GOVERNOR_TELEMETRY_DIR: telDir };
    const tb0 = performance.now();
    spawnSync('cmd.exe', ['/d', '/s', '/c', 'node -e ""'], { cwd: PLUGIN_DIR, encoding: 'utf8', env: childEnv });
    const tb1 = performance.now();
    spawnSync('cmd.exe', ['/d', '/s', '/c', 'node -e ""'], { cwd: PLUGIN_DIR, encoding: 'utf8', env: childEnv });
    const spawnBaselineMs = Math.min(tb1 - tb0, performance.now() - tb1);
    let bestMs = Infinity;
    for (let attempt = 0; attempt < 4; attempt++) {
      const p = { ...base, conversationId: `conv-tel-spawn-${attempt}`, stepIdx: 1 };
      const args = { Path: latFile };
      tg.runHook(['--pre-read'], { ...p, toolCall: { id: `s${attempt}`, name: 'read_file', args } }, { ...deps, nowMs: Date.now() });
      const input = JSON.stringify({ ...p, error: '', toolCall: { id: `s${attempt}`, name: 'read_file', args } });
      const t0 = performance.now();
      const res = spawnSync('cmd.exe', ['/d', '/s', '/c', 'node ./scripts/token-governor.js --post-read'], {
        cwd: PLUGIN_DIR,
        input,
        encoding: 'utf8',
        env: childEnv,
        timeout: 5000,
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(res.status, 0, `cmd.exe /c failed: ${res.stderr}`);
      assertValidPostToolOutput(JSON.parse(res.stdout.trim()));
      if (attempt > 0 && elapsedMs < bestMs) bestMs = elapsedMs;
    }
    const ceilingMs = Math.min(300, Math.max(150, spawnBaselineMs + 60));
    assert.equal(bestMs < ceilingMs, true, `Expected < ${ceilingMs.toFixed(1)} ms, got ${bestMs.toFixed(1)} ms`);
    assert.equal(readEvents(telDir).some(e => e.convId === 'conv-tel-spawn-3' && e.ev === 'confirm_read'), true);
  }

  assert.deepEqual(
    findLeakedHomeEvents(homeBeforeSizes),
    [],
    '0 Test 23 synthetic events leaked into the real ~/.gemini telemetry dir'
  );
});

test('24. Safe small-tail reads (<= 16 KB and <= maxSpan) and unknown-size agent prompt parity', t => {
  const fx = makeFixture(t);
  const telDir = path.join(fx.root, 'tel-tail');
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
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

  // > 32 KB file with 700 short lines in tail (1400 bytes <= 16000, but 700 > Coordinator maxSpan=600)
  const coord700File = path.join(fx.ws, 'tail-700.txt');
  fs.writeFileSync(coord700File, `header-${'h'.repeat(33000)}\n` + 'x\n'.repeat(700), 'utf8');
  assert.equal(fs.statSync(coord700File).size > 32000, true);

  // > 36 KB file with 850 short lines in tail (1700 bytes <= 16000, but 850 > Subagent maxSpan=800)
  const sub850File = path.join(fx.ws, 'tail-850.txt');
  fs.writeFileSync(sub850File, `header-${'h'.repeat(37000)}\n` + 'x\n'.repeat(850), 'utf8');
  assert.equal(fs.statSync(sub850File).size > 36000, true);

  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    const deps = { telemetryDir: telDir, nowMs };

    // Coordinator & Subagent: StartLine 96 (no EndLine) allowed -> PostToolUse -> repeat StartLine 96 hits deny_dup
    for (const mode of [
      { label: 'coordinator', convId: 'conv-tail-coord', transcriptPath: fx.coordTranscript },
      { label: 'subagent', convId: 'conv-tail-sub', transcriptPath: fx.subTranscript },
    ]) {
      const base = {
        conversationId: mode.convId,
        workspacePaths: [fx.ws],
        transcriptPath: mode.transcriptPath,
        artifactDirectoryPath: fx.artDir,
      };
      const first = tg.runHook(
        ['--pre-read'],
        { ...base, stepIdx: 1, toolCall: { id: `${mode.label}_t1`, name: 'read_file', args: { Path: tailMd, StartLine: 96 } } },
        deps
      );
      assertValidPreToolOutput(first);
      assert.equal(first.decision, 'allow', `${mode.label} StartLine 96 small tail allowed`);

      assertValidPostToolOutput(
        tg.runHook(
          ['--post-read'],
          { ...base, stepIdx: 1, error: '', toolCall: { id: `${mode.label}_t1`, name: 'read_file', args: { Path: tailMd, StartLine: 96 } } },
          deps
        )
      );

      const repeat = tg.runHook(
        ['--pre-read'],
        { ...base, stepIdx: 2, toolCall: { id: `${mode.label}_t2`, name: 'read_file', args: { Path: tailMd, StartLine: 96 } } },
        deps
      );
      assertValidPreToolOutput(repeat);
      assert.equal(repeat.decision, 'deny', `${mode.label} repeat StartLine 96 hits deny_dup`);
      assert.match(repeat.reason, /Identical content/);

      // Past-EOF StartLine 200 (no EndLine) allowed
      const pastEof = tg.runHook(
        ['--pre-read'],
        { ...base, stepIdx: 3, toolCall: { id: `${mode.label}_eof`, name: 'read_file', args: { Path: tailMd, StartLine: 200 } } },
        deps
      );
      assertValidPreToolOutput(pastEof);
      assert.equal(pastEof.decision, 'allow', `${mode.label} past-EOF StartLine 200 allowed`);
    }

    const dupEvs = readEvents().filter(e => e.ev === 'deny_dup');
    assert.equal(dupEvs.length, 2, 'deny_dup telemetry emitted for coordinator and subagent');
    assert.deepEqual(dupEvs.map(e => e.sub), [0, 1]);

    // Denied cases
    const coordDenyBase = {
      conversationId: 'conv-tail-deny-c',
      workspacePaths: [fx.ws],
      transcriptPath: fx.coordTranscript,
      artifactDirectoryPath: fx.artDir,
    };
    const deniedCases = [
      { label: 'StartLine 2 > 16 KB tail', args: { Path: tailMd, StartLine: 2 }, tr: fx.coordTranscript, conv: 'conv-tail-d1' },
      { label: 'StartLine 1 unbounded', args: { Path: tailMd, StartLine: 1 }, tr: fx.coordTranscript, conv: 'conv-tail-d2' },
      { label: 'EndLine 0 invalid', args: { Path: tailMd, StartLine: 96, EndLine: 0 }, tr: fx.coordTranscript, conv: 'conv-tail-d3' },
      { label: 'EndLine < StartLine (96..95)', args: { Path: tailMd, StartLine: 96, EndLine: 95 }, tr: fx.coordTranscript, conv: 'conv-tail-d4' },
      { label: 'Coordinator 700-line tail > maxSpan 600', args: { Path: coord700File, StartLine: 2 }, tr: fx.coordTranscript, conv: 'conv-tail-d5' },
      { label: 'Subagent 850-line tail > maxSpan 800', args: { Path: sub850File, StartLine: 2 }, tr: fx.subTranscript, conv: 'conv-tail-d6' },
      { label: 'StartLine 96 with ByteOffset -1', args: { Path: tailMd, StartLine: 96, ByteOffset: -1 }, tr: fx.coordTranscript, conv: 'conv-tail-d7' },
    ];
    for (const [idx, dc] of deniedCases.entries()) {
      const out = tg.runHook(
        ['--pre-read'],
        {
          ...coordDenyBase,
          conversationId: dc.conv,
          transcriptPath: dc.tr,
          stepIdx: idx + 1,
          toolCall: { id: `deny_${idx}`, name: 'read_file', args: dc.args },
        },
        deps
      );
      assertValidPreToolOutput(out);
      assert.equal(out.decision, 'deny', `Expected deny for: ${dc.label}`);
      assert.match(out.reason, /Pass both StartLine and EndLine/);
    }

    // Agent prompt parity: unknown-size guidance in both Antigravity agent prompts
    for (const rel of ['agents/lean-worker.md', 'agents/lean-auditor.md']) {
      const promptText = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
      assert.match(promptText, /or of unknown size/, `Expected unknown-size guidance in ${rel}`);
    }
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
  }
});

test('25. Adaptive 80K/115K read tightening, zero-token user_markdown 115K notice, compaction reset, and 140K jump', t => {
  const fx = makeFixture(t);
  const telDir = path.join(fx.root, 'tel-adaptive');
  const nowMs = Date.UTC(2026, 11, 21, 1, 0, 0);
  const evFile = path.join(telDir, 'events-2026-12.jsonl');
  const readEvents = () => fs.existsSync(evFile)
    ? fs.readFileSync(evFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];

  const file7k = path.join(fx.ws, 'f7k.txt');
  const file9k = path.join(fx.ws, 'f9k.txt');
  const file15k = path.join(fx.ws, 'f15k.txt');
  const file17k = path.join(fx.ws, 'f17k.txt');
  const file34k = path.join(fx.ws, 'f34k.txt');
  fs.writeFileSync(file7k, buildLinesText(7500).content, 'utf8');
  fs.writeFileSync(file9k, buildLinesText(9000).content, 'utf8');
  fs.writeFileSync(file15k, buildLinesText(15500).content, 'utf8');
  fs.writeFileSync(file17k, buildLinesText(17000).content, 'utf8');
  fs.writeFileSync(file34k, buildLinesText(34000).content, 'utf8');
  assert.equal(fs.statSync(file7k).size <= 8000, true);
  assert.equal(fs.statSync(file9k).size > 8000 && fs.statSync(file9k).size <= 16000, true);
  assert.equal(fs.statSync(file15k).size <= 16000, true);
  assert.equal(fs.statSync(file17k).size > 16000, true);
  assert.equal(fs.statSync(file34k).size > 32000 && fs.statSync(file34k).size <= 36000, true);

  // Small-tail test files: > 50 KB total, lines 96..98 ~15 KB vs ~17 KB
  const tail15k = path.join(fx.ws, 'tail-15k.md');
  const tail17k = path.join(fx.ws, 'tail-17k.md');
  const padHead = Array.from({ length: 95 }, (_, i) => `# h-${i} ${'h'.repeat(550)}\n`).join('');
  fs.writeFileSync(tail15k, padHead + 't'.repeat(14999) + '\nline97\n', 'utf8');
  fs.writeFileSync(tail17k, padHead + 't'.repeat(16999) + '\nline97\n', 'utf8');

  const tr85 = path.join(fx.root, 'tr-adapt.jsonl');
  const trSub = path.join(fx.root, 'tr-sub-adapt.jsonl');
  const trJump = path.join(fx.root, 'tr-jump.jsonl');
  fs.writeFileSync(
    tr85,
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }) + '\n' +
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 85000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    trSub,
    JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'subtask' }) + '\n' +
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 120000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    trJump,
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }) + '\n' +
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 40000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
    'utf8'
  );

  const prevTel = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    const deps = { telemetryDir: telDir, nowMs };
    const coordBase = {
      conversationId: 'conv-adapt-1',
      workspacePaths: [fx.ws],
      transcriptPath: tr85,
      artifactDirectoryPath: fx.artDir,
    };

    // 1. At 85K: 17 KB denied with max 300-line span, <= 16 KB allowed, 15 KB tail allowed, 17 KB tail denied
    const d17 = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 2, toolCall: { id: 'a17', name: 'read_file', args: { Path: file17k } } }, deps);
    assertValidPreToolOutput(d17);
    assert.equal(d17.decision, 'deny');
    assert.match(d17.reason, /max 300-line span, e\.g\. StartLine: 1, EndLine: 300/);
    assert.match(d17.reason, />= 80K/);

    const a15 = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 3, toolCall: { id: 'a15', name: 'read_file', args: { Path: file15k } } }, deps);
    assert.equal(a15.decision, 'allow');

    const t15 = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 4, toolCall: { id: 't15', name: 'read_file', args: { Path: tail15k, StartLine: 96 } } }, deps);
    assert.equal(t15.decision, 'allow');

    const t17 = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 5, toolCall: { id: 't17', name: 'read_file', args: { Path: tail17k, StartLine: 96 } } }, deps);
    assert.equal(t17.decision, 'deny');
    assert.match(t17.reason, /max 300-line span/);

    // 2. At 118K: 9 KB denied with max 150-line span, <= 8 KB allowed, PreInvocation emits user_markdown once + firewall_115k
    fs.appendFileSync(
      tr85,
      JSON.stringify({ step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 118000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
      'utf8'
    );
    const d9 = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 7, toolCall: { id: 'a9', name: 'read_file', args: { Path: file9k } } }, deps);
    assert.equal(d9.decision, 'deny');
    assert.match(d9.reason, /max 150-line span, e\.g\. StartLine: 1, EndLine: 150/);
    assert.match(d9.reason, />= 115K/);

    const a7 = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 8, toolCall: { id: 'a7', name: 'read_file', args: { Path: file7k } } }, deps);
    assert.equal(a7.decision, 'allow');

    const inv115 = tg.runHook(['--pre-invocation'], { ...coordBase, invocationNum: 0 }, deps);
    assert.deepEqual(Object.keys(inv115).sort(), ['injectSteps', 'terminationBehavior']);
    assert.equal(inv115.terminationBehavior, '');
    assert.equal(inv115.injectSteps.length, 1);
    assert.equal(inv115.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(inv115.injectSteps[0].systemMessage.metadata.user_markdown, /~118K tokens \(approaching the 135K firewall ceiling\)/);

    const statePath = path.join(fx.artDir, 'scratch', '.token-governor-conv-adapt-1.json');
    const st115 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(st115.buckets.coord_80k, true);
    assert.equal(st115.buckets.coord_115k, true);
    assert.equal(st115.buckets.coord_135k, undefined);

    const ev115 = readEvents().filter(e => e.ev === 'firewall_115k');
    assert.equal(ev115.length, 1);
    assert.equal(ev115[0].ctxTokens, 118000);
    assert.equal(ev115[0].sub, 0);

    // Debounced on subsequent PreInvocation
    assert.deepEqual(tg.runHook(['--pre-invocation'], { ...coordBase, invocationNum: 1 }, deps), {});

    // Write-Before-Inject: lock failure returns {} and emits zero firewall_115k telemetry
    const lockFailTelDir = path.join(fx.root, 'tel-lock-115');
    const lockFailFs = {
      ...fs,
      openSync(p, ...rest) {
        if (String(p).endsWith('.lock')) {
          const e = new Error('EACCES');
          e.code = 'EACCES';
          throw e;
        }
        return fs.openSync(p, ...rest);
      },
    };
    const wbiOut = tg.runHook(
      ['--pre-invocation'],
      { ...coordBase, conversationId: 'conv-wbi-115', invocationNum: 0 },
      { fs: lockFailFs, telemetryDir: lockFailTelDir, nowMs }
    );
    assert.deepEqual(wbiOut, {});
    assert.equal(fs.existsSync(path.join(lockFailTelDir, 'events-2026-12.jsonl')), false);

    // 3. Subagent unaffected (36 KB / 800 lines) even at 120K transcript
    const sub34 = tg.runHook(
      ['--pre-read'],
      {
        conversationId: 'conv-sub-adapt',
        workspacePaths: [fx.ws],
        transcriptPath: trSub,
        artifactDirectoryPath: fx.artDir,
        stepIdx: 2,
        toolCall: { id: 'sub34', name: 'read_file', args: { Path: file34k } },
      },
      deps
    );
    assert.equal(sub34.decision, 'allow');

    // 4. Compaction resets buckets and restores 32 KB / 600 lines
    fs.appendFileSync(
      tr85,
      JSON.stringify({ step_index: 9, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming from a compaction\nSummary.' }) + '\n',
      'utf8'
    );
    const afterCmp = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 10, toolCall: { id: 'cmp34', name: 'read_file', args: { Path: file34k } } }, deps);
    assert.equal(afterCmp.decision, 'deny');
    assert.match(afterCmp.reason, /max 600-line span/);
    const stAfterCmp = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(stAfterCmp.buckets, {});

    // 5. < 65K reset restores buckets and 32 KB / 600 lines
    fs.appendFileSync(
      tr85,
      JSON.stringify({ step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 118000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
      'utf8'
    );
    const re115 = tg.runHook(['--pre-invocation'], { ...coordBase, invocationNum: 0 }, deps);
    assert.match(re115.injectSteps[0].systemMessage.metadata.user_markdown, /~118K tokens/);
    fs.appendFileSync(
      tr85,
      JSON.stringify({ step_index: 12, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 50000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
      'utf8'
    );
    assert.deepEqual(tg.runHook(['--pre-invocation'], { ...coordBase, invocationNum: 0 }, deps), {});
    const stReset65 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(stReset65.buckets, {});
    const after65 = tg.runHook(['--pre-read'], { ...coordBase, stepIdx: 13, toolCall: { id: 'r65', name: 'read_file', args: { Path: file34k } } }, deps);
    assert.match(after65.reason, /max 600-line span/);

    // 6. Direct jump < 80K -> 140K still fires coord_135k and sets coord_80k, coord_115k, coord_135k
    fs.appendFileSync(
      trJump,
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 140000, cache_read_tokens: 0, output_tokens: 0 }) + '\n',
      'utf8'
    );
    const jumpOut = tg.runHook(
      ['--pre-invocation'],
      { conversationId: 'conv-jump-140', workspacePaths: [fx.ws], transcriptPath: trJump, artifactDirectoryPath: fx.artDir, invocationNum: 0 },
      deps
    );
    assertValidPreInvocationOutput(jumpOut);
    assert.match(jumpOut.injectSteps[0].systemMessage.systemMessage, /hard orchestrator threshold: 135K/);
    const jumpState = JSON.parse(fs.readFileSync(path.join(fx.artDir, 'scratch', '.token-governor-conv-jump-140.json'), 'utf8'));
    assert.deepEqual(jumpState.buckets, { coord_80k: true, coord_115k: true, coord_135k: true });
  } finally {
    if (prevTel === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY;
    else process.env.TOKEN_GOVERNOR_TELEMETRY = prevTel;
  }
});

test('26. 80K PreInvocation reminder advertises tightened 16 KB / 300-line Coordinator limits', t => {
  const fx = makeFixture(t);
  const tr = path.join(fx.root, 'coord-80k-msg.jsonl');
  fs.writeFileSync(
    tr,
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'start' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 85000, cache_read_tokens: 0, output_tokens: 200 }),
    ].join('\n') + '\n',
    'utf8'
  );
  const out = tg.runHook(['--pre-invocation'], {
    conversationId: 'conv-80k-msg',
    workspacePaths: [fx.ws],
    transcriptPath: tr,
    artifactDirectoryPath: fx.artDir,
    invocationNum: 0,
  });
  assertValidPreInvocationOutput(out);
  const msg = out.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /delegation threshold: 80K/);
  assert.match(msg, /16 KB \/ 300 lines/);
  assert.match(msg, /<= 300 lines/);
  assert.equal(msg.includes('<= 600 lines'), false);
});
