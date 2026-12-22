'use strict';
// Zero-dependency node --test suite for dashboard/indexer.js and
// dashboard/savings-engine.js. All fixtures are synthetic; nothing is written
// outside a temp directory under fs.realpathSync(os.tmpdir()).

process.env.TOKEN_GOVERNOR_TELEMETRY = '0';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const E = require('../dashboard/savings-engine');
const {
  createIndexer,
  defaultTelemetryDir,
  isSafeLocalPath,
  localIsSafeLocalPath,
  MAX_CARRY_BYTES,
  ACTIVE_WINDOW_MS,
} = require('../dashboard/indexer');
const S = require('../dashboard/server');

const TS0 = Date.parse('2026-12-16T02:00:00Z');
const iso = (sec) => new Date(TS0 + sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const HDR = 'Created At: 2026-12-16T02:00:00Z\nCompleted At: 2026-12-16T02:00:01Z\n';

// Confirmed real read_file format: raw text with Showing lines header and NO
// trailing newline at the end of the listing.
function listing(X, Y, T, lineFn) {
  const lines = [`Showing lines ${X}-${Y} of ${T}`];
  for (let i = X; i <= Y; i++) lines.push(`${i}: ${lineFn(i)}`);
  return lines.join('\n');
}
function planner(step, sec, o = {}) {
  return {
    step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(sec),
    model: 'm', input_tokens: o.input ?? 1000, cache_read_tokens: o.cacheRead ?? 0, output_tokens: o.output ?? 100,
    thinking: '', tool_calls: o.calls || [],
  };
}
function readCall(p, s, e, bo) {
  const args = { Path: p };
  if (s !== undefined) args.StartLine = s;
  if (e !== undefined) args.EndLine = e;
  if (bo !== undefined) args.ByteOffset = bo;
  return { name: 'read_file', args };
}
function generic(step, sec, body, extra = {}) {
  return { step_index: step, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(sec), content: HDR + body, ...extra };
}
function denied(step, sec, msg) {
  const err = 'tool call denied by pre-tool hook: ' + msg;
  return { step_index: step, source: 'MODEL', type: 'GENERIC', status: 'ERROR', created_at: iso(sec),
    content: HDR + 'Encountered error in step execution: ' + err, error: err };
}
const rangeMsg = (name, bytes, lines, span) =>
  `${name} is ${bytes} bytes (${lines} lines). Pass both StartLine and EndLine (max ${span}-line span, e.g. StartLine: 1, EndLine: ${span}) `;
const dupMsg = (name, sha, step) =>
  `Identical content (${name}, SHA-256 ${sha}, unchanged on disk) is already in active context from step ${step}. Reuse it directly instead of re-reading.`;

// ---------------------------------------------------------------------------
// GENERIC parsing

test('timestamp header stripping handles repeated pairs and no-newline trailer', () => {
  const body = 'Showing lines 1-2 of 2\n1: a\n2: b\n(no newline at end of file)';
  const content = HDR + HDR + 'Created At: x\r\nCompleted At: y\r\n' + body;
  assert.equal(E.stripTimestampHeaders(content), body);
  const p = E.parseGenericRead(content, { startLine: 1, endLine: 2 });
  assert.equal(p.ok, true);
  assert.equal(p.X_ret, 1);
  assert.equal(p.Y_ret, 2);
  assert.equal(p.prefixedBodyBytes, Buffer.byteLength('1: a\n2: b'));
});

test('single-line Showing lines 1-1 of 1 extracts exact span', () => {
  const p = E.parseGenericRead(HDR + 'Showing lines 1-1 of 1\n1: hello', { startLine: 1, endLine: 1 });
  assert.deepEqual([p.X_ret, p.Y_ret, p.returnedLines, p.total], [1, 1, 1, 1]);
});

test('ByteOffset > 0 mid-line and tail chunks extract exact [X_ret, Y_ret]', () => {
  const mid = E.parseGenericRead(HDR +
    'Partial read (lines 10-12 of 500). Showing bytes 2000-2100 of 2100\ntail of ten\n11: foo\n12: bar',
  { startLine: 10, endLine: 12 });
  assert.equal(mid.kind, 'partial');
  assert.equal(mid.startByte, 2000);
  assert.deepEqual([mid.X_ret, mid.Y_ret, mid.returnedLines], [10, 12, 3]);
  const tail = E.parseGenericRead(HDR +
    'Partial read (lines 7-7 of 7). Showing bytes 50000-60000 of 60000\nxyz-no-prefix', { startLine: 7, endLine: 7 });
  assert.deepEqual([tail.X_ret, tail.Y_ret, tail.returnedLines], [7, 7, 1]);
  const empty = E.parseGenericRead(HDR + 'Showing lines 1-1 of 0\n', { startLine: 1, endLine: 1 });
  assert.equal(empty.returnedLines, 0);
  const wrapped = E.parseGenericRead(HDR + JSON.stringify({ output: 'Showing lines 3-4 of 9\n3: c\n4: d' }), {});
  assert.deepEqual([wrapped.X_ret, wrapped.Y_ret], [3, 4]);
});

test('totalLinePrefixBytes closed form matches brute force', () => {
  for (const n of [0, 1, 9, 10, 99, 100, 101, 999, 1000, 12345]) {
    let b = 0;
    for (let i = 1; i <= n; i++) b += Buffer.byteLength(`${i}: `);
    assert.equal(E.totalLinePrefixBytes(n), b, `n=${n}`);
  }
});

test('fullPrefixedBytes precedence (a) range bytes, (b) fullBytes+prefix, (c) proportional', () => {
  assert.deepEqual(E.fullPrefixedBytesFor({ kind: 'partial', X_req: 1, Y_req: 100, total: 100, rangeBytes: 9000 }), { value: 9000, source: 'a' });
  assert.deepEqual(E.fullPrefixedBytesFor({ kind: 'showing', X_req: 1, Y_req: 50, total: 100, fullBytes: 5000 }),
    { value: 5000 + E.totalLinePrefixBytes(100), source: 'b' });
  assert.deepEqual(E.fullPrefixedBytesFor({ kind: 'showing', total: 1000, prefixedBodyBytes: 3000, returnedLines: 100, roleMaxSpan: 600 }),
    { value: 30000, source: 'c' });
  assert.equal(E.fullPrefixedBytesFor({ kind: 'showing', total: 100, prefixedBodyBytes: 3000, returnedLines: 100 }).value, null);
});

// ---------------------------------------------------------------------------
// Denial normalization

test('chained tool call denied by pre-tool hook wrappers are stripped (deny_range)', () => {
  const msg = rangeMsg('implementation_plan.md', 43640, 263, 600);
  const viaError = E.normalizeDenial(denied(3, 3, msg));
  assert.equal(viaError.kind, 'deny_range');
  assert.equal(viaError.fileName, 'implementation_plan.md');
  assert.deepEqual([viaError.fullBytes, viaError.totalLines, viaError.maxSpan], [43640, 263, 600]);
  const viaContent = E.normalizeDenial({ type: 'GENERIC', status: 'ERROR',
    content: HDR + 'Encountered error in step execution: Hook denied tool execution: tool call denied by pre-tool hook: ' + msg });
  assert.equal(viaContent.kind, 'deny_range');
  assert.equal(viaContent.denyMsgBytes, Buffer.byteLength(msg.trim()));
  assert.equal(E.stripErrorWrappers('Encountered error in tool execution:   tool call denied by pre-tool hook: x'), 'x');
});

test('parenthesized-filename deny_dup matching', () => {
  const d = E.normalizeDenial(denied(9, 9, dupMsg('notes (v2) (final).md', '0123abcd', 7)));
  assert.equal(d.kind, 'deny_dup');
  assert.equal(d.sha8, '0123abcd');
  assert.equal(d.citedStep, 7);
  assert.equal(E.normalizeDenial(denied(9, 9, dupMsg('a(b).md', 'deadbeef', 'earlier'))).citedStep, 'earlier');
  assert.equal(E.normalizeDenial(denied(9, 9, dupMsg('x.md', 'deadbeef', 'in-flight'))).citedStep, 'in-flight');
});

// ---------------------------------------------------------------------------
// Epochs

test('CHECKPOINT + SYSTEM compaction guard', () => {
  const recs = [
    { type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction of 3 turns' },
    { type: 'GENERIC', source: 'MODEL', content: '# Resuming from a compaction' },
    { type: 'CHECKPOINT', source: 'MODEL', content: '# Resuming from a compaction' },
    { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '# Resuming from a compaction' },
    { type: 'CHECKPOINT', source: 'SYSTEM', content: 'other' },
    { type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction again' },
  ];
  assert.deepEqual(recs.map(E.isEpochBoundary), [true, false, false, false, false, true]);
  assert.deepEqual(E.assignEpochs(recs), [1, 1, 1, 1, 1, 2]);
});

test('bytesPerToken refinement clamps to [3.2, 4.8] and needs >= 10 pairs', () => {
  assert.equal(E.estimateBytesPerToken([{ bytes: 100, tokens: 10 }]), 4.0);
  const many = Array.from({ length: 10 }, () => ({ bytes: 100, tokens: 10 }));
  assert.equal(E.estimateBytesPerToken(many), 4.8);
  assert.equal(E.estimateBytesPerToken(many.map(() => ({ bytes: 35, tokens: 10 }))), 3.5);
});

// ---------------------------------------------------------------------------
// Tier 1a duplicates

test('Tier 1a text deny_dup compounds: P1 uncached, P>=2 cached, no cross-epoch carry', () => {
  const body = listing(1, 50, 50, () => 'y'.repeat(40));
  const B = Buffer.byteLength(body.slice(body.indexOf('\n') + 1));
  const msg = dupMsg('a.md', '0123abcd', 2);
  const recs = [
    planner(1, 1, { calls: [readCall('/w/a.md', 1, 50)] }),
    generic(2, 2, body),
    planner(3, 3, { calls: [readCall('/w/a.md', 1, 50)] }),
    denied(4, 4, msg),
    planner(5, 5),
    planner(6, 6),
    { type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction', created_at: iso(7) },
    planner(8, 8),
  ];
  const c = E.analyzeConversation(recs, { convId: 'c1' });
  const ev = c.events.filter((e) => e.tier === '1a');
  const T = Math.round((B - Buffer.byteLength(msg.trim())) / 4);
  assert.ok(T > 0);
  assert.equal(ev.length, 2);
  assert.deepEqual([ev[0].uncached, ev[0].cached, ev[0].tsMs], [T, 0, Date.parse(iso(5))]);
  assert.deepEqual([ev[1].uncached, ev[1].cached], [0, T]);
});

test('binary deny_dup estimates prior read tokens from the observed context jump', () => {
  const msg = dupMsg('img.png', 'aabbccdd', 2);
  const recs = [
    planner(1, 1, { input: 10000, output: 50, calls: [readCall('/w/img.png')] }),
    generic(2, 2, '[binary image content]'),
    planner(3, 3, { input: 1000, cacheRead: 10500, output: 50, calls: [readCall('/w/img.png')] }),
    denied(4, 4, msg),
    planner(5, 5),
  ];
  const c = E.analyzeConversation(recs, { convId: 'b1' });
  const ev = c.events.filter((e) => e.tier === '1a');
  const expected = 1450 - Math.ceil(Buffer.byteLength(msg.trim()) / 4);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].uncached, expected);
  // Clamp: an oversized jump is capped at 2048 for images.
  const big = recs.map((r) => (r.step_index === 3 ? planner(3, 3, { input: 90000, output: 50, calls: [readCall('/w/img.png')] }) : r));
  assert.equal(E.analyzeConversation(big, {}).events.find((e) => e.tier === '1a').uncached,
    2048 - Math.ceil(Buffer.byteLength(msg.trim()) / 4));
});

// ---------------------------------------------------------------------------
// Tier 1b prefixed-space telescoping

test('800-line subagent read on uneven-density file yields 0 phantom savings', () => {
  const len = (i) => (i % 10 === 0 ? 200 : 20);
  let fullBytes = 0;
  for (let i = 1; i <= 3000; i++) fullBytes += len(i) + 1;
  const recs = [
    planner(1, 1, { calls: [readCall('/w/u.txt')] }),
    denied(2, 2, rangeMsg('u.txt', fullBytes, 3000, 800)),
    planner(3, 3, { calls: [readCall('/w/u.txt', 1, 800)] }),
    generic(4, 4, listing(1, 800, 3000, (i) => 'z'.repeat(len(i)))),
    planner(5, 5),
    planner(6, 6),
  ];
  const c = E.analyzeConversation(recs, { role: 'sub' });
  const r = c.reads.find((x) => x.outcome === 'read');
  assert.ok(r.parsed.prefixedBodyBytes < E.PAGE_BYTES);
  assert.equal(r.parsed.returnedLines, 800);
  assert.equal(E.isSaturated(r.parsed), true);
  assert.equal(c.events.filter((e) => e.tier === '1b').length, 0);
});

test('46,080-prefixed-byte Partial read yields 0 phantom savings', () => {
  let body = '';
  for (let i = 1; body.length < 46080 + 200; i++) body += `${i}: ${'q'.repeat(95)}\n`;
  body = body.slice(0, 46080);
  const recs = [
    planner(1, 1, { calls: [readCall('/w/p.txt')] }),
    denied(2, 2, rangeMsg('p.txt', 200000, 2000, 800)),
    planner(3, 3, { calls: [readCall('/w/p.txt', 1, 800)] }),
    generic(4, 4, 'Partial read (lines 1-800 of 2000). Showing bytes 0-46080 of 80000 (truncated)\n' + body),
    planner(5, 5),
  ];
  const c = E.analyzeConversation(recs, { role: 'sub' });
  const r = c.reads.find((x) => x.outcome === 'read');
  assert.equal(r.parsed.prefixedBodyBytes, 46080);
  assert.ok(r.parsed.returnedLines < 800);
  assert.equal(r.parsed.isByteTruncatedPartial, true);
  assert.equal(c.events.filter((e) => e.tier === '1b').length, 0);
});

test('straddling 750..850 single read clamps p_unsat = 1', () => {
  const reads = [{ recIdx: 1, parsed: { X_ret: 750, Y_ret: 850, returnedLines: 101, prefixedBodyBytes: 6060, startByte: 0, isByteTruncatedPartial: false } }];
  const out = E.telescopeRangeSlicing(reads, [{ idx: 0, recIdx: 2, tsMs: 0 }], { fullPrefixedBytes: 200000, avgBytesPerLine: 60 }, 4);
  assert.equal(out[0].pUnsat, 1);
  assert.equal(out[0].A, Math.round((46080 - 6060) / 4));
  assert.equal(out[0].uncached, out[0].A);
  assert.equal(out[0].cached, 0);
});

test('2-slice 100% file read drops post-read savings to 0 (telescoping conservation, no trailing LF)', () => {
  const line = () => 'x'.repeat(57);
  const s1 = listing(1, 500, 1000, line);
  const s2 = listing(501, 1000, 1000, line);
  assert.equal(s1.endsWith('\n'), false, 'fixture matches real read_file (no trailing LF)');
  assert.equal(s2.endsWith('\n'), false, 'fixture matches real read_file (no trailing LF)');
  // 1000 lines * (57 + 1 LF) = 58000 raw bytes; without trailing LF on each
  // slice, sum(prefixedBodyBytes) is 2 bytes short of fullPref -> 2/4 = 0.5
  // would round to 1 phantom token without full-coverage clamping.
  const fullPref = 58000 + E.totalLinePrefixBytes(1000);
  const sumSliceBytes = Buffer.byteLength(s1.slice(s1.indexOf('\n') + 1)) +
    Buffer.byteLength(s2.slice(s2.indexOf('\n') + 1));
  assert.equal(fullPref - sumSliceBytes, 2);
  const recs = [
    planner(1, 1, { calls: [readCall('/w/big.md')] }),
    denied(2, 2, rangeMsg('big.md', 58000, 1000, 600)),
    planner(3, 3, { calls: [readCall('/w/big.md', 1, 500)] }),
    generic(4, 4, s1),
    planner(5, 5, { calls: [readCall('/w/big.md', 501, 1000)] }),
    generic(6, 6, s2),
    planner(7, 7),
    planner(8, 8),
  ];
  const c = E.analyzeConversation(recs, { role: 'coord' });
  const ev = c.events.filter((e) => e.tier === '1b');
  assert.equal(ev.length, 2, 'subsequent turn 8 emits zero 1b events once fully covered');
  assert.ok(ev[0].uncached > 0 && ev[0].cached === 0, 'first slice earns savings');
  const A1 = ev[0].uncached;
  assert.deepEqual([ev[1].uncached, ev[1].cached], [-A1, A1]);
  // Sum of uncached deltas telescopes to final A = 0 with zero rounding remainder.
  assert.equal(ev.reduce((s, e) => s + e.uncached, 0), 0);
  // fullyCovered rejects gaps and byte-truncated reads, accepts complete union.
  assert.equal(E.fullyCovered([
    { parsed: { X_ret: 1, Y_ret: 499, returnedLines: 499, total: 1000, isByteTruncatedPartial: false, startByte: 0 } },
    { parsed: { X_ret: 501, Y_ret: 1000, returnedLines: 500, total: 1000, isByteTruncatedPartial: false, startByte: 0 } },
  ], 1000), false);
  assert.equal(E.fullyCovered([
    { parsed: { X_ret: 1, Y_ret: 500, returnedLines: 500, total: 1000, isByteTruncatedPartial: true, startByte: 0 } },
    { parsed: { X_ret: 501, Y_ret: 1000, returnedLines: 500, total: 1000, isByteTruncatedPartial: false, startByte: 0 } },
  ], 1000), false);
});

// ---------------------------------------------------------------------------
// Tier 1c / 1d / 1e / Tier 2

test('Tier 1c retry tax deducts retry turn tokens at that turn', () => {
  const recs = [
    planner(1, 1, { calls: [readCall('/w/r.md')] }),
    denied(2, 2, rangeMsg('r.md', 50000, 900, 600)),
    planner(3, 3, { input: 500, cacheRead: 9000, output: 40, calls: [readCall('/w/r.md', 1, 600)] }),
    generic(4, 4, listing(1, 600, 900, () => 'k'.repeat(50))),
  ];
  const ev = E.analyzeConversation(recs, {}).events.filter((e) => e.tier === '1c');
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].uncached, ev[0].cached, ev[0].retryOutput, ev[0].tsMs], [-500, -9000, -40, Date.parse(iso(3))]);
});

test('role-matched research vs self baselines for lean-auditor / lean-worker', () => {
  const mk = (subType, t1) => ({ convId: 's', subType, turn1Ctx: t1, turns: [{ idx: 0, tsMs: 1 }, { idx: 1, tsMs: 2 }] });
  const bl = { research: 30000, self: 45000 };
  const aud = E.headerSheddingEvents(mk('lean-auditor', 20000), 50000, bl);
  assert.deepEqual(aud.map((e) => [e.uncached, e.cached]), [[10000, 0], [0, 10000]]);
  const wrk = E.headerSheddingEvents(mk('lean-worker', 20000), 50000, bl);
  assert.equal(wrk[0].uncached, 25000);
  assert.equal(E.headerSheddingEvents(mk('lean-worker', 20000), 30000, bl)[0].uncached, 10000, 'parent turn1 caps baseline');
  // CLI: research baseline already lacks MCP schemas -> clamp to 0, no phantom savings.
  assert.equal(E.headerSheddingEvents(mk('lean-auditor', 20000), 50000, { research: 15000, self: 45000 }).length, 0);
  assert.equal(E.headerSheddingEvents(mk('other', 20000), 50000, bl).length, 0);
});

test('Tier 1e cold-coordinator over-delegation emits negative savings', () => {
  const subId = 'bbbbbbbb-0000-4000-8000-000000000001';
  const root = E.analyzeConversation([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'do it' },
    planner(1, 1, { input: 20000, calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'work', Role: 'worker', TypeName: 'lean-worker' } }] }),
    generic(2, 2, `Created the following subagent:\n{"conversationId": "${subId}"}`),
    planner(3, 3, { input: 21000 }),
  ], { convId: 'root' });
  const sub = E.analyzeConversation([planner(1, 1, { input: 30000 }), planner(2, 2, { input: 30000 }), planner(3, 3, { input: 30000 })],
    { convId: 'sub', role: 'sub' });
  const ev = E.overDelegationEvents(root, [sub]);
  assert.equal(ev.length, 3);
  assert.ok(ev.every((e) => e.uncached + e.cached <= 0));
  assert.ok(ev.reduce((s, e) => s + e.uncached + e.cached, 0) < 0);
  // Warm coordinator (turn1 >= 60K) is never penalized.
  root.turn1Ctx = 70000;
  assert.equal(E.overDelegationEvents(root, [sub]).length, 0);
});

test('child linking reads only GENERIC conversationId and manage_subagents ConversationIds (no Prompt UUIDs, TypeName only)', () => {
  const DECOY = 'ffffffff-0000-4000-8000-000000000099';
  const ERR_ID = 'ffffffff-0000-4000-8000-000000000098';
  const KID1 = 'cccccccc-0000-4000-8000-000000000001';
  const KID2 = 'cccccccc-0000-4000-8000-000000000002';
  const KID3 = 'cccccccc-0000-4000-8000-000000000003';
  const recs = [
    planner(1, 1, {
      calls: [
        { name: 'invoke_subagent', args: { Model: 'm', Prompt: 'ignore decoy ' + DECOY, Role: 'researcher', TypeName: 'lean-auditor' } },
        { name: 'invoke_subagent', args: { Model: 'm', Prompt: 'no TypeName', Role: 'worker', agent: 'lean-worker' } },
        { name: 'invoke_subagent', args: { Model: 'm', Prompt: 'fails', Role: 'worker', TypeName: 'lean-worker' } },
      ],
    }),
    generic(2, 2, `Created the following subagent:\n{"conversationId": "${KID1}", "brain": "file:///brain/${KID1}/task.md"}`),
    generic(3, 3, JSON.stringify({ output: `Created the following subagent:\n{"conversationId": "${KID2}"}` })),
    generic(4, 4, `Error referencing {"conversationId": "${ERR_ID}"}`, { status: 'ERROR' }),
    planner(5, 5, {
      calls: [
        { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [KID3, 'not-a-uuid'] } },
      ],
    }),
    generic(6, 6, 'Successfully killed 1 subagent(s).'),
  ];
  const c = E.extractConversation(recs, { convId: 'parent' });
  assert.deepEqual(c.childRefs.slice().sort(), [KID1, KID2, KID3]);
  assert.equal(c.childRefs.includes(DECOY), false, 'Prompt UUID must not be linked');
  assert.equal(c.childRefs.includes(ERR_ID), false, 'ERROR invoke_subagent result must not be linked');
  assert.deepEqual(c.childTypes, { [KID1]: 'lean-auditor' }, 'childTypes maps strictly from args.TypeName');
});

test('Tier 2 subtracts Tier-1 positive savings only (1c/1e negative deductions never inflate Tier 2)', () => {
  const tree = { hasLeanSubagent: true, turnCount: 6, peakCtx: 70000, actualCtx: 100000 };
  assert.equal(E.tier2Estimate(tree, { savingsRate: 0.2 }, 10000), 15000);
  assert.equal(E.tier2Estimate(tree, { savingsRate: 0.2 }, 30000), 0);
  assert.equal(E.tier2Estimate({ ...tree, hasLeanSubagent: false }, { savingsRate: 0.2 }, 0), 0, 'non-lean tree gets 0 Tier 2');
  assert.equal(E.tier2Estimate({ ...tree, turnCount: 5 }, { savingsRate: 0.2 }, 0), 0, 'under 6 turns gets 0 Tier 2');
  assert.equal(E.tier2Estimate({ hasLeanSubagent: true, turnCount: 6, peakCtx: 40000, actualCtx: 90000 }, { savingsRate: 0.2 }, 0), 0);
  assert.equal(E.tier2Estimate(tree, null, 0), 0);
  assert.deepEqual(E.calibrateTier2([{ baselineTokens: 100, governedTokens: 75 }]), { savingsRate: 0.25 });

  // End-to-end analyzeTree check: 1c + 1e negatives must not shrink tier1Pos.
  const events = [
    { convId: 'r', tier: '1a', tsMs: TS0, turnIdx: 0, uncached: 5000, cached: 0, retryOutput: 0 },
    { convId: 'r', tier: '1b', tsMs: TS0 + 1000, turnIdx: 1, uncached: -2000, cached: 5000, retryOutput: 0 },
    { convId: 'r', tier: '1c', tsMs: TS0 + 2000, turnIdx: 2, uncached: -4000, cached: -2000, retryOutput: -100 },
    { convId: 's', tier: '1e', tsMs: TS0 + 3000, turnIdx: 0, uncached: -3000, cached: 0, retryOutput: 0 },
  ];
  assert.equal(E.tier1PositiveSavings(events), 8000);
  const rootConv = {
    convId: 'r', role: 'coord', turn1Ctx: 65000, peakCtx: 65000, userPrompts: 2,
    bytesPerToken: 4, readBytesTotal: 0, childRefs: ['s'], childTypes: { s: 'lean-worker' },
    turns: [
      { idx: 0, tsMs: TS0, input: 65000, cacheRead: 0, output: 100, ctx: 65000, calls: [], results: [] },
      { idx: 1, tsMs: TS0 + 1000, input: 5000, cacheRead: 10000, output: 100, ctx: 15000, calls: [], results: [] },
      { idx: 2, tsMs: TS0 + 2000, input: 5000, cacheRead: 5000, output: 100, ctx: 10000, calls: [], results: [] },
    ],
    events,
  };
  const subConv = {
    convId: 's', role: 'sub', subType: null, turn1Ctx: 4000, peakCtx: 4000, userPrompts: 0,
    bytesPerToken: 4, readBytesTotal: 0, childRefs: [], childTypes: {},
    turns: [
      { idx: 0, tsMs: TS0 + 2100, input: 4000, cacheRead: 0, output: 50, ctx: 4000, calls: [], results: [] },
      { idx: 1, tsMs: TS0 + 2200, input: 1000, cacheRead: 2000, output: 50, ctx: 3000, calls: [], results: [] },
      { idx: 2, tsMs: TS0 + 2300, input: 1000, cacheRead: 2000, output: 50, ctx: 3000, calls: [], results: [] },
    ],
    events: [],
  };
  const convs = new Map([['r', rootConv], ['s', subConv]]);
  const cal = { savingsRate: 0.2 };
  const analyzed = E.analyzeTree({ rootId: 'r', members: ['r', 's'], parentOf: { s: 'r' } }, convs, { tier2Calibration: cal });
  // actualCtx = 65000 + 15000 + 10000 + 4000 + 3000 + 3000 = 100000;
  // modeled = round(100000 * 0.2 / 0.8) = 25000; tier1Pos = 8000 (not net -1000) -> 17000.
  assert.equal(analyzed.tier2, 17000);
});

test('Mode 1 weights ordinary output at 1.0 in actualValue and retryOutput at 3.0 in savedValue', () => {
  assert.equal(E.MODE1_WEIGHTS.output, 1.0);
  assert.equal(E.MODE1_WEIGHTS.retryOutput, 3.0);
  assert.equal(E.actualValue({ input: 1000, cacheRead: 2000, output: 500, ctx: 3000 }, 1), 1700);
  assert.equal(E.savedValue({ uncached: -100, cached: -200, retryOutput: -50 }, 1), -270);
  assert.equal(E.savedValue({ uncached: 400, cached: 1000, retryOutput: 0 }, 1), 500);
  const f = [{
    tree: { turn1Ctx: 1000, tier2: 0 },
    turns: [{ convId: 'x', turnIdx: 0, tsMs: TS0, input: 1000, cacheRead: 2000, output: 500, ctx: 3000, isRoot: true }],
    events: [{ convId: 'x', tier: '1c', tsMs: TS0, turnIdx: 0, uncached: -100, cached: -200, retryOutput: -50 }],
  }];
  const agg = E.aggregate(f, 1);
  assert.equal(agg.actual, 1700);
  assert.equal(agg.saved, -270);
});

// ---------------------------------------------------------------------------
// Two-stage filter, metric modes, timeseries

function synthTree(id, projId, startSec, n, perTurnSaved) {
  const turns = [];
  const events = [];
  for (let i = 0; i < n; i++) {
    const tsMs = TS0 + (startSec + i * 60) * 1000;
    turns.push({ convId: id, turnIdx: i, tsMs, input: 1000, cacheRead: 9000, output: 100, ctx: 10000 + i * 1000, isRoot: true });
    events.push({ convId: id, tier: '1b', tsMs, turnIdx: i, uncached: perTurnSaved, cached: perTurnSaved, retryOutput: 0 });
  }
  return { rootId: id, project: { projId, projName: projId }, cohort: 'backfill', turns, events, turnCount: n,
    durationMs: (n - 1) * 60000, turn1Ctx: 10000, tier2: 0 };
}

test('Root-Tree two-stage filter: Chart 1 totals equal Chart 2 bucket sums', () => {
  const trees = [synthTree('t1', 'p1', 0, 10, 100), synthTree('t2', 'p1', 300, 10, 50), synthTree('t3', 'p2', 0, 10, 999),
    synthTree('t4', 'p1', 100000, 3, 7)];
  const f = { projects: ['p1'], windowStartMs: TS0 + 120000, windowEndMs: TS0 + 600000 };
  const filtered = E.filterTrees(trees, f);
  assert.deepEqual(filtered.map((x) => x.tree.rootId), ['t1', 't2']);
  for (const mode of [1, 2, 3]) {
    const agg = E.aggregate(filtered, mode);
    const ts = E.bucketTimeseries(E.chartPoints(filtered, mode), { startMs: f.windowStartMs, endMs: f.windowEndMs, bucketMs: 60000 });
    const sum = ts.buckets.reduce((s, b) => s + b.value, 0);
    assert.ok(Math.abs(sum - agg.saved) < 1e-6, `mode ${mode}: ${sum} vs ${agg.saved}`);
  }
  const m3 = E.aggregate(filtered, 3);
  assert.equal(m3.rate, m3.saved / Math.max(m3.actual + m3.saved, 10000, 1) * 100);
  assert.equal(E.filterTrees(trees, { minTurns: 5 }).length, 3);
  assert.equal(E.filterTrees(trees, { maxDurationMs: 200000 }).length, 1);
});

test('Mode 4 peak context reduction equations', () => {
  const turns = [
    { convId: 'r', turnIdx: 0, tsMs: 1, ctx: 10000, isRoot: true },
    { convId: 'r', turnIdx: 1, tsMs: 2, ctx: 30000, isRoot: true },
    { convId: 'c', turnIdx: 0, tsMs: 3, ctx: 20000, isRoot: false },
  ];
  const events = [
    { convId: 'r', turnIdx: 0, tier: '1b', tsMs: 1, uncached: 5000, cached: 0 },
    { convId: 'r', turnIdx: 1, tier: '1a', tsMs: 2, uncached: 0, cached: 2000 },
    { convId: 'c', turnIdx: 0, tier: '1d', tsMs: 3, uncached: 8000, cached: 0 },
    { convId: 'c', turnIdx: 0, tier: '1c', tsMs: 3, uncached: -9999, cached: 0 },
  ];
  const p = E.peakForTree(turns, events);
  assert.deepEqual(p, { deltaPeak: 2000, cfPeak: 32000, actualPeak: 30000, coordPeak: 30000 });
  const agg = E.aggregate([{ tree: {}, turns, events }], 4);
  assert.equal(agg.rate, 2000 / 32000 * 100);
  assert.equal(agg.ceilingMargin, 135000 - 30000);
  const ts = E.bucketTimeseries(E.chartPoints([{ tree: {}, turns, events }], 4), { startMs: 0, endMs: 9, bucketMs: 10, reduce: 'max' });
  assert.equal(ts.buckets[0].value, 8000);
});

test('/api/timeseries MAX_BUCKETS = 1440 auto-coarsening', () => {
  const pts = [];
  const span = 2 * 86400000;
  for (let t = 0; t < span; t += 60000) pts.push({ tsMs: t, value: 1 });
  const ts = E.bucketTimeseries(pts, { startMs: 0, endMs: span - 1, bucketMs: 60000 });
  assert.equal(E.MAX_BUCKETS, 1440);
  assert.equal(ts.coarsened, true);
  assert.equal(ts.bucketMs, 120000);
  assert.ok(ts.buckets.length <= 1440);
  assert.equal(ts.buckets.reduce((s, b) => s + b.value, 0), pts.length);
  const small = E.bucketTimeseries(pts.slice(0, 10), { startMs: 0, endMs: 599999, bucketMs: 60000 });
  assert.equal(small.coarsened, false);
  assert.equal(small.buckets.length, 10);
});

// ---------------------------------------------------------------------------
// Indexer (temp dirs only)

const CONV_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const CONV_B = 'aaaaaaaa-0000-4000-8000-000000000002';
const CONV_C = 'aaaaaaaa-0000-4000-8000-000000000003';
const CONV_D = 'aaaaaaaa-0000-4000-8000-000000000004';
const CONV_F = 'aaaaaaaa-0000-4000-8000-000000000006';
const CONV_G = 'aaaaaaaa-0000-4000-8000-000000000007';

function transcriptPath(root, id) {
  return path.join(root, id, '.system_generated', 'logs', 'transcript_full.jsonl');
}
function writeTranscript(root, id, recs, raw) {
  const f = transcriptPath(root, id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, raw !== undefined ? raw : recs.map((r) => JSON.stringify(r) + '\n').join(''));
  return f;
}

test('indexer: backfill, tree linking, project attribution, polling, sweep, telemetry, stop', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-dash-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  const watched = [];
  const proxyFs = { ...fs, watch: (p, ...rest) => { watched.push(p); return fs.watch(p, ...rest); } };
  let idx = null;
  try {
    const fA = writeTranscript(brain, CONV_A, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'go' },
      planner(1, 1, { input: 50000, calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 't', Role: 'worker', TypeName: 'lean-worker' } }] }),
      generic(2, 2, `Created the following subagent:\n{"conversationId": "${CONV_B}"}\nfile:///brain/${CONV_B}/task.md`),
      planner(3, 3, { input: 52000 }),
    ]);
    writeTranscript(brain, CONV_B, [planner(1, 1, { input: 5000 }), planner(2, 2, { input: 6000 })]);
    // Standalone G: project inferred from read paths (.git marker) via injected resolver.
    const proj = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    writeTranscript(brain, CONV_G, [planner(1, 1, { calls: [readCall(path.join(proj, 'src', 'a.js'), 1, 10)] }), generic(2, 2, 'x')]);
    fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'),
      JSON.stringify({ v: 1, ts: Date.now(), ev: 'confirm_read', convId: CONV_A, projId: 'abc123', projName: 'demo' }) + '\n');

    idx = createIndexer({
      brainRoots: [{ path: brain, env: 'ide' }], telemetryDir: tel, fs: proxyFs, pollMs: 25, sweepMs: 60,
      baselines: { ide: { research: 40000, self: 40000 } },
      resolveIdentity: (ws) => ({ projId: 'p-' + path.basename(ws), projName: path.basename(ws) }),
    });
    await idx.start();
    assert.equal(idx.isRunning(), true);
    assert.equal(idx.listConversations().length, 3);
    assert.ok(watched.length >= 1 && watched.every((p) => p === tel), 'fs.watch only on telemetry dir');

    const trees = idx.getTrees();
    const tA = trees.find((t) => t.rootId === CONV_A);
    assert.deepEqual(tA.members.sort(), [CONV_A, CONV_B].sort());
    assert.deepEqual(tA.project, { projId: 'abc123', projName: 'demo' }, 'telemetry project wins and is inherited');
    const shed = tA.events.filter((e) => e.tier === '1d');
    assert.equal(shed.length, 2, 'lean-worker subType propagated from parent invoke_subagent args');
    assert.deepEqual([shed[0].uncached, shed[1].cached], [35000, 35000]);
    assert.equal(trees.find((t) => t.rootId === CONV_G).project.projName, 'proj');

    // Partial line is not consumed until its newline arrives.
    const before = idx.listConversations().find((c) => c.convId === CONV_A).records;
    const extra = JSON.stringify(planner(4, 4));
    fs.appendFileSync(fA, extra.slice(0, 20));
    idx.pollOnce();
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_A).records, before);
    fs.appendFileSync(fA, extra.slice(20) + '\n');
    idx.pollOnce();
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_A).records, before + 1);

    // Truncation resets the cursor.
    fs.writeFileSync(fA, JSON.stringify(planner(1, 1)) + '\n');
    idx.pollOnce();
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_A).records, 1);

    // Pathological > 8 MB line is skipped cleanly; the following line is kept.
    const huge = '{"pad":"' + 'p'.repeat(MAX_CARRY_BYTES + 16) + '"}\n';
    writeTranscript(brain, CONV_C, null, huge + JSON.stringify(planner(1, 1)) + '\n');
    // Symlinked / junctioned conversation folders are rejected.
    const realD = path.join(tmp, 'realD');
    writeTranscript(tmp, 'realD-tmp', [planner(1, 1)]);
    fs.renameSync(path.join(tmp, 'realD-tmp'), realD);
    let linked = true;
    try { fs.symlinkSync(realD, path.join(brain, CONV_D), process.platform === 'win32' ? 'junction' : 'dir'); } catch { linked = false; }
    // Old (inactive) conversation F only becomes active via telemetry.
    const fF = writeTranscript(brain, CONV_F, [planner(1, 1)]);
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    fs.utimesSync(fF, old, old);
    idx.sweepOnce();
    const convs = idx.listConversations();
    const cC = convs.find((c) => c.convId === CONV_C);
    assert.ok(cC, 'C discovered by sweep');
    assert.equal(cC.records, 1);
    if (linked) assert.equal(convs.find((c) => c.convId === CONV_D), undefined, 'symlink rejected');
    assert.equal(idx.getActiveConvIds().includes(CONV_F), false);
    fs.appendFileSync(path.join(tel, 'events-2026-12.jsonl'),
      JSON.stringify({ v: 1, ts: Date.now(), ev: 'deny_dup', convId: CONV_F, projId: 'unassigned', projName: 'General / No Workspace' }) + '\n');
    idx.ingestTelemetryOnce();
    assert.equal(idx.getActiveConvIds().includes(CONV_F), true, 'telemetry activates conversation');

    // Deleted folders are evicted on sweep.
    fs.rmSync(path.join(brain, CONV_C), { recursive: true, force: true });
    idx.sweepOnce();
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_C), undefined);

    const snap = idx.snapshot();
    assert.ok(snap.conversations >= 4 && snap.trees >= 3);
  } finally {
    if (idx) idx.stop();
    if (idx) {
      assert.equal(idx.isRunning(), false);
      assert.equal(idx.hasWatcher(), false);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('indexer: start() timers drive polling and stop() leaves no handles', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-dash-'));
  const brain = path.join(tmp, 'brain');
  fs.mkdirSync(brain, { recursive: true });
  const f = writeTranscript(brain, CONV_A, [planner(1, 1)]);
  let changes = 0;
  const idx = createIndexer({ brainRoots: [brain], telemetryDir: path.join(tmp, 'missing'), pollMs: 20, sweepMs: 40, onChange: () => { changes++; } });
  try {
    await idx.start();
    fs.appendFileSync(f, JSON.stringify(planner(2, 2)) + '\n');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && idx.listConversations()[0].records < 2) await new Promise((r) => setTimeout(r, 20));
    assert.equal(idx.listConversations()[0].records, 2);
    assert.ok(changes >= 1);
  } finally {
    idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('indexer: isSafeLocalPath guards defaultInferWorkspace (blocks UNC/device/control) and caches per directory', async () => {
  for (const fn of [isSafeLocalPath, localIsSafeLocalPath]) {
    assert.equal(fn('\\\\evil-host\\share\\a.js', 'win32'), false);
    assert.equal(fn('//evil-host/share/a.js', 'win32'), false);
    assert.equal(fn('//evil-host/share/a.js', 'posix'), false);
    assert.equal(fn('\\\\?\\D:\\repo\\a.js', 'win32'), false);
    assert.equal(fn('\\\\.\\pipe\\foo', 'win32'), false);
    assert.equal(fn('\\??\\D:\\repo\\a.js', 'win32'), false);
    assert.equal(fn('D:\\repo\\bad\x00name.js', 'win32'), false);
    assert.equal(fn('relative/path.js', 'win32'), false);
    assert.equal(fn('relative/path.js', 'posix'), false);
    assert.equal(fn('D:\\repo\\CON\\a.js', 'win32'), false);
    assert.equal(fn('D:\\repo\\src\\a.js', 'win32'), true);
    assert.equal(fn('/repo/src/a.js', 'posix'), true);
  }
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-dash-'));
  const brain = path.join(tmp, 'brain');
  const proj = path.join(tmp, 'proj-safe');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  const lstatPaths = [];
  const proxyFs = {
    ...fs,
    lstatSync: (p, ...rest) => {
      lstatPaths.push(String(p));
      return fs.lstatSync(p, ...rest);
    },
  };
  let idx = null;
  try {
    const fA = writeTranscript(brain, CONV_A, [
      planner(1, 1, {
        calls: [
          readCall('\\\\evil-host\\share\\secret.txt', 1, 5),
          readCall('//evil-host/share/secret2.txt', 1, 5),
          readCall('\\\\?\\D:\\ext\\a.txt', 1, 5),
          readCall('\\\\.\\pipe\\p', 1, 5),
          readCall('relative/file.js', 1, 5),
          readCall(path.join(proj, 'src', 'bad\x00.js'), 1, 5),
          readCall(path.join(proj, 'src', 'ok.js'), 1, 5),
        ],
      }),
    ]);
    // Second conversation in the exact same directory should hit the dir cache.
    writeTranscript(brain, CONV_B, [
      planner(1, 1, { calls: [readCall(path.join(proj, 'src', 'other.js'), 1, 5)] }),
    ]);
    idx = createIndexer({
      brainRoots: [brain], telemetryDir: '', fs: proxyFs, watchTelemetry: false,
      resolveIdentity: (ws) => ({ projId: 'p-' + path.basename(ws), projName: path.basename(ws) }),
    });
    await idx.start();
    const trees = idx.getTrees();
    assert.equal(trees.find((t) => t.rootId === CONV_A).project.projName, 'proj-safe');
    assert.equal(trees.find((t) => t.rootId === CONV_B).project.projName, 'proj-safe');
    assert.equal(lstatPaths.some((p) => /evil-host|\\\\\?|\\\\\.|\x00/.test(p)), false, 'unsafe paths never reach lstatSync');
    const gitMarker = path.join(proj, '.git');
    const gitStatsBefore = lstatPaths.filter((p) => p === gitMarker).length;
    assert.equal(gitStatsBefore, 1, 'git root lstat happens once across both conversations in same dir');
    // Bump CONV_A version and re-analyze: cached dir prevents repeat .git lstat.
    fs.appendFileSync(fA, JSON.stringify(planner(2, 2, { calls: [readCall(path.join(proj, 'src', 'third.js'), 1, 5)] })) + '\n');
    idx.pollOnce();
    idx.getTrees();
    const gitStatsAfter = lstatPaths.filter((p) => p === gitMarker).length;
    assert.equal(gitStatsAfter, 1, 'per-directory workspace cache avoids repeated .git lstat on re-analysis');
  } finally {
    if (idx) idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('indexer: telemetry conversations drop out of activeConvSet after activeWindowMs', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-dash-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  let clock = TS0;
  let idx = null;
  try {
    const fA = writeTranscript(brain, CONV_A, [planner(1, 1)]);
    const oldTime = new Date(clock - ACTIVE_WINDOW_MS - 60000);
    fs.utimesSync(fA, oldTime, oldTime);
    // CONV_B has stale telemetry only -> should never enter activeConvSet.
    const fB = writeTranscript(brain, CONV_B, [planner(1, 1)]);
    fs.utimesSync(fB, oldTime, oldTime);
    fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'),
      JSON.stringify({ v: 1, ts: clock, ev: 'confirm_read', convId: CONV_A }) + '\n' +
      JSON.stringify({ v: 1, ts: clock - ACTIVE_WINDOW_MS - 60000, ev: 'confirm_read', convId: CONV_B }) + '\n');
    idx = createIndexer({ brainRoots: [brain], telemetryDir: tel, now: () => clock, watchTelemetry: false });
    await idx.start();
    assert.equal(idx.getActiveConvIds().includes(CONV_A), true, 'recent telemetry keeps CONV_A active');
    assert.equal(idx.getActiveConvIds().includes(CONV_B), false, 'stale telemetry does not activate CONV_B');
    // Advance past 2h cutoff: CONV_A must leave activeConvSet on sweep.
    clock += ACTIVE_WINDOW_MS + 1000;
    idx.sweepOnce();
    assert.equal(idx.getActiveConvIds().includes(CONV_A), false, 'expired telemetry drops CONV_A from activeConvSet');
  } finally {
    if (idx) idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('indexer: stop() clears in-memory maps, sets, and caches; restart re-indexes cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-dash-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  let idx = null;
  try {
    writeTranscript(brain, CONV_A, [planner(1, 1)]);
    fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'),
      JSON.stringify({ v: 1, ts: Date.now(), ev: 'confirm_read', convId: CONV_A, projId: 'p1', projName: 'demo' }) + '\n');
    idx = createIndexer({ brainRoots: [brain], telemetryDir: tel, watchTelemetry: false });
    await idx.start();
    assert.equal(idx.listConversations().length, 1);
    assert.equal(idx.getActiveConvIds().length, 1);
    assert.equal(idx.getTrees().length, 1);
    idx.stop();
    assert.deepEqual(idx.listConversations(), []);
    assert.deepEqual(idx.getActiveConvIds(), []);
    assert.deepEqual(idx.getTrees(), []);
    const snap = idx.snapshot();
    assert.deepEqual([snap.conversations, snap.active, snap.trees], [0, 0, 0]);
    // Restart re-reads both transcripts and telemetry cleanly.
    await idx.start();
    assert.equal(idx.listConversations().length, 1);
    assert.equal(idx.listConversations()[0].telemetryEvents, 1);
    assert.equal(idx.getTrees()[0].project.projName, 'demo');
  } finally {
    if (idx) idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('defaultTelemetryDir honors TOKEN_GOVERNOR_TELEMETRY_DIR regardless of TOKEN_GOVERNOR_TELEMETRY=0', () => {
  const fallback = path.join(os.homedir(), '.gemini', 'token-governor-telemetry');
  assert.equal(defaultTelemetryDir({ TOKEN_GOVERNOR_TELEMETRY: '0', TOKEN_GOVERNOR_TELEMETRY_DIR: '  /custom/tel  ' }), '/custom/tel');
  assert.equal(defaultTelemetryDir({ TOKEN_GOVERNOR_TELEMETRY: '0', TOKEN_GOVERNOR_TELEMETRY_DIR: '   ' }), fallback);
  assert.equal(defaultTelemetryDir({ TOKEN_GOVERNOR_TELEMETRY: '0' }), fallback);
  // Also verify live process.env path when TOKEN_GOVERNOR_TELEMETRY='0'.
  const prevDir = process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
  const prevFlag = process.env.TOKEN_GOVERNOR_TELEMETRY;
  try {
    process.env.TOKEN_GOVERNOR_TELEMETRY = '0';
    process.env.TOKEN_GOVERNOR_TELEMETRY_DIR = '/env/override/tel';
    assert.equal(defaultTelemetryDir(), '/env/override/tel');
    delete process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
    assert.equal(defaultTelemetryDir(), fallback);
  } finally {
    if (prevDir === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY_DIR; else process.env.TOKEN_GOVERNOR_TELEMETRY_DIR = prevDir;
    if (prevFlag === undefined) delete process.env.TOKEN_GOVERNOR_TELEMETRY; else process.env.TOKEN_GOVERNOR_TELEMETRY = prevFlag;
  }
});

test('indexer: analyzeAll caches analyzeConversation per (convId, entry.version, telVer, role, bytesPerToken)', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-dash-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  const calls = {};
  let idx = null;
  try {
    const fA = writeTranscript(brain, CONV_A, [planner(1, 1)]);
    writeTranscript(brain, CONV_B, [planner(1, 1)]);
    idx = createIndexer({
      brainRoots: [brain], telemetryDir: tel, watchTelemetry: false,
      analyzeConversation: (recs, opts) => {
        calls[opts.convId] = (calls[opts.convId] || 0) + 1;
        return E.analyzeConversation(recs, opts);
      },
    });
    await idx.start();
    idx.getTrees();
    assert.deepEqual(calls, { [CONV_A]: 1, [CONV_B]: 1 });
    // Repeated getTrees with no version bump hits top-level cache.
    idx.getTrees();
    assert.deepEqual(calls, { [CONV_A]: 1, [CONV_B]: 1 });
    // Updating only CONV_A re-analyzes ONLY CONV_A (CONV_B hits per-conv cache).
    fs.appendFileSync(fA, JSON.stringify(planner(2, 2)) + '\n');
    idx.pollOnce();
    idx.getTrees();
    assert.deepEqual(calls, { [CONV_A]: 2, [CONV_B]: 1 });
    // Telemetry for only CONV_B re-analyzes ONLY CONV_B (CONV_A hits per-conv cache).
    fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'),
      JSON.stringify({ v: 1, ts: Date.now(), ev: 'confirm_read', convId: CONV_B }) + '\n');
    idx.ingestTelemetryOnce();
    idx.getTrees();
    assert.deepEqual(calls, { [CONV_A]: 2, [CONV_B]: 2 });
  } finally {
    if (idx) idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Phase 3A: Hardened 127.0.0.1 HTTP + SSE server, security, buckets, CLI

function httpReq(port, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: '127.0.0.1:' + port, ...(opts.headers || {}) };
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: opts.method || 'GET',
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function assertSecurityHeaders(headers, label) {
  assert.equal(headers['content-security-policy'], S.CSP_HEADER, label + ': CSP');
  assert.equal(headers['x-content-type-options'], 'nosniff', label + ': nosniff');
  assert.equal(headers['x-frame-options'], 'DENY', label + ': X-Frame-Options');
  assert.equal(headers['referrer-policy'], 'no-referrer', label + ': Referrer-Policy');
  assert.equal(headers['cache-control'], 'no-store', label + ': Cache-Control');
}

function makeTempServerFixture(extraOpts = {}) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-srv-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const pub = path.join(tmp, 'public');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(path.join(pub, 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><h1>TG</h1><script src="/app.js"></script></body></html>\n');
  fs.writeFileSync(path.join(pub, 'styles.css'), 'body { color: #eee; }\n');
  fs.writeFileSync(path.join(pub, 'app.js'), 'if (location.search) history.replaceState(null, "", location.pathname);\n');
  fs.writeFileSync(path.join(pub, 'stage-webgl.js'), 'window.TGStage = { ok: true };\n');

  // Rich synthetic conversation dataset:
  // - CONV_A + CONV_B (project alpha): 1a dup block + 1b range slice + 1c retry tax + 1d lean-worker + FIREWALL ctx (>= 135K)
  // - CONV_C + CONV_D (project beta): 1e cold-coordinator over-delegation
  // - CONV_F (project gamma): zero reads / zero events (excluded by cohort=has_reads, included by cohort=all)
  const bigBody = listing(1, 50, 50, () => 'y'.repeat(40));
  const dup = dupMsg('a.md', '0123abcd', 2);
  const slice1 = listing(1, 300, 1000, () => 'x'.repeat(55));
  const rng = rangeMsg('big.md', 58000, 1000, 600);

  writeTranscript(brain, CONV_A, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'go' },
    planner(1, 10, { input: 50000, output: 100, calls: [readCall('/w/a.md', 1, 50)] }),
    generic(2, 12, bigBody),
    planner(3, 60, { input: 50000, cacheRead: 2000, output: 100, calls: [readCall('/w/a.md', 1, 50)] }),
    denied(4, 62, dup),
    planner(5, 120, { input: 1000, cacheRead: 55000, output: 100, calls: [readCall('/w/big.md')] }),
    denied(6, 122, rng),
    planner(7, 180, { input: 400, cacheRead: 56000, output: 50, calls: [readCall('/w/big.md', 1, 300)] }),
    generic(8, 182, slice1),
    planner(9, 240, { input: 2000, cacheRead: 88000, output: 100, calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'work', Role: 'worker', TypeName: 'lean-worker' } }] }),
    generic(10, 242, `Created the following subagent:\n{"conversationId": "${CONV_B}"}`),
    planner(11, 300, { input: 5000, cacheRead: 135000, output: 120 }),
  ]);
  writeTranscript(brain, CONV_B, [
    planner(1, 250, { input: 8000, output: 50 }),
    planner(2, 280, { input: 1000, cacheRead: 8000, output: 50 }),
  ]);

  writeTranscript(brain, CONV_C, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(400), content: 'quick' },
    planner(1, 410, { input: 20000, output: 50, calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'tiny', Role: 'worker', TypeName: 'lean-worker' } }] }),
    generic(2, 412, `Created the following subagent:\n{"conversationId": "${CONV_D}"}`),
    planner(3, 440, { input: 21000, output: 50 }),
  ]);
  writeTranscript(brain, CONV_D, [
    planner(1, 420, { input: 30000, output: 40 }),
    planner(2, 430, { input: 30000, output: 40 }),
    planner(3, 435, { input: 30000, output: 40 }),
  ]);

  writeTranscript(brain, CONV_F, [
    planner(1, 500, { input: 3000, output: 20 }),
  ]);

  fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'), [
    JSON.stringify({ v: 1, ts: TS0 + 15000, ev: 'confirm_read', convId: CONV_A, projId: 'alpha', projName: 'Project Alpha' }),
    JSON.stringify({ v: 1, ts: TS0 + 415000, ev: 'confirm_read', convId: CONV_C, projId: 'beta', projName: 'Project Beta' }),
    // Malicious path-like projName in telemetry must be sanitized before response.
    JSON.stringify({ v: 1, ts: TS0 + 505000, ev: 'noop', convId: CONV_F, projId: 'gamma', projName: '/secret/home/alice/repo' }),
  ].join('\n') + '\n');

  const nowFn = extraOpts.now || (() => TS0 + 600000);
  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    now: nowFn,
    baselines: { ide: { research: 40000, self: 40000 } },
    tier2Calibration: { savingsRate: 0.25 },
  });

  const srv = S.createDashboardServer({
    indexer: idx,
    port: 0,
    publicDir: pub,
    now: nowFn,
    pingMs: extraOpts.pingMs || 50,
    versionPollMs: extraOpts.versionPollMs || 25,
    maxSseClients: extraOpts.maxSseClients || 16,
  });

  return { tmp, brain, tel, pub, idx, srv };
}

test('server: IPv4 binding, Host/method/auth/cookie/Sec-Fetch-Site/traversal/CSP security', async () => {
  const fx = makeTempServerFixture();
  try {
    const info = await fx.srv.start();
    assert.equal(info.host, '127.0.0.1');
    assert.ok(Number.isInteger(info.port) && info.port > 0);
    assert.equal(info.cookieName, 'tg_session_' + info.port);
    assert.equal(info.url, `http://127.0.0.1:${info.port}/?token=${info.launchToken}`);

    // Host DNS-rebinding rejection (403).
    const badHost = await httpReq(info.port, '/', { headers: { Host: 'evil.example:' + info.port } });
    assert.equal(badHost.status, 403);
    assertSecurityHeaders(badHost.headers, 'badHost');
    const localhostHost = await httpReq(info.port, '/', { headers: { Host: 'localhost:' + info.port } });
    assert.equal(localhostHost.status, 403);

    // Method rejection (POST -> 405).
    const postRes = await httpReq(info.port, '/api/snapshot', { method: 'POST' });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.allow, 'GET, HEAD');
    assertSecurityHeaders(postRes.headers, 'post405');

    // Invalid ?token= returns 401 WITHOUT Set-Cookie.
    const badTok = await httpReq(info.port, '/?token=wrong-token');
    assert.equal(badTok.status, 401);
    assert.equal(badTok.headers['set-cookie'], undefined);
    assertSecurityHeaders(badTok.headers, 'badTok');

    // Valid ?token= with non-navigate Sec-Fetch-Mode rejected (403) without Set-Cookie.
    const badMode = await httpReq(info.port, '/?token=' + info.launchToken, {
      headers: { 'Sec-Fetch-Mode': 'cors' },
    });
    assert.equal(badMode.status, 403);
    assert.equal(badMode.headers['set-cookie'], undefined);

    // Valid ?token= bootstrap sets port-scoped HttpOnly SameSite=Strict cookie & serves index.html.
    const boot = await httpReq(info.port, '/?token=' + info.launchToken, {
      headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none' },
    });
    assert.equal(boot.status, 200);
    assert.match(boot.headers['content-type'], /^text\/html/);
    assertSecurityHeaders(boot.headers, 'bootHtml');
    assert.ok(boot.text.includes('<h1>TG</h1>'));
    const setCookies = boot.headers['set-cookie'] || [];
    assert.equal(setCookies.length, 1);
    assert.ok(setCookies[0].startsWith(info.cookieName + '='));
    assert.ok(setCookies[0].includes('HttpOnly'));
    assert.ok(setCookies[0].includes('SameSite=Strict'));
    assert.ok(setCookies[0].includes('Path=/'));
    const cookiePair = setCookies[0].split(';')[0];

    // Unauthenticated F5 reload or API request returns 401.
    assert.equal((await httpReq(info.port, '/')).status, 401);
    assert.equal((await httpReq(info.port, '/api/snapshot')).status, 401);
    assert.equal((await httpReq(info.port, '/styles.css')).status, 401);

    // F5 reload (GET / and HEAD / with valid cookie, no ?token=) returns 200.
    const reload = await httpReq(info.port, '/', {
      headers: { Cookie: cookiePair, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(reload.status, 200);
    assert.ok(reload.text.includes('<h1>TG</h1>'));
    const headRoot = await httpReq(info.port, '/', {
      method: 'HEAD',
      headers: { Cookie: cookiePair, 'Sec-Fetch-Site': 'none' },
    });
    assert.equal(headRoot.status, 200);
    assert.equal(headRoot.text, '');

    // Duplicate tg_session_<port> cookies accepted if ANY matches.
    const dupCookie = await httpReq(info.port, '/api/projects', {
      headers: { Cookie: `${info.cookieName}=stale-value; ${cookiePair}; other=1` },
    });
    assert.equal(dupCookie.status, 200);

    // Authorization: Bearer <launchToken> works on HTML, static, API.
    const bearerHeaders = { Authorization: 'Bearer ' + info.launchToken };
    assert.equal((await httpReq(info.port, '/', { headers: bearerHeaders })).status, 200);
    assert.equal((await httpReq(info.port, '/styles.css', { headers: bearerHeaders })).status, 200);
    assert.equal((await httpReq(info.port, '/app.js', { headers: bearerHeaders })).status, 200);
    assert.equal((await httpReq(info.port, '/stage-webgl.js', { headers: bearerHeaders })).status, 200);
    assert.equal((await httpReq(info.port, '/api/snapshot', { headers: bearerHeaders })).status, 200);

    // Sec-Fetch-Site: cross-site and same-site rejected 403 even with valid cookie/Bearer.
    for (const badSite of ['cross-site', 'same-site']) {
      for (const p of ['/', '/styles.css', '/api/snapshot', '/api/events']) {
        const r = await httpReq(info.port, p, {
          headers: { Cookie: cookiePair, 'Sec-Fetch-Site': badSite },
        });
        assert.equal(r.status, 403, `${badSite} on ${p}`);
        assertSecurityHeaders(r.headers, `${badSite}:${p}`);
      }
    }

    // GET /favicon.ico returns 204 with security headers.
    const fav = await httpReq(info.port, '/favicon.ico');
    assert.equal(fav.status, 204);
    assertSecurityHeaders(fav.headers, 'favicon');

    // Static allowlist blocks path traversal and unlisted files with 404 + CSP3.
    for (const p of ['/../server.js', '/%2e%2e/server.js', '/index.html', '/server.js', '/nope']) {
      const r = await httpReq(info.port, p, { headers: { Cookie: cookiePair } });
      assert.equal(r.status, 404, 'expected 404 for ' + p);
      assertSecurityHeaders(r.headers, '404:' + p);
    }

    // Scheme-relative URLs (//host/asset) are rejected and never serve assets.
    const schemeRel = await httpReq(info.port, '//evil.com/styles.css', { headers: { Cookie: cookiePair } });
    assert.ok([400, 403, 404].includes(schemeRel.status), 'expected 400/403/404 for //evil.com/styles.css, got ' + schemeRel.status);
    assert.equal(schemeRel.text.includes('color: #eee'), false, 'must not serve styles.css for scheme-relative URL');
    assertSecurityHeaders(schemeRel.headers, 'schemeRel');
  } finally {
    await fx.srv.stop();
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('server: /api/snapshot, /api/projects, /api/timeseries agreement and MAX_BUCKETS auto-coarsening', async () => {
  const fx = makeTempServerFixture();
  try {
    const info = await fx.srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    // /api/projects lists safe project names only (path-like projName sanitized).
    const projRes = await httpReq(info.port, '/api/projects', { headers: auth });
    assert.equal(projRes.status, 200);
    assertSecurityHeaders(projRes.headers, 'projects');
    const byId = new Map(projRes.json.projects.map((p) => [p.projId, p]));
    assert.equal(byId.get('alpha').projName, 'Project Alpha');
    assert.equal(byId.get('beta').projName, 'Project Beta');
    assert.equal(byId.get('gamma').projName, E.UNASSIGNED.projName, 'OS path projName sanitized');

    // /api/snapshot structure, mechanisms, gateHealth, firewallZone.
    const snapRes = await httpReq(info.port, '/api/snapshot?mode=1&tier=all&cohort=has_reads&window=all', { headers: auth });
    assert.equal(snapRes.status, 200);
    assertSecurityHeaders(snapRes.headers, 'snapshot');
    const snap = snapRes.json;
    assert.equal(typeof snap.generatedAt, 'string');
    assert.equal(snap.meta.mode, 1);
    assert.equal(snap.meta.tier, 'all');
    assert.equal(snap.meta.cachedWeight, 0.1);
    assert.equal(snap.meta.cohort, 'has_reads');
    assert.equal(snap.meta.firewallZone, 'COLD');
    assert.equal(snap.meta.liveContextTokens, 3000);
    assert.equal(snap.meta.maxActiveContextTokens, 140000);
    assert.equal(snap.meta.totalTrees, 3);
    assert.equal(snap.meta.totalConversations, 5);
    assert.ok(snap.overall.treeCount >= 2);
    assert.equal(snap.kpis.totalSavedTokens, snap.overall.netSavedTokens);
    assert.equal(snap.kpis.totalActualTokens, snap.overall.actualTokens);
    assert.equal(snap.kpis.p50Tokens, snap.overall.p50Tokens);
    assert.equal(snap.kpis.p90Tokens, snap.overall.p90Tokens);

    // Mechanisms include 1a, 1b, 1d, 2, 1c_1e and sum to totalSavedTokens.
    const mechMap = new Map(snap.mechanisms.map((m) => [m.key, m]));
    assert.ok(mechMap.get('1a').tokens > 0, '1a positive');
    assert.ok(mechMap.get('1b').tokens > 0, '1b positive');
    assert.ok(mechMap.get('1d').tokens > 0, '1d positive');
    assert.ok(mechMap.get('1c_1e').tokens < 0, '1c_1e negative');
    const mechSum = snap.mechanisms.reduce((s, m) => s + m.tokens, 0);
    assert.ok(Math.abs(mechSum - snap.kpis.totalSavedTokens) < 1e-6, 'mechanisms sum to totalSavedTokens');

    // Gate health contains FIREWALL, RETRY_TAX, DENY_DUP, OVER_DELEGATE with safe projNames.
    const tags = new Set(snap.gateHealth.map((g) => g.tag));
    assert.ok(tags.has('FIREWALL'), 'FIREWALL alert');
    assert.ok(tags.has('RETRY_TAX'), 'RETRY_TAX alert');
    assert.ok(tags.has('DENY_DUP'), 'DENY_DUP alert');
    assert.ok(tags.has('OVER_DELEGATE'), 'OVER_DELEGATE alert');
    for (const g of snap.gateHealth) {
      assert.equal(g.projName.includes('/secret/'), false, 'no raw OS path in gateHealth');
    }

    // Verified-only tier zeros calibratedTokens.
    const verSnap = (await httpReq(info.port, '/api/snapshot?mode=1&tier=verified&cohort=all', { headers: auth })).json;
    assert.equal(verSnap.overall.calibratedTokens, 0);
    assert.equal(verSnap.overall.treeCount, 3);

    // Chart 1 (/api/snapshot) and Chart 2 (/api/timeseries) agree identically across modes 1, 2, 3 and tiers.
    for (const mode of [1, 2, 3]) {
      for (const tier of ['verified', 'all']) {
        const q = `?mode=${mode}&tier=${tier}&cohort=all&projects=alpha,beta&startMs=${TS0}&endMs=${TS0 + 600000}&bucket=1m`;
        const s1 = (await httpReq(info.port, '/api/snapshot' + q, { headers: auth })).json;
        const s2 = (await httpReq(info.port, '/api/timeseries' + q, { headers: auth })).json;
        const bucketNet = s2.buckets.reduce((s, b) => s + b.netTokens, 0);
        const bucketCal = s2.buckets.reduce((s, b) => s + b.calibratedTokens, 0);
        assert.ok(Math.abs(bucketNet - s1.kpis.totalSavedTokens) < 1e-6,
          `mode=${mode} tier=${tier}: bucketNet=${bucketNet} vs snap=${s1.kpis.totalSavedTokens}`);
        assert.ok(Math.abs(s2.summary.netTokens - s1.kpis.totalSavedTokens) < 1e-6,
          `mode=${mode} tier=${tier}: summary.netTokens mismatch`);
        assert.ok(Math.abs(bucketCal - s1.overall.calibratedTokens) < 1e-6,
          `mode=${mode} tier=${tier}: calibrated mismatch`);
      }
    }

    // Mode 4 snapshot & timeseries.
    const m4Snap = (await httpReq(info.port, '/api/snapshot?mode=4&cohort=all', { headers: auth })).json;
    const m4Ts = (await httpReq(info.port, '/api/timeseries?mode=4&cohort=all&bucket=1m', { headers: auth })).json;
    assert.equal(m4Snap.meta.mode, 4);
    assert.equal(m4Ts.summary.deltaPeakTokens, m4Snap.kpis.peakSavedTokens);

    // MAX_BUCKETS = 1440 auto-coarsening on multi-year 1m request (snapped to 1m,5m,15m,1h,6h,1d,7d).
    const nowMs = TS0 + 600000;
    const threeYearsAgo = nowMs - 3 * 365 * 86400000;
    const coarseRes = await httpReq(info.port,
      `/api/timeseries?startMs=${threeYearsAgo}&endMs=${nowMs}&bucket=1m`,
      { headers: auth });
    assert.equal(coarseRes.status, 200);
    const coarse = coarseRes.json;
    assert.equal(coarse.requestedBucketMs, 60000);
    assert.equal(coarse.effectiveBucketMs, 86400000, '3y 1m snaps to 1d');
    assert.equal(coarse.autoCoarsened, true);
    assert.ok(coarse.buckets.length <= 1440 && coarse.buckets.length >= 1000);

    // Clamping out-of-range startMs / endMs.
    const clamped = (await httpReq(info.port,
      `/api/timeseries?startMs=-500&endMs=${nowMs + 99999999999}&bucket=1h`,
      { headers: auth })).json;
    assert.equal(clamped.startMs, 0);
    assert.equal(clamped.endMs, nowMs + 86400000);
    assert.ok(clamped.buckets.length <= 1440);
  } finally {
    await fx.srv.stop();
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('server: /api/events SSE receives update + ping, enforces 16-client cap (503), and stop() closes without hang', async () => {
  const fx = makeTempServerFixture({ pingMs: 40, versionPollMs: 20, maxSseClients: 16 });
  const openReqs = [];
  const openStreams = [];
  const openSse = (port, token) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/events',
      headers: { Host: '127.0.0.1:' + port, Authorization: 'Bearer ' + token },
    }, (res) => {
      openStreams.push(res);
      resolve({ req, res });
    });
    req.on('error', () => { /* expected on abrupt destroy/stop */ });
    openReqs.push(req);
    req.end();
  });

  try {
    const info = await fx.srv.start();
    const { res: firstRes } = await openSse(info.port, info.launchToken);
    assert.equal(firstRes.statusCode, 200);
    assertSecurityHeaders(firstRes.headers, 'sse200');
    assert.match(firstRes.headers['content-type'], /^text\/event-stream/);

    let buf = '';
    firstRes.on('data', (chunk) => { buf += chunk.toString('utf8'); });

    // Append a new transcript line & pollOnce -> indexer version bumps -> SSE emits event: update.
    fs.appendFileSync(transcriptPath(fx.brain, CONV_F), JSON.stringify(planner(2, 520, { input: 3500 })) + '\n');
    fx.idx.pollOnce();

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && (!buf.includes('event: update') || !buf.includes(': ping'))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(buf.includes(': connected'), 'SSE connected comment');
    assert.ok(buf.includes(': ping'), 'SSE heartbeat received');
    assert.ok(buf.includes('event: update\ndata: '), 'SSE update event received');
    const m = /event: update\ndata: (\{[^\n]+\})/.exec(buf);
    assert.ok(m, 'SSE update JSON payload present');
    const evData = JSON.parse(m[1]);
    assert.ok(Number.isInteger(evData.version) && evData.version > 0);
    assert.ok(Number.isFinite(evData.tsMs));

    // Fill remaining 15 slots -> total 16 active SSE clients.
    for (let i = 1; i < 16; i++) {
      const { res } = await openSse(info.port, info.launchToken);
      assert.equal(res.statusCode, 200, 'SSE slot ' + i);
      res.resume();
    }
    assert.equal(fx.srv.getSseCount(), 16);

    // 17th SSE client gets 503 with security headers.
    const capRes = await httpReq(info.port, '/api/events', {
      headers: { Authorization: 'Bearer ' + info.launchToken },
    });
    assert.equal(capRes.status, 503);
    assertSecurityHeaders(capRes.headers, 'sse503');

    // Clean stop() completes promptly (< 1500ms) while all 16 SSE clients are open.
    const t0 = Date.now();
    await fx.srv.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `stop() took ${elapsed}ms with 16 open SSE clients`);
    assert.equal(fx.srv.isRunning(), false);
    assert.equal(fx.srv.getSseCount(), 0);
    assert.equal(fx.idx.isRunning(), false);
  } finally {
    for (const r of openReqs) { try { r.destroy(); } catch { /* ignore */ } }
    for (const s of openStreams) { try { s.destroy(); } catch { /* ignore */ } }
    await fx.srv.stop();
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('server CLI: --once outputs clean JSON and --port 0 emits listening readiness payload', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-cli-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  writeTranscript(brain, CONV_A, [planner(1, 10, { input: 5000 })]);
  const serverJs = path.join(__dirname, '..', 'dashboard', 'server.js');
  try {
    // --once exits 0 with valid JSON snapshot.
    const onceOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [serverJs, '--once', '--brain-root', brain, '--telemetry-dir', tel], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(onceOut.code, 0, onceOut.stderr);
    const snap = JSON.parse(onceOut.stdout.trim());
    assert.equal(snap.meta.totalTrees, 1);

    // --port 0 --no-watch emits {"status":"listening","port":...,"url":"http://127.0.0.1:.../?token=..."}.
    const ready = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [serverJs, '--port', '0', '--no-watch', '--brain-root', brain, '--telemetry-dir', tel], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let buf = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill(); } catch { /* ignore */ }
          reject(new Error('CLI readiness timeout'));
        }
      }, 5000);
      child.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0 && !settled) {
          settled = true;
          clearTimeout(timer);
          const line = buf.slice(0, nl).trim();
          try { child.kill(); } catch { /* ignore */ }
          resolve(JSON.parse(line));
        }
      });
      child.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      });
      child.on('close', (code) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error('CLI exited early: ' + code)); }
      });
    });
    assert.equal(ready.status, 'listening');
    assert.ok(Number.isInteger(ready.port) && ready.port > 0);
    assert.match(ready.url, new RegExp(`^http://127\\.0\\.0\\.1:${ready.port}/\\?token=[0-9a-f]{48}$`));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Source hygiene

test('dashboard sources are pure ASCII with no literal user/workspace paths and strict CRLF on dashboard.ps1', () => {
  const files = [
    'dashboard/indexer.js',
    'dashboard/savings-engine.js',
    'dashboard/server.js',
    'dashboard.ps1',
    'tests/dashboard.test.js',
  ].map((f) => path.join(__dirname, '..', f));
  const banned = ['C:' + '\\' + 'Users' + '\\', 'E:' + '\\' + 'Code', 'C:' + '/' + 'Users' + '/', 'E:' + '/' + 'Code'];
  for (const f of files) {
    const buf = fs.readFileSync(f);
    for (let i = 0; i < buf.length; i++) assert.ok(buf[i] <= 0x7f, `${path.basename(f)} byte ${i} is non-ASCII`);
    const s = buf.toString('utf8');
    for (const b of banned) assert.equal(s.toLowerCase().includes(b.toLowerCase()), false, `${path.basename(f)} contains ${b}`);
  }
  const ps1 = fs.readFileSync(path.join(__dirname, '..', 'dashboard.ps1'));
  let crlfCount = 0;
  for (let i = 0; i < ps1.length; i++) {
    if (ps1[i] === 0x0a) {
      assert.ok(i > 0 && ps1[i - 1] === 0x0d, `dashboard.ps1 bare LF at byte ${i}`);
      crlfCount++;
    } else if (ps1[i] === 0x0d) {
      assert.ok(i + 1 < ps1.length && ps1[i + 1] === 0x0a, `dashboard.ps1 bare CR at byte ${i}`);
    }
  }
  assert.ok(crlfCount > 0, 'dashboard.ps1 must contain CRLF endings');
});

test('real dashboard/public/* assets pass ASCII/CSP hygiene and serve end-to-end through createDashboardServer', async () => {
  const realPub = path.join(__dirname, '..', 'dashboard', 'public');
  const expectedAssets = [
    { file: 'index.html', route: '/', typePrefix: 'text/html' },
    { file: 'styles.css', route: '/styles.css', typePrefix: 'text/css' },
    { file: 'stage-webgl.js', route: '/stage-webgl.js', typePrefix: 'application/javascript' },
    { file: 'app.js', route: '/app.js', typePrefix: 'application/javascript' },
  ];
  const bannedPaths = ['C:' + '\\' + 'Users' + '\\', 'E:' + '\\' + 'Code', 'C:' + '/' + 'Users' + '/', 'E:' + '/' + 'Code'];
  const assetTexts = new Map();

  for (const a of expectedAssets) {
    const full = path.join(realPub, a.file);
    const buf = fs.readFileSync(full);
    assert.ok(buf.length > 0, `${a.file} must be non-empty`);
    for (let i = 0; i < buf.length; i++) {
      assert.ok(buf[i] > 0 && buf[i] <= 0x7f, `${a.file} byte ${i} must be pure ASCII`);
    }
    const text = buf.toString('utf8');
    assetTexts.set(a.file, text);
    assert.equal(/https?:\/\//i.test(text), false, `${a.file} must contain zero external URLs`);
    for (const bp of bannedPaths) {
      assert.equal(text.toLowerCase().includes(bp.toLowerCase()), false, `${a.file} must not contain banned path`);
    }
    if (a.file.endsWith('.js') || a.file.endsWith('.html')) {
      assert.equal(/\beval\s*\(/i.test(text), false, `${a.file} must not call eval`);
      assert.equal(/\bnew\s+Function\s*\(/i.test(text), false, `${a.file} must not call new Function`);
    }
  }

  const html = assetTexts.get('index.html');
  assert.equal(/<style\b/i.test(html), false, 'index.html must contain zero <style> tags');
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(html), false, 'index.html must contain zero on*= handlers');
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 2, 'index.html must load exactly 2 external scripts');
  for (const m of scriptTags) {
    assert.match(m[1], /\bsrc\s*=/i, 'script tag must use src=');
    assert.equal(m[2].trim(), '', 'script tag must have empty inline body');
  }
  assert.ok(html.includes('href="/styles.css"'), 'index.html links /styles.css');
  assert.ok(html.includes('src="/stage-webgl.js"'), 'index.html loads /stage-webgl.js');
  assert.ok(html.includes('src="/app.js"'), 'index.html loads /app.js');

  const appFirstLine = assetTexts.get('app.js').split(/\r?\n/)[0];
  assert.equal(appFirstLine, "if (location.search) history.replaceState(null, '', location.pathname);");

  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-pub-e2e-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  writeTranscript(brain, CONV_A, [planner(1, 10, { input: 5000 })]);

  const srv = S.createDashboardServer({
    port: 0,
    publicDir: realPub,
    indexerOptions: { brainRoots: [brain], telemetryDir: tel, watchTelemetry: false },
  });
  try {
    const info = await srv.start();
    const boot = await httpReq(info.port, '/?token=' + info.launchToken, {
      headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none' },
    });
    assert.equal(boot.status, 200);
    assert.ok(boot.headers['content-type'].startsWith('text/html'));
    assertSecurityHeaders(boot.headers, 'real:index.html');
    assert.equal(boot.text, html);
    const cookiePair = (boot.headers['set-cookie'] || [''])[0].split(';')[0];
    assert.ok(cookiePair.startsWith(info.cookieName + '='));

    for (const a of expectedAssets.slice(1)) {
      const res = await httpReq(info.port, a.route, {
        headers: { Cookie: cookiePair, 'Sec-Fetch-Site': 'same-origin' },
      });
      assert.equal(res.status, 200, 'serve ' + a.route);
      assert.ok(res.headers['content-type'].startsWith(a.typePrefix), 'content-type ' + a.route);
      assertSecurityHeaders(res.headers, 'real:' + a.file);
      assert.equal(res.text, assetTexts.get(a.file), 'exact bytes for ' + a.file);
    }
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Four live-dashboard upgrades: 1d auto-calibration, Tier-2 mode honesty,
// Governed cohort filter, and EADDRINUSE automatic port fallback.

test('upgrade 1: brain/ auto-calibrates 1d research & self medians per env and returns 0 when env lacks baselines', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-u1-'));
  const ideBrain = path.join(tmp, 'ide-brain');
  const cliBrain = path.join(tmp, 'cli-brain');
  fs.mkdirSync(ideBrain, { recursive: true });
  fs.mkdirSync(cliBrain, { recursive: true });

  const ID_HIST = '11111111-0000-4000-8000-000000000001';
  const ID_RES1 = '11111111-0000-4000-8000-000000000002';
  const ID_RES2 = '11111111-0000-4000-8000-000000000003';
  const ID_RES3 = '11111111-0000-4000-8000-000000000004';
  const ID_SELF1 = '11111111-0000-4000-8000-000000000005';
  const ID_SELF2 = '11111111-0000-4000-8000-000000000006';
  const ID_GOV = '11111111-0000-4000-8000-000000000010';
  const ID_WRK = '11111111-0000-4000-8000-000000000011';
  const ID_AUD = '11111111-0000-4000-8000-000000000012';
  const ID_CLI_ROOT = '11111111-0000-4000-8000-000000000020';
  const ID_CLI_WRK = '11111111-0000-4000-8000-000000000021';

  let idxAuto = null;
  let idxNull = null;
  try {
    // Historical IDE coordinator spawning 3 research (24K, 26K, 40K -> median 26K)
    // and 2 self (30K, 34K -> median 32K) subagents.
    writeTranscript(ideBrain, ID_HIST, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'hist' },
      planner(1, 10, {
        input: 70000,
        calls: [
          { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'r1' } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'r2' } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'r3' } },
          { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 's1' } },
          { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 's2' } },
        ],
      }),
      generic(2, 11, `{"conversationId": "${ID_RES1}"}`),
      generic(3, 12, `{"conversationId": "${ID_RES2}"}`),
      generic(4, 13, `{"conversationId": "${ID_RES3}"}`),
      generic(5, 14, `{"conversationId": "${ID_SELF1}"}`),
      generic(6, 15, `{"conversationId": "${ID_SELF2}"}`),
    ]);
    writeTranscript(ideBrain, ID_RES1, [planner(1, 20, { input: 24000 })]);
    writeTranscript(ideBrain, ID_RES2, [planner(1, 21, { input: 26000 })]);
    writeTranscript(ideBrain, ID_RES3, [planner(1, 22, { input: 40000 })]);
    writeTranscript(ideBrain, ID_SELF1, [planner(1, 23, { input: 30000 })]);
    writeTranscript(ideBrain, ID_SELF2, [planner(1, 24, { input: 34000 })]);

    // Governed IDE tree: root (65K) -> lean-worker (15K, 2 turns) -> grandchild lean-auditor (14K, 2 turns).
    // Note: lean-auditor is spawned by lean-worker (non-root member), exercising multi-level childTypes propagation!
    writeTranscript(ideBrain, ID_GOV, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(100), content: 'gov' },
      planner(1, 110, {
        input: 65000,
        calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-worker', Prompt: 'w' } }],
      }),
      generic(2, 111, `{"conversationId": "${ID_WRK}"}`),
    ]);
    writeTranscript(ideBrain, ID_WRK, [
      planner(1, 120, {
        input: 15000,
        calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-auditor', Prompt: 'a' } }],
      }),
      generic(2, 121, `{"conversationId": "${ID_AUD}"}`),
      planner(3, 130, { input: 1000, cacheRead: 15000 }),
    ]);
    writeTranscript(ideBrain, ID_AUD, [
      planner(1, 125, { input: 14000 }),
      planner(2, 128, { input: 500, cacheRead: 14000 }),
    ]);

    // CLI root has NO research/self runs -> CLI lean-worker must earn 0 phantom 1d savings.
    writeTranscript(cliBrain, ID_CLI_ROOT, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(200), content: 'cli' },
      planner(1, 210, {
        input: 65000,
        calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-worker', Prompt: 'cw' } }],
      }),
      generic(2, 211, `{"conversationId": "${ID_CLI_WRK}"}`),
    ]);
    writeTranscript(cliBrain, ID_CLI_WRK, [
      planner(1, 220, { input: 14000 }),
      planner(2, 225, { input: 1000, cacheRead: 14000 }),
    ]);

    idxAuto = createIndexer({
      brainRoots: [{ path: ideBrain, env: 'ide' }, { path: cliBrain, env: 'cli' }],
      telemetryDir: '',
      abResultsDir: '',
      watchTelemetry: false,
    });
    await idxAuto.start();
    const trees = idxAuto.getTrees();
    const govTree = trees.find((t) => t.rootId === ID_GOV);
    const ev1d = govTree.events.filter((e) => e.tier === '1d');
    // lean-worker: parent 65K, self median 32K, turn1 15K -> save 17K across 2 turns.
    // lean-auditor: parent (ID_WRK) turn1 15K caps research median 26K -> bench 15K, turn1 14K -> save 1K across 2 turns.
    const wrk1d = ev1d.filter((e) => e.convId === ID_WRK);
    const aud1d = ev1d.filter((e) => e.convId === ID_AUD);
    assert.deepEqual(wrk1d.map((e) => [e.uncached, e.cached]), [[17000, 0], [0, 17000]]);
    assert.deepEqual(aud1d.map((e) => [e.uncached, e.cached]), [[1000, 0], [0, 1000]]);

    const cliTree = trees.find((t) => t.rootId === ID_CLI_ROOT);
    assert.equal(cliTree.events.filter((e) => e.tier === '1d').length, 0, 'CLI without research/self baselines claims 0 1d');

    // Explicit baselines: null disables 1d auto-calibration.
    idxNull = createIndexer({
      brainRoots: [{ path: ideBrain, env: 'ide' }],
      telemetryDir: '',
      abResultsDir: '',
      baselines: null,
      watchTelemetry: false,
    });
    await idxNull.start();
    const govNull = idxNull.getTrees().find((t) => t.rootId === ID_GOV);
    assert.equal(govNull.events.filter((e) => e.tier === '1d').length, 0);
  } finally {
    if (idxAuto) idxAuto.stop();
    if (idxNull) idxNull.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upgrade 2: strict empirical Tier 2 (0 without ab-summary.json, calibrated from local A/B files, Mode 1-3 consistency)', async () => {
  assert.equal(E.DEFAULT_TIER2_CALIBRATION, undefined, 'published 33% fallback constant removed');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-u2-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const abDir = path.join(tmp, 'ab-results');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const ID_LEAN_ROOT = '22222222-0000-4000-8000-000000000001';
  const ID_LEAN_SUB = '22222222-0000-4000-8000-000000000002';
  const ID_HIST_ROOT = '22222222-0000-4000-8000-000000000003';

  // 1. Qualifying governed lean-worker tree (>= 6 turns, peakCtx >= 60K) with 1a duplicate read savings.
  const body = listing(1, 50, 50, () => 'm'.repeat(40));
  const dup = dupMsg('mod.js', '1234abcd', 2);
  writeTranscript(brain, ID_LEAN_ROOT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'build' },
    planner(1, 10, { input: 20000, cacheRead: 45000, output: 200, calls: [readCall('/w/mod.js', 1, 50)] }),
    generic(2, 11, body),
    planner(3, 30, { input: 5000, cacheRead: 65000, output: 150, calls: [readCall('/w/mod.js', 1, 50)] }),
    denied(4, 31, dup),
    planner(5, 60, {
      input: 4000, cacheRead: 72000, output: 150,
      calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-worker', Prompt: 'edit' } }],
    }),
    generic(6, 61, `{"conversationId": "${ID_LEAN_SUB}"}`),
    planner(7, 120, { input: 3000, cacheRead: 76000, output: 180 }),
  ]);
  writeTranscript(brain, ID_LEAN_SUB, [
    planner(1, 70, { input: 15000, cacheRead: 0, output: 120 }),
    planner(2, 85, { input: 3000, cacheRead: 15000, output: 120 }),
    planner(3, 100, { input: 2000, cacheRead: 18000, output: 120 }),
  ]);

  // 2. Non-lean historical deep tree (7 turns, peakCtx 90K, zero lean subagents) -> MUST get 0 Tier-2 tokens!
  writeTranscript(brain, ID_HIST_ROOT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(200), content: 'old' },
    planner(1, 210, { input: 30000, cacheRead: 30000, output: 100 }),
    planner(2, 220, { input: 5000, cacheRead: 60000, output: 100 }),
    planner(3, 230, { input: 5000, cacheRead: 65000, output: 100 }),
    planner(4, 240, { input: 5000, cacheRead: 70000, output: 100 }),
    planner(5, 250, { input: 5000, cacheRead: 75000, output: 100 }),
    planner(6, 260, { input: 5000, cacheRead: 80000, output: 100 }),
    planner(7, 270, { input: 5000, cacheRead: 85000, output: 100 }),
  ]);

  let idxNoAb = null;
  let srv = null;
  let idxDisabled = null;
  try {
    // Without physical ab-summary.json on disk, tier2Calibration resolves to null -> 0 Tier-2 tokens.
    idxNoAb = createIndexer({
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      abResultsDir: path.join(tmp, 'no-ab-dir'),
      watchTelemetry: false,
    });
    await idxNoAb.start();
    const noAbLean = idxNoAb.getTrees().find((t) => t.rootId === ID_LEAN_ROOT);
    assert.equal(noAbLean.hasLeanSubagent, true);
    assert.equal(noAbLean.tier2Rate, 0, 'missing ab-summary.json resolves tier2Rate to 0');
    assert.equal(noAbLean.tier2, 0, 'missing ab-summary.json reports 0 Tier-2 tokens');

    // When physical */ab-summary.json exists on disk, calibrateTier2 loads empirical savingsRate (20.0%).
    fs.mkdirSync(path.join(abDir, 'run-01'), { recursive: true });
    fs.writeFileSync(path.join(abDir, 'run-01', 'ab-summary.json'),
      JSON.stringify({ baselineTokens: 200000, governedTokens: 160000 }));
    srv = S.createDashboardServer({
      port: 0,
      now: () => TS0 + 400000,
      indexerOptions: {
        brainRoots: [{ path: brain, env: 'ide' }],
        telemetryDir: tel,
        abResultsDir: abDir,
        watchTelemetry: false,
      },
    });
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const trees = srv.indexer.getTrees();
    const leanTree = trees.find((t) => t.rootId === ID_LEAN_ROOT);
    const histTree = trees.find((t) => t.rootId === ID_HIST_ROOT);
    assert.equal(leanTree.hasLeanSubagent, true);
    assert.ok(Math.abs(leanTree.tier2Rate - 0.2) < 1e-9, 'ab-summary.json auto-calibrates savingsRate=0.20');
    assert.ok(leanTree.tier2 > 0, 'qualifying lean-worker tree earns positive Tier-2 tokens when ab-summary.json exists');
    assert.equal(histTree.hasLeanSubagent, false);
    assert.equal(histTree.tier2, 0, 'non-lean historical tree gets strictly 0 Tier-2 tokens');

    // Across Modes 1 (0.1x and 0.25x), 2, and 3 on cohort=governed & tier=all:
    // - Tier 1 + Tier 2 never double-counts (netSaved == modeled ~20.0% of input),
    // - /api/snapshot and /api/timeseries agree to floating-point precision.
    for (const mode of [1, 2, 3]) {
      for (const cw of ['0.1', '0.25']) {
        const q = `?mode=${mode}&cachedWeight=${cw}&tier=all&cohort=governed&startMs=${TS0}&endMs=${TS0 + 400000}&bucket=1m`;
        const snap = (await httpReq(info.port, '/api/snapshot' + q, { headers: auth })).json;
        const ts = (await httpReq(info.port, '/api/timeseries' + q, { headers: auth })).json;
        assert.equal(snap.overall.treeCount, 1);
        assert.ok(snap.overall.verifiedTokens > 0, `mode ${mode} has Tier-1 verified tokens`);
        assert.ok(snap.overall.calibratedTokens > 0, `mode ${mode} has Tier-2 calibrated tokens`);
        assert.ok(snap.kpis.savingsPct > 19.0 && snap.kpis.savingsPct < 20.5,
          `mode ${mode} cw=${cw} savingsPct=${snap.kpis.savingsPct} stays consistent near 20.0%`);
        const sumNet = ts.buckets.reduce((s, b) => s + b.netTokens, 0);
        const sumCal = ts.buckets.reduce((s, b) => s + b.calibratedTokens, 0);
        assert.ok(Math.abs(sumNet - snap.kpis.totalSavedTokens) < 1e-6);
        assert.ok(Math.abs(ts.summary.netTokens - snap.kpis.totalSavedTokens) < 1e-6);
        assert.ok(Math.abs(sumCal - snap.overall.calibratedTokens) < 1e-6);
      }
    }

    idxDisabled = createIndexer({
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      abResultsDir: abDir,
      tier2Calibration: null,
      watchTelemetry: false,
    });
    await idxDisabled.start();
    assert.equal(idxDisabled.getTrees().find((t) => t.rootId === ID_LEAN_ROOT).tier2, 0);
  } finally {
    if (idxNoAb) idxNoAb.stop();
    if (srv) await srv.stop();
    if (idxDisabled) idxDisabled.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upgrade 3: cohort=governed excludes pre-plugin 1b-only trees while retaining all 4 governed signals', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-u3-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const ID_PRE_1B = '33333333-0000-4000-8000-000000000001';
  const ID_LEAN_P = '33333333-0000-4000-8000-000000000002';
  const ID_LEAN_C = '33333333-0000-4000-8000-000000000003';
  const ID_TEL = '33333333-0000-4000-8000-000000000004';
  const ID_NOTICE = '33333333-0000-4000-8000-000000000005';
  const ID_DENY = '33333333-0000-4000-8000-000000000006';

  // Pre-plugin historical tree: bounded read on 1,200-line file (earns 1b), zero governed signals.
  writeTranscript(brain, ID_PRE_1B, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'pre' },
    planner(1, 10, { input: 10000, calls: [readCall('/w/legacy.js', 1, 100)] }),
    generic(2, 11, listing(1, 100, 1200, () => 'a'.repeat(55))),
    planner(3, 20, { input: 2000, cacheRead: 12000 }),
  ]);

  // Signal 1: lean-auditor child.
  writeTranscript(brain, ID_LEAN_P, [
    planner(1, 30, { input: 20000, calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-auditor', Prompt: 'audit' } }] }),
    generic(2, 31, `{"conversationId": "${ID_LEAN_C}"}`),
  ]);
  writeTranscript(brain, ID_LEAN_C, [planner(1, 35, { input: 13500 })]);

  // Signal 2: hook telemetry event.
  writeTranscript(brain, ID_TEL, [planner(1, 40, { input: 15000 })]);
  fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'),
    JSON.stringify({ v: 1, ts: TS0 + 40000, ev: 'confirm_read', convId: ID_TEL, projId: 'p-tel', projName: 'TelProj' }) + '\n');

  // Signal 3: [token-governor] SYSTEM_MESSAGE notice.
  writeTranscript(brain, ID_NOTICE, [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(50),
      content: '[token-governor] Coordinator context is at ~82K tokens.' },
    planner(1, 51, { input: 82000 }),
  ]);

  // Signal 4: deny_dup hook denial without telemetry file.
  const b50 = listing(1, 50, 50, () => 'd'.repeat(40));
  writeTranscript(brain, ID_DENY, [
    planner(1, 60, { input: 12000, calls: [readCall('/w/d.js', 1, 50)] }),
    generic(2, 61, b50),
    planner(3, 62, { input: 1000, cacheRead: 12000, calls: [readCall('/w/d.js', 1, 50)] }),
    denied(4, 63, dupMsg('d.js', 'deadbeef', 2)),
    planner(5, 64, { input: 1000, cacheRead: 12500 }),
  ]);

  let srv = null;
  try {
    srv = S.createDashboardServer({
      port: 0,
      now: () => TS0 + 200000,
      indexerOptions: { brainRoots: [{ path: brain, env: 'ide' }], telemetryDir: tel, watchTelemetry: false },
    });
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const byRoot = new Map(srv.indexer.getTrees().map((t) => [t.rootId, t]));
    assert.equal(byRoot.get(ID_PRE_1B).isGoverned, false, '1b-only pre-plugin tree is NOT governed');
    assert.equal(byRoot.get(ID_PRE_1B).events.filter((e) => e.tier === '1b').length, 0,
      'ungoverned pre-plugin tree strips 1b events so 0 phantom savings are credited');
    assert.equal(byRoot.get(ID_PRE_1B).transcriptReadCount, 1, 'ungoverned read tree retains read count for has_reads denominator');
    assert.equal(byRoot.get(ID_LEAN_P).isGoverned, true);
    assert.equal(byRoot.get(ID_TEL).isGoverned, true);
    assert.equal(byRoot.get(ID_NOTICE).isGoverned, true);
    assert.equal(byRoot.get(ID_DENY).isGoverned, true);

    assert.equal(E.filterTrees([...byRoot.values()], { cohort: 'governed' }).length, 4);

    // Default omitted ?cohort= and ?tier= resolve to 'has_reads' and 'verified'.
    const defSnap = (await httpReq(info.port, '/api/snapshot', { headers: auth })).json;
    assert.equal(defSnap.meta.cohort, 'has_reads');
    assert.equal(defSnap.meta.tier, 'verified');
    assert.equal(defSnap.meta.totalTrees, 5);
    assert.equal(defSnap.meta.governedTrees, 4);
    assert.equal(defSnap.overall.treeCount, 3, 'ungoverned ID_PRE_1B stays in has_reads denominator');

    const govSnap = (await httpReq(info.port, '/api/snapshot?cohort=governed', { headers: auth })).json;
    assert.equal(govSnap.meta.cohort, 'governed');
    assert.equal(govSnap.overall.treeCount, 4);

    // Verify 1b_enforced vs 1b_guided split in analyzeConversation and mechanismsDetailed.
    const enforcedConv = E.analyzeConversation([
      planner(1, 10, { calls: [readCall('/w/enf.js')] }),
      denied(2, 11, rangeMsg('enf.js', 58000, 1000, 600)),
      planner(3, 12, { calls: [readCall('/w/enf.js', 1, 200)] }),
      generic(4, 13, listing(1, 200, 1000, () => 'e'.repeat(55))),
      planner(5, 14),
    ], { convId: 'enf' });
    const guidedConv = E.analyzeConversation([
      planner(1, 10, { calls: [readCall('/w/gui.js', 1, 200)] }),
      generic(2, 11, listing(1, 200, 1000, () => 'g'.repeat(55))),
      planner(3, 12),
    ], { convId: 'gui' });
    assert.equal(enforcedConv.events.find((e) => e.tier === '1b').enforced, true);
    assert.equal(guidedConv.events.find((e) => e.tier === '1b').enforced, false);
    const detKeys = defSnap.mechanismsDetailed.map((m) => m.key);
    assert.deepEqual(detKeys, ['1a', '1b_enforced', '1b_guided', '1d', '2', '1c_1e']);

    // Verify UI assets wire >= 1 read (has_reads) & Verified Direct Only (verified) as strict defaults.
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'index.html'), 'utf8');
    const cohortOrder = [...indexHtml.matchAll(/data-cohort="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(cohortOrder, ['has_reads', 'governed', 'all', 'cold', 'deep']);
    assert.match(indexHtml, /data-tier="verified"\s+aria-pressed="true"/);
    assert.match(indexHtml, /data-cohort="has_reads"\s+aria-pressed="true"/);
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'app.js'), 'utf8');
    assert.ok(appJs.includes("tier: 'verified'"), 'app.js defaults state.tier to verified');
    assert.ok(appJs.includes("cohort: 'has_reads'"), 'app.js defaults state.cohort to has_reads');
    assert.equal(appJs.includes('initialCohortChecked'), false, 'no startup governed auto-switch');
    assert.ok(appJs.includes("governedTrees + ' governed)'"), 'hero subtitle shows governed coverage');
  } finally {
    if (srv) await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upgrade 4: --port <busyPort> --port-fallback binds ephemeral port while explicit --port without fallback exits 1', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-u4-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  writeTranscript(brain, CONV_A, [planner(1, 10, { input: 5000 })]);

  // Verify parseCliArgs flag combinations.
  assert.equal(S.parseCliArgs([]).portFallback, true, 'omitted --port enables automatic fallback');
  assert.equal(S.parseCliArgs(['--port', '47821']).portFallback, false, 'explicit --port disables fallback by default');
  assert.equal(S.parseCliArgs(['--port', '47821', '--port-fallback']).portFallback, true, '--port-fallback enables fallback');

  // Hold a local loopback TCP port with a dummy server.
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  const busyPort = blocker.address().port;
  const serverJs = path.join(__dirname, '..', 'dashboard', 'server.js');

  try {
    // 1. Explicit --port <busyPort> WITHOUT --port-fallback fails with exit code 1.
    const failRun = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        serverJs, '--port', String(busyPort), '--no-watch', '--brain-root', brain, '--telemetry-dir', tel,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.equal(failRun.code, 1, 'explicit busy --port without --port-fallback must exit 1');
    assert.match(failRun.stderr, /EADDRINUSE/);

    // 2. --port <busyPort> --port-fallback logs [INFO] on stderr and binds an ephemeral port > 0 != busyPort.
    const okRun = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        serverJs, '--port', String(busyPort), '--port-fallback', '--no-watch', '--brain-root', brain, '--telemetry-dir', tel,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill(); } catch { /* ignore */ }
          reject(new Error('port-fallback readiness timeout; stderr=' + stderr));
        }
      }, 5000);
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
        const nl = stdout.indexOf('\n');
        if (nl >= 0 && !settled) {
          settled = true;
          clearTimeout(timer);
          const payload = JSON.parse(stdout.slice(0, nl).trim());
          try { child.kill(); } catch { /* ignore */ }
          resolve({ payload, stderr });
        }
      });
      child.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      });
      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`CLI exited early (${code}): ${stderr}`));
        }
      });
    });
    assert.equal(okRun.payload.status, 'listening');
    assert.ok(Number.isInteger(okRun.payload.port) && okRun.payload.port > 0 && okRun.payload.port !== busyPort);
    assert.ok(okRun.stderr.includes(`[INFO] Port ${busyPort} unavailable (`), 'stderr reports port fallback');
  } finally {
    await new Promise((resolve) => blocker.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('codex P2 regressions: sweepOnce inactive reactivation, ungoverned 1e exclusion, epoch-scoped fullBytes, and SSE onopen refresh', async () => {
  // (a) sweepOnce() reactivates and ingests new turns appended to an inactive (> 2h old) conversation without telemetry.
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-p2-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  const CONV_OLD = '99999999-0000-4000-8000-000000000001';
  const oldFile = writeTranscript(brain, CONV_OLD, [planner(1, 10, { input: 5000 })]);
  const oldTime = new Date(Date.now() - (ACTIVE_WINDOW_MS + 3600 * 1000));
  fs.utimesSync(oldFile, oldTime, oldTime);

  const changeBatches = [];
  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    onChange: (ids) => changeBatches.push(ids),
  });
  try {
    idx.sweepOnce();
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_OLD).records, 1);
    assert.equal(idx.getActiveConvIds().includes(CONV_OLD), false, 'older than 2h conversation starts inactive');

    // Append a new turn without any hook telemetry.
    fs.appendFileSync(oldFile, JSON.stringify(planner(2, 20, { input: 9000 })) + '\n');
    assert.deepEqual(idx.pollOnce(), [], 'pollOnce only checks activeConvSet before sweepOnce reactivation');
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_OLD).records, 1);

    changeBatches.length = 0;
    const swept = idx.sweepOnce();
    assert.deepEqual(swept, [CONV_OLD], 'sweepOnce detects transcript growth on inactive conversation');
    assert.deepEqual(changeBatches, [[CONV_OLD]], 'sweepOnce fires onChange for reactivated conversation');
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_OLD).records, 2);
    assert.equal(idx.getTrees().find((t) => t.rootId === CONV_OLD).turnCount, 2);
    assert.equal(idx.getActiveConvIds().includes(CONV_OLD), true, 'sweepOnce reactivates conversation into activeConvSet');

    // Once reactivated, pollOnce immediately picks up subsequent turns.
    fs.appendFileSync(oldFile, JSON.stringify(planner(3, 30, { input: 11000 })) + '\n');
    assert.deepEqual(idx.pollOnce(), [CONV_OLD]);
    assert.equal(idx.listConversations().find((c) => c.convId === CONV_OLD).records, 3);
  } finally {
    idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // (b) analyzeTree() produces 0 events (0 1b and 0 1e) on an ungoverned cold coordinator + research tree,
  //     while still producing negative 1e on a governed cold coordinator + lean-worker tree.
  const ROOT_U = '99999999-0000-4000-8000-000000000010';
  const SUB_R = '99999999-0000-4000-8000-000000000011';
  const ungovRoot = E.analyzeConversation([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'pre-plugin' },
    planner(1, 10, { input: 18000, calls: [readCall('/w/pre.js', 1, 100)] }),
    generic(2, 11, listing(1, 100, 1200, () => 'p'.repeat(55))),
    planner(3, 20, { input: 20000, calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'check', Role: 'researcher', TypeName: 'research' } }] }),
    generic(4, 21, `Created the following subagent:\n{"conversationId": "${SUB_R}"}`),
    planner(5, 30, { input: 21000 }),
  ], { convId: ROOT_U });
  const ungovSub = E.analyzeConversation([
    planner(1, 22, { input: 30000 }),
    planner(2, 24, { input: 30000 }),
    planner(3, 26, { input: 30000 }),
  ], { convId: SUB_R, role: 'sub' });
  assert.ok(ungovRoot.events.some((e) => e.tier === '1b'), 'raw conversation has candidate 1b before tree governance gate');
  assert.ok(E.overDelegationEvents(ungovRoot, [ungovSub]).length > 0, 'pure overDelegationEvents stays unchanged');
  const ungovTree = E.analyzeTree(
    { rootId: ROOT_U, members: [ROOT_U, SUB_R], parentOf: { [SUB_R]: ROOT_U } },
    new Map([[ROOT_U, ungovRoot], [SUB_R, ungovSub]]),
  );
  assert.equal(ungovTree.isGoverned, false);
  assert.deepEqual(ungovTree.events, [], 'ungoverned cold coordinator + research tree emits 0 1b and 0 1e events');
  assert.equal(E.aggregate(E.filterTrees([ungovTree]), 1).saved, 0);

  const ROOT_G = '99999999-0000-4000-8000-000000000012';
  const SUB_L = '99999999-0000-4000-8000-000000000013';
  const govRoot = E.analyzeConversation([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'governed' },
    planner(1, 10, { input: 20000, calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'work', Role: 'worker', TypeName: 'lean-worker' } }] }),
    generic(2, 11, `Created the following subagent:\n{"conversationId": "${SUB_L}"}`),
    planner(3, 20, { input: 21000 }),
  ], { convId: ROOT_G });
  const govSub = E.analyzeConversation([
    planner(1, 12, { input: 30000 }),
    planner(2, 14, { input: 30000 }),
    planner(3, 16, { input: 30000 }),
  ], { convId: SUB_L, role: 'sub' });
  const govTree = E.analyzeTree(
    { rootId: ROOT_G, members: [ROOT_G, SUB_L], parentOf: { [SUB_L]: ROOT_G } },
    new Map([[ROOT_G, govRoot], [SUB_L, govSub]]),
  );
  assert.equal(govTree.isGoverned, true);
  const gov1e = govTree.events.filter((e) => e.tier === '1e');
  assert.equal(gov1e.length, 3, 'governed cold coordinator + lean-worker tree retains 1e penalty');
  assert.ok(gov1e.reduce((s, e) => s + e.uncached + e.cached, 0) < 0);

  // (c) analyzeConversation() keeps epoch 0's 1b saved tokens unchanged when epoch 1 reads a larger 400,000-byte version.
  const ep0Records = [
    planner(1, 10, { input: 10000, calls: [readCall('/w/grow.js', 1, 200), readCall('/w/grow.js', 801, 950)] }),
    generic(2, 11, listing(1, 200, 1000, () => 'a'.repeat(50))),
    generic(3, 11, listing(801, 950, 1000, () => 'a'.repeat(50))),
    planner(4, 12, { input: 2000, cacheRead: 12000 }),
  ];
  const ep0Only = E.analyzeConversation(ep0Records, { convId: 'ep-grow' });
  const ep0EventsBefore = ep0Only.events.filter((e) => e.tier === '1b');
  assert.equal(ep0EventsBefore.length, 1);
  assert.ok(ep0EventsBefore[0].uncached > 0);
  assert.equal(ep0EventsBefore[0].enforced, false);

  const ep0And1Records = [
    ...ep0Records,
    { step_index: 5, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: iso(20), content: '# Resuming from a compaction\nCompacted state' },
    planner(6, 21, { input: 5000, calls: [readCall('/w/grow.js')] }),
    denied(7, 22, rangeMsg('grow.js', 400000, 6000, 600)),
    planner(8, 23, { input: 5200, calls: [readCall('/w/grow.js', 1, 200), readCall('/w/grow.js', 801, 950)] }),
    generic(9, 24, listing(1, 200, 6000, () => 'a'.repeat(50))),
    generic(10, 24, listing(801, 950, 6000, () => 'a'.repeat(50))),
    planner(11, 25, { input: 1000, cacheRead: 9000 }),
  ];
  const epBoth = E.analyzeConversation(ep0And1Records, {
    convId: 'ep-grow',
    telemetry: [{ stepIdx: 9, fullBytes: 400000 }],
  });
  const epBoth1b = epBoth.events.filter((e) => e.tier === '1b');
  assert.equal(epBoth1b.length, 2);
  assert.deepEqual(epBoth1b[0], ep0EventsBefore[0], 'epoch 0 1b savings and enforced flag stay strictly unchanged');
  assert.equal(epBoth1b[1].enforced, true, 'epoch 1 1b reflects epoch 1 deny_range enforcement');
  assert.ok(epBoth1b[1].uncached > epBoth1b[0].uncached, 'epoch 1 uses its own 400,000-byte fullBytes');

  // (d) app.js es.onopen triggers scheduleRefresh() on initial attach and SSE reconnect.
  const vm = require('node:vm');
  const appCode = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'app.js'), 'utf8');
  const makeEl = () => ({
    style: {},
    textContent: '',
    className: '',
    value: 'all',
    width: 0,
    height: 0,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return true; } },
    setAttribute() {},
    getAttribute() { return ''; },
    addEventListener() {},
    appendChild() {},
    replaceChildren() {},
    getBoundingClientRect() { return { width: 320, height: 200, left: 0, top: 0 }; },
    getContext() { return null; },
  });
  const timers = new Map();
  let nextTimerId = 1;
  const esInstances = [];
  let snapshotFetches = 0;

  function MockEventSource(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = {};
    esInstances.push(this);
  }
  MockEventSource.prototype.addEventListener = function (name, fn) { this.listeners[name] = fn; };
  MockEventSource.prototype.close = function () { this.readyState = 2; };

  const mockSnap = {
    generatedAtMs: TS0,
    meta: { mode: 1, tier: 'verified', firewallZone: 'COLD', liveContextTokens: 0, totalTrees: 0, governedTrees: 0 },
    overall: { treeCount: 0, netSavedTokens: 0, actualTokens: 0, savingsPct: 0, p50Tokens: 0, p90Tokens: 0, calibratedTokens: 0 },
    kpis: { totalSavedTokens: 0, totalActualTokens: 0, savingsPct: 0, p50Tokens: 0, p90Tokens: 0, peakContextSavedTokens: 0, ceilingBreaches: 0 },
    projects: [],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
  };
  const mockTs = { bucket: 'hour', autoCoarsened: false, buckets: [], summary: { netTokens: 0 } };
  const mockWindow = {
    localStorage: { getItem() { return null; }, setItem() {} },
    matchMedia() { return { matches: false }; },
    EventSource: MockEventSource,
    devicePixelRatio: 1,
    addEventListener() {},
  };
  const sandbox = {
    window: mockWindow,
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: {
      hidden: false,
      documentElement: makeEl(),
      body: makeEl(),
      getElementById() { return makeEl(); },
      querySelectorAll() { return []; },
      createElement() { return makeEl(); },
      createElementNS() { return makeEl(); },
      createTextNode(s) { return { textContent: s }; },
      addEventListener() {},
    },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: MockEventSource,
    URLSearchParams,
    setTimeout(fn, ms) { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return 999; },
    clearInterval() {},
    fetch: async (url) => {
      const u = String(url);
      if (u.startsWith('/api/snapshot')) {
        snapshotFetches += 1;
        return { status: 200, ok: true, json: async () => mockSnap };
      }
      if (u.startsWith('/api/timeseries')) {
        return { status: 200, ok: true, json: async () => mockTs };
      }
      return { status: 200, ok: true, json: async () => ({ projects: [] }) };
    },
  };
  vm.runInNewContext(appCode, sandbox);
  await new Promise((r) => setImmediate(r));
  assert.equal(esInstances.length, 1);
  assert.equal(snapshotFetches, 1, 'initial bootstrap issues 1 snapshot refresh');
  assert.equal(timers.size, 0);

  // SSE open schedules a debounced refresh to reconcile the startup gap.
  esInstances[0].readyState = 1;
  esInstances[0].onopen();
  assert.equal(timers.size, 1, 'es.onopen calls scheduleRefresh()');
  const firstOpenTimer = [...timers.values()][0];
  timers.clear();
  firstOpenTimer.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotFetches, 2, 'es.onopen scheduled refresh fetches fresh snapshot');

  // SSE disconnect + reconnect triggers another scheduleRefresh().
  esInstances[0].readyState = 0;
  esInstances[0].onerror();
  esInstances[0].readyState = 1;
  esInstances[0].onopen();
  assert.equal(timers.size, 1, 'reconnect es.onopen calls scheduleRefresh() again');
  const reconnectTimer = [...timers.values()][0];
  timers.clear();
  reconnectTimer.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotFetches, 3, 'reconnect es.onopen reconciles missed updates');
});

test('upgrades 2 & 3: pure 360deg savings donut (r=84 butt), most-recent LIVE CTX linear bar, asymptotic 340K marker, and frosted tooltips', async () => {
  // 1. Most-recently-active root chat drives meta.liveContextTokens & meta.firewallZone while preserving 2h peak maxActiveContextTokens.
  const fx = makeTempServerFixture();
  try {
    const info = await fx.srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };
    const snapRes = await httpReq(info.port, '/api/snapshot?mode=1&tier=verified&cohort=has_reads&window=all', { headers: auth });
    assert.equal(snapRes.status, 200);
    const meta = snapRes.json.meta;
    assert.equal(meta.liveContextTokens, 3000);
    assert.equal(meta.firewallZone, 'COLD');
    assert.equal(meta.maxActiveContextTokens, 140000);
    assert.equal(meta.mostRecentContextTokens, 3000);
    assert.equal(meta.mostRecentFirewallZone, 'COLD');
    assert.equal(meta.liveContextProjName, E.UNASSIGNED.projName);
  } finally {
    await fx.srv.stop();
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  const synthTrees = [
    {
      rootId: 'r1',
      members: ['r1'],
      project: { projId: 'alpha', projName: 'Project Alpha' },
      turns: [{ isRoot: true, tsMs: TS0 + 1000, turnIdx: 4, ctx: 340000 }],
    },
    {
      rootId: 'r2',
      members: ['r2'],
      project: { projId: 'beta', projName: 'Project Beta' },
      turns: [{ isRoot: true, tsMs: TS0 + 9000, turnIdx: 2, ctx: 18400 }],
    },
  ];
  const synthActive = new Set(['r1', 'r2']);
  const synthDetails = S.computeLiveContextDetails(synthTrees, synthActive);
  assert.equal(S.computeLiveContextTokens(synthTrees, synthActive), 18400);
  assert.equal(synthDetails.liveContextTokens, 18400);
  assert.equal(synthDetails.firewallZone, 'COLD');
  assert.equal(synthDetails.mostRecentContextTokens, 18400);
  assert.equal(synthDetails.mostRecentFirewallZone, 'COLD');
  assert.equal(synthDetails.maxActiveContextTokens, 340000);
  assert.equal(synthDetails.liveContextProjName, 'Project Beta');

  // 2. Static index.html geometry: pure 360deg r=84 butt-capped donut + separate horizontal .live-ctx-dock (zero outer horseshoe or floating callouts).
  const pubDir = path.join(__dirname, '..', 'dashboard', 'public');
  const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  assert.match(html, /id="reactor-svg"[^>]*viewBox="0 0 220 220"/);
  assert.match(html, /id="savings-donut-track"[^>]*r="84"[^>]*stroke-width="14"/);
  assert.match(html, /id="savings-donut-fill"[^>]*r="84"[^>]*stroke-width="14"[^>]*stroke-linecap="butt"/);
  for (const removedId of ['reactor-track', 'arc-cold', 'arc-warm', 'arc-delegate', 'arc-firewall', 'reactor-needle-group']) {
    assert.equal(html.includes(`id="${removedId}"`), false, `${removedId} outer horseshoe element must be removed`);
  }
  assert.equal(html.includes('ring-callout'), false, 'floating .ring-callout labels must be removed');
  assert.match(html, /id="live-ctx-dock"[^>]*class="live-ctx-dock"/);
  for (const segId of ['ctx-seg-cold', 'ctx-seg-warm', 'ctx-seg-delegate', 'ctx-seg-firewall', 'ctx-bar-marker']) {
    assert.ok(html.includes(`id="${segId}"`), `horizontal LIVE CTX meter includes #${segId}`);
  }
  assert.match(html, /id="hud-tooltip"[^>]*role="tooltip"/);
  assert.ok(html.includes('id="hud-tooltip-title"') && html.includes('id="hud-tooltip-body"'));

  // 3. VM test of app.js pure donut math (r=84), linear/asymptotic #ctx-bar-marker, single-active .ctx-seg, and delegated #hud-tooltip.
  const vm = require('node:vm');
  const appCode = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');
  const byId = new Map();
  const docListeners = new Map();

  function makeRichEl(id = '') {
    const attrs = new Map();
    const classes = new Set(id === 'hud-tooltip' ? ['hud-tooltip', 'hidden'] : []);
    const el = {
      id,
      style: {},
      textContent: '',
      className: '',
      value: 'all',
      width: 0,
      height: 0,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      children: [],
      classList: {
        add(...names) { for (const n of names) classes.add(n); },
        remove(...names) { for (const n of names) classes.delete(n); },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : !!force;
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      addEventListener() {},
      appendChild(child) {
        if (child && typeof child === 'object') {
          child.parentNode = el;
          child.parentElement = el;
          el.children.push(child);
          el.firstChild = el.children[0] || null;
        }
      },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) el.children.splice(idx, 1);
        el.firstChild = el.children[0] || null;
      },
      replaceChildren() {
        el.children.length = 0;
        el.firstChild = null;
      },
      getBoundingClientRect() { return { width: 260, height: 88, left: 100, top: 80 }; },
      getContext() { return null; },
    };
    return el;
  }

  function getEl(id) {
    if (!byId.has(id)) byId.set(id, makeRichEl(id));
    return byId.get(id);
  }

  let currentSnap = {
    generatedAtMs: TS0,
    meta: {
      mode: 1,
      tier: 'verified',
      firewallZone: 'COLD',
      liveContextTokens: 0,
      mostRecentContextTokens: 0,
      mostRecentFirewallZone: 'COLD',
      maxActiveContextTokens: 0,
      liveContextProjName: 'Project Alpha',
      activeConversations: 1,
      totalTrees: 4,
      governedTrees: 2,
    },
    overall: { treeCount: 4, netSavedTokens: 0, actualTokens: 100000, savingsPct: 0, p50Tokens: 0, p90Tokens: 18500, calibratedTokens: 0 },
    kpis: { totalSavedTokens: 0, totalActualTokens: 100000, savingsPct: 0, p50Tokens: 0, p90Tokens: 18500, peakSavedTokens: 0, ceilingMarginTokens: 135000 },
    projects: [],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
  };

  let openEs = null;
  function CapturingES() {
    this.readyState = 1;
    this.listeners = {};
    openEs = this;
  }
  CapturingES.prototype.addEventListener = function (n, fn) { this.listeners[n] = fn; };
  CapturingES.prototype.close = function () {};

  const timers = [];
  const sandbox = {
    window: {
      localStorage: { getItem() { return null; }, setItem() {} },
      matchMedia() { return { matches: false }; },
      EventSource: CapturingES,
      devicePixelRatio: 1,
      addEventListener() {},
    },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: {
      hidden: false,
      documentElement: makeRichEl('html'),
      body: makeRichEl('body'),
      getElementById: getEl,
      querySelectorAll() { return []; },
      createElement(tag) { return makeRichEl(tag); },
      createElementNS(_ns, tag) { return makeRichEl(tag); },
      createTextNode(s) { return { textContent: s }; },
      addEventListener(name, fn) { docListeners.set(name, fn); },
    },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: CapturingES,
    URLSearchParams,
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    fetch: async (url) => {
      const u = String(url);
      if (u.startsWith('/api/snapshot')) return { status: 200, ok: true, json: async () => currentSnap };
      if (u.startsWith('/api/timeseries')) return { status: 200, ok: true, json: async () => ({ autoCoarsened: false, buckets: [] }) };
      return { status: 200, ok: true, json: async () => ({ projects: [{ projId: 'alpha', projName: 'Project Alpha', treeCount: 4 }] }) };
    },
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((r) => setImmediate(r));

  const donutFill = getEl('savings-donut-fill');
  const markerEl = getEl('ctx-bar-marker');
  const circ = 2 * Math.PI * 84;
  const ctxSegs = [
    ['COLD', getEl('ctx-seg-cold')],
    ['WARM', getEl('ctx-seg-warm')],
    ['DELEGATE', getEl('ctx-seg-delegate')],
    ['FIREWALL', getEl('ctx-seg-firewall')],
  ];

  async function pushSnapshot(patchMeta, patchKpis) {
    currentSnap = {
      ...currentSnap,
      meta: { ...currentSnap.meta, ...patchMeta },
      overall: { ...currentSnap.overall, ...patchKpis },
      kpis: { ...currentSnap.kpis, ...patchKpis },
    };
    openEs.listeners.update();
    const fn = timers.pop();
    fn();
    await new Promise((r) => setImmediate(r));
  }

  // (a) 0% savings & 0 live context -> empty donut track (0 dash, opacity 0), single COLD .seg-active, marker at 0.00%.
  assert.equal(getEl('reactor-ticks').children.length, 4, '4 cardinal tick marks at 0%, 25%, 50%, 75%');
  assert.equal(donutFill.getAttribute('opacity'), '0');
  assert.ok(donutFill.getAttribute('stroke-dasharray').startsWith('0.00 '));
  assert.deepEqual(
    ctxSegs.filter(([, el]) => el.classList.contains('seg-active')).map(([k]) => k),
    ['COLD'],
  );
  assert.equal(markerEl.style.left, '0.00%');
  assert.equal(getEl('reactor-badge').textContent, 'COLD');

  // (b) 5.8% savings + 92K DELEGATE zone + 135K boundary check -> exact 5.8% of 2*pi*84, marker in (44.4, 75], only DELEGATE .seg-active.
  await pushSnapshot(
    { firewallZone: 'DELEGATE', liveContextTokens: 92000, mostRecentContextTokens: 92000, mostRecentFirewallZone: 'DELEGATE', maxActiveContextTokens: 92000 },
    { savingsPct: 5.8, totalSavedTokens: 5800, totalActualTokens: 94200 },
  );
  assert.equal(donutFill.getAttribute('opacity'), '1');
  const dash58 = parseFloat(donutFill.getAttribute('stroke-dasharray').split(' ')[0]);
  assert.ok(Math.abs(dash58 - (0.058 * circ)) < 0.05, `expected ~${(0.058 * circ).toFixed(2)} at 5.8%, got ${dash58}`);
  assert.deepEqual(
    ctxSegs.filter(([, el]) => el.classList.contains('seg-active')).map(([k]) => k),
    ['DELEGATE'],
  );
  const marker92k = parseFloat(markerEl.style.left);
  assert.ok(marker92k > 44.4 && marker92k < 75.0, `92K marker ${marker92k}% sits linearly inside DELEGATE (44.4%, 75%)`);
  assert.equal(getEl('reactor-badge').textContent, 'DELEGATE');

  await pushSnapshot(
    { firewallZone: 'FIREWALL', liveContextTokens: 135000, mostRecentContextTokens: 135000, mostRecentFirewallZone: 'FIREWALL', maxActiveContextTokens: 135000 },
    { savingsPct: 5.8, totalSavedTokens: 5800, totalActualTokens: 94200 },
  );
  assert.equal(markerEl.style.left, '75.00%', '135K ceiling maps linearly to 75.00%');

  // (c) 32.4% savings + 340K FIREWALL zone -> exact 32.4% of 2*pi*84, single FIREWALL .seg-active, asymptotic marker in (75%, 98%).
  await pushSnapshot(
    {
      firewallZone: 'FIREWALL',
      liveContextTokens: 340000,
      mostRecentContextTokens: 340000,
      mostRecentFirewallZone: 'FIREWALL',
      maxActiveContextTokens: 340000,
      liveContextProjName: 'Project Alpha',
    },
    { savingsPct: 32.4, totalSavedTokens: 61067339, totalActualTokens: 127412102, p50Tokens: 0, p90Tokens: 42500 },
  );
  const dash324 = parseFloat(donutFill.getAttribute('stroke-dasharray').split(' ')[0]);
  assert.ok(Math.abs(dash324 - (0.324 * circ)) < 0.05, `expected ~${(0.324 * circ).toFixed(2)} at 32.4%, got ${dash324}`);
  assert.equal(getEl('reactor-sub').textContent, '61.1M of 188M');
  assert.deepEqual(
    ctxSegs.filter(([, el]) => el.classList.contains('seg-active')).map(([k]) => k),
    ['FIREWALL'],
  );
  const marker340k = parseFloat(markerEl.style.left);
  assert.ok(marker340k > 75.0 && marker340k < 98.0, `340K marker ${marker340k}% must sit asymptotically inside (75%, 98%)`);
  assert.equal(getEl('reactor-badge').textContent, 'FIREWALL');

  // Newer 18.4K green chat following older 340K peak returns meter & badge to COLD (0..33.33%) while preserving 340K 2h peak in tooltips.
  await pushSnapshot(
    {
      firewallZone: 'COLD',
      liveContextTokens: 18400,
      mostRecentContextTokens: 18400,
      mostRecentFirewallZone: 'COLD',
      maxActiveContextTokens: 340000,
      liveContextProjName: 'Project Beta',
    },
    { savingsPct: 15.9, totalSavedTokens: 61067339, totalActualTokens: 322000000, p50Tokens: 0, p90Tokens: 42500 },
  );
  assert.deepEqual(
    ctxSegs.filter(([, el]) => el.classList.contains('seg-active')).map(([k]) => k),
    ['COLD'],
  );
  const marker18k = parseFloat(markerEl.style.left);
  assert.ok(marker18k > 0 && marker18k < 33.33, `18.4K marker ${marker18k}% sits linearly inside COLD (0%, 33.33%)`);
  assert.equal(getEl('reactor-badge').textContent, 'COLD');
  assert.equal(getEl('reactor-sub').textContent, '61.1M of 383M');

  // (d) Delegated #hud-tooltip hover explanations on P50, P90, FIREWALL >= 135K, Savings Donut, and LIVE CTX dock.
  const hudTip = getEl('hud-tooltip');
  const hudTitle = getEl('hud-tooltip-title');
  const hudBody = getEl('hud-tooltip-body');
  const onMouseOver = docListeners.get('mouseover');
  const onKeyDown = docListeners.get('keydown');

  const p50Child = makeRichEl('p50-child');
  getEl('kpi-p50-col').appendChild(p50Child);
  onMouseOver({ target: p50Child, clientX: 600, clientY: 200 });
  assert.equal(hudTip.classList.contains('hidden'), false);
  assert.equal(hudTip.getAttribute('aria-hidden'), 'false');
  assert.match(hudTitle.textContent, /P50/);
  assert.match(hudBody.textContent, /50th percentile/i);
  assert.match(hudBody.textContent, /Governed/);

  onMouseOver({ target: getEl('kpi-p90-col'), clientX: 1260, clientY: 790 });
  assert.match(hudTitle.textContent, /P90/);
  assert.match(hudBody.textContent, /90th percentile/i);
  const clampedLeft = parseInt(hudTip.style.left, 10);
  const clampedTop = parseInt(hudTip.style.top, 10);
  assert.ok(clampedLeft >= 12 && clampedLeft <= 1280 - 260 - 12, `tooltip left ${clampedLeft} clamped >= 12px inside viewport`);
  assert.ok(clampedTop >= 12 && clampedTop <= 800 - 88 - 12, `tooltip top ${clampedTop} clamped >= 12px inside viewport`);

  onMouseOver({ target: getEl('zone-pill-firewall'), clientX: 300, clientY: 90 });
  assert.match(hudTitle.textContent, /FIREWALL/);
  assert.match(hudBody.textContent, /18\.4K/);
  assert.match(hudBody.textContent, /\b340K\b/);
  assert.ok(
    hudBody.textContent.includes('Run /compact in the large chat to summarize history below 60K, or start a fresh chat tab for your next task.'),
    'FIREWALL tooltip explains how to return to green COLD < 60K',
  );

  onMouseOver({ target: getEl('savings-donut-fill'), clientX: 520, clientY: 210 });
  assert.match(hudTitle.textContent, /Savings Donut/);
  assert.match(hudBody.textContent, /15\.9% saved/);
  assert.match(hudBody.textContent, /61,067,339 saved vs 383,067,339 counterfactual baseline; 322,000,000 actual/);

  onMouseOver({ target: getEl('live-ctx-dock'), clientX: 520, clientY: 310 });
  assert.match(hudTitle.textContent, /LIVE CTX/);
  assert.match(hudBody.textContent, /18\.4K/);
  assert.match(hudBody.textContent, /\b340K\b/);
  assert.ok(hudBody.textContent.includes('Run /compact in the large chat'));

  onKeyDown({ key: 'Escape' });
  assert.equal(hudTip.classList.contains('hidden'), true);
  assert.equal(hudTip.getAttribute('aria-hidden'), 'true');
});

test('codex round-2 P2 regressions: activeConvSet expiry notify, parallel plannerStep deny_dup match, and delayed telemetryDir catch-up', async () => {
  // (a) Advancing now past activeWindowMs and running sweepOnce() removes the expired conversation,
  //     increments getVersion(), and fires onChange.
  const tmpA = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-r2a-'));
  const brainA = path.join(tmpA, 'brain');
  fs.mkdirSync(brainA, { recursive: true });
  const CONV_EXP = '99999999-0000-4000-8000-000000000044';
  let clock = TS0;
  const expFile = writeTranscript(brainA, CONV_EXP, [planner(1, 10, { input: 72000 })]);
  const tStart = new Date(clock);
  fs.utimesSync(expFile, tStart, tStart);
  const expChanges = [];
  const idxA = createIndexer({
    brainRoots: [{ path: brainA, env: 'ide' }],
    telemetryDir: '',
    watchTelemetry: false,
    now: () => clock,
    onChange: (ids) => expChanges.push(ids),
  });
  try {
    await idxA.start();
    assert.equal(idxA.getActiveConvIds().includes(CONV_EXP), true, 'conversation starts inside activeWindowMs');
    const vBefore = idxA.getVersion();
    expChanges.length = 0;

    clock += ACTIVE_WINDOW_MS + 1000;
    const swept = idxA.sweepOnce();
    assert.equal(idxA.getActiveConvIds().includes(CONV_EXP), false, 'expired conversation removed from activeConvSet');
    assert.ok(idxA.getVersion() > vBefore, 'active-window expiry increments indexer version');
    assert.deepEqual(swept, [CONV_EXP]);
    assert.deepEqual(expChanges, [[CONV_EXP]], 'sweepOnce fires onChange when activeConvSet membership changes');

    const snap = S.buildSnapshotPayload(idxA, S.parseQueryParams(new URLSearchParams()), clock);
    assert.equal(snap.meta.activeConversations, 0);
    assert.equal(snap.meta.liveContextTokens, 0);
  } finally {
    idxA.stop();
    fs.rmSync(tmpA, { recursive: true, force: true });
  }

  // (b) Single PLANNER_RESPONSE turn reading 20 KB a.txt and 1 KB b.txt followed by deny_dup on b.txt
  //     citing that plannerStep credits ~b.txt's bytes (~214 tokens), NOT a.txt's 20 KB (~4,984 tokens).
  const aBody = listing(1, 200, 200, () => 'a'.repeat(95));
  const bBody = listing(1, 20, 20, () => 'b'.repeat(46));
  const dupB = dupMsg('b.txt', '11223344', 1);
  const parallelRecs = [
    planner(1, 10, {
      input: 12000,
      calls: [readCall('/w/a.txt', 1, 200), readCall('/w/b.txt', 1, 20)],
    }),
    generic(2, 11, aBody),
    generic(3, 11, bBody),
    planner(4, 20, { input: 2000, cacheRead: 16000, calls: [readCall('/w/b.txt', 1, 20)] }),
    denied(5, 21, dupB),
    planner(6, 30, { input: 1500, cacheRead: 16500 }),
  ];
  const analyzedParallel = E.analyzeConversation(parallelRecs, { convId: 'parallel-dup' });
  const ev1a = analyzedParallel.events.filter((e) => e.tier === '1a');
  const bPrefixedBytes = Buffer.byteLength(bBody.slice(bBody.indexOf('\n') + 1), 'utf8');
  const expectedBTokens = Math.round((bPrefixedBytes - Buffer.byteLength(dupB.trim(), 'utf8')) / 4);
  assert.equal(ev1a.length, 1);
  assert.equal(ev1a[0].uncached, expectedBTokens);
  assert.ok(ev1a[0].uncached >= 200 && ev1a[0].uncached <= 230, `expected ~215 tokens for 1 KB b.txt, got ${ev1a[0].uncached}`);

  // Cross-epoch citedStep guard: citing pre-compaction plannerStep 1 after compaction does not credit stale epoch 0 read.
  const crossEpochRecs = [
    ...parallelRecs.slice(0, 3),
    { type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction', created_at: iso(25) },
    planner(7, 30, { input: 4000, calls: [readCall('/w/b.txt', 1, 20)] }),
    denied(8, 31, dupB),
    planner(9, 40, { input: 4200 }),
  ];
  assert.equal(E.analyzeConversation(crossEpochRecs, { convId: 'cross-epoch-dup' }).events.filter((e) => e.tier === '1a').length, 0);

  // (c) Starting createIndexer({ watchTelemetry: true }) when telemetryDir does not yet exist, then creating
  //     telemetryDir with an events-YYYY-MM.jsonl event and calling sweepOnce(), attaches the watcher AND
  //     immediately ingests that first event (isGoverned === true, telemetryEvents === 1, onChange fired).
  const tmpC = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-r2c-'));
  const brainC = path.join(tmpC, 'brain');
  const delayedTel = path.join(tmpC, 'delayed-telemetry');
  fs.mkdirSync(brainC, { recursive: true });
  const CONV_TEL = '99999999-0000-4000-8000-000000000045';
  const telTranscript = writeTranscript(brainC, CONV_TEL, [planner(1, 10, { input: 14000 })]);
  const tTel = new Date(TS0 + 10000);
  fs.utimesSync(telTranscript, tTel, tTel);
  const telChanges = [];
  const idxC = createIndexer({
    brainRoots: [{ path: brainC, env: 'ide' }],
    telemetryDir: delayedTel,
    watchTelemetry: true,
    now: () => TS0 + 30000,
    onChange: (ids) => telChanges.push(ids),
  });
  try {
    await idxC.start();
    assert.equal(idxC.hasWatcher(), false, 'watcher not attached before telemetryDir exists');
    assert.equal(idxC.getTrees().find((t) => t.rootId === CONV_TEL).isGoverned, false);
    const vBeforeTel = idxC.getVersion();
    telChanges.length = 0;

    fs.mkdirSync(delayedTel, { recursive: true });
    fs.writeFileSync(
      path.join(delayedTel, 'events-2026-12.jsonl'),
      JSON.stringify({ v: 1, ts: TS0 + 25000, ev: 'confirm_read', convId: CONV_TEL, projId: 'delayed', projName: 'Delayed Tel' }) + '\n',
    );
    const sweptTel = idxC.sweepOnce();
    assert.equal(idxC.hasWatcher(), true, 'sweepOnce attaches watcher once telemetryDir exists');
    assert.equal(idxC.listConversations().find((c) => c.convId === CONV_TEL).telemetryEvents, 1);
    assert.equal(idxC.getTrees().find((t) => t.rootId === CONV_TEL).isGoverned, true);
    assert.ok(idxC.getVersion() > vBeforeTel);
    assert.deepEqual(sweptTel, [CONV_TEL]);
    assert.deepEqual(telChanges, [[CONV_TEL]], 'onChange fired cleanly once when delayed telemetry caught up');
  } finally {
    idxC.stop();
    fs.rmSync(tmpC, { recursive: true, force: true });
  }
});

test('codex round-3 P2 regressions: rolling window refresh while SSE live and non-read milestone telemetry excluded from readCount / has_reads', async () => {
  // (a) app.js VM harness: while sseState === 'live' and !document.hidden, periodic 10s interval refreshes rolling windows
  //     ('15m', '1h', or custom startMs without endMs), while staying quiet on 'all' and pinned startMs+endMs ranges.
  const vm = require('node:vm');
  const appCode = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'app.js'), 'utf8');
  const byId = new Map();
  const winBtns = [];

  function makeInteractiveEl(id = '', initialValue = 'all') {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const el = {
      id,
      style: {},
      textContent: '',
      className: '',
      value: initialValue,
      width: 0,
      height: 0,
      children: [],
      firstChild: null,
      classList: {
        add(...names) { for (const n of names) classes.add(n); },
        remove(...names) { for (const n of names) classes.delete(n); },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : !!force;
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn({ currentTarget: el, target: el, ...ev });
      },
      appendChild(child) { el.children.push(child); el.firstChild = el.children[0] || null; },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) el.children.splice(idx, 1);
        el.firstChild = el.children[0] || null;
      },
      replaceChildren() { el.children.length = 0; el.firstChild = null; },
      getBoundingClientRect() { return { width: 320, height: 200, left: 0, top: 0 }; },
      getContext() { return null; },
    };
    return el;
  }

  for (const w of ['all', '15m', '1h']) {
    const btn = makeInteractiveEl('win-' + w, '');
    btn.setAttribute('data-window', w);
    winBtns.push(btn);
  }
  byId.set('filter-start', makeInteractiveEl('filter-start', ''));
  byId.set('filter-end', makeInteractiveEl('filter-end', ''));

  function getEl(id) {
    if (!byId.has(id)) byId.set(id, makeInteractiveEl(id));
    return byId.get(id);
  }

  let activeEs = null;
  function RollingES(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = {};
    activeEs = this;
  }
  RollingES.prototype.addEventListener = function (name, fn) { this.listeners[name] = fn; };
  RollingES.prototype.close = function () { this.readyState = 2; };

  const timeouts = new Map();
  let nextTimeoutId = 1;
  let intervalFn = null;
  let intervalMs = 0;
  const snapshotUrls = [];

  const mockSnap = {
    generatedAtMs: TS0,
    meta: { mode: 1, tier: 'verified', firewallZone: 'COLD', liveContextTokens: 0, totalTrees: 0, governedTrees: 0 },
    overall: { treeCount: 0, netSavedTokens: 0, actualTokens: 0, savingsPct: 0, p50Tokens: 0, p90Tokens: 0, calibratedTokens: 0 },
    kpis: { totalSavedTokens: 0, totalActualTokens: 0, savingsPct: 0, p50Tokens: 0, p90Tokens: 0, peakSavedTokens: 0, ceilingMarginTokens: 135000 },
    projects: [],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
  };

  const sandbox = {
    window: {
      localStorage: { getItem() { return null; }, setItem() {} },
      matchMedia() { return { matches: false }; },
      EventSource: RollingES,
      devicePixelRatio: 1,
      addEventListener() {},
    },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: {
      hidden: false,
      documentElement: makeInteractiveEl('html'),
      body: makeInteractiveEl('body'),
      getElementById: getEl,
      querySelectorAll(sel) { return sel === '[data-window]' ? winBtns : []; },
      createElement(tag) { return makeInteractiveEl(tag); },
      createElementNS(_ns, tag) { return makeInteractiveEl(tag); },
      createTextNode(s) { return { textContent: s }; },
      addEventListener() {},
    },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: RollingES,
    URLSearchParams,
    setTimeout(fn, ms) { const id = nextTimeoutId++; timeouts.set(id, fn); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) { intervalFn = fn; intervalMs = ms; return 77; },
    clearInterval() {},
    fetch: async (url) => {
      const u = String(url);
      if (u.startsWith('/api/snapshot')) {
        snapshotUrls.push(u);
        return { status: 200, ok: true, json: async () => mockSnap };
      }
      if (u.startsWith('/api/timeseries')) {
        return { status: 200, ok: true, json: async () => ({ autoCoarsened: false, buckets: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({ projects: [] }) };
    },
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof intervalFn, 'function', 'periodic fallback interval registered');
  assert.equal(intervalMs, 10000, 'periodic interval runs on 10s cadence');
  assert.equal(snapshotUrls.length, 1, 'initial bootstrap refresh');

  // Transition SSE to 'live' and flush onopen's debounced refresh.
  activeEs.readyState = 1;
  activeEs.onopen();
  for (const [id, fn] of [...timeouts.entries()]) {
    timeouts.delete(id);
    fn();
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 2, 'es.onopen reconciled initial snapshot');
  assert.equal(getEl('sse-label').textContent, 'LIVE');

  // With default window='all' and SSE live, firing periodic interval does NOT poll.
  intervalFn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 2, 'window=all does not poll while SSE is live');

  // Selecting rolling '15m' window refreshes immediately AND refreshes on periodic interval ticks while SSE is live.
  const [btnAll, btn15m, btn1h] = winBtns;
  btn15m.dispatch('click');
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 3);
  assert.match(snapshotUrls[2], /[?&]window=15m(&|$)/);

  intervalFn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 4, 'periodic interval refreshes rolling 15m window even while SSE is live');
  assert.match(snapshotUrls[3], /[?&]window=15m(&|$)/);

  // Rolling '1h' window also refreshes on periodic interval ticks, and pauses when document.hidden === true.
  btn1h.dispatch('click');
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 5);
  intervalFn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 6, 'periodic interval refreshes rolling 1h window while SSE is live');
  assert.match(snapshotUrls[5], /[?&]window=1h(&|$)/);

  sandbox.document.hidden = true;
  intervalFn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 6, 'hidden tab skips periodic rolling-window refresh');
  sandbox.document.hidden = false;

  // Custom range with BOTH start and end pinned does not poll while SSE is live; open-ended startMs-only DOES refresh.
  getEl('filter-start').value = '2026-12-16T00:00:00Z';
  getEl('filter-end').value = '2026-12-16T01:00:00Z';
  getEl('filter-end').dispatch('change');
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 7);
  intervalFn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 7, 'pinned custom start+end range does not poll while SSE is live');

  getEl('filter-end').value = '';
  getEl('filter-end').dispatch('change');
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 8);
  intervalFn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 9, 'open-ended custom startMs (endMs rolling with now) refreshes while SSE is live');

  // Switching back to 'all' stops live periodic polling again.
  btnAll.dispatch('click');
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 10);
  intervalFn();
  await new Promise((r) => setImmediate(r));
  assert.equal(snapshotUrls.length, 10, 'switching back to window=all stops periodic live polling');

  // (b) 0-read conversation tree with firewall_80k / worker_135k telemetry + 0-read lean-worker 1d subagent
  //     has readCount === 0, is excluded from cohort=has_reads, and is included in cohort=governed and cohort=all.
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-r3b-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_FW_ROOT = '99999999-0000-4000-8000-000000000051';
  const CONV_FW_SUB = '99999999-0000-4000-8000-000000000052';

  writeTranscript(brain, CONV_FW_ROOT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'plan only' },
    planner(1, 10, {
      input: 85000,
      output: 80,
      calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'summarize', Role: 'worker', TypeName: 'lean-worker' } }],
    }),
    generic(2, 11, `Created the following subagent:\n{"conversationId": "${CONV_FW_SUB}"}`),
    planner(3, 30, { input: 2000, cacheRead: 85000, output: 60 }),
  ]);
  writeTranscript(brain, CONV_FW_SUB, [
    planner(1, 15, { input: 14000, output: 40 }),
  ]);

  fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'), [
    JSON.stringify({ v: 1, ts: TS0 + 12000, ev: 'firewall_80k', convId: CONV_FW_ROOT, projId: 'fwproj', projName: 'Firewall Only' }),
    JSON.stringify({ v: 1, ts: TS0 + 16000, ev: 'worker_135k', convId: CONV_FW_SUB, projId: 'fwproj', projName: 'Firewall Only' }),
  ].join('\n') + '\n');

  let srv = null;
  try {
    srv = S.createDashboardServer({
      port: 0,
      now: () => TS0 + 60000,
      indexerOptions: {
        brainRoots: [{ path: brain, env: 'ide' }],
        telemetryDir: tel,
        watchTelemetry: false,
        baselines: { ide: { research: 40000, self: 40000 } },
      },
    });
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const convById = new Map(srv.indexer.listConversations().map((c) => [c.convId, c]));
    assert.equal(convById.get(CONV_FW_ROOT).telemetryEvents, 1);
    assert.equal(convById.get(CONV_FW_ROOT).readTelemetryEvents, 0, 'firewall_80k is not counted as read telemetry');
    assert.equal(convById.get(CONV_FW_SUB).telemetryEvents, 1);
    assert.equal(convById.get(CONV_FW_SUB).readTelemetryEvents, 0, 'worker_135k is not counted as read telemetry');

    const tree = srv.indexer.getTrees().find((t) => t.rootId === CONV_FW_ROOT);
    assert.ok(tree, 'root tree indexed');
    assert.equal(tree.isGoverned, true);
    assert.equal(tree.transcriptReadCount, 0);
    assert.ok(tree.events.some((e) => e.tier === '1d'), '0-read lean-worker child still produces 1d header-shedding event');
    assert.equal(S.estimateTreeReadCount(tree, convById), 0, '0-read tree with firewall_80k + 1d reports readCount === 0');
    assert.equal(S.treeHasReads(tree, convById), false, '0-read tree with firewall_80k + 1d is excluded from treeHasReads');

    // Backward-compatibility check for synthetic mock conversation entries lacking readTelemetryEvents.
    assert.equal(
      S.estimateTreeReadCount({ members: ['mock-c'], transcriptReadCount: 0, events: [] }, new Map([['mock-c', { telemetryEvents: 2 }]])),
      2,
    );

    const hasReadsSnap = (await httpReq(info.port, '/api/snapshot?cohort=has_reads', { headers: auth })).json;
    assert.equal(hasReadsSnap.meta.totalTrees, 1);
    assert.equal(hasReadsSnap.meta.governedTrees, 1);
    assert.equal(hasReadsSnap.overall.treeCount, 0, 'excluded from cohort=has_reads');
    assert.equal(hasReadsSnap.overall.readCount, 0);

    const govSnap = (await httpReq(info.port, '/api/snapshot?cohort=governed', { headers: auth })).json;
    assert.equal(govSnap.overall.treeCount, 1, 'included in cohort=governed');
    assert.equal(govSnap.overall.readCount, 0, 'readCount remains 0 in cohort=governed');
    assert.ok(govSnap.overall.netSavedTokens > 0, '1d savings preserved in cohort=governed');
    assert.equal(govSnap.projects[0].readCount, 0);

    const allSnap = (await httpReq(info.port, '/api/snapshot?cohort=all', { headers: auth })).json;
    assert.equal(allSnap.overall.treeCount, 1, 'included in cohort=all');
    assert.equal(allSnap.overall.readCount, 0, 'readCount remains 0 in cohort=all');
    assert.equal(allSnap.projects[0].readCount, 0);
  } finally {
    if (srv) await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('codex round-4 P2 regressions: 1e spawn-time ctx gate, 1c intervening USER_INPUT/compaction guard, and 1b post-denial enforced ordering', () => {
  // (a) Governed Coordinator starting at 20K on turn 1, growing to 85K before spawning lean-worker (30K turn), emits 0 1e penalty events.
  const ROOT_WARM = '99999999-0000-4000-8000-000000000061';
  const SUB_WARM = '99999999-0000-4000-8000-000000000062';
  const warmRoot = E.analyzeConversation([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'audit and fix' },
    planner(1, 10, { input: 20000, output: 80, calls: [readCall('/w/tiny.js', 1, 30)] }),
    generic(2, 11, listing(1, 30, 30, () => 't'.repeat(30))),
    planner(3, 20, {
      input: 5000,
      cacheRead: 80000,
      output: 90,
      calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'implement fix', Role: 'worker', TypeName: 'lean-worker' } }],
    }),
    generic(4, 21, `Created the following subagent:\n{"conversationId": "${SUB_WARM}"}`),
    planner(5, 35, { input: 1500, cacheRead: 85000, output: 60 }),
  ], { convId: ROOT_WARM });
  const warmSub = E.analyzeConversation([
    planner(1, 24, { input: 30000, output: 120 }),
  ], { convId: SUB_WARM, role: 'sub' });

  assert.equal(warmRoot.turn1Ctx, 20000, 'Coordinator started cold at 20K on turn 1');
  assert.equal(warmRoot.childSpawnCtx[SUB_WARM], 85000, 'childSpawnCtx records 85K spawn-turn context');
  assert.deepEqual(E.overDelegationEvents(warmRoot, [warmSub]), [], 'delegating after reaching 85K (>= 60K) emits 0 1e events');
  const warmTree = E.analyzeTree(
    { rootId: ROOT_WARM, members: [ROOT_WARM, SUB_WARM], parentOf: { [SUB_WARM]: ROOT_WARM } },
    new Map([[ROOT_WARM, warmRoot], [SUB_WARM, warmSub]]),
  );
  assert.equal(warmTree.isGoverned, true);
  assert.deepEqual(warmTree.events.filter((e) => e.tier === '1e'), [], 'governed tree emits 0 1e penalty events');

  // (b) Denied read_file followed by an intervening USER_INPUT (or compaction boundary) and a bounded read_file of the same file emits 0 1c events.
  const userInterrupted = E.analyzeConversation([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'read cancel.js' },
    planner(1, 10, { input: 4000, output: 50, calls: [readCall('/w/cancel.js')] }),
    denied(2, 11, rangeMsg('cancel.js', 58000, 1000, 600)),
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(15), content: 'check lines 1-200 of cancel.js instead' },
    planner(4, 16, { input: 600, cacheRead: 4000, output: 45, calls: [readCall('/w/cancel.js', 1, 200)] }),
    generic(5, 17, listing(1, 200, 1000, () => 'c'.repeat(50))),
  ], { convId: 'c1c-user' });
  assert.deepEqual(userInterrupted.events.filter((e) => e.tier === '1c'), [], 'intervening USER_INPUT prevents 1c retry attribution');

  const compactInterrupted = E.analyzeConversation([
    planner(1, 10, { input: 4000, output: 50, calls: [readCall('/w/compact.js')] }),
    denied(2, 11, rangeMsg('compact.js', 58000, 1000, 600)),
    { step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: iso(15), content: '# Resuming from a compaction\nSummary' },
    planner(4, 16, { input: 600, cacheRead: 2000, output: 45, calls: [readCall('/w/compact.js', 1, 200)] }),
    generic(5, 17, listing(1, 200, 1000, () => 'c'.repeat(50))),
  ], { convId: 'c1c-compact' });
  assert.deepEqual(compactInterrupted.events.filter((e) => e.tier === '1c'), [], 'compaction epoch boundary prevents 1c retry attribution');

  // (c) Voluntary bounded read_file + surviving turn (enforced: false), followed later in the same epoch by an unbounded deny_range
  //     (with no post-denial bounded read), keeps earlier 1b events enforced: false, and only marks post-denial bounded slice events enforced: true.
  const preAndDenyNoPost = [
    planner(1, 10, { input: 10000, calls: [readCall('/w/order.js', 1, 150)] }),
    generic(2, 11, listing(1, 150, 2000, () => 'o'.repeat(55))),
    planner(3, 12, { input: 1500, cacheRead: 10000, calls: [readCall('/w/order.js')] }),
    denied(4, 13, rangeMsg('order.js', 118000, 2000, 600)),
    planner(5, 14, { input: 1200, cacheRead: 11000 }),
  ];
  const noPostConv = E.analyzeConversation(preAndDenyNoPost, { convId: 'c1b-nopost' });
  const noPost1b = noPostConv.events.filter((e) => e.tier === '1b');
  assert.equal(noPost1b.length, 2, 'two surviving turns emit two 1b events from voluntary pre-denial read');
  assert.deepEqual(noPost1b.map((e) => e.enforced), [false, false], 'no post-denial bounded read keeps all 1b events enforced: false');

  const withPostConv = E.analyzeConversation([
    ...preAndDenyNoPost,
    planner(6, 15, { input: 900, cacheRead: 12000, calls: [readCall('/w/order.js', 801, 950)] }),
    generic(7, 16, listing(801, 950, 2000, () => 'o'.repeat(55))),
    planner(8, 17, { input: 800, cacheRead: 18000 }),
  ], { convId: 'c1b-withpost' });
  const withPost1b = withPostConv.events.filter((e) => e.tier === '1b');
  assert.equal(withPost1b.length, 4);
  assert.deepEqual(
    withPost1b.map((e) => e.enforced),
    [false, false, false, true],
    'only turns after the post-denial bounded read enters context are marked enforced: true',
  );
});

test('codex round-5 P2 regression: parallel read_file calls sharing stepIdx match 1-to-1 regardless of telemetry order or identical attributes', () => {
  const bigBody100 = listing(1, 100, 2000, () => 'b'.repeat(48));
  const smallBody50 = listing(1, 50, 80, () => 's'.repeat(60));
  const bigBody50 = listing(1, 50, 2000, () => 'b'.repeat(48));

  // Reference single-file baselines: big.js (100,000 bytes, 2,000 lines) earns 1b savings;
  // small.js (5,000 bytes, 80 lines) is well under 32 KB / 600 lines and earns 0 savings.
  const bigOnly100 = E.analyzeConversation([
    planner(1, 10, { input: 10000, calls: [readCall('/w/big.js', 1, 100)] }),
    generic(2, 11, bigBody100),
    planner(4, 13, { input: 2000, cacheRead: 12000 }),
  ], {
    convId: 'ref-big-100',
    telemetry: [{
      ev: 'confirm_read', stepIdx: 1, fullBytes: 100000, bin: 0,
      ext: '.js', bounded: 1, startLine: 1, endLine: 100, byteOff: -1,
    }],
  });
  const expectedBig100 = bigOnly100.events.filter((e) => e.tier === '1b');
  assert.equal(expectedBig100.length, 1);
  assert.ok(expectedBig100[0].uncached > 0, '100,000-byte big.js earns positive 1b savings');

  const smallOnly50 = E.analyzeConversation([
    planner(1, 10, { input: 10000, calls: [readCall('/w/small.js', 1, 50)] }),
    generic(2, 11, smallBody50),
    planner(4, 13, { input: 2000, cacheRead: 12000 }),
  ], {
    convId: 'ref-small-50',
    telemetry: [{
      ev: 'confirm_read', stepIdx: 1, fullBytes: 5000, bin: 0,
      ext: '.js', bounded: 1, startLine: 1, endLine: 50, byteOff: -1,
    }],
  });
  assert.equal(smallOnly50.events.filter((e) => e.tier === '1b').length, 0, '5,000-byte small.js earns 0 savings');

  // (a) Single PLANNER_RESPONSE with two parallel bounded read_file calls sharing stepIdx: 1
  //     (big.js 1-100 of 2000 + small.js 1-50 of 80), tested in BOTH telemetry event orders.
  const parallelRecords = [
    planner(1, 10, {
      input: 10000,
      calls: [readCall('/w/big.js', 1, 100), readCall('/w/small.js', 1, 50)],
    }),
    generic(2, 11, bigBody100),
    generic(3, 12, smallBody50),
    planner(4, 13, { input: 2000, cacheRead: 12000 }),
  ];
  const telBig = {
    ev: 'confirm_read', callId: 'hook-only-big', stepIdx: 1, fullBytes: 100000, bin: 0,
    ext: '.js', bounded: 1, startLine: 1, endLine: 100, byteOff: -1,
  };
  const telSmall = {
    ev: 'confirm_read', callId: 'hook-only-small', stepIdx: 1, fullBytes: 5000, bin: 0,
    ext: '.js', bounded: 1, startLine: 1, endLine: 50, byteOff: -1,
  };

  const forwardConv = E.analyzeConversation(parallelRecords, {
    convId: 'par-fwd',
    telemetry: [telBig, telSmall],
  });
  const reverseConv = E.analyzeConversation(parallelRecords, {
    convId: 'par-rev',
    telemetry: [telSmall, telBig],
  });
  const fwd1b = forwardConv.events.filter((e) => e.tier === '1b');
  const rev1b = reverseConv.events.filter((e) => e.tier === '1b');
  assert.equal(fwd1b.length, 1, '[telBig, telSmall] credits only big.js (0 phantom events on small.js)');
  assert.equal(rev1b.length, 1, '[telSmall, telBig] credits only big.js (0 phantom events on small.js)');
  assert.equal(fwd1b[0].uncached, expectedBig100[0].uncached, '[telBig, telSmall] matches exact big.js 100,000-byte savings');
  assert.equal(rev1b[0].uncached, expectedBig100[0].uncached, '[telSmall, telBig] matches exact big.js 100,000-byte savings');

  // (b) Identical call attributes (both .js, both lines 1-50, both stepIdx: 1) matched 1-to-1 by callId
  //     (via PLANNER_RESPONSE tool_calls[].id or GENERIC tool_call_id) in both telemetry orders.
  const bigOnly50 = E.analyzeConversation([
    planner(1, 10, { input: 10000, calls: [readCall('/w/big.js', 1, 50)] }),
    generic(2, 11, bigBody50),
    planner(4, 13, { input: 2000, cacheRead: 12000 }),
  ], {
    convId: 'ref-big-50',
    telemetry: [{
      ev: 'confirm_read', stepIdx: 1, fullBytes: 100000, bin: 0,
      ext: '.js', bounded: 1, startLine: 1, endLine: 50, byteOff: -1,
    }],
  });
  const expectedBig50Uncached = bigOnly50.events.filter((e) => e.tier === '1b')[0].uncached;

  const sameAttrToolCalls = [
    planner(1, 10, {
      input: 10000,
      calls: [
        { id: 'call-big', ...readCall('/w/big.js', 1, 50) },
        { id: 'call-small', ...readCall('/w/small.js', 1, 50) },
      ],
    }),
    generic(2, 11, bigBody50),
    generic(3, 12, smallBody50),
    planner(4, 13, { input: 2000, cacheRead: 12000 }),
  ];
  const telBigCid = {
    ev: 'confirm_read', callId: 'call-big', stepIdx: 1, fullBytes: 100000, bin: 0,
    ext: '.js', bounded: 1, startLine: 1, endLine: 50, byteOff: -1,
  };
  const telSmallCid = {
    ev: 'confirm_read', callId: 'call-small', stepIdx: 1, fullBytes: 5000, bin: 0,
    ext: '.js', bounded: 1, startLine: 1, endLine: 50, byteOff: -1,
  };

  for (const [label, telOrder] of [['fwd', [telBigCid, telSmallCid]], ['rev', [telSmallCid, telBigCid]]]) {
    const res = E.analyzeConversation(sameAttrToolCalls, { convId: 'cid-' + label, telemetry: telOrder });
    const ev1b = res.events.filter((e) => e.tier === '1b');
    assert.equal(ev1b.length, 1, `callId ${label}: credits only big.js even with identical ext/startLine/endLine`);
    assert.equal(ev1b[0].uncached, expectedBig50Uncached, `callId ${label}: exact 100,000-byte big.js savings`);
  }

  const sameAttrGenericIds = [
    planner(1, 10, {
      input: 10000,
      calls: [readCall('/w/big.js', 1, 50), readCall('/w/small.js', 1, 50)],
    }),
    generic(2, 11, bigBody50, { tool_call_id: 'gen-big' }),
    generic(3, 12, smallBody50, { tool_call_id: 'gen-small' }),
    planner(4, 13, { input: 2000, cacheRead: 12000 }),
  ];
  const genRes = E.analyzeConversation(sameAttrGenericIds, {
    convId: 'cid-generic-rev',
    telemetry: [
      { ...telSmallCid, callId: 'gen-small' },
      { ...telBigCid, callId: 'gen-big' },
    ],
  });
  const gen1b = genRes.events.filter((e) => e.tier === '1b');
  assert.equal(gen1b.length, 1);
  assert.equal(gen1b[0].uncached, expectedBig50Uncached, 'GENERIC tool_call_id matches reversed telemetry 1-to-1');

  // (c) Parallel deny_dup calls sharing stepIdx preserve per-read bin metadata in duplicateDeltaTokens.
  const dupBinMsg = dupMsg('custom.dat', '11223344', 2);
  const dupTxtMsg = dupMsg('small.js', '55667788', 3);
  const parDupRecs = [
    planner(1, 10, { input: 10000, output: 50, calls: [readCall('/w/custom.dat'), readCall('/w/small.js', 1, 50)] }),
    generic(2, 11, '[raw binary blob]'),
    generic(3, 12, smallBody50),
    planner(4, 13, { input: 1000, cacheRead: 11200, output: 50, calls: [readCall('/w/custom.dat'), readCall('/w/small.js', 1, 50)] }),
    denied(5, 14, dupBinMsg),
    denied(6, 15, dupTxtMsg),
    planner(7, 16, { input: 800, cacheRead: 12000 }),
  ];
  const telDupBin = {
    ev: 'deny_dup', stepIdx: 4, shaId: '11223344aabb', fullBytes: 18000, bin: 1,
    ext: '.dat', bounded: 0, startLine: -1, endLine: -1, byteOff: -1,
  };
  const telDupTxt = {
    ev: 'deny_dup', stepIdx: 4, shaId: '55667788ccdd', fullBytes: 5000, bin: 0,
    ext: '.js', bounded: 1, startLine: 1, endLine: 50, byteOff: -1,
  };
  const dupFwd = E.analyzeConversation(parDupRecs, { convId: 'dup-fwd', telemetry: [telDupBin, telDupTxt] });
  const dupRev = E.analyzeConversation(parDupRecs, { convId: 'dup-rev', telemetry: [telDupTxt, telDupBin] });
  const dupFwd1a = dupFwd.events.filter((e) => e.tier === '1a').map((e) => e.uncached);
  const dupRev1a = dupRev.events.filter((e) => e.tier === '1a').map((e) => e.uncached);
  assert.equal(dupFwd1a.length, 2, 'both binary .dat and text .js parallel deny_dup calls earn 1a savings');
  assert.deepEqual(dupRev1a, dupFwd1a, 'parallel deny_dup 1a savings are order-independent');
});

// ---------------------------------------------------------------------------
// Claude Code savings-engine, indexer, telemetry, and server regressions

test('Claude parseClaudeRead and normalizeDenial cover metadata, fallback formats, and denials', () => {
  // 1. toolUseResult.file metadata (with text body and empty-body content fallback)
  const metaBody = '1\talpha\n2\tbeta\n3\tgamma';
  const rMeta = E.parseClaudeRead(metaBody, {
    file: { startLine: 10, numLines: 3, totalLines: 1200, content: 'alpha\nbeta\ngamma' },
  });
  assert.equal(rMeta.ok, true);
  assert.equal(rMeta.kind, 'claude_read');
  assert.deepEqual([rMeta.X_ret, rMeta.Y_ret, rMeta.returnedLines, rMeta.total], [10, 12, 3, 1200]);
  assert.equal(rMeta.prefixedBodyBytes, Buffer.byteLength(metaBody, 'utf8'));

  const rContentFallback = E.parseClaudeRead('', {
    file: { startLine: 1, numLines: 2, totalLines: 900, content: 'abc\ndef' },
  });
  assert.equal(rContentFallback.ok, true);
  assert.deepEqual([rContentFallback.X_ret, rContentFallback.Y_ret, rContentFallback.total], [1, 2, 900]);
  assert.equal(
    rContentFallback.prefixedBodyBytes,
    Buffer.byteLength('abc\ndef', 'utf8') + E.totalLinePrefixBytes(2) - E.totalLinePrefixBytes(0),
  );

  // 2. Line-numbered fallback with tab and \u2192 after stripping <system-reminder>
  const tabWithReminder = '<system-reminder>ignore me</system-reminder>\n   5\tconst a = 1;\n   6\tconst b = 2;\n<system-reminder>tail note</system-reminder>\n';
  const rTab = E.parseClaudeRead(tabWithReminder, null, { totalLines: 800 });
  assert.equal(rTab.ok, true);
  assert.deepEqual([rTab.X_ret, rTab.Y_ret, rTab.returnedLines, rTab.total], [5, 6, 2, 800]);
  assert.equal(rTab.prefixedBodyBytes, Buffer.byteLength('   5\tconst a = 1;\n   6\tconst b = 2;\n', 'utf8'));

  const arrowWithReminder = '  21\u2192line one\n  22\u2192line two\n<system-reminder>extra</system-reminder>';
  const rArrow = E.parseClaudeRead(arrowWithReminder, null, {});
  assert.equal(rArrow.ok, true);
  assert.deepEqual([rArrow.X_ret, rArrow.Y_ret, rArrow.returnedLines, rArrow.total], [21, 22, 2, 22]);
  assert.equal(rArrow.prefixedBodyBytes, Buffer.byteLength('  21\u2192line one\n  22\u2192line two\n', 'utf8'));

  // 3. Non-line / binary output returns ok: false
  const rBin = E.parseClaudeRead('[image/png 1024x768 binary data]', null, {});
  assert.equal(rBin.ok, false);
  assert.equal(rBin.kind, null);

  // 4. normalizeDenial: Claude deny_range, Claude deny_dup (both variants), and Antigravity preserved
  const clRange = E.normalizeDenial({
    content: '<tool_use_error>[token-governor] big.js is 90000 bytes (1800 lines). Pass explicit offset and limit (max 600-line span, e.g. offset: 1, limit: 600) or narrow target lines with Grep first.</tool_use_error>',
  });
  assert.equal(clRange.kind, 'deny_range');
  assert.equal(clRange.fileName, 'big.js');
  assert.equal(clRange.fullBytes, 90000);
  assert.equal(clRange.totalLines, 1800);
  assert.equal(clRange.maxSpan, 600);

  const clDupActive = E.normalizeDenial({
    content: '[token-governor] Identical content for app.js (lines 1-50, SHA-256 deadbeef, unchanged on disk) is already in active context. Reuse it directly instead of re-reading.',
  });
  assert.equal(clDupActive.kind, 'deny_dup');
  assert.equal(clDupActive.sha8, 'deadbeef');
  assert.equal(clDupActive.citedStep, 'earlier');

  const clDupInFlight = E.normalizeDenial({
    content: '[token-governor] Identical content for app.js (lines 1-50, SHA-256 CAFEBABE, unchanged on disk) is already in flight or active context. Reuse it directly instead of re-reading.',
  });
  assert.equal(clDupInFlight.kind, 'deny_dup');
  assert.equal(clDupInFlight.sha8, 'cafebabe');
  assert.equal(clDupInFlight.citedStep, 'earlier');

  const agRange = E.normalizeDenial({ error: 'tool call denied by pre-tool hook: ' + rangeMsg('old.js', 50000, 900, 600) });
  assert.equal(agRange.kind, 'deny_range');
  assert.equal(agRange.fullBytes, 50000);
  const agDup = E.normalizeDenial({ error: 'tool call denied by pre-tool hook: ' + dupMsg('old.js', '01234567', 4) });
  assert.equal(agDup.kind, 'deny_dup');
  assert.equal(agDup.sha8, '01234567');
  assert.equal(agDup.citedStep, 4);
});

test('Claude extractConversation streaming grouping, compact epoch dedup, tiers 1a/1b/1c, governance, and ungoverned zero-credit', () => {
  // 1. Streaming assistant grouping by message.id and requestId using Math.max + compact boundary/summary dedup
  const streamRecs = [
    {
      type: 'user',
      timestamp: iso(1),
      message: { role: 'user', content: 'Inspect files' },
    },
    {
      type: 'assistant',
      timestamp: iso(2),
      message: {
        id: 'msg_stream_1',
        usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 2000, output_tokens: 20 },
        content: [{ type: 'thinking', thinking: 'hmm' }],
      },
    },
    {
      type: 'assistant',
      timestamp: iso(3),
      message: {
        id: 'msg_stream_1',
        usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 2000, output_tokens: 80 },
        content: [{ type: 'text', text: 'checking' }],
      },
    },
    {
      type: 'assistant',
      timestamp: iso(4),
      message: {
        id: 'msg_stream_1',
        usage: { input_tokens: 120, cache_creation_input_tokens: 300, cache_read_input_tokens: 2000, output_tokens: 110 },
        content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/repo/small.js', offset: 1, limit: 20 } }],
      },
    },
    {
      type: 'user',
      timestamp: iso(5),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '1\tconst x = 1;' }] },
      toolUseResult: { file: { startLine: 1, numLines: 1, totalLines: 10 } },
    },
    // Compact boundary + immediately following isCompactSummary increments epoch ONCE (0 -> 1)
    { type: 'system', subtype: 'compact_boundary', timestamp: iso(6) },
    { type: 'user', isCompactSummary: true, timestamp: iso(7), message: { role: 'user', content: 'Summary text' } },
    // Second turn grouped by requestId (no message.id)
    {
      type: 'assistant',
      timestamp: iso(8),
      requestId: 'req_2',
      usage: { input_tokens: 200, cache_creation_input_tokens: 100, cache_read_input_tokens: 1500, output_tokens: 15 },
      message: { content: [{ type: 'text', text: 'part 1' }] },
    },
    {
      type: 'assistant',
      timestamp: iso(9),
      requestId: 'req_2',
      usage: { input_tokens: 200, cache_creation_input_tokens: 150, cache_read_input_tokens: 1500, output_tokens: 45 },
      message: { content: [{ type: 'text', text: 'part 2' }] },
    },
    // Standalone isCompactSummary without preceding compact_boundary increments epoch once (1 -> 2)
    { type: 'user', isCompactSummary: true, timestamp: iso(10), message: { role: 'user', content: 'Summary 2' } },
    {
      type: 'assistant',
      timestamp: iso(11),
      message: {
        id: 'msg_post_compact',
        usage: { input_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, output_tokens: 30 },
        content: [{ type: 'text', text: 'done' }],
      },
    },
  ];
  const ex = E.extractConversation(streamRecs, { convId: 'cl-stream' });
  assert.equal(ex.turns.length, 3, 'streaming chunks collapsed to exactly 3 turns');
  assert.equal(ex.turns[0].input, 520, 'input = max(input_tokens)=120 + max(cache_creation)=400');
  assert.equal(ex.turns[0].cacheRead, 2000);
  assert.equal(ex.turns[0].ctx, 2520, 'ctx = input + cacheRead');
  assert.equal(ex.turns[0].output, 110);
  assert.equal(ex.turns[0].epoch, 0);
  assert.equal(ex.turns[1].input, 350, 'requestId turn merges cache_creation via Math.max');
  assert.equal(ex.turns[1].ctx, 1850);
  assert.equal(ex.turns[1].epoch, 1, 'compact_boundary + adjacent isCompactSummary increment epoch ONCE');
  assert.equal(ex.turns[2].epoch, 2, 'standalone isCompactSummary increments epoch once');

  // 2. Governed Claude conversation: 1a (deny_dup), 1b_enforced, 1b_guided, and 1c retry tax
  const makeLines = (start, count) => {
    const arr = [];
    for (let i = start; i < start + count; i++) arr.push(`${i}\t${'x'.repeat(55)}`);
    return arr.join('\n');
  };
  const smallText = makeLines(1, 30);
  const big1Slice = makeLines(1, 100);
  const big2Slice = makeLines(1, 100);

  const govRecs = [
    { type: 'user', timestamp: iso(10), message: { role: 'user', content: 'Audit repo' } },
    // Turn 0: read small.js (confirmed), unbounded read big1.js (denied deny_range), voluntary bounded read big2.js (1b_guided)
    {
      type: 'assistant',
      timestamp: iso(11),
      message: {
        id: 'm0',
        usage: { input_tokens: 2000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 10000, output_tokens: 200 },
        content: [
          { type: 'tool_use', id: 'c_small_1', name: 'Read', input: { file_path: '/repo/small.js', offset: 1, limit: 30 } },
          { type: 'tool_use', id: 'c_big1_deny', name: 'Read', input: { file_path: '/repo/big1.js' } },
          { type: 'tool_use', id: 'c_big2_vol', name: 'Read', input: { file_path: '/repo/big2.js', offset: 1, limit: 100 } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: iso(12),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c_small_1', content: smallText, toolUseResult: { file: { startLine: 1, numLines: 30, totalLines: 30 } } },
          {
            type: 'tool_result',
            tool_use_id: 'c_big1_deny',
            is_error: true,
            content: '[token-governor] big1.js is 90000 bytes (1500 lines). Pass explicit offset and limit (max 600-line span, e.g. offset: 1, limit: 600) or narrow target lines with Grep first.',
          },
          { type: 'tool_result', tool_use_id: 'c_big2_vol', content: big2Slice, toolUseResult: { file: { startLine: 1, numLines: 100, totalLines: 1500 } } },
        ],
      },
    },
    // Turn 1: retry-only turn calling Read on denied big1.js -> incurs Tier 1c retry tax + enters 1b_enforced
    {
      type: 'assistant',
      timestamp: iso(13),
      message: {
        id: 'm1',
        usage: { input_tokens: 500, cache_creation_input_tokens: 300, cache_read_input_tokens: 15000, output_tokens: 90 },
        content: [
          { type: 'tool_use', id: 'c_big1_ok', name: 'Read', input: { file_path: '/repo/big1.js', offset: 1, limit: 100 } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: iso(14),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'c_big1_ok', content: big1Slice }],
      },
      toolUseResult: { file: { startLine: 1, numLines: 100, totalLines: 1500 } },
    },
    // Turn 2: duplicate Read on small.js -> deny_dup (Tier 1a on Turn 3)
    {
      type: 'assistant',
      timestamp: iso(15),
      message: {
        id: 'm2',
        usage: { input_tokens: 600, cache_creation_input_tokens: 200, cache_read_input_tokens: 17000, output_tokens: 70 },
        content: [
          { type: 'tool_use', id: 'c_small_dup', name: 'Read', input: { file_path: '/repo/small.js', offset: 1, limit: 30 } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: iso(16),
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'c_small_dup',
          is_error: true,
          content: '[token-governor] Identical content for small.js (lines 1-30, SHA-256 aabbccdd, unchanged on disk) is already in active context. Reuse it directly instead of re-reading.',
        }],
      },
    },
    // Turn 3: surviving turn after deny_dup + both 1b_enforced and 1b_guided
    {
      type: 'assistant',
      timestamp: iso(17),
      message: {
        id: 'm3',
        usage: { input_tokens: 400, cache_creation_input_tokens: 100, cache_read_input_tokens: 18000, output_tokens: 60 },
        content: [{ type: 'text', text: 'Complete' }],
      },
    },
  ];
  const govConv = E.analyzeConversation(govRecs, { convId: 'cl-gov', bytesPerToken: 4 });
  const ev1a = govConv.events.filter((e) => e.tier === '1a');
  const ev1bEnf = govConv.events.filter((e) => e.tier === '1b' && e.enforced === true);
  const ev1bGuide = govConv.events.filter((e) => e.tier === '1b' && e.enforced === false);
  const ev1c = govConv.events.filter((e) => e.tier === '1c');
  assert.ok(ev1a.length > 0 && ev1a[0].uncached > 0, 'Tier 1a savings credited on surviving turn after deny_dup');
  assert.ok(ev1bEnf.length > 0 && ev1bEnf.some((e) => e.uncached > 0 || e.cached > 0), 'Tier 1b_enforced credited after deny_range');
  assert.ok(ev1bGuide.length > 0 && ev1bGuide.some((e) => e.uncached > 0 || e.cached > 0), 'Tier 1b_guided credited on voluntary bounded read of >600-line file');
  assert.equal(ev1c.length, 1, 'Tier 1c retry tax charged on retry-only Read turn');
  assert.equal(ev1c[0].uncached, -800);
  assert.equal(ev1c[0].cached, -15000);
  assert.equal(ev1c[0].retryOutput, -90);

  // 3. Ungoverned pre-plugin Claude conversation receives 0 savings credit
  const ungovRecs = [
    { type: 'user', timestamp: iso(20), message: { role: 'user', content: 'Check big file' } },
    {
      type: 'assistant',
      timestamp: iso(21),
      message: {
        id: 'u0',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 8000, output_tokens: 100 },
        content: [{ type: 'tool_use', id: 'u_r1', name: 'Read', input: { file_path: '/repo/big2.js', offset: 1, limit: 100 } }],
      },
    },
    {
      type: 'user',
      timestamp: iso(22),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u_r1', content: big2Slice }] },
      toolUseResult: { file: { startLine: 1, numLines: 100, totalLines: 1500 } },
    },
    {
      type: 'assistant',
      timestamp: iso(23),
      message: {
        id: 'u1',
        usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 10000, output_tokens: 80 },
        content: [{ type: 'text', text: 'Done' }],
      },
    },
  ];
  const ungovConv = E.analyzeConversation(ungovRecs, { convId: 'cl-ungov', bytesPerToken: 4 });
  const ungovTree = E.analyzeTree(
    { rootId: 'cl-ungov', members: ['cl-ungov'], parentOf: {} },
    new Map([['cl-ungov', ungovConv]]),
  );
  assert.equal(ungovTree.isGoverned, false, 'ungoverned Claude session has isGoverned === false');
  assert.equal(ungovTree.events.length, 0, 'ungoverned Claude session earns 0 savings events');
  const ungovAgg = E.aggregate([{ tree: ungovTree, turns: ungovTree.turns, events: ungovTree.events }], 3);
  assert.equal(ungovAgg.saved, 0, 'ungoverned Claude session earns 0 saved tokens');

  // 4. Governance detection across attachment, system.hookAdditionalContext, user.hookText, and namespaced Agent subagents
  const govAttachment = E.extractConversation([
    { type: 'attachment', attachment: { type: 'hook_additional_context', content: '[token-governor] Active' } },
  ], { convId: 'g-att' });
  assert.equal(govAttachment.hasTokenGovernorSystemNotice, true, 'attachment hook_additional_context marks governance');

  const govSystem = E.extractConversation([
    { type: 'system', hookAdditionalContext: '[token-governor] SessionStart guide' },
  ], { convId: 'g-sys' });
  assert.equal(govSystem.hasTokenGovernorSystemNotice, true, 'system.hookAdditionalContext marks governance');

  const govUserHook = E.extractConversation([
    { type: 'user', hookText: '[token-governor] 80K notice', message: { role: 'user', content: 'Continue' } },
  ], { convId: 'g-usr' });
  assert.equal(govUserHook.hasTokenGovernorSystemNotice, true, 'user.hookText marks governance');

  const parentId = 'sess-parent-1';
  const agentRecs = [
    {
      type: 'assistant',
      timestamp: iso(30),
      message: {
        id: 'ma1',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 65000, output_tokens: 100 },
        content: [
          { type: 'tool_use', id: 'ag_1', name: 'Agent', input: { subagent_type: 'token-governor:lean-worker', prompt: 'edit' } },
          { type: 'tool_use', id: 'ag_2', name: 'Agent', input: { subagent_type: 'token-governor:lean-auditor', prompt: 'audit' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: iso(31),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'ag_1', content: 'done', toolUseResult: { agentId: 'wk01' } },
          { type: 'tool_result', tool_use_id: 'ag_2', content: 'audited', toolUseResult: { agentId: 'au02' } },
        ],
      },
    },
  ];
  const exAgent = E.extractConversation(agentRecs, { convId: parentId });
  const wkChildId = E.makeClaudeSubagentConvId(parentId, 'wk01');
  const auChildId = E.makeClaudeSubagentConvId(parentId, 'au02');
  assert.equal(wkChildId, `${parentId}--agent-wk01`);
  assert.equal(auChildId, `${parentId}--agent-au02`);
  assert.ok(exAgent.childRefs.includes(wkChildId));
  assert.ok(exAgent.childRefs.includes(auChildId));
  assert.equal(exAgent.childTypes[wkChildId], 'lean-worker');
  assert.equal(exAgent.childTypes[auChildId], 'lean-auditor');
  const agentTree = E.analyzeTree(
    { rootId: parentId, members: [parentId], parentOf: {} },
    new Map([[parentId, E.analyzeConversation(agentRecs, { convId: parentId })]]),
  );
  assert.equal(agentTree.hasLeanSubagent, true);
  assert.equal(agentTree.isGoverned, true);
});

test('Claude indexer discovery, isolation, symlink rejection, and zero fs.watch on Claude roots', async (t) => {
  const Idx = require('../dashboard/indexer');
  assert.deepEqual(
    Idx.defaultClaudeProjectsRoots(),
    [path.join(os.homedir(), '.claude', 'projects')],
    'defaultClaudeProjectsRoots targets ~/.claude/projects',
  );

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-idx-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const tmpBrain = path.join(tmp, 'brain');
  const tmpClaude = path.join(tmp, 'claude-projects');
  const tmpTel = path.join(tmp, 'telemetry');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpClaude, { recursive: true });
  fs.mkdirSync(tmpTel, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Backward-compatible isolation: passing only brainRoots must NOT scan ~/.claude/projects
  const agConv = '11111111-1111-4111-8111-111111111111';
  const agLogs = path.join(tmpBrain, agConv, '.system_generated', 'logs');
  fs.mkdirSync(agLogs, { recursive: true });
  fs.writeFileSync(path.join(agLogs, 'transcript_full.jsonl'), JSON.stringify(planner(1, 10, { input: 5000 })) + '\n', 'utf8');

  const isolatedIdx = createIndexer({ brainRoots: [tmpBrain], telemetryDir: null, watchTelemetry: false });
  await isolatedIdx.start();
  try {
    const convs = isolatedIdx.listConversations();
    assert.equal(convs.length, 1);
    assert.equal(convs[0].convId, agConv);
    assert.equal(convs.some((c) => c.env === 'claude'), false, 'brainRoots-only indexer must not scan ~/.claude/projects');
  } finally {
    isolatedIdx.stop();
  }

  // Valid Claude main session + subagent + symlink decoys
  const projDir = path.join(tmpClaude, 'demo-proj');
  const sessId = 'sess-main-001';
  const subDir = path.join(projDir, sessId, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, `${sessId}.jsonl`),
    JSON.stringify({
      type: 'assistant',
      timestamp: iso(10),
      message: { id: 'cm1', usage: { input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 10000, output_tokens: 50 }, content: [{ type: 'text', text: 'ok' }] },
    }) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(subDir, 'agent-sub01.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: iso(11),
      message: { id: 'cs1', usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 8000, output_tokens: 40 }, content: [{ type: 'text', text: 'sub ok' }] },
    }) + '\n',
    'utf8',
  );

  // Symlinked project dir decoy
  const symProjTarget = path.join(outsideDir, 'sym-proj-target');
  fs.mkdirSync(symProjTarget, { recursive: true });
  fs.writeFileSync(
    path.join(symProjTarget, 'sess-sym-dir.jsonl'),
    JSON.stringify({ type: 'assistant', timestamp: iso(12), message: { id: 'sd1', usage: { input_tokens: 100, output_tokens: 10 }, content: [] } }) + '\n',
    'utf8',
  );
  let linkedProjDir = true;
  try {
    fs.symlinkSync(symProjTarget, path.join(tmpClaude, 'sym-proj'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch { linkedProjDir = false; }

  // Symlinked session file & subagent file decoys
  const outsideFile = path.join(outsideDir, 'ext.jsonl');
  fs.writeFileSync(
    outsideFile,
    JSON.stringify({ type: 'assistant', timestamp: iso(13), message: { id: 'sf1', usage: { input_tokens: 100, output_tokens: 10 }, content: [] } }) + '\n',
    'utf8',
  );
  let linkedSessionFile = true;
  try { fs.symlinkSync(outsideFile, path.join(projDir, 'sess-sym-file.jsonl'), 'file'); } catch { linkedSessionFile = false; }
  let linkedSubFile = true;
  try { fs.symlinkSync(outsideFile, path.join(subDir, 'agent-symsub.jsonl'), 'file'); } catch { linkedSubFile = false; }

  const watchedPaths = [];
  const fsSpy = {
    ...fs,
    watch(p, ...rest) {
      watchedPaths.push(String(p));
      return fs.watch(p, ...rest);
    },
  };

  const clIdx = createIndexer({
    fs: fsSpy,
    brainRoots: [],
    claudeProjectsRoots: [tmpClaude],
    telemetryDir: tmpTel,
    watchTelemetry: true,
  });
  await clIdx.start();
  try {
    const convs = clIdx.listConversations();
    const ids = convs.map((c) => c.convId);
    assert.ok(ids.includes(sessId), 'discovers main Claude session');
    assert.ok(ids.includes(`${sessId}--agent-sub01`), 'discovers Claude subagent session');
    if (linkedProjDir) assert.equal(ids.includes('sess-sym-dir'), false, 'rejects symlinked Claude project dir');
    if (linkedSessionFile) assert.equal(ids.includes('sess-sym-file'), false, 'rejects symlinked Claude session file');
    if (linkedSubFile) assert.equal(ids.includes(`${sessId}--agent-symsub`), false, 'rejects symlinked Claude subagent file');
    const trees = clIdx.getTrees();
    assert.equal(trees.length, 1, 'main session and subagent linked into single tree');
    assert.equal(trees[0].rootId, sessId);
    assert.ok(trees[0].members.includes(`${sessId}--agent-sub01`));
    assert.equal(watchedPaths.length, 1, 'fs.watch attached only to telemetryDir');
    assert.equal(path.resolve(watchedPaths[0]), path.resolve(tmpTel));
    assert.equal(watchedPaths.some((p) => path.resolve(p) === path.resolve(tmpClaude)), false, 'never attaches fs.watch to Claude roots');
  } finally {
    clIdx.stop();
  }
});

test('Claude normalizeClaudeWorkspace parity with Antigravity and merged cross-platform dashboard payloads + CLI', async (t) => {
  const Idx = require('../dashboard/indexer');
  const TgAgy = require('../plugins/token-governor/scripts/token-governor.js');

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-ws-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'sample-repo');
  const nestedDir = path.join(repoDir, 'packages', 'core');
  const worktreeDir = path.join(repoDir, '.claude', 'worktrees', 'feat-branch', 'packages', 'core');
  const plainDir = path.join(tmp, 'plain-folder');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });

  const sentinelTmp = process.platform === 'win32' ? 'Z:\\__tg_no_tmp__' : '/__tg_no_tmp__';
  assert.equal(Idx.normalizeClaudeWorkspace(worktreeDir), repoDir, 'strips .claude/worktrees/<slug> back to parent repo');
  assert.equal(Idx.normalizeClaudeWorkspace(nestedDir), repoDir, 'walks nested subdir up to .git root');
  assert.equal(Idx.normalizeClaudeWorkspace(plainDir), plainDir, 'preserves non-git safe directory');

  // Verify exact projId/projName parity on non-system, non-tmp synthetic workspace (works on Windows where os.tmpdir includes AppData)
  const synRepo = '/opt/mock-work/sample-repo';
  const synNested = '/opt/mock-work/sample-repo/packages/core';
  const synWorktree = '/opt/mock-work/sample-repo/.claude/worktrees/feat-branch/packages/core';
  const synPlain = '/opt/mock-work/plain-folder';
  const mockDirStat = { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
  const mockFs = {
    lstatSync(p) {
      if (p === '/opt/mock-work/sample-repo/.git') return mockDirStat;
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    realpathSync(p) { return p; },
  };
  mockFs.realpathSync.native = (p) => p;
  const synOpts = { platform: 'linux', fs: mockFs, homedir: '/home/dev', tmpdir: '/tmp' };
  const idRoot = TgAgy.resolveSafeProjectIdentity(synRepo, synOpts);
  const idWorktree = TgAgy.resolveSafeProjectIdentity(Idx.normalizeClaudeWorkspace(synWorktree, synOpts), synOpts);
  const idSubdir = TgAgy.resolveSafeProjectIdentity(Idx.normalizeClaudeWorkspace(synNested, synOpts), synOpts);
  const idPlain = TgAgy.resolveSafeProjectIdentity(Idx.normalizeClaudeWorkspace(synPlain, synOpts), synOpts);
  assert.notEqual(idRoot.projId, 'unassigned');
  assert.equal(idRoot.projName, 'sample-repo');
  assert.deepEqual(idWorktree, idRoot, 'worktree projId/projName matches Antigravity repo identity');
  assert.deepEqual(idSubdir, idRoot, 'subdir projId/projName matches Antigravity repo identity');
  assert.notEqual(idPlain.projId, 'unassigned');
  assert.equal(idPlain.projName, 'plain-folder');

  // AppData, Temp, and .claude internals -> UNASSIGNED
  const mockAppData = process.platform === 'win32' ? 'D:\\MockHome\\AppData\\Local\\tool' : '/mock/AppData/Local/tool';
  assert.deepEqual(TgAgy.resolveSafeProjectIdentity(mockAppData), E.UNASSIGNED);
  assert.deepEqual(TgAgy.resolveSafeProjectIdentity(path.join(os.tmpdir(), 'some-scratch')), E.UNASSIGNED);

  // End-to-end merged project across Antigravity + Claude Code using real repo root (outside os.tmpdir)
  const realRepoRoot = path.resolve(__dirname, '..');
  const expectedRealIdent = TgAgy.resolveSafeProjectIdentity(realRepoRoot);
  const useCustomIdent = expectedRealIdent.projId === 'unassigned';
  const targetWs = useCustomIdent ? repoDir : realRepoRoot;
  const expectedIdent = useCustomIdent ? idRoot : expectedRealIdent;

  const tmpBrain = path.join(tmp, 'brain');
  const tmpClaude = path.join(tmp, 'claude');
  const agConvId = '22222222-2222-4222-8222-222222222222';
  const agLogs = path.join(tmpBrain, agConvId, '.system_generated', 'logs');
  fs.mkdirSync(agLogs, { recursive: true });
  const agFile = path.join(targetWs, 'big.js');
  const agLines = listing(1, 100, 1400, () => 'a'.repeat(50));
  fs.writeFileSync(
    path.join(agLogs, 'transcript_full.jsonl'),
    [
      planner(1, 10, { input: 10000, calls: [readCall(agFile, 1, 100)] }),
      generic(2, 11, agLines),
      { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: iso(12), content: '[token-governor] active' },
      planner(4, 13, { input: 2000, cacheRead: 12000 }),
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );

  // Claude governed session (worktree cwd -> merges into same project) + Claude ungoverned no-read session + internal .claude cwd session
  const clProjDir = path.join(tmpClaude, 'merged-proj');
  fs.mkdirSync(clProjDir, { recursive: true });
  const clWorktreeCwd = path.join(targetWs, '.claude', 'worktrees', 'wt-merge', 'src');
  const clLines = Array.from({ length: 100 }, (_, i) => `${i + 1}\t${'c'.repeat(50)}`).join('\n');
  fs.writeFileSync(
    path.join(clProjDir, 'cl-gov-1.jsonl'),
    [
      { type: 'attachment', timestamp: iso(20), attachment: { type: 'hook_additional_context', content: '[token-governor] SessionStart' } },
      {
        type: 'assistant',
        timestamp: iso(21),
        cwd: clWorktreeCwd,
        message: {
          id: 'cm_g1',
          usage: { input_tokens: 2000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 100 },
          content: [{ type: 'tool_use', id: 'tu_cl_1', name: 'Read', input: { file_path: agFile, offset: 1, limit: 100 } }],
        },
      },
      {
        type: 'user',
        timestamp: iso(22),
        cwd: clWorktreeCwd,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_cl_1', content: clLines }] },
        toolUseResult: { file: { startLine: 1, numLines: 100, totalLines: 1400 } },
      },
      {
        type: 'assistant',
        timestamp: iso(23),
        cwd: clWorktreeCwd,
        message: {
          id: 'cm_g2',
          usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 13000, output_tokens: 80 },
          content: [{ type: 'text', text: 'done' }],
        },
      },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
  // Ungoverned Claude session with 0 reads in same project
  fs.writeFileSync(
    path.join(clProjDir, 'cl-noread-2.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: iso(25),
      cwd: targetWs,
      message: { id: 'cm_nr', usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 50 }, content: [{ type: 'text', text: 'hi' }] },
    }) + '\n',
    'utf8',
  );
  // Internal .claude dir cwd -> UNASSIGNED
  const internalClaudeCwd = process.platform === 'win32' ? 'D:\\MockRoot\\.claude\\projects\\internal' : '/mock-root/.claude/projects/internal';
  fs.writeFileSync(
    path.join(clProjDir, 'cl-internal-3.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: iso(26),
      cwd: internalClaudeCwd,
      message: { id: 'cm_int', usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 20 }, content: [{ type: 'text', text: 'internal' }] },
    }) + '\n',
    'utf8',
  );

  const idxOpts = {
    brainRoots: [tmpBrain],
    claudeProjectsRoots: [tmpClaude],
    telemetryDir: null,
    watchTelemetry: false,
    now: () => TS0 + 60 * 1000,
  };
  if (useCustomIdent) {
    idxOpts.resolveIdentity = (ws) => {
      if (typeof ws === 'string' && (ws.replace(/\\/g, '/') + '/').toLowerCase().includes('/.claude/')) {
        return { ...E.UNASSIGNED };
      }
      return TgAgy.resolveSafeProjectIdentity(ws, { fs, tmpdir: sentinelTmp });
    };
  }
  const mergedIdx = createIndexer(idxOpts);
  await mergedIdx.start();
  try {
    const projsPayload = S.buildProjectsPayload(mergedIdx, TS0 + 60 * 1000);
    const mergedProj = projsPayload.projects.find((p) => p.projId === expectedIdent.projId);
    assert.ok(mergedProj, 'merged project present in buildProjectsPayload');
    assert.equal(mergedProj.projName, expectedIdent.projName);
    assert.equal(mergedProj.treeCount, 3, 'Antigravity + 2 Claude trees merged under single project');
    const unassignedProj = projsPayload.projects.find((p) => p.projId === 'unassigned');
    assert.ok(unassignedProj, '.claude internal cwd falls back to unassigned');

    const snapReads = S.buildSnapshotPayload(mergedIdx, S.parseQueryParams(new URLSearchParams('cohort=has_reads&window=all')), TS0 + 60 * 1000);
    assert.equal(snapReads.overall.treeCount, 2, 'cohort=has_reads includes both Antigravity and Claude read sessions');
    const snapGov = S.buildSnapshotPayload(mergedIdx, S.parseQueryParams(new URLSearchParams('cohort=governed&window=all')), TS0 + 60 * 1000);
    assert.equal(snapGov.overall.treeCount, 2, 'cohort=governed includes both governed sessions');
    assert.ok(snapGov.kpis.totalSavedTokens > 0, 'governed snapshot reports positive combined savings');
    const snapAll = S.buildSnapshotPayload(mergedIdx, S.parseQueryParams(new URLSearchParams('cohort=all&window=all')), TS0 + 60 * 1000);
    assert.equal(snapAll.overall.treeCount, 4, 'cohort=all includes all 4 trees');
  } finally {
    mergedIdx.stop();
  }

  // parseCliArgs --claude-root support
  const parsedCli = S.parseCliArgs(['--claude-root', '/cl/a', '--claude-root', '/cl/b', '--once']);
  assert.deepEqual(parsedCli.claudeProjectsRoots, ['/cl/a', '/cl/b']);
  assert.equal(parsedCli.once, true);
  assert.throws(() => S.parseCliArgs(['--claude-root']), /Missing --claude-root path/);
});

test('Claude telemetry callId & subagent convId matching + ingestTelemetryOnce auto-discovery', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-tel-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const tmpClaude = path.join(tmp, 'claude');
  const tmpTel = path.join(tmp, 'tel');
  fs.mkdirSync(tmpClaude, { recursive: true });
  fs.mkdirSync(tmpTel, { recursive: true });

  const idx = createIndexer({
    brainRoots: [],
    claudeProjectsRoots: [tmpClaude],
    telemetryDir: tmpTel,
    watchTelemetry: false,
    now: () => TS0 + 120 * 1000,
  });
  await idx.start();
  try {
    assert.equal(idx.listConversations().length, 0);

    // Write brand-new Claude main session + subagent AFTER start()
    const projDir = path.join(tmpClaude, 'tel-proj');
    const sessId = 'sess-tel-live';
    const subDir = path.join(projDir, sessId, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    const lines50 = Array.from({ length: 50 }, (_, i) => `${i + 1}\t${'z'.repeat(48)}`).join('\n');
    fs.writeFileSync(
      path.join(projDir, `${sessId}.jsonl`),
      [
        {
          type: 'assistant',
          timestamp: iso(30),
          message: {
            id: 'tm1',
            usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 10000, output_tokens: 80 },
            content: [
              { type: 'tool_use', id: 'toolu_big', name: 'Read', input: { file_path: '/w/big.js', offset: 1, limit: 50 } },
              { type: 'tool_use', id: 'toolu_small', name: 'Read', input: { file_path: '/w/small.js', offset: 1, limit: 50 } },
            ],
          },
        },
        {
          type: 'user',
          timestamp: iso(31),
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_big', content: lines50, toolUseResult: { file: { startLine: 1, numLines: 50, totalLines: 2000 } } },
              { type: 'tool_result', tool_use_id: 'toolu_small', content: lines50, toolUseResult: { file: { startLine: 1, numLines: 50, totalLines: 80 } } },
            ],
          },
        },
        {
          type: 'assistant',
          timestamp: iso(32),
          message: { id: 'tm2', usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 13000, output_tokens: 40 }, content: [{ type: 'text', text: 'ok' }] },
        },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    fs.writeFileSync(
      path.join(subDir, 'agent-sub9.jsonl'),
      [
        {
          type: 'assistant',
          timestamp: iso(33),
          message: {
            id: 'ts1',
            usage: { input_tokens: 800, cache_creation_input_tokens: 0, cache_read_input_tokens: 9000, output_tokens: 50 },
            content: [{ type: 'tool_use', id: 'toolu_sub_big', name: 'Read', input: { file_path: '/w/sub-big.js', offset: 1, limit: 50 } }],
          },
        },
        {
          type: 'user',
          timestamp: iso(34),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sub_big', content: lines50 }] },
          toolUseResult: { file: { startLine: 1, numLines: 50, totalLines: 1800 } },
        },
        {
          type: 'assistant',
          timestamp: iso(35),
          message: { id: 'ts2', usage: { input_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 11000, output_tokens: 30 }, content: [{ type: 'text', text: 'sub done' }] },
        },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    const subConvId = `${sessId}--agent-sub9`;
    fs.writeFileSync(
      path.join(tmpTel, 'events-2026-12.jsonl'),
      [
        {
          v: 1, ts: TS0 + 31000, ev: 'confirm_read', convId: sessId, callId: 'toolu_small', stepIdx: null,
          projId: 'abcdef0123456789', projName: 'tel-demo', fullBytes: 5000, bin: 0, ext: '.js',
          bounded: 1, startLine: 1, endLine: 50, byteOff: -1, sub: 0,
        },
        {
          v: 1, ts: TS0 + 31500, ev: 'confirm_read', convId: sessId, callId: 'toolu_big', stepIdx: null,
          projId: 'abcdef0123456789', projName: 'tel-demo', fullBytes: 100000, bin: 0, ext: '.js',
          bounded: 1, startLine: 1, endLine: 50, byteOff: -1, sub: 0,
        },
        {
          v: 1, ts: TS0 + 34000, ev: 'confirm_read', convId: subConvId, callId: 'toolu_sub_big', stepIdx: null,
          projId: 'abcdef0123456789', projName: 'tel-demo', fullBytes: 90000, bin: 0, ext: '.js',
          bounded: 1, startLine: 1, endLine: 50, byteOff: -1, sub: 1,
        },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    const changed = idx.ingestTelemetryOnce();
    assert.ok(changed.includes(sessId), 'ingestTelemetryOnce auto-discovers new Claude main session');
    assert.ok(changed.includes(subConvId), 'ingestTelemetryOnce auto-discovers new Claude subagent');

    const trees = idx.getTrees();
    assert.equal(trees.length, 1);
    assert.equal(trees[0].isGoverned, true);
    assert.equal(trees[0].project.projName, 'tel-demo');
    const main1b = trees[0].events.filter((e) => e.tier === '1b' && e.convId === sessId);
    const sub1b = trees[0].events.filter((e) => e.tier === '1b' && e.convId === subConvId);
    assert.equal(main1b.length, 1, 'callId matches big.js (100KB) and excludes small.js (5KB) even with stepIdx: null');
    assert.ok(main1b[0].uncached > 0);
    assert.equal(sub1b.length, 1, 'subagent convId matches subagent telemetry');
    assert.ok(sub1b[0].uncached > 0);
  } finally {
    idx.stop();
  }
});

test('Claude 1d header-shedding baseline stays isolated from Antigravity ide and cli medians', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-1d-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ideBrain = path.join(tmp, 'antigravity', 'brain');
  const cliBrain = path.join(tmp, 'antigravity-cli', 'brain');
  const claudeRoot = path.join(tmp, 'claude');

  const writeAg = (brainDir, convId, recs) => {
    const dir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  };

  // IDE parent spawns research (25000) and lean-auditor (14000) -> expected 1d save = 11000
  const ideParent = '33333333-3333-4333-8333-333333333331';
  const ideRes = '33333333-3333-4333-8333-333333333332';
  const ideLean = '33333333-3333-4333-8333-333333333333';
  writeAg(ideBrain, ideParent, [
    planner(1, 10, {
      input: 120000,
      calls: [
        { name: 'invoke_subagent', args: { TypeName: 'research' } },
        { name: 'invoke_subagent', args: { TypeName: 'lean-auditor' } },
      ],
    }),
    generic(2, 11, JSON.stringify({ conversationId: ideRes })),
    generic(3, 12, JSON.stringify({ conversationId: ideLean })),
  ]);
  writeAg(ideBrain, ideRes, [planner(1, 11, { input: 25000 })]);
  writeAg(ideBrain, ideLean, [planner(1, 12, { input: 14000 })]);

  // CLI parent spawns lean-auditor (14000) with NO cli research baseline -> expected 1d save = 0
  const cliParent = '44444444-4444-4444-8444-444444444441';
  const cliLean = '44444444-4444-4444-8444-444444444442';
  writeAg(cliBrain, cliParent, [
    planner(1, 15, { input: 120000, calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-auditor' } }] }),
    generic(2, 16, JSON.stringify({ conversationId: cliLean })),
  ]);
  writeAg(cliBrain, cliLean, [planner(1, 16, { input: 14000 })]);

  // Claude parent spawns research (99000) and lean-auditor (15000) -> claude save = 84000, must NOT contaminate ide/cli
  const clProj = path.join(claudeRoot, 'iso-proj');
  const clSess = 'sess-iso-1';
  const clSubDir = path.join(clProj, clSess, 'subagents');
  fs.mkdirSync(clSubDir, { recursive: true });
  fs.writeFileSync(
    path.join(clProj, `${clSess}.jsonl`),
    [
      {
        type: 'assistant',
        timestamp: iso(20),
        message: {
          id: 'iso_p1',
          usage: { input_tokens: 120000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 },
          content: [
            { type: 'tool_use', id: 'a_res', name: 'Agent', input: { subagent_type: 'research' } },
            { type: 'tool_use', id: 'a_aud', name: 'Agent', input: { subagent_type: 'token-governor:lean-auditor' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: iso(21),
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'a_res', content: 'ok', toolUseResult: { agentId: 'r1' } },
            { type: 'tool_result', tool_use_id: 'a_aud', content: 'ok', toolUseResult: { agentId: 'l1' } },
          ],
        },
      },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(clSubDir, 'agent-r1.jsonl'),
    JSON.stringify({ type: 'assistant', timestamp: iso(21), message: { id: 'cr1', usage: { input_tokens: 99000, output_tokens: 50 }, content: [] } }) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(clSubDir, 'agent-l1.jsonl'),
    JSON.stringify({ type: 'assistant', timestamp: iso(22), message: { id: 'cl1', usage: { input_tokens: 15000, output_tokens: 50 }, content: [] } }) + '\n',
    'utf8',
  );

  const idx = createIndexer({
    brainRoots: [{ path: ideBrain, env: 'ide' }, { path: cliBrain, env: 'cli' }],
    claudeProjectsRoots: [claudeRoot],
    telemetryDir: null,
    watchTelemetry: false,
  });
  await idx.start();
  try {
    const trees = idx.getTrees();
    const tIde = trees.find((tr) => tr.rootId === ideParent);
    const tCli = trees.find((tr) => tr.rootId === cliParent);
    const tCl = trees.find((tr) => tr.rootId === clSess);
    assert.ok(tIde && tCli && tCl);

    const ide1d = tIde.events.filter((e) => e.tier === '1d');
    assert.equal(ide1d.length, 1);
    assert.equal(ide1d[0].uncached, 11000, 'ide 1d uses ide median (25000 - 14000), uncontaminated by Claude 99000');

    const cli1d = tCli.events.filter((e) => e.tier === '1d');
    assert.equal(cli1d.length, 0, 'cli 1d remains 0 when cli has no local research baseline');

    const cl1d = tCl.events.filter((e) => e.tier === '1d');
    assert.equal(cl1d.length, 1);
    assert.equal(cl1d[0].uncached, 84000, 'claude 1d uses claude median (99000 - 15000)');
  } finally {
    idx.stop();
  }
});

test('Claude backgroundBackfill drains cold transcripts asynchronously and stop() cancels cleanly', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-bg-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const claudeRoot = path.join(tmp, 'claude');
  const projDir = path.join(claudeRoot, 'bg-proj');
  fs.mkdirSync(projDir, { recursive: true });

  const oldDate = new Date(TS0 - 6 * 60 * 60 * 1000);
  const totalFiles = 24;
  for (let i = 0; i < totalFiles; i++) {
    const fp = path.join(projDir, `cold-sess-${String(i).padStart(2, '0')}.jsonl`);
    fs.writeFileSync(
      fp,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(oldDate.getTime() + i * 1000).toISOString(),
        message: { id: `bgm_${i}`, usage: { input_tokens: 1000 + i, cache_read_input_tokens: 2000, output_tokens: 50 }, content: [{ type: 'text', text: 'cold' }] },
      }) + '\n',
      'utf8',
    );
    fs.utimesSync(fp, oldDate, oldDate);
  }

  // (a) Full async drain completes and notifies onChange
  const notified = [];
  const idxDrain = createIndexer({
    brainRoots: [],
    claudeProjectsRoots: [claudeRoot],
    telemetryDir: null,
    watchTelemetry: false,
    backgroundBackfill: true,
    initialBackfillBytes: 1,
    now: () => TS0,
    onChange: (ids) => notified.push(...ids),
  });
  await idxDrain.start();
  try {
    const immediateCount = idxDrain.listConversations().length;
    assert.ok(immediateCount < totalFiles, `expected cold Claude files deferred (loaded ${immediateCount}/${totalFiles})`);
    const deadline = Date.now() + 2000;
    while (idxDrain.listConversations().length < totalFiles && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(idxDrain.listConversations().length, totalFiles, 'all cold Claude transcripts drained asynchronously');
    assert.ok(notified.length >= totalFiles, 'onChange fired for initial and drained conversations');
  } finally {
    idxDrain.stop();
  }

  // (b) stop() cancels pending background drain cleanly with zero post-stop callbacks or errors
  let postStopCalls = 0;
  let stoppedFlag = false;
  const idxCancel = createIndexer({
    brainRoots: [],
    claudeProjectsRoots: [claudeRoot],
    telemetryDir: null,
    watchTelemetry: false,
    backgroundBackfill: true,
    initialBackfillBytes: 1,
    now: () => TS0,
    onChange: () => { if (stoppedFlag) postStopCalls += 1; },
  });
  await idxCancel.start();
  assert.ok(idxCancel.listConversations().length < totalFiles, 'queue still pending before stop()');
  stoppedFlag = true;
  idxCancel.stop();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(idxCancel.isRunning(), false);
  assert.equal(idxCancel.listConversations().length, 0);
  assert.equal(postStopCalls, 0, 'no background drain notifications fire after stop()');
});

test('Claude non-error Read quoting denial wording stays a normal read; is_error <tool_use_error> denial still classified', async (t) => {
  const quotedBody = [
    'const a = "[token-governor] big.js is 90000 bytes (1800 lines). Pass explicit offset and limit (max 600-line span";',
    'const b = "[token-governor] Identical content for app.js (lines 1-50, SHA-256 deadbeef, unchanged on disk) is already in active context.";',
    'module.exports = { a, b };',
  ];
  const quotedText = quotedBody.map((l, i) => `     ${i + 1}\u2192${l}\n`).join('');
  const benignRecs = [
    { type: 'user', timestamp: iso(40), message: { role: 'user', content: 'Read the fixture' } },
    {
      type: 'assistant',
      timestamp: iso(41),
      message: {
        id: 'q0',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 8000, output_tokens: 100 },
        content: [{ type: 'tool_use', id: 'q_r1', name: 'Read', input: { file_path: '/repo/quoted.js', offset: 1, limit: 3 } }],
      },
    },
    {
      type: 'user',
      timestamp: iso(42),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q_r1', content: quotedText }] },
      toolUseResult: { file: { startLine: 1, numLines: 3, totalLines: 3 } },
    },
    {
      type: 'assistant',
      timestamp: iso(43),
      message: {
        id: 'q1',
        usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 10000, output_tokens: 80 },
        content: [{ type: 'text', text: 'Done' }],
      },
    },
  ];

  const ex = E.extractConversation(benignRecs, { convId: 'cl-quoted' });
  assert.equal(ex.reads.length, 1);
  assert.equal(ex.reads[0].outcome, 'read', 'non-error Read quoting denial strings is a normal read');
  assert.equal(ex.reads[0].denial, null);

  const conv = E.analyzeConversation(benignRecs, { convId: 'cl-quoted', bytesPerToken: 4 });
  const tree = E.analyzeTree(
    { rootId: 'cl-quoted', members: ['cl-quoted'], parentOf: {} },
    new Map([['cl-quoted', conv]]),
  );
  assert.equal(tree.isGoverned, false, 'quoted denial text must not mark the session governed');
  assert.equal(tree.events.length, 0, 'ungoverned quoted-text session earns 0 savings events');
  const agg = E.aggregate([{ tree, turns: tree.turns, events: tree.events }], 3);
  assert.equal(agg.saved, 0, 'ungoverned quoted-text session earns 0 saved tokens');

  // is_error: true wrapped in <tool_use_error> with a PreToolUse hook prefix IS a deny_range.
  const errRecs = [
    benignRecs[0],
    {
      type: 'assistant',
      timestamp: iso(41),
      message: {
        id: 'e0',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 8000, output_tokens: 100 },
        content: [{ type: 'tool_use', id: 'e_r1', name: 'Read', input: { file_path: '/repo/big.js' } }],
      },
    },
    {
      type: 'user',
      timestamp: iso(42),
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'e_r1',
          is_error: true,
          content: '<tool_use_error>PreToolUse:Read hook error: [token-governor] big.js is 90000 bytes (1800 lines). Pass explicit offset and limit (max 600-line span, e.g. offset: 1, limit: 600) or narrow target lines with Grep first.</tool_use_error>',
        }],
      },
    },
  ];
  const exErr = E.extractConversation(errRecs, { convId: 'cl-err' });
  assert.equal(exErr.reads.length, 1);
  assert.equal(exErr.reads[0].outcome, 'deny_range', 'is_error <tool_use_error> hook denial is deny_range');
  assert.equal(exErr.reads[0].denial.fileName, 'big.js');
  assert.equal(exErr.reads[0].denial.fullBytes, 90000);
  assert.equal(E.stripErrorWrappers('<tool_use_error>PreToolUse:Read hook error: x y</tool_use_error>'), 'x y');
  assert.equal(E.stripErrorWrappers('tool call denied by pre-tool hook: z'), 'z', 'Antigravity wrapper stripping preserved');

  // Indexer compaction: non-error Read stores no denialText; error denial is stored (bounded).
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-quoted-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'claude', 'demo-proj');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'sess-quoted.jsonl'), benignRecs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(projDir, 'sess-errden.jsonl'), errRecs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const seen = new Map();
  const idx = createIndexer({
    brainRoots: [],
    claudeProjectsRoots: [path.join(tmp, 'claude')],
    telemetryDir: null,
    watchTelemetry: false,
    analyzeConversation: (records, opts) => {
      seen.set(opts && opts.convId, records);
      return E.analyzeConversation(records, opts);
    },
  });
  await idx.start();
  try {
    const trees = idx.getTrees();
    const qTree = trees.find((tr) => tr.rootId === 'sess-quoted');
    assert.ok(qTree, 'quoted session indexed');
    assert.equal(qTree.isGoverned, false, 'indexed quoted session stays ungoverned');
    const qRecs = seen.get('sess-quoted') || [];
    const qJson = JSON.stringify(qRecs);
    assert.ok(qRecs.length > 0, 'analyzer received compacted records');
    assert.equal(qJson.includes('denialText'), false, 'compacted non-error Read holds no denialText');
    const eJson = JSON.stringify(seen.get('sess-errden') || []);
    assert.ok(eJson.includes('denialText'), 'compacted is_error denial keeps bounded denialText');
  } finally {
    idx.stop();
  }
});

test('Claude normalizeClaudeWorkspace resolves .. before worktree strip and rejects symlinked/non-marker .git', async (t) => {
  const Idx = require('../dashboard/indexer');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-ws2-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sep = path.sep;
  const repoDir = path.join(tmp, 'trav-repo');
  const plainDir = path.join(tmp, 'plain-folder');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.claude', 'worktrees', 'feat-x'), { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });
  const traversal = [repoDir, '.claude', 'worktrees', 'feat-x', '..', '..', '..', '..', 'plain-folder'].join(sep);
  assert.equal(Idx.normalizeClaudeWorkspace(traversal), plainDir, '.. resolved before stripping the worktree suffix');
  assert.notEqual(Idx.normalizeClaudeWorkspace(traversal), repoDir);
  const inside = [repoDir, '.claude', 'worktrees', 'feat-x', 'sub', '..'].join(sep);
  assert.equal(Idx.normalizeClaudeWorkspace(inside), repoDir, 'worktree path inside repo still maps to repo');

  // Deterministic mock: symlinked .git and a non-file/non-dir .git are not repo markers.
  const mkStat = (o) => ({ isSymbolicLink: () => !!o.link, isDirectory: () => !!o.dir, isFile: () => !!o.file });
  const mkFs = (gitStat) => ({
    lstatSync(p) {
      if (p === '/opt/mock-work/linkrepo/.git') return gitStat;
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  const sub = '/opt/mock-work/linkrepo/src';
  assert.equal(Idx.normalizeClaudeWorkspace(sub, { platform: 'linux', fs: mkFs(mkStat({ link: true })) }), sub, 'symlinked .git rejected');
  assert.equal(Idx.normalizeClaudeWorkspace(sub, { platform: 'linux', fs: mkFs(mkStat({})) }), sub, 'non-dir/non-file .git rejected');
  assert.equal(Idx.normalizeClaudeWorkspace(sub, { platform: 'linux', fs: mkFs(mkStat({ file: true })) }), '/opt/mock-work/linkrepo', '.git file (worktree pointer) accepted');
  // Stripping a worktree at the filesystem root must not yield a bare root.
  assert.notEqual(Idx.normalizeClaudeWorkspace('/.claude/worktrees/x', { platform: 'linux', fs: mkFs(null) }), '/');

  // Real symlinked .git (skip gracefully when symlink creation is not permitted).
  const linkRepo = path.join(tmp, 'link-repo');
  const linkSub = path.join(linkRepo, 'src');
  const gitTarget = path.join(tmp, 'git-target');
  fs.mkdirSync(linkSub, { recursive: true });
  fs.mkdirSync(gitTarget, { recursive: true });
  let linked = true;
  try {
    fs.symlinkSync(gitTarget, path.join(linkRepo, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) linked = false;
    else throw e;
  }
  if (linked) {
    assert.notEqual(Idx.normalizeClaudeWorkspace(linkSub), linkRepo, 'symlinked .git is not accepted as repo root');
    assert.equal(Idx.normalizeClaudeWorkspace(linkSub), linkSub);
  } else {
    t.diagnostic('symlink creation not permitted; real symlink subcase skipped');
  }
});

// Reproduces the Claude hook's deny_dup wording verbatim (see
// plugins/token-governor-claude/scripts/token-governor-claude.js
// buildReadDescriptor rangeLabel variants and the two denyPreRead messages
// in handlePreRead). The hook does not export these builders.
function claudeHookDupMsg(baseName, rangeLabel, sha8, inFlight) {
  return `[token-governor] Identical content for ${baseName} (${rangeLabel}, ` +
    `SHA-256 ${sha8}, unchanged on disk) is already in ${inFlight ? 'flight or ' : ''}active context. ` +
    'Reuse it directly instead of re-reading.';
}

test('codex PR11 A: Claude deny_dup regex parses every hook rangeLabel variant, including parenthesized bounded labels', () => {
  const labels = [
    'lines 1-30 (offset: 1, limit: 30)',
    'offset: 1, limit: ALL',
    'pages 2-2',
    'pages 1-5',
    'offset: invalid_off, limit: invalid_lim',
    'offset: 5, limit: invalid_lim',
  ];
  const names = ['app.js', 'report (final).pdf'];
  for (const name of names) {
    for (const label of labels) {
      for (const inFlight of [false, true]) {
        const msg = claudeHookDupMsg(name, label, 'a1b2c3d4', inFlight);
        for (const wrapped of [msg, `<tool_use_error>PreToolUse:Read hook error: ${msg}</tool_use_error>`]) {
          const d = E.normalizeDenial({ content: wrapped });
          assert.ok(d, `parsed: ${wrapped}`);
          assert.equal(d.kind, 'deny_dup', `deny_dup for ${label} / ${name}`);
          assert.equal(d.sha8, 'a1b2c3d4', `sha8 for ${label} / ${name}`);
          assert.equal(d.citedStep, 'earlier');
        }
      }
    }
  }
  // The exact bounded-read message (offset 1, limit 30) as an is_error tool_result.
  const bounded = claudeHookDupMsg('big.js', 'lines 1-30 (offset: 1, limit: 30)', 'deadbeef', false);
  const recs = [
    { type: 'user', timestamp: iso(1), message: { role: 'user', content: 'go' } },
    {
      type: 'assistant', timestamp: iso(2),
      message: { id: 'pa0', usage: { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 10 },
        content: [{ type: 'tool_use', id: 'pa_r1', name: 'Read', input: { file_path: '/w/big.js', offset: 1, limit: 30 } }] },
    },
    {
      type: 'user', timestamp: iso(3),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'pa_r1', is_error: true, content: `<tool_use_error>PreToolUse:Read hook error: ${bounded}</tool_use_error>` }] },
    },
  ];
  const ex = E.extractConversation(recs, { convId: 'cl-pr11-a' });
  assert.equal(ex.reads.length, 1);
  assert.equal(ex.reads[0].outcome, 'deny_dup');
  assert.equal(ex.reads[0].denial.sha8, 'deadbeef');
});

test('codex PR11 B: Claude PDF page selections are matched when resolving the prior read for 1a', () => {
  const pdf = '/w/manual.pdf';
  const usage = (ctx, out) => ({ input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: ctx, output_tokens: out });
  const pdfResult = (id) => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'PDF file read' }] });
  const denyMsg = claudeHookDupMsg('manual.pdf', 'pages 2-2', 'cafef00d', false);
  const recs = [
    { type: 'user', timestamp: iso(1), message: { role: 'user', content: 'read the manual' } },
    { type: 'assistant', timestamp: iso(2), message: { id: 'pb0', usage: usage(10000, 100),
      content: [{ type: 'tool_use', id: 'pb_r1', name: 'Read', input: { file_path: pdf, pages: '1' } }] } },
    { type: 'user', timestamp: iso(3), message: { role: 'user', content: [pdfResult('pb_r1')] } },
    // page 1 added ~1,000 tokens: 11100 = 10000 + 100 + 1000
    { type: 'assistant', timestamp: iso(4), message: { id: 'pb1', usage: usage(11100, 100),
      content: [{ type: 'tool_use', id: 'pb_r2', name: 'Read', input: { file_path: pdf, pages: '2' } }] } },
    { type: 'user', timestamp: iso(5), message: { role: 'user', content: [pdfResult('pb_r2')] } },
    // page 2 added ~10,000 tokens: 21200 = 11100 + 100 + 10000
    { type: 'assistant', timestamp: iso(6), message: { id: 'pb2', usage: usage(21200, 100),
      content: [{ type: 'tool_use', id: 'pb_r3', name: 'Read', input: { file_path: pdf, pages: '2' } }] } },
    { type: 'user', timestamp: iso(7), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'pb_r3', is_error: true,
      content: `<tool_use_error>PreToolUse:Read hook error: ${denyMsg}</tool_use_error>` }] } },
    { type: 'assistant', timestamp: iso(8), message: { id: 'pb3', usage: usage(21400, 50), content: [{ type: 'text', text: 'done' }] } },
  ];
  const ex = E.extractConversation(recs, { convId: 'cl-pr11-b' });
  assert.equal(ex.reads.length, 3);
  assert.deepEqual(ex.reads.map((r) => r.pages), ['1-1', '2-2', '2-2'], 'pages normalized like the hook');
  const deny = ex.reads[2];
  assert.equal(deny.outcome, 'deny_dup');
  const bpt = 4;
  const denyTok = Math.ceil(deny.denial.denyMsgBytes / bpt);
  const { tokens, bin } = E.duplicateDeltaTokens(ex, deny, bpt, null);
  assert.equal(bin, 1, 'PDF is a binary/media read');
  assert.equal(tokens, 10000 - denyTok, '1a derives from the page-2 context jump (10,000), not page 1 (1,000)');

  // Antigravity reads carry no pages and keep matching exactly as before.
  const ag = E.extractConversation([
    planner(1, 1, { calls: [readCall('/w/a.js', 1, 3)] }),
    generic(2, 2, listing(1, 3, 3, (i) => 'x' + i)),
  ], { convId: 'ag-pr11-b' });
  assert.equal(ag.reads[0].pages, undefined, 'Antigravity read objects are unchanged (no pages field)');
});

test('codex PR11 C: backgroundBackfill defers cold telemetry-referenced Claude transcripts at start() and drains them with telemetry attached', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-telbg-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const claudeRoot = path.join(tmp, 'claude');
  const projDir = path.join(claudeRoot, 'telbg-proj');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const oldMs = TS0 - 6 * 60 * 60 * 1000;
  const oldDate = new Date(oldMs);
  const total = 20;
  const telLines = [];
  const lines10 = Array.from({ length: 10 }, (_, i) => `${i + 1}\t${'q'.repeat(40)}`).join('\n');
  for (let i = 0; i < total; i++) {
    const id = `cold-tel-${String(i).padStart(2, '0')}`;
    const fp = path.join(projDir, `${id}.jsonl`);
    const ts = (s) => new Date(oldMs + i * 10000 + s * 1000).toISOString();
    fs.writeFileSync(fp, [
      { type: 'assistant', timestamp: ts(0), message: { id: `${id}-m0`, usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000, output_tokens: 20 },
        content: [{ type: 'tool_use', id: `${id}-r1`, name: 'Read', input: { file_path: '/w/f.js', offset: 1, limit: 10 } }] } },
      { type: 'user', timestamp: ts(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${id}-r1`, content: lines10 }] },
        toolUseResult: { file: { startLine: 1, numLines: 10, totalLines: 10 } } },
      { type: 'assistant', timestamp: ts(2), message: { id: `${id}-m1`, usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 5200, output_tokens: 20 },
        content: [{ type: 'text', text: 'ok' }] } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    fs.utimesSync(fp, oldDate, oldDate);
    telLines.push(JSON.stringify({
      v: 1, ts: oldMs + i * 10000 + 1000, ev: 'confirm_read', convId: id, callId: `${id}-r1`, stepIdx: null,
      projId: `0123456789abcd${String(i).padStart(2, '0')}`, projName: `telbg-${i}`, fullBytes: 500, bin: 0, ext: '.js',
      bounded: 1, startLine: 1, endLine: 10, byteOff: -1, sub: 0,
    }));
  }
  fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'), telLines.join('\n') + '\n', 'utf8');

  const idx = createIndexer({
    brainRoots: [],
    claudeProjectsRoots: [claudeRoot],
    telemetryDir: tel,
    watchTelemetry: false,
    backgroundBackfill: true,
    initialBackfillBytes: 1,
    now: () => TS0,
  });
  await idx.start();
  try {
    const syncCount = idx.listConversations().length;
    assert.ok(syncCount <= 2, `cold telemetry-referenced transcripts deferred at start() (loaded ${syncCount}/${total})`);
    const deadline = Date.now() + 3000;
    while (idx.listConversations().length < total && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(idx.listConversations().length, total, 'background drain ingests every deferred transcript');
    idx.sweepOnce();
    assert.equal(idx.listConversations().length, total, 'sweepOnce keeps drained entries');
    const trees = idx.getTrees();
    assert.equal(trees.length, total);
    for (let i = 0; i < total; i++) {
      const id = `cold-tel-${String(i).padStart(2, '0')}`;
      const tree = trees.find((tr) => tr.rootId === id);
      assert.ok(tree, `${id} indexed`);
      assert.equal(tree.project.projName, `telbg-${i}`, `${id} carries its telemetry`);
    }
  } finally {
    idx.stop();
  }
});

// ---- Codex PR11 D: shared Claude subagent rows (isSidechain + agentId) ----

function sharedSidechainFixture(tmpPrefix) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix)));
  const claudeRoot = path.join(tmp, 'claude');
  const projDir = path.join(claudeRoot, 'shared-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const sess = 'sess-shared-01';
  const asst = (id, sec, input, extra = {}) => ({
    type: 'assistant',
    timestamp: iso(sec),
    ...extra,
    message: { id, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 }, content: [{ type: 'text', text: 'ok' }] },
  });
  fs.writeFileSync(path.join(projDir, `${sess}.jsonl`), [
    asst('coord-1', 1, 1000),
    asst('side-1', 2, 160000, { isSidechain: true, agentId: 'a1b2c3' }),
    asst('side-noid', 3, 170000, { isSidechain: true }),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return { tmp, claudeRoot, projDir, sess, asst, vid: `${sess}--agent-a1b2c3` };
}

function agentTurnCtx(tree, convId) {
  return tree.turns.filter((u) => u.convId === convId).map((u) => u.ctx);
}

test('codex PR11 D1: shared sidechain rows in a main Claude transcript become a child agent conversation, not coordinator turns', async (t) => {
  const fx = sharedSidechainFixture('tg-cl-shared1-');
  t.after(() => fs.rmSync(fx.tmp, { recursive: true, force: true }));
  const idx = createIndexer({ brainRoots: [], claudeProjectsRoots: [fx.claudeRoot], telemetryDir: null, watchTelemetry: false, now: () => TS0 });
  await idx.start();
  try {
    const trees = idx.getTrees();
    const tree = trees.find((tr) => tr.rootId === fx.sess);
    assert.ok(tree, 'session tree exists');
    assert.equal(tree.coordPeakCtx, 1000, 'coordinator peak excludes shared sidechain turns');
    assert.ok(tree.members.includes(fx.vid), 'shared agent conversation is a child of the session');
    const side = tree.turns.find((u) => u.ctx === 160000);
    assert.ok(side, 'sidechain turn is analyzed');
    assert.equal(side.convId, fx.vid);
    assert.equal(side.isRoot, false, 'sidechain turn is not a root turn');
    assert.equal(tree.turns.some((u) => u.ctx === 170000), false, 'sidechain rows without agentId are not coordinator turns');
    assert.equal(tree.turns.filter((u) => u.isRoot).length, 1, 'exactly one coordinator turn');
    const conv = idx.listConversations().find((c) => c.convId === fx.vid);
    assert.ok(conv, 'virtual agent conversation is listed');
    assert.equal(conv.env, 'claude');
    idx.sweepOnce();
    assert.ok(idx.listConversations().some((c) => c.convId === fx.vid), 'sweepOnce keeps the virtual agent conversation while the host exists');
    fs.rmSync(path.join(fx.projDir, `${fx.sess}.jsonl`));
    idx.sweepOnce();
    assert.equal(idx.listConversations().some((c) => c.convId === fx.vid), false, 'virtual agent conversation is evicted with its host');
  } finally {
    idx.stop();
  }
});

test('codex PR11 D2: agent present both as shared rows and as a dedicated subagent file is counted once (dedicated wins)', async (t) => {
  const fx = sharedSidechainFixture('tg-cl-shared2-');
  t.after(() => fs.rmSync(fx.tmp, { recursive: true, force: true }));
  const subDir = path.join(fx.projDir, fx.sess, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const dedicated = path.join(subDir, 'agent-a1b2c3.jsonl');
  fs.writeFileSync(dedicated, JSON.stringify(fx.asst('ded-1', 2, 150000, { isSidechain: true, agentId: 'a1b2c3' })) + '\n', 'utf8');

  for (const backgroundBackfill of [false, true]) {
    const idx = createIndexer({
      brainRoots: [], claudeProjectsRoots: [fx.claudeRoot], telemetryDir: null, watchTelemetry: false,
      backgroundBackfill, initialBackfillBytes: 1, now: () => TS0,
    });
    await idx.start();
    try {
      const deadline = Date.now() + 3000;
      while (idx.listConversations().length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      idx.sweepOnce();
      const ids = idx.listConversations().map((c) => c.convId);
      assert.equal(ids.filter((id) => id === fx.vid).length, 1, `agent conversation listed once (bg=${backgroundBackfill})`);
      const tree = idx.getTrees().find((tr) => tr.rootId === fx.sess);
      assert.ok(tree, 'session tree exists');
      assert.deepEqual(agentTurnCtx(tree, fx.vid), [150000], `agent turns counted once from the dedicated file (bg=${backgroundBackfill})`);
      assert.equal(tree.coordPeakCtx, 1000);
    } finally {
      idx.stop();
    }
  }

  // Dedicated file discovered AFTER the host was ingested (sweep), then removed.
  fs.renameSync(dedicated, dedicated + '.bak');
  const idx = createIndexer({ brainRoots: [], claudeProjectsRoots: [fx.claudeRoot], telemetryDir: null, watchTelemetry: false, now: () => TS0 });
  await idx.start();
  try {
    let tree = idx.getTrees().find((tr) => tr.rootId === fx.sess);
    assert.deepEqual(agentTurnCtx(tree, fx.vid), [160000], 'shared rows used when no dedicated file exists');
    fs.renameSync(dedicated + '.bak', dedicated);
    idx.sweepOnce();
    tree = idx.getTrees().find((tr) => tr.rootId === fx.sess);
    assert.deepEqual(agentTurnCtx(tree, fx.vid), [150000], 'later-discovered dedicated file replaces shared rows');
    fs.rmSync(dedicated);
    idx.sweepOnce();
    tree = idx.getTrees().find((tr) => tr.rootId === fx.sess);
    assert.deepEqual(agentTurnCtx(tree, fx.vid), [160000], 'removed dedicated file falls back to shared rows');
  } finally {
    idx.stop();
  }
});

test('codex PR11 D3: dedicated subagent transcript whose records all carry isSidechain is still ingested', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cl-shared3-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const claudeRoot = path.join(tmp, 'claude');
  const projDir = path.join(claudeRoot, 'ded-proj');
  const sess = 'sess-ded-01';
  const subDir = path.join(projDir, sess, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const asst = (id, sec, input) => ({
    type: 'assistant', timestamp: iso(sec), isSidechain: true, agentId: 'd4e5f6',
    message: { id, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 }, content: [{ type: 'text', text: 'ok' }] },
  });
  fs.writeFileSync(path.join(projDir, `${sess}.jsonl`), JSON.stringify({
    type: 'assistant', timestamp: iso(1),
    message: { id: 'c1', usage: { input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 }, content: [{ type: 'text', text: 'ok' }] },
  }) + '\n', 'utf8');
  fs.writeFileSync(path.join(subDir, 'agent-d4e5f6.jsonl'), [asst('d1', 2, 30000), asst('d2', 3, 40000)].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const idx = createIndexer({ brainRoots: [], claudeProjectsRoots: [claudeRoot], telemetryDir: null, watchTelemetry: false, now: () => TS0 });
  await idx.start();
  try {
    const vid = `${sess}--agent-d4e5f6`;
    const conv = idx.listConversations().find((c) => c.convId === vid);
    assert.ok(conv, 'dedicated subagent conversation discovered');
    assert.equal(conv.records, 2, 'all isSidechain records in a dedicated transcript are kept');
    const tree = idx.getTrees().find((tr) => tr.rootId === sess);
    assert.deepEqual(agentTurnCtx(tree, vid), [30000, 40000]);
    assert.equal(tree.coordPeakCtx, 2000);
  } finally {
    idx.stop();
  }
});

test('codex PR11 E: fallback Claude reads without file metadata keep the total line count unknown', () => {
  const body = Array.from({ length: 100 }, (_, i) => `${String(i + 1).padStart(6, ' ')}\tline ${i + 1}`).join('\n') + '\n';

  const rFallback = E.parseClaudeRead(body, null, {});
  assert.equal(rFallback.ok, true);
  assert.equal(rFallback.totalKnown, false, 'last returned line is not the end of the file');

  const rHinted = E.parseClaudeRead(body, null, { totalLines: 1500 });
  assert.equal(rHinted.totalKnown, true);
  assert.equal(rHinted.total, 1500);

  const rMeta = E.parseClaudeRead(body, { type: 'text', file: { filePath: 'x', numLines: 100, startLine: 1, totalLines: 1500 } }, {});
  assert.equal(rMeta.totalKnown, true);
  assert.equal(rMeta.total, 1500);

  // A bounded 100-line fallback read with confirm_read telemetry for a large
  // file: the line count is unknown, so no range-slicing savings can be
  // computed from measured data and none are credited (no estimate is made).
  const records = [
    { type: 'user', timestamp: '2026-12-01T00:00:00.000Z', message: { role: 'user', content: 'go' } },
    {
      type: 'assistant', timestamp: '2026-12-01T00:00:01.000Z',
      message: { id: 'm1', usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 },
        content: [{ type: 'tool_use', id: 'toolu_e1', name: 'Read', input: { file_path: '/repo/big.js', offset: 1, limit: 100 } }] },
    },
    { type: 'user', timestamp: '2026-12-01T00:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_e1', content: body }] } },
    {
      type: 'assistant', timestamp: '2026-12-01T00:00:03.000Z',
      message: { id: 'm2', usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 4000, output_tokens: 10 }, content: [{ type: 'text', text: 'done' }] },
    },
  ];
  const telemetry = [{ v: 1, ev: 'confirm_read', convId: 'conv-e', callId: 'toolu_e1', stepIdx: null, fullBytes: 90000, bin: 0, ext: '.js', bounded: 1, startLine: 1, endLine: 100, byteOff: -1, sub: 0 }];
  const a = E.analyzeConversation(records, { convId: 'conv-e', role: 'coord', telemetry });
  const read = a.reads.find((r) => r.callId === 'toolu_e1');
  assert.ok(read, 'fallback read extracted');
  assert.equal(read.outcome, 'read');
  assert.equal(read.parsed.totalKnown, false);
  assert.equal(a.events.filter((e) => e.tier === '1b').length, 0, 'no 1b credit without a known line count');

  // With the line count known, the same read earns 1b savings.
  records[2].toolUseResult = { type: 'text', file: { filePath: '/repo/big.js', content: '', numLines: 100, startLine: 1, totalLines: 1500 } };
  const b = E.analyzeConversation(records, { convId: 'conv-e', role: 'coord', telemetry });
  assert.ok(b.events.some((e) => e.tier === '1b' && e.uncached > 0), 'known total yields 1b savings');
});

// ---------------------------------------------------------------------------
// Issue #12 regressions (v0.3.1) + P50/P90 KPI split CSS alignment

test('Issue #12.1: duplicateDeltaTokens matches latest post-edit read without telemetry and matches shaId generation + offset:1 full-file equivalence', () => {
  const bigBody = '   1\t' + 'a'.repeat(9994) + '\n';
  const smallBody = '   1\t' + 'b'.repeat(994) + '\n';
  assert.equal(Buffer.byteLength(bigBody, 'utf8'), 10000);
  assert.equal(Buffer.byteLength(smallBody, 'utf8'), 1000);

  const claudeDupText = (sha8, rangeLabel = 'lines 1-50') =>
    `[token-governor] Identical content for app.js (${rangeLabel}, SHA-256 ${sha8}, unchanged on disk) is already in active context. Reuse it directly instead of re-reading.`;

  // Sub-case A: transcript-only (no telemetry). Read 10,000B -> Edit -> re-Read 1,000B -> deny_dup.
  // Must credit the latest 1,000B post-edit generation (~206 tokens at bpt=4), NOT the stale 10,000B pre-edit read (~2,456 tokens).
  const dupMsgA = claudeDupText('22222222');
  const denyBytesA = Buffer.byteLength(dupMsgA, 'utf8');
  const recsNoTel = [
    { type: 'user', timestamp: iso(0), message: { role: 'user', content: 'update app.js' } },
    {
      type: 'assistant', timestamp: iso(1),
      message: {
        id: 'm_a1',
        usage: { input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'tu_r1', name: 'Read', input: { file_path: '/repo/app.js', offset: 1, limit: 50 } }],
      },
    },
    {
      type: 'user', timestamp: iso(2),
      toolUseResult: { file: { filePath: '/repo/app.js', startLine: 1, numLines: 50, totalLines: 120 } },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_r1', content: bigBody }] },
    },
    {
      type: 'assistant', timestamp: iso(3),
      message: {
        id: 'm_a2',
        usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 4500, output_tokens: 60 },
        content: [{ type: 'tool_use', id: 'tu_ed', name: 'Edit', input: { file_path: '/repo/app.js' } }],
      },
    },
    {
      type: 'user', timestamp: iso(4),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_ed', content: 'edited' }] },
    },
    {
      type: 'assistant', timestamp: iso(5),
      message: {
        id: 'm_a3',
        usage: { input_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 4900, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'tu_r2', name: 'Read', input: { file_path: '/repo/app.js', offset: 1, limit: 50 } }],
      },
    },
    {
      type: 'user', timestamp: iso(6),
      toolUseResult: { file: { filePath: '/repo/app.js', startLine: 1, numLines: 50, totalLines: 60 } },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_r2', content: smallBody }] },
    },
    {
      type: 'assistant', timestamp: iso(7),
      message: {
        id: 'm_a4',
        usage: { input_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 5200, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'tu_d1', name: 'Read', input: { file_path: '/repo/app.js', offset: 1, limit: 50 } }],
      },
    },
    {
      type: 'user', timestamp: iso(8),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_d1', is_error: true, content: dupMsgA }] },
    },
    {
      type: 'assistant', timestamp: iso(9),
      message: {
        id: 'm_a5',
        usage: { input_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 5400, output_tokens: 30 },
        content: [{ type: 'text', text: 'done' }],
      },
    },
  ];
  const resNoTel = E.analyzeConversation(recsNoTel, { convId: 'iss12-1a-notel', bytesPerToken: 4 });
  const evNoTel1a = resNoTel.events.filter((e) => e.tier === '1a');
  assert.equal(evNoTel1a.length, 1);
  const expectedSmallTokens = Math.round((1000 - denyBytesA) / 4);
  assert.equal(evNoTel1a[0].uncached, expectedSmallTokens, 'transcript-only deny_dup credits latest 1,000B post-edit read, not stale 10,000B pre-edit read');

  // Sub-case B: telemetry shaId generation matching (including revert to earlier SHA) +
  // unbounded Read({ file_path }) (X_req: null, Y_req: null) <-> Read({ file_path, offset: 1 }) (X_req: 1, Y_req: null) equivalence.
  const tinySliceBody = '  10\t' + 'c'.repeat(74) + '\n';
  const dupFull2 = claudeDupText('22222222', 'full file');
  const dupFull1 = claudeDupText('11111111', 'full file');
  const recsTel = [
    { type: 'user', timestamp: iso(10), message: { role: 'user', content: 'inspect full app.js' } },
    // Read #1 (callId: c1, shaId: 11111111, 10,000B, omitted offset -> X_req: null, Y_req: null)
    {
      type: 'assistant', timestamp: iso(11),
      message: {
        id: 'm_b1',
        usage: { input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/repo/app.js' } }],
      },
    },
    {
      type: 'user', timestamp: iso(12),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: bigBody }] },
    },
    // Read #2 (callId: c2, shaId: 22222222, 1,000B, omitted offset -> X_req: null, Y_req: null)
    {
      type: 'assistant', timestamp: iso(13),
      message: {
        id: 'm_b2',
        usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 4500, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: '/repo/app.js' } }],
      },
    },
    {
      type: 'user', timestamp: iso(14),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: smallBody }] },
    },
    // Read #2b (callId: c2b, bounded slice offset:10, limit:5, 80B) so same[same.length - 1] is NOT the full-file read!
    {
      type: 'assistant', timestamp: iso(15),
      message: {
        id: 'm_b2b',
        usage: { input_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 4800, output_tokens: 30 },
        content: [{ type: 'tool_use', id: 'c2b', name: 'Read', input: { file_path: '/repo/app.js', offset: 10, limit: 5 } }],
      },
    },
    {
      type: 'user', timestamp: iso(16),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2b', content: tinySliceBody }] },
    },
    // Deny #1 (callId: c3, offset: 1 -> X_req: 1, Y_req: null, sha=22222222) -> matches Read #2 via equivRange + shaId
    {
      type: 'assistant', timestamp: iso(17),
      message: {
        id: 'm_b3',
        usage: { input_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 5100, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'c3', name: 'Read', input: { file_path: '/repo/app.js', offset: 1 } }],
      },
    },
    {
      type: 'user', timestamp: iso(18),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c3', is_error: true, content: dupFull2 }] },
    },
    // Deny #2 after revert to earlier disk content (callId: c4, offset: 1, sha=11111111) -> matches Read #1 by shaId even though Read #2 was later
    {
      type: 'assistant', timestamp: iso(19),
      message: {
        id: 'm_b4',
        usage: { input_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 5400, output_tokens: 40 },
        content: [{ type: 'tool_use', id: 'c4', name: 'Read', input: { file_path: '/repo/app.js', offset: 1 } }],
      },
    },
    {
      type: 'user', timestamp: iso(20),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c4', is_error: true, content: dupFull1 }] },
    },
    {
      type: 'assistant', timestamp: iso(21),
      message: {
        id: 'm_b5',
        usage: { input_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 5600, output_tokens: 20 },
        content: [{ type: 'text', text: 'finished' }],
      },
    },
  ];
  const telB = [
    { v: 1, ev: 'confirm_read', convId: 'iss12-1a-tel', callId: 'c1', shaId: '11111111aaaa', fullBytes: 10000, bin: 0, ext: '.js', bounded: 0, startLine: -1, endLine: -1, byteOff: -1 },
    { v: 1, ev: 'confirm_read', convId: 'iss12-1a-tel', callId: 'c2', shaId: '22222222bbbb', fullBytes: 1000, bin: 0, ext: '.js', bounded: 0, startLine: -1, endLine: -1, byteOff: -1 },
    { v: 1, ev: 'confirm_read', convId: 'iss12-1a-tel', callId: 'c2b', shaId: '22222222cccc', fullBytes: 1000, bin: 0, ext: '.js', bounded: 1, startLine: 10, endLine: 14, byteOff: -1 },
    { v: 1, ev: 'deny_dup', convId: 'iss12-1a-tel', callId: 'c3', shaId: '22222222bbbb', fullBytes: 1000, bin: 0, ext: '.js', bounded: 0, startLine: 1, endLine: -1, byteOff: -1 },
    { v: 1, ev: 'deny_dup', convId: 'iss12-1a-tel', callId: 'c4', shaId: '11111111aaaa', fullBytes: 10000, bin: 0, ext: '.js', bounded: 0, startLine: 1, endLine: -1, byteOff: -1 },
  ];
  const resTel = E.analyzeConversation(recsTel, { convId: 'iss12-1a-tel', bytesPerToken: 4, telemetry: telB });
  const uncached1a = resTel.events.filter((e) => e.tier === '1a' && e.uncached > 0).map((e) => e.uncached);
  const expDup2 = Math.round((1000 - Buffer.byteLength(dupFull2, 'utf8')) / 4);
  const expDup1 = Math.round((10000 - Buffer.byteLength(dupFull1, 'utf8')) / 4);
  assert.deepEqual(uncached1a, [expDup2, expDup1], 'c3 matches Read #2 (sha 22222222 + offset:1 equivRange) and c4 matches Read #1 after revert to sha 11111111');

  // Verify offset:1 <-> omitted offset equivRange even with zero telemetry when trailing slice c2b exists.
  const resEquivNoTel = E.analyzeConversation(recsTel.slice(0, 9).concat([recsTel[11]]), { convId: 'iss12-1a-equiv', bytesPerToken: 4 });
  const equiv1a = resEquivNoTel.events.filter((e) => e.tier === '1a' && e.uncached > 0).map((e) => e.uncached);
  assert.deepEqual(equiv1a, [expDup2], 'offset:1 deny_dup matches latest full-file Read({ file_path }) via equivRange rather than trailing bounded slice');

  // Verify conflicting SHA telemetry never credits a provably different file generation.
  const conflictRecs = [recsTel[0], recsTel[1], recsTel[2], recsTel[7], recsTel[8], recsTel[11]];
  const conflictTel = [
    { v: 1, ev: 'confirm_read', convId: 'iss12-1a-conflict', callId: 'c1', shaId: '11111111aaaa', fullBytes: 10000, bin: 0, ext: '.js', bounded: 0, startLine: -1, endLine: -1, byteOff: -1 },
    { v: 1, ev: 'deny_dup', convId: 'iss12-1a-conflict', callId: 'c3', shaId: '22222222bbbb', fullBytes: 1000, bin: 0, ext: '.js', bounded: 0, startLine: 1, endLine: -1, byteOff: -1 },
  ];
  const resConflict = E.analyzeConversation(conflictRecs, { convId: 'iss12-1a-conflict', bytesPerToken: 4, telemetry: conflictTel });
  assert.equal(resConflict.events.filter((e) => e.tier === '1a').length, 0, 'deny_dup with conflicting shaId must credit 0 tokens instead of stale 11111111 generation');
});

test('Issue #12.2: Claude 1d baselines calibrate from Explore, Plan, general-purpose, and subagent meta.json while isolating ide/cli and using zero fallback constants', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-iss12-1d-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ideBrain = path.join(tmp, 'ide-brain');
  const cliBrain = path.join(tmp, 'cli-brain');
  const claudeRoot = path.join(tmp, 'claude');

  const writeAg = (brainDir, convId, recs) => {
    const dir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  };

  // IDE root: spawns a subagent typed "Explore" (88000), a real "research" (25000), lean-auditor (14000), and lean-worker (16000).
  // IDE "Explore" must NOT enter ide.research (so ide.research stays 25000 -> lean-auditor saves 11000), and ide.self has no baseline -> lean-worker saves 0.
  const ideParent = '55555555-5555-4555-8555-555555555551';
  const ideExplore = '55555555-5555-4555-8555-555555555552';
  const ideResearch = '55555555-5555-4555-8555-555555555553';
  const ideAud = '55555555-5555-4555-8555-555555555554';
  const ideWrk = '55555555-5555-4555-8555-555555555555';
  writeAg(ideBrain, ideParent, [
    planner(1, 10, {
      input: 140000,
      calls: [
        { name: 'invoke_subagent', args: { TypeName: 'Explore' } },
        { name: 'invoke_subagent', args: { TypeName: 'research' } },
        { name: 'invoke_subagent', args: { TypeName: 'lean-auditor' } },
        { name: 'invoke_subagent', args: { TypeName: 'lean-worker' } },
      ],
    }),
    generic(2, 11, JSON.stringify({ conversationId: ideExplore })),
    generic(3, 12, JSON.stringify({ conversationId: ideResearch })),
    generic(4, 13, JSON.stringify({ conversationId: ideAud })),
    generic(5, 14, JSON.stringify({ conversationId: ideWrk })),
  ]);
  writeAg(ideBrain, ideExplore, [planner(1, 11, { input: 88000 })]);
  writeAg(ideBrain, ideResearch, [planner(1, 12, { input: 25000 })]);
  writeAg(ideBrain, ideAud, [planner(1, 13, { input: 14000 })]);
  writeAg(ideBrain, ideWrk, [planner(1, 14, { input: 16000 })]);

  // CLI root: spawns lean-auditor (14000) and lean-worker (16000) with zero cli baselines -> 0 1d savings.
  const cliParent = '66666666-6666-4666-8666-666666666661';
  const cliAud = '66666666-6666-4666-8666-666666666662';
  const cliWrk = '66666666-6666-4666-8666-666666666663';
  writeAg(cliBrain, cliParent, [
    planner(1, 15, {
      input: 140000,
      calls: [
        { name: 'invoke_subagent', args: { TypeName: 'lean-auditor' } },
        { name: 'invoke_subagent', args: { TypeName: 'lean-worker' } },
      ],
    }),
    generic(2, 16, JSON.stringify({ conversationId: cliAud })),
    generic(3, 17, JSON.stringify({ conversationId: cliWrk })),
  ]);
  writeAg(cliBrain, cliAud, [planner(1, 16, { input: 14000 })]);
  writeAg(cliBrain, cliWrk, [planner(1, 17, { input: 16000 })]);

  // Claude root: parent (140000) spawns Explore (90000), Plan (100000), general-purpose (110000),
  // an omitted-subagent_type Agent call backed by agent-gpmeta.meta.json {"agentType":"general-purpose"} (110000),
  // token-governor:lean-auditor (15000), and token-governor:lean-worker (20000).
  const clProj = path.join(claudeRoot, 'builtin-proj');
  const clSess = 'sess-builtin-1d';
  const clSubDir = path.join(clProj, clSess, 'subagents');
  fs.mkdirSync(clSubDir, { recursive: true });
  fs.writeFileSync(
    path.join(clProj, `${clSess}.jsonl`),
    [
      {
        type: 'assistant',
        timestamp: iso(20),
        message: {
          id: 'cl_p1',
          usage: { input_tokens: 140000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 },
          content: [
            { type: 'tool_use', id: 'tu_exp', name: 'Agent', input: { subagent_type: 'Explore' } },
            { type: 'tool_use', id: 'tu_pln', name: 'Agent', input: { subagent_type: 'Plan' } },
            { type: 'tool_use', id: 'tu_gp1', name: 'Agent', input: { subagent_type: 'general-purpose' } },
            { type: 'tool_use', id: 'tu_gpm', name: 'Agent', input: { description: 'omitted subagent_type' } },
            { type: 'tool_use', id: 'tu_aud', name: 'Agent', input: { subagent_type: 'token-governor:lean-auditor' } },
            { type: 'tool_use', id: 'tu_wrk', name: 'Agent', input: { subagent_type: 'token-governor:lean-worker' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: iso(21),
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_exp', content: 'ok', toolUseResult: { agentId: 'exp1' } },
            { type: 'tool_result', tool_use_id: 'tu_pln', content: 'ok', toolUseResult: { agentId: 'pln1' } },
            { type: 'tool_result', tool_use_id: 'tu_gp1', content: 'ok', toolUseResult: { agentId: 'gp1' } },
            { type: 'tool_result', tool_use_id: 'tu_gpm', content: 'ok', toolUseResult: { agentId: 'gpmeta' } },
            { type: 'tool_result', tool_use_id: 'tu_aud', content: 'ok', toolUseResult: { agentId: 'la1' } },
            { type: 'tool_result', tool_use_id: 'tu_wrk', content: 'ok', toolUseResult: { agentId: 'lw1' } },
          ],
        },
      },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
  const writeClSub = (subDir, agentId, inputTokens, metaObj = null) => {
    fs.writeFileSync(
      path.join(subDir, `agent-${agentId}.jsonl`),
      JSON.stringify({
        type: 'assistant',
        timestamp: iso(22),
        message: { id: `m_${agentId}`, usage: { input_tokens: inputTokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 }, content: [] },
      }) + '\n',
      'utf8',
    );
    if (metaObj) {
      fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), JSON.stringify(metaObj), 'utf8');
    }
  };
  writeClSub(clSubDir, 'exp1', 90000);
  writeClSub(clSubDir, 'pln1', 100000);
  writeClSub(clSubDir, 'gp1', 110000);
  // Start WITHOUT agent-gpmeta.meta.json on disk so we verify late meta.json discovery via pollOnce() while agent-gpmeta.jsonl is unchanged.
  writeClSub(clSubDir, 'gpmeta', 110000, null);
  writeClSub(clSubDir, 'la1', 15000);
  writeClSub(clSubDir, 'lw1', 20000);

  const idx = createIndexer({
    brainRoots: [{ path: ideBrain, env: 'ide' }, { path: cliBrain, env: 'cli' }],
    claudeProjectsRoots: [claudeRoot],
    telemetryDir: null,
    watchTelemetry: false,
    now: () => Date.now(),
  });
  await idx.start();
  try {
    const trees = idx.getTrees();
    const tCl = trees.find((tr) => tr.rootId === clSess);
    const tIde = trees.find((tr) => tr.rootId === ideParent);
    const tCli = trees.find((tr) => tr.rootId === cliParent);
    assert.ok(tCl && tIde && tCli);

    const clAud1d = tCl.events.filter((e) => e.tier === '1d' && e.convId === `${clSess}--agent-la1`);
    const clWrk1d = tCl.events.filter((e) => e.tier === '1d' && e.convId === `${clSess}--agent-lw1`);
    assert.equal(clAud1d.length, 1);
    assert.equal(clAud1d[0].uncached, 80000, 'Claude lean-auditor saves median([90000, 100000]) - 15000 = 80000');
    assert.equal(clWrk1d.length, 1);
    assert.equal(clWrk1d[0].uncached, 90000, 'Claude lean-worker saves 110000 - 20000 = 90000');

    // Remove gp1 while gpmeta still lacks meta.json -> lean-worker temporarily drops to 0 1d.
    fs.rmSync(path.join(clSubDir, 'agent-gp1.jsonl'));
    idx.sweepOnce();
    const tClNoMeta = idx.getTrees().find((tr) => tr.rootId === clSess);
    assert.equal(
      tClNoMeta.events.filter((e) => e.tier === '1d' && e.convId === `${clSess}--agent-lw1`).length,
      0,
      'without gp1 or gpmeta.meta.json, lean-worker has 0 self baseline',
    );

    // Write agent-gpmeta.meta.json AFTER start() while agent-gpmeta.jsonl size/mtime stay untouched, then run pollOnce().
    fs.writeFileSync(path.join(clSubDir, 'agent-gpmeta.meta.json'), JSON.stringify({ agentType: 'general-purpose' }), 'utf8');
    await idx.pollOnce();
    const tClAfter = idx.getTrees().find((tr) => tr.rootId === clSess);
    const clWrkMetaOnly = tClAfter.events.filter((e) => e.tier === '1d' && e.convId === `${clSess}--agent-lw1`);
    assert.equal(clWrkMetaOnly.length, 1);
    assert.equal(clWrkMetaOnly[0].uncached, 90000, 'pollOnce() picks up late agent-gpmeta.meta.json agentType while .jsonl is unchanged');

    // Verify ide and cli remain completely isolated from Claude built-in types and ide ignores "Explore".
    const ide1d = tIde.events.filter((e) => e.tier === '1d');
    assert.equal(ide1d.length, 1, 'ide lean-worker gets 0 1d because ide has no self baseline');
    assert.equal(ide1d[0].convId, ideAud);
    assert.equal(ide1d[0].uncached, 11000, 'ide research bucket uses only exact research (25000), ignoring ide Explore (88000) and claude Explore/Plan');
    assert.equal(tCli.events.filter((e) => e.tier === '1d').length, 0, 'cli remains uncontaminated with 0 1d events');
  } finally {
    idx.stop();
  }

  // Separate Claude indexer with ONLY lean-auditor + lean-worker and zero built-in subagents -> 0 Tier-1d tokens (zero hardcoded fallbacks).
  const leanOnlyRoot = path.join(tmp, 'claude-lean-only');
  const loProj = path.join(leanOnlyRoot, 'lo-proj');
  const loSess = 'sess-lean-only';
  const loSubDir = path.join(loProj, loSess, 'subagents');
  fs.mkdirSync(loSubDir, { recursive: true });
  fs.writeFileSync(
    path.join(loProj, `${loSess}.jsonl`),
    [
      {
        type: 'assistant',
        timestamp: iso(30),
        message: {
          id: 'lo_p1',
          usage: { input_tokens: 140000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 80 },
          content: [
            { type: 'tool_use', id: 'lo_aud', name: 'Agent', input: { subagent_type: 'token-governor:lean-auditor' } },
            { type: 'tool_use', id: 'lo_wrk', name: 'Agent', input: { subagent_type: 'token-governor:lean-worker' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: iso(31),
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'lo_aud', content: 'ok', toolUseResult: { agentId: 'laonly' } },
            { type: 'tool_result', tool_use_id: 'lo_wrk', content: 'ok', toolUseResult: { agentId: 'lwonly' } },
          ],
        },
      },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
  writeClSub(loSubDir, 'laonly', 15000);
  writeClSub(loSubDir, 'lwonly', 20000);

  const loIdx = createIndexer({
    brainRoots: [],
    claudeProjectsRoots: [leanOnlyRoot],
    telemetryDir: null,
    watchTelemetry: false,
    now: () => TS0,
  });
  await loIdx.start();
  try {
    const tLo = loIdx.getTrees().find((tr) => tr.rootId === loSess);
    assert.ok(tLo);
    assert.equal(tLo.events.filter((e) => e.tier === '1d').length, 0, 'Claude with zero built-in subagents reports 0 Tier-1d tokens (no hardcoded fallback)');
  } finally {
    loIdx.stop();
  }
});

test('Issue #12.3: stripSystemReminders strips only unnumbered leading/trailing external wrappers and preserves literal <system-reminder> tags inside numbered file lines', () => {
  const literalFile = '1\t<system-reminder>\n2\t' + 'x'.repeat(10000) + '\n3\t</system-reminder>';
  assert.equal(Buffer.byteLength(literalFile, 'utf8'), 10043);

  // 1. Bare 3-line file containing literal <system-reminder> ... </system-reminder> on numbered lines 1..3.
  const rBare = E.parseClaudeRead(literalFile, null, {});
  assert.equal(rBare.ok, true);
  assert.equal(rBare.prefixedBodyBytes, 10043, 'numbered file lines mentioning <system-reminder> must not be stripped');
  assert.deepEqual([rBare.X_ret, rBare.Y_ret, rBare.returnedLines], [1, 3, 3]);

  // 2. Same 3-line file wrapped with external leading and trailing <system-reminder> blocks.
  const wrapped = '<system-reminder>hook</system-reminder>\n' + literalFile + '\n<system-reminder>malware note</system-reminder>\n';
  const rWrapped = E.parseClaudeRead(wrapped, null, {});
  assert.equal(rWrapped.ok, true);
  assert.equal(rWrapped.prefixedBodyBytes, 10044, 'external wrappers stripped while 3 numbered lines (10,044B with trailing LF) stay intact');
  assert.deepEqual([rWrapped.X_ret, rWrapped.Y_ret, rWrapped.returnedLines], [1, 3, 3]);

  // 3. End-to-end analyzeConversation: reading that 3-line file and hitting Claude deny_dup credits > 2,000 Tier-1a tokens.
  const dupText = '[token-governor] Identical content for prompt.md (lines 1-3, SHA-256 deadbeef, unchanged on disk) is already in active context. Reuse it directly instead of re-reading.';
  const recs = [
    { type: 'user', timestamp: iso(0), message: { role: 'user', content: 'read prompt.md' } },
    {
      type: 'assistant', timestamp: iso(1),
      message: {
        id: 'sr_m1',
        usage: { input_tokens: 1500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 30 },
        content: [{ type: 'tool_use', id: 'sr_r1', name: 'Read', input: { file_path: '/repo/prompt.md', offset: 1, limit: 3 } }],
      },
    },
    {
      type: 'user', timestamp: iso(2),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sr_r1', content: wrapped }] },
    },
    {
      type: 'assistant', timestamp: iso(3),
      message: {
        id: 'sr_m2',
        usage: { input_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 4000, output_tokens: 30 },
        content: [{ type: 'tool_use', id: 'sr_d1', name: 'Read', input: { file_path: '/repo/prompt.md', offset: 1, limit: 3 } }],
      },
    },
    {
      type: 'user', timestamp: iso(4),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sr_d1', is_error: true, content: dupText }] },
    },
    {
      type: 'assistant', timestamp: iso(5),
      message: {
        id: 'sr_m3',
        usage: { input_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 4300, output_tokens: 20 },
        content: [{ type: 'text', text: 'reused' }],
      },
    },
  ];
  const conv = E.analyzeConversation(recs, { convId: 'iss12-3-e2e', bytesPerToken: 4 });
  const ev1a = conv.events.filter((e) => e.tier === '1a');
  assert.equal(ev1a.length, 1);
  assert.ok(ev1a[0].uncached > 2000, `expected > 2000 Tier-1a tokens for 10,044B file, got ${ev1a[0].uncached}`);

  // 4. Linear O(N) performance check on 15,000 repeated unclosed <system-reminder> tags (zero ReDoS backtracking).
  const unclosedFlood = '<system-reminder>\n'.repeat(15000);
  const t0 = performance.now();
  const floodOut = E.stripSystemReminders(unclosedFlood);
  const elapsedMs = performance.now() - t0;
  assert.equal(floodOut, unclosedFlood);
  assert.ok(elapsedMs < 50, `expected stripSystemReminders O(N) scan < 50ms, took ${elapsedMs.toFixed(2)}ms`);

  // 5. Length-preserving ASCII case folding preserves UTF-16 offsets across U+0130.
  const trTail = '1\t\u0130stanbul\n<SYSTEM-REMINDER>malware note</SYSTEM-REMINDER>\n';
  assert.equal(E.stripSystemReminders(trTail), '1\t\u0130stanbul\n');
  const trLead = '<System-Reminder>' + '\u0130'.repeat(6) + '</System-Reminder>\n1\tabc\n2\tdef';
  assert.equal(E.stripSystemReminders(trLead), '1\tabc\n2\tdef');
});

test('P50/P90 KPI split card CSS aligns columns from top and stacks pill below hero metric', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'styles.css'), 'utf8');
  const extractRule = (selector) => {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const m = new RegExp(`(?:^|\\n)\\s*${esc}\\s*\\{([^}]*)\\}`).exec(css);
    return m ? m[1] : null;
  };

  const kpiSplit = extractRule('.kpi-split');
  assert.ok(kpiSplit, '.kpi-split rule exists');
  assert.match(kpiSplit, /align-items\s*:\s*start\s*;/, '.kpi-split aligns columns at top');

  const metricBodyRow = extractRule('.kpi-metric-col .kpi-body-row');
  assert.ok(metricBodyRow, '.kpi-metric-col .kpi-body-row rule exists');
  assert.match(metricBodyRow, /flex-direction\s*:\s*column\s*;/, 'stacks hero number and pill vertically');
  assert.match(metricBodyRow, /align-items\s*:\s*flex-start\s*;/, 'left-aligns stacked hero number and pill');

  const divider = extractRule('.kpi-col-divider');
  assert.ok(divider, '.kpi-col-divider rule exists');
  assert.match(divider, /align-self\s*:\s*stretch\s*;/, 'divider stretches vertically across split columns');
});

test('server: /api/timeseries locks completed buckets to wall-clock boundaries across rolling refreshes and coarsens 1441-bucket spans', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-ts-align-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const pub = path.join(tmp, 'public');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(path.join(pub, 'index.html'), '<!doctype html><html><body><h1>TG</h1></body></html>\n');
  fs.writeFileSync(path.join(pub, 'styles.css'), 'body { color: #eee; }\n');
  fs.writeFileSync(path.join(pub, 'app.js'), 'window.TGApp = true;\n');
  fs.writeFileSync(path.join(pub, 'stage-webgl.js'), 'window.TGStage = { ok: true };\n');

  const ID_DAY = 'bbbbbbbb-0000-4000-8000-000000000001';
  const ID_EDGE = 'bbbbbbbb-0000-4000-8000-000000000002';
  const ID_MAIN = 'bbbbbbbb-0000-4000-8000-000000000003';
  const ID_SUB = 'bbbbbbbb-0000-4000-8000-000000000004';

  const bodySmall = listing(1, 60, 60, () => 'm'.repeat(42));
  const dupSmall = dupMsg('m.md', 'cafe1234', 2);
  const rngLarge = rangeMsg('large.md', 64000, 1000, 600);
  const sliceLarge = listing(1, 250, 1000, () => 'z'.repeat(56));

  // Conversation ~24h before baseNow so custom 1441-minute spans have events at both ends.
  writeTranscript(brain, ID_DAY, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(-82760), content: 'day0' },
    planner(1, -82755, { input: 12000, output: 60, calls: [readCall('/w/m.md', 1, 60)] }),
    generic(2, -82754, bodySmall),
    planner(3, -82750, { input: 12200, cacheRead: 2500, output: 60, calls: [readCall('/w/m.md', 1, 60)] }),
    denied(4, -82749, dupSmall),
    planner(5, -82748, { input: 400, cacheRead: 14700, output: 45 }),
  ]);

  // Leading-edge tree at 02:00:40Z..02:00:47Z: inside +0s [02:00:35Z, 03:00:35Z],
  // aged out at +17s [02:00:52Z, 03:00:52Z] and +43s [02:01:18Z, 03:01:18Z].
  writeTranscript(brain, ID_EDGE, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(40), content: 'edge' },
    planner(1, 41, { input: 15000, output: 50, calls: [readCall('/w/m.md', 1, 60)] }),
    generic(2, 42, bodySmall),
    planner(3, 45, { input: 15200, cacheRead: 2600, output: 50, calls: [readCall('/w/m.md', 1, 60)] }),
    denied(4, 46, dupSmall),
    planner(5, 47, { input: 350, cacheRead: 17800, output: 40 }),
  ]);

  // Interior governed tree with sub-minute events/turns straddling :18s, :35s, and :52s:
  // - Minute +15m (02:15): turns at :05s, :25s, :45s, :55s with two 1a events (:45s, :55s)
  // - Minute +27m (02:27): 1c retry at :32s and 1b bounded slice at :53s
  // - Minute +42m (02:42): 1d + Tier-2 lean-worker delegation across :04s, :19s, :48s, :55s
  writeTranscript(brain, ID_MAIN, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(904), content: 'main' },
    planner(1, 905, { input: 95000, output: 90, calls: [readCall('/w/m.md', 1, 60)] }),
    generic(2, 906, bodySmall),
    planner(3, 925, {
      input: 1200, cacheRead: 95000, output: 80,
      calls: [readCall('/w/n.md', 1, 60), readCall('/w/m.md', 1, 60)],
    }),
    generic(4, 926, bodySmall),
    denied(5, 926, dupSmall),
    planner(6, 945, { input: 900, cacheRead: 96000, output: 70 }),
    planner(7, 955, { input: 800, cacheRead: 96900, output: 65 }),
    planner(8, 1632, { input: 1500, cacheRead: 97700, output: 95, calls: [readCall('/w/large.md')] }),
    denied(9, 1633, rngLarge),
    planner(10, 1653, { input: 600, cacheRead: 99200, output: 75, calls: [readCall('/w/large.md', 1, 250)] }),
    generic(11, 1654, sliceLarge),
    planner(12, 2524, {
      input: 65000, cacheRead: 99800, output: 110,
      calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'impl', Role: 'worker', TypeName: 'lean-worker' } }],
    }),
    generic(13, 2525, `Created the following subagent:\n{"conversationId": "${ID_SUB}"}`),
    planner(14, 2575, { input: 1800, cacheRead: 88000, output: 90 }),
  ]);
  writeTranscript(brain, ID_SUB, [
    planner(1, 2539, { input: 9000, output: 60 }),
    planner(2, 2568, { input: 1400, cacheRead: 9000, output: 55 }),
  ]);

  fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'), [
    JSON.stringify({ v: 1, ts: TS0 - 82750000, ev: 'confirm_read', convId: ID_DAY, projId: 'alpha', projName: 'Project Alpha' }),
    JSON.stringify({ v: 1, ts: TS0 + 42000, ev: 'confirm_read', convId: ID_EDGE, projId: 'alpha', projName: 'Project Alpha' }),
    JSON.stringify({ v: 1, ts: TS0 + 910000, ev: 'confirm_read', convId: ID_MAIN, projId: 'alpha', projName: 'Project Alpha' }),
  ].join('\n') + '\n');

  const baseNow = TS0 + 3600000 + 35000; // 2026-12-16T03:00:35Z (unaligned :35s offset)
  let curNow = baseNow;

  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => curNow,
    baselines: { ide: { research: 40000, self: 40000 } },
    tier2Calibration: { savingsRate: 0.25 },
  });
  const srv = S.createDashboardServer({
    indexer: idx,
    port: 0,
    publicDir: pub,
    now: () => curNow,
    pingMs: 1000,
    versionPollMs: 500,
  });

  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    // 1. Rolling window=1h&bucket=1m stability across +0s (:35s), +17s (:52s), and +43s (next minute :18s).
    const offsetsMs = [0, 17000, 43000];
    const runsByKey = new Map();

    for (const off of offsetsMs) {
      curNow = baseNow + off;
      for (const mode of [1, 2, 3, 4]) {
        const tiers = mode === 4 ? ['all'] : ['verified', 'all'];
        for (const tier of tiers) {
          const q = `?window=1h&bucket=1m&cohort=all&mode=${mode}&tier=${tier}`;
          const snap = (await httpReq(info.port, '/api/snapshot' + q, { headers: auth })).json;
          const ts = (await httpReq(info.port, '/api/timeseries' + q, { headers: auth })).json;

          assert.equal(ts.effectiveBucketMs, 60000);
          assert.equal(ts.autoCoarsened, false);
          assert.equal(ts.buckets[0].tsMs, ts.startMs, 'bucket 0 tsMs clamped to startMs');
          for (let i = 0; i < ts.buckets.length; i++) {
            const b = ts.buckets[i];
            assert.ok(b.tsMs >= ts.startMs && b.tsMs <= ts.endMs, `bucket ${i} tsMs within [startMs, endMs]`);
            if (i >= 1) {
              assert.equal(b.tsMs % 60000, 0, `interior bucket ${i} locked to exact 1m wall-clock boundary`);
            }
          }

          if (mode === 4) {
            assert.ok(Math.abs(ts.summary.deltaPeakTokens - snap.kpis.peakSavedTokens) < 1e-6,
              `off=${off} mode=4 deltaPeakTokens matches snapshot`);
          } else {
            const sumNet = ts.buckets.reduce((s, b) => s + b.netTokens, 0);
            const sumCal = ts.buckets.reduce((s, b) => s + b.calibratedTokens, 0);
            assert.ok(Math.abs(sumNet - snap.kpis.totalSavedTokens) < 1e-6,
              `off=${off} mode=${mode} tier=${tier}: bucket sumNet=${sumNet} vs snap=${snap.kpis.totalSavedTokens}`);
            assert.ok(Math.abs(ts.summary.netTokens - snap.kpis.totalSavedTokens) < 1e-6,
              `off=${off} mode=${mode} tier=${tier}: summary.netTokens matches snapshot`);
            assert.ok(Math.abs(sumCal - snap.overall.calibratedTokens) < 1e-6,
              `off=${off} mode=${mode} tier=${tier}: bucket sumCal=${sumCal} vs snap=${snap.overall.calibratedTokens}`);
          }

          const key = `${mode}:${tier}`;
          if (!runsByKey.has(key)) runsByKey.set(key, []);
          runsByKey.get(key).push(ts);
        }
      }
    }

    // Leading-edge ID_EDGE aged out between +0s and +17s, changing total window netTokens,
    // while every completed interior 1-minute bucket [bucketStart, bucketStart + 60000) inside
    // the common overlap [maxStartMs, minEndMs + 1) remains bit-for-bit identical.
    const m1AllRuns = runsByKey.get('1:all');
    assert.ok(m1AllRuns[0].summary.netTokens > m1AllRuns[1].summary.netTokens,
      'leading-edge event at 02:00:45Z ages out cleanly when startMs advances from :35s to :52s');

    for (const [key, runs] of runsByKey.entries()) {
      const maxStartMs = Math.max(...runs.map((r) => r.startMs));
      const minEndMs = Math.min(...runs.map((r) => r.endMs));
      const refInterior = runs[0].buckets.filter((b) => b.tsMs >= maxStartMs && b.tsMs + 60000 - 1 <= minEndMs);
      assert.ok(refInterior.length >= 55, `${key}: expected >= 55 shared completed 1m buckets, got ${refInterior.length}`);

      for (let rIdx = 1; rIdx < runs.length; rIdx++) {
        const curMap = new Map(runs[rIdx].buckets.map((b) => [b.tsMs, b]));
        for (const refB of refInterior) {
          assert.equal(refB.tsMs % 60000, 0, `${key}: completed bucket tsMs is exact multiple of 60000`);
          const curB = curMap.get(refB.tsMs);
          assert.ok(curB, `${key} run ${rIdx}: missing aligned bucket ${refB.tsMs}`);
          assert.deepEqual(curB, refB, `${key} run ${rIdx}: bucket at ${refB.tsMs} drifted across rolling refresh`);
        }
      }
    }

    // Confirm sub-minute events within the same UTC minute stay unified in their single aligned minute.
    const m1Map0 = new Map(m1AllRuns[0].buckets.map((b) => [b.tsMs, b]));
    const min15 = m1Map0.get(TS0 + 15 * 60000);
    const min27 = m1Map0.get(TS0 + 27 * 60000);
    const min42 = m1Map0.get(TS0 + 42 * 60000);
    assert.equal(min15.turnCount, 4, '02:15 bucket keeps all 4 turns (:05s, :25s, :45s, :55s) unified');
    assert.ok(min15.verifiedTokens > 0 && min15.negativeTokens === 0, '02:15 bucket holds both 1a events');
    assert.equal(min27.turnCount, 2, '02:27 bucket keeps :32s and :53s turns unified');
    assert.ok(min27.verifiedTokens > 0 && min27.negativeTokens < 0, '02:27 bucket holds 1b savings + 1c retry');
    assert.equal(min42.turnCount, 4, '02:42 bucket keeps root + subagent turns (:04s, :19s, :48s, :55s) unified');
    assert.ok(min42.calibratedTokens > 0 && min42.verifiedTokens > 0, '02:42 bucket holds 1d + Tier-2 calibrated savings');

    // 2. Boundary coarsening when alignedBucketCount === 1441 > MAX_BUCKETS (1440), even when span === 86400000 ms.
    const aligned24hStart = baseNow - 86400000 - 35000; // exact minute multiple
    const aligned24hEnd = aligned24hStart + 86400000 - 1;
    assert.equal(S.alignedBucketCount(aligned24hStart, aligned24hEnd, 60000), 1440);
    const exact1440 = (await httpReq(
      info.port,
      `/api/timeseries?startMs=${aligned24hStart}&endMs=${aligned24hEnd}&bucket=1m&cohort=all`,
      { headers: auth }
    )).json;
    assert.equal(exact1440.effectiveBucketMs, 60000);
    assert.equal(exact1440.autoCoarsened, false);
    assert.equal(exact1440.bucketCount, 1440);

    const unaligned24hStart = aligned24hStart + 35000; // same 86400000 ms span, straddles 1441 UTC minutes
    const unaligned24hEnd = unaligned24hStart + 86400000 - 1;
    assert.equal(unaligned24hEnd - unaligned24hStart + 1, 86400000);
    assert.equal(S.alignedBucketCount(unaligned24hStart, unaligned24hEnd, 60000), 1441);

    const coarsened1441 = (await httpReq(
      info.port,
      `/api/timeseries?startMs=${unaligned24hStart}&endMs=${unaligned24hEnd}&bucket=1m&cohort=all&mode=1&tier=all`,
      { headers: auth }
    )).json;
    const snap1441 = (await httpReq(
      info.port,
      `/api/snapshot?startMs=${unaligned24hStart}&endMs=${unaligned24hEnd}&cohort=all&mode=1&tier=all`,
      { headers: auth }
    )).json;
    assert.equal(coarsened1441.requestedBucketMs, 60000);
    assert.equal(coarsened1441.effectiveBucketMs, 300000, '1441 aligned 1m buckets coarsen cleanly to 5m');
    assert.equal(coarsened1441.autoCoarsened, true);
    assert.equal(coarsened1441.bucketCount, S.alignedBucketCount(unaligned24hStart, unaligned24hEnd, 300000));
    assert.ok(coarsened1441.bucketCount <= S.MAX_BUCKETS);
    const sum1441 = coarsened1441.buckets.reduce((s, b) => s + b.netTokens, 0);
    assert.ok(Math.abs(sum1441 - snap1441.kpis.totalSavedTokens) < 1e-6, 'coarsened 1441-minute span matches snapshot');

    // Non-finite and float64 >= 2**53 inputs to exported alignedBucketCount & resolveBucketPlan terminate cleanly.
    assert.equal(S.alignedBucketCount(NaN, 1000, 60000), 1);
    assert.equal(S.alignedBucketCount(0, Infinity, 60000), 1);
    assert.deepEqual(S.resolveBucketPlan(null, 0, Infinity), {
      requestedBucketMs: 60000,
      effectiveBucketMs: 60000,
      autoCoarsened: false,
    });
    const bigStep = (2 ** 54) * 604800000;
    const bigStart = bigStep * (1 - (2 ** -52));
    const bigEnd = bigStart + 1439 * bigStep + bigStep * (2 ** -51);
    const bigPlan = S.resolveBucketPlan({ rawBucketMs: null, rawBucket: '1m' }, bigStart, bigEnd);
    assert.ok(Number.isFinite(bigPlan.effectiveBucketMs) && bigPlan.effectiveBucketMs > bigStep);
    assert.ok(S.alignedBucketCount(bigStart, bigEnd, bigPlan.effectiveBucketMs) <= S.MAX_BUCKETS);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


// ---------------------------------------------------------------------------
// Step 8 regressions: tiers, scoped metadata, source filter, WebGL & UI VM

test('Step 8 T1: attribution tiers (causal/verified/all), mechanismsDetailed, and Mode 2 1b telescope expansion reconciliation', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s8-t1-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const abDir = path.join(tmp, 'ab-results');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  fs.mkdirSync(path.join(abDir, 'run-01'), { recursive: true });
  fs.writeFileSync(
    path.join(abDir, 'run-01', 'ab-summary.json'),
    JSON.stringify({ baselineTokens: 400000, governedTokens: 80000 }),
  );

  const CONV_ROOT = 'd1000001-0000-4000-8000-000000000001';
  const CONV_SUB = 'd1000001-0000-4000-8000-000000000002';

  const dupBody = listing(1, 50, 50, () => 'a'.repeat(40));
  const dup = dupMsg('dup.md', '11223344', 2);
  const enfBody = listing(1, 300, 1000, () => 'b'.repeat(55));
  const rngEnf = rangeMsg('enf.md', 58000, 1000, 600);
  const tele1 = listing(1, 500, 1000, () => 'x'.repeat(57));
  const tele2 = listing(501, 1000, 1000, () => 'x'.repeat(57));
  const rngTele = rangeMsg('tele.md', 58000, 1000, 600);
  const guidedBody = listing(1, 200, 1000, () => 'g'.repeat(55));

  writeTranscript(brain, CONV_ROOT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'start' },
    planner(1, 10, { input: 30000, cacheRead: 35000, output: 100, calls: [readCall('/w/dup.md', 1, 50)] }),
    generic(2, 11, dupBody),
    planner(3, 20, { input: 2000, cacheRead: 65000, output: 80, calls: [readCall('/w/dup.md', 1, 50)] }),
    denied(4, 21, dup),
    planner(5, 30, { input: 1500, cacheRead: 66000, output: 80, calls: [readCall('/w/enf.md')] }),
    denied(6, 31, rngEnf),
    planner(7, 40, { input: 2000, cacheRead: 66500, output: 80, calls: [readCall('/w/enf.md', 1, 300)] }),
    generic(8, 41, enfBody),
    planner(9, 45, { input: 1500, cacheRead: 68000, output: 80, calls: [readCall('/w/tele.md')] }),
    denied(10, 46, rngTele),
    planner(11, 50, { input: 2000, cacheRead: 68500, output: 80, calls: [readCall('/w/tele.md', 1, 500)] }),
    generic(12, 51, tele1),
    // Bucket 1 (60..119s): proactive 1b_guided slice + 1d lean-worker subagent
    planner(13, 70, { input: 2000, cacheRead: 72000, output: 80, calls: [readCall('/w/guided.md', 1, 200)] }),
    generic(14, 71, guidedBody),
    planner(15, 90, {
      input: 2000,
      cacheRead: 76000,
      output: 100,
      calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'work', Role: 'worker', TypeName: 'lean-worker' } }],
    }),
    generic(16, 91, `Created the following subagent:\n{"conversationId": "${CONV_SUB}"}`),
    // Bucket 2 (120..179s): interim turn
    planner(17, 140, { input: 1500, cacheRead: 80000, output: 70 }),
    // Bucket 3 (180..239s): second half of tele.md -> 100% coverage -> negative 1b uncached delta in Mode 2
    planner(18, 190, { input: 2000, cacheRead: 82000, output: 80, calls: [readCall('/w/tele.md', 501, 1000)] }),
    generic(19, 191, tele2),
    planner(20, 210, { input: 1500, cacheRead: 86000, output: 60 }),
  ]);
  writeTranscript(brain, CONV_SUB, [
    planner(1, 95, { input: 8000, output: 50 }),
    planner(2, 105, { input: 1000, cacheRead: 8000, output: 50 }),
  ]);

  fs.writeFileSync(
    path.join(tel, 'events-2026-12.jsonl'),
    JSON.stringify({ v: 1, ts: TS0 + 15000, ev: 'confirm_read', convId: CONV_ROOT, projId: 't1proj', projName: 'T1 Project' }) + '\n',
  );

  const srv = S.createDashboardServer({
    port: 0,
    now: () => TS0 + 300000,
    indexerOptions: {
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      abResultsDir: abDir,
      watchTelemetry: false,
      baselines: { ide: { research: 40000, self: 40000 } },
    },
  });

  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    // tier=causal: zero guidedDirectTokens, zero calibratedTokens, mechanisms sum === totalSavedTokens
    const causalSnap = (await httpReq(info.port, '/api/snapshot?mode=1&tier=causal&cohort=all&window=all', { headers: auth })).json;
    assert.equal(causalSnap.overall.guidedDirectTokens, 0);
    assert.equal(causalSnap.kpis.guidedDirectTokens, 0);
    assert.equal(causalSnap.overall.calibratedTokens, 0);
    assert.equal(causalSnap.mechanisms.find((m) => m.key === '2').tokens, 0, 'causal tier excludes Tier-2 calibrated routing');
    assert.ok(causalSnap.overall.enforcedDirectTokens > 0);
    const causalMechSum = causalSnap.mechanisms.reduce((s, m) => s + m.tokens, 0);
    assert.ok(Math.abs(causalMechSum - causalSnap.kpis.totalSavedTokens) < 1e-6);

    // tier=verified: enforced + guided reconciliation, mechanismsDetailed order, timeseries summary & buckets
    const verSnap = (await httpReq(info.port, '/api/snapshot?mode=1&tier=verified&cohort=all&window=all', { headers: auth })).json;
    assert.ok(verSnap.overall.enforcedDirectTokens > 0);
    assert.ok(verSnap.overall.guidedDirectTokens > 0);
    assert.ok(
      Math.abs((verSnap.overall.enforcedDirectTokens + verSnap.overall.guidedDirectTokens) - verSnap.overall.verifiedTokens) < 1e-6,
    );
    assert.ok(
      Math.abs((verSnap.kpis.enforcedDirectTokens + verSnap.kpis.guidedDirectTokens) - verSnap.overall.verifiedTokens) < 1e-6,
    );
    assert.deepEqual(
      verSnap.mechanismsDetailed.map((m) => m.key),
      ['1a', '1b_enforced', '1b_guided', '1d', '2', '1c_1e'],
    );

    const verTs = (await httpReq(
      info.port,
      `/api/timeseries?mode=1&tier=verified&cohort=all&startMs=${TS0}&endMs=${TS0 + 300000}&bucket=1m`,
      { headers: auth },
    )).json;
    assert.ok(Math.abs(verTs.summary.enforcedDirectTokens - verSnap.overall.enforcedDirectTokens) < 1e-6);
    assert.ok(Math.abs(verTs.summary.guidedDirectTokens - verSnap.overall.guidedDirectTokens) < 1e-6);
    let verBucketVerified = 0;
    let verBucketNet = 0;
    for (const b of verTs.buckets) {
      assert.equal(typeof b.enforcedDirectTokens, 'number');
      assert.equal(typeof b.guidedDirectTokens, 'number');
      assert.ok(Math.abs((b.enforcedDirectTokens + b.guidedDirectTokens) - b.verifiedTokens) < 1e-6);
      verBucketVerified += b.verifiedTokens;
      verBucketNet += b.netTokens;
    }
    assert.ok(Math.abs(verBucketVerified - verTs.summary.verifiedTokens) < 1e-6);
    assert.ok(Math.abs(verBucketNet - verTs.summary.netTokens) < 1e-6);

    // Pre-rollback sub-window [TS0, TS0 + 179999] has no cross-bucket 1b sign reversal: exact per-bucket reconciliation
    const subSnap = (await httpReq(
      info.port,
      `/api/snapshot?mode=1&tier=verified&cohort=all&startMs=${TS0}&endMs=${TS0 + 179999}`,
      { headers: auth },
    )).json;
    const subTs = (await httpReq(
      info.port,
      `/api/timeseries?mode=1&tier=verified&cohort=all&startMs=${TS0}&endMs=${TS0 + 179999}&bucket=1m`,
      { headers: auth },
    )).json;
    const subBucketEnf = subTs.buckets.reduce((s, b) => s + b.enforcedDirectTokens, 0);
    const subBucketGuid = subTs.buckets.reduce((s, b) => s + b.guidedDirectTokens, 0);
    assert.ok(Math.abs(subBucketEnf - subTs.summary.enforcedDirectTokens) < 1e-6);
    assert.ok(Math.abs(subTs.summary.enforcedDirectTokens - subSnap.kpis.enforcedDirectTokens) < 1e-6);
    assert.ok(Math.abs(subBucketGuid - subTs.summary.guidedDirectTokens) < 1e-6);
    assert.ok(Math.abs(subTs.summary.guidedDirectTokens - subSnap.kpis.guidedDirectTokens) < 1e-6);

    // tier=all: Tier-2 calibration applies
    const allSnap = (await httpReq(info.port, '/api/snapshot?mode=1&tier=all&cohort=all&window=all', { headers: auth })).json;
    assert.ok(allSnap.overall.calibratedTokens > 0);

    // Mode 2 telescope expansion: negative uncached 1b in bucket 3 reconciles with summary and snapshot
    const m2Snap = (await httpReq(info.port, '/api/snapshot?mode=2&tier=verified&cohort=all&window=all', { headers: auth })).json;
    const m2Ts = (await httpReq(
      info.port,
      `/api/timeseries?mode=2&tier=verified&cohort=all&startMs=${TS0}&endMs=${TS0 + 300000}&bucket=1m`,
      { headers: auth },
    )).json;
    const b3 = m2Ts.buckets.find((b) => b.tsMs === TS0 + 180000);
    assert.ok(b3 && b3.netTokens < 0, 'Mode 2 telescope expansion produces negative 1b bucket at t=180s');
    assert.ok(Math.abs(m2Ts.summary.verifiedTokens - m2Snap.overall.verifiedTokens) < 1e-6);
    assert.ok(Math.abs(m2Ts.summary.negativeTokens - m2Snap.overall.negativeTokens) < 1e-6);
    assert.ok(Math.abs(m2Ts.summary.netTokens - m2Snap.overall.netSavedTokens) < 1e-6);
    const m2BucketSum = m2Ts.buckets.reduce((s, b) => s + b.netTokens, 0);
    assert.ok(Math.abs(m2BucketSum - m2Ts.summary.netTokens) < 1e-6);
    assert.ok(Math.abs(m2Ts.summary.netTokens - m2Snap.kpis.totalSavedTokens) < 1e-6);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Step 8 T2: Mode 4 multi-tree peaking & bucket reconciliation across deltaPeak=0 and shared/distinct buckets', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s8-t2-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_M0 = 'd2000001-0000-4000-8000-000000000001';
  const CONV_M1 = 'd2000001-0000-4000-8000-000000000002';
  const CONV_M2 = 'd2000001-0000-4000-8000-000000000003';
  const CONV_M3 = 'd2000001-0000-4000-8000-000000000004';

  const enfSlice = listing(1, 300, 1000, () => 'e'.repeat(55));
  const guidedSlice = listing(1, 200, 1000, () => 'g'.repeat(55));
  const smallBody = listing(1, 50, 50, () => 's'.repeat(40));

  // Tree M0: deltaPeak === 0 in bucket 1
  writeTranscript(brain, CONV_M0, [
    planner(1, 70, { input: 20000, output: 50 }),
    planner(2, 80, { input: 1000, cacheRead: 25000, output: 50 }),
  ]);

  // Tree M1: enforced 1b peaking at t=85s (bucket 1: 60..119s)
  writeTranscript(brain, CONV_M1, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(60), content: 'm1' },
    planner(1, 65, { input: 20000, output: 50, calls: [readCall('/w/m1.md')] }),
    denied(2, 66, rangeMsg('m1.md', 58000, 1000, 600)),
    planner(3, 75, { input: 5000, cacheRead: 25000, output: 50, calls: [readCall('/w/m1.md', 1, 300)] }),
    generic(4, 76, enfSlice),
    planner(5, 85, { input: 5000, cacheRead: 35000, output: 50 }),
  ]);

  // Tree M2: guided 1b peaking at t=105s (bucket 1: 60..119s, shared with M1)
  writeTranscript(brain, CONV_M2, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(90), content: 'm2' },
    { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: iso(91), content: '[token-governor] active' },
    planner(2, 95, { input: 5000, cacheRead: 35000, output: 50, calls: [readCall('/w/m2.md', 1, 200)] }),
    generic(3, 96, guidedSlice),
    planner(4, 105, { input: 5000, cacheRead: 40000, output: 50 }),
  ]);

  // Tree M3: enforced 1a peaking at t=210s (bucket 3: 180..239s, distinct bucket)
  writeTranscript(brain, CONV_M3, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(185), content: 'm3' },
    planner(1, 190, { input: 20000, output: 50, calls: [readCall('/w/m3.md', 1, 50)] }),
    generic(2, 191, smallBody),
    planner(3, 200, { input: 5000, cacheRead: 20000, output: 50, calls: [readCall('/w/m3.md', 1, 50)] }),
    denied(4, 201, dupMsg('m3.md', 'abcd9999', 2)),
    planner(5, 210, { input: 5000, cacheRead: 25000, output: 50 }),
  ]);

  const srv = S.createDashboardServer({
    port: 0,
    now: () => TS0 + 300000,
    indexerOptions: {
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      watchTelemetry: false,
    },
  });

  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const m4Snap = (await httpReq(info.port, '/api/snapshot?mode=4&tier=verified&cohort=all&window=all', { headers: auth })).json;
    const m4Ts = (await httpReq(
      info.port,
      `/api/timeseries?mode=4&tier=verified&cohort=all&startMs=${TS0}&endMs=${TS0 + 300000}&bucket=1m`,
      { headers: auth },
    )).json;

    const bucketPeakSum = m4Ts.buckets.reduce((s, b) => s + b.peakSavedTokens, 0);
    assert.ok(m4Snap.kpis.peakSavedTokens > 0);
    assert.ok(Math.abs(bucketPeakSum - m4Ts.summary.deltaPeakTokens) < 1e-6);
    assert.ok(Math.abs(m4Ts.summary.deltaPeakTokens - m4Snap.kpis.peakSavedTokens) < 1e-6);

    const b1 = m4Ts.buckets.find((b) => b.tsMs === TS0 + 60000);
    const b3 = m4Ts.buckets.find((b) => b.tsMs === TS0 + 180000);
    assert.ok(b1 && b1.enforcedDirectTokens > 0 && b1.guidedDirectTokens > 0, 'bucket 1 combines M1 enforced + M2 guided peaks');
    assert.ok(b3 && b3.enforcedDirectTokens > 0 && b3.peakSavedTokens > 0, 'bucket 3 captures M3 peak');
    for (const b of m4Ts.buckets) {
      assert.ok(
        Math.abs((b.enforcedDirectTokens + b.guidedDirectTokens) - b.peakSavedTokens) < 1e-6,
        'bucket enforced + guided === peakSavedTokens',
      );
    }

    const m4CausalSnap = (await httpReq(info.port, '/api/snapshot?mode=4&tier=causal&cohort=all&window=all', { headers: auth })).json;
    const m4CausalTs = (await httpReq(
      info.port,
      `/api/timeseries?mode=4&tier=causal&cohort=all&startMs=${TS0}&endMs=${TS0 + 300000}&bucket=1m`,
      { headers: auth },
    )).json;
    assert.equal(m4CausalSnap.overall.guidedDirectTokens, 0);
    const causalBucketSum = m4CausalTs.buckets.reduce((s, b) => s + b.peakSavedTokens, 0);
    assert.ok(Math.abs(causalBucketSum - m4CausalSnap.kpis.peakSavedTokens) < 1e-6);
    assert.ok(m4CausalSnap.kpis.peakSavedTokens < m4Snap.kpis.peakSavedTokens);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Step 8 T3 & T4: scoped metadata, liveContext isolation, window=all start, and governed P50/P90', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s8-t34-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const NOW = TS0 + 3 * 3600 * 1000;
  const smallFile = listing(1, 5, 5, () => 'u'.repeat(20));
  const telLines = [];

  // Project beta: 25 earlier ungoverned has_reads trees (0 saved tokens, diluting P50/P90 to 0)
  for (let i = 1; i <= 25; i++) {
    const cid = `d3000001-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const sec = (i - 1) * 10;
    const fp = writeTranscript(brain, cid, [
      planner(1, sec, { input: 5000, output: 30, calls: [readCall('/b/small.txt', 1, 5)] }),
      generic(2, sec + 1, smallFile),
    ]);
    const mt = new Date(TS0 + (sec + 1) * 1000);
    fs.utimesSync(fp, mt, mt);
    // No telemetry: any telemetry event marks a tree governed (hasTelemetry), so these stay
    // ungoverned pre-plugin trees (unassigned project) that dilute unfiltered has_reads P50/P90.
  }

  // Project beta: 1 older governed tree (so global governedTrees === 2 vs filteredGovernedTrees === 1)
  const CONV_B_GOV = 'd3000002-0000-4000-8000-000000000001';
  const bGovPath = writeTranscript(brain, CONV_B_GOV, [
    planner(1, 300, { input: 20000, output: 50, calls: [readCall('/b/dup.txt', 1, 5)] }),
    generic(2, 301, smallFile),
    planner(3, 310, { input: 5000, cacheRead: 20000, output: 50, calls: [readCall('/b/dup.txt', 1, 5)] }),
    denied(4, 311, dupMsg('dup.txt', 'bbbb1111', 2)),
    planner(5, 320, { input: 5000, cacheRead: 25000, output: 50 }),
  ]);
  fs.utimesSync(bGovPath, new Date(TS0 + 320000), new Date(TS0 + 320000));
  telLines.push(JSON.stringify({ v: 1, ts: TS0 + 305000, ev: 'confirm_read', convId: CONV_B_GOV, projId: 'beta', projName: 'Project Beta' }));

  // Project alpha: governed tree starting AFTER all beta turns (t=615s)
  const CONV_A_GOV = 'd3000003-0000-4000-8000-000000000001';
  const aBody = listing(1, 40, 40, () => 'a'.repeat(50));
  const aGovPath = writeTranscript(brain, CONV_A_GOV, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(615), content: 'alpha' },
    planner(1, 620, { input: 20000, output: 60, calls: [readCall('/a/mod.js', 1, 40)] }),
    generic(2, 621, aBody),
    planner(3, 640, { input: 5000, cacheRead: 25000, output: 60, calls: [readCall('/a/mod.js', 1, 40)] }),
    denied(4, 641, dupMsg('mod.js', 'aaaa2222', 2)),
    planner(5, 660, { input: 5000, cacheRead: 30000, output: 60 }),
  ]);
  fs.utimesSync(aGovPath, new Date(TS0 + 660000), new Date(TS0 + 660000));
  telLines.push(JSON.stringify({ v: 1, ts: TS0 + 625000, ev: 'confirm_read', convId: CONV_A_GOV, projId: 'alpha', projName: 'Project Alpha' }));

  // Active 0-read chat in project alpha (near NOW) + active larger chat in project beta (most recent overall)
  const CONV_A_ACT = 'd3000003-0000-4000-8000-000000000002';
  const aActSec = Math.floor((NOW - TS0 - 60000) / 1000);
  const aActPath = writeTranscript(brain, CONV_A_ACT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(aActSec - 5), content: 'chat' },
    planner(1, aActSec, { input: 25000, cacheRead: 0, output: 50 }),
  ]);
  fs.utimesSync(aActPath, new Date(NOW - 60000), new Date(NOW - 60000));
  telLines.push(JSON.stringify({ v: 1, ts: NOW - 60000, ev: 'noop', convId: CONV_A_ACT, projId: 'alpha', projName: 'Project Alpha' }));

  const CONV_B_ACT = 'd3000002-0000-4000-8000-000000000002';
  const bActSec = Math.floor((NOW - TS0 - 30000) / 1000);
  const bActPath = writeTranscript(brain, CONV_B_ACT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(bActSec - 5), content: 'big' },
    planner(1, bActSec, { input: 85000, cacheRead: 0, output: 50 }),
  ]);
  fs.utimesSync(bActPath, new Date(NOW - 30000), new Date(NOW - 30000));
  telLines.push(JSON.stringify({ v: 1, ts: NOW - 30000, ev: 'noop', convId: CONV_B_ACT, projId: 'beta', projName: 'Project Beta' }));

  fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'), telLines.join('\n') + '\n');

  const srv = S.createDashboardServer({
    port: 0,
    now: () => NOW,
    indexerOptions: {
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      watchTelemetry: false,
      now: () => NOW,
    },
  });

  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const allSnap = (await httpReq(info.port, '/api/snapshot?cohort=has_reads&window=all', { headers: auth })).json;
    assert.equal(allSnap.kpis.p50Tokens, 0, 'ungoverned beta trees dilute unfiltered has_reads P50 to 0');
    assert.equal(allSnap.kpis.p90Tokens, 0, 'ungoverned beta trees dilute unfiltered has_reads P90 to 0');
    assert.ok(allSnap.meta.governedP50Tokens > 0, 'governedP50Tokens stays positive');
    assert.ok(allSnap.meta.governedP90Tokens > 0, 'governedP90Tokens stays positive');
    // Governed: beta gov + alpha gov + 2 active chats carrying telemetry (hasTelemetry => governed).
    assert.equal(allSnap.meta.governedTrees, 4);
    assert.equal(allSnap.meta.activeConversations, 2);
    assert.equal(allSnap.meta.liveContextTokens, 85000);
    assert.equal(allSnap.meta.liveContextProjName, 'Project Beta');

    const alphaSnap = (await httpReq(info.port, '/api/snapshot?projects=alpha&cohort=has_reads&window=all', { headers: auth })).json;
    assert.equal(alphaSnap.meta.governedTrees, 4, 'global governedTrees remains global');
    assert.equal(alphaSnap.meta.filteredGovernedTrees, 1, 'filteredGovernedTrees scopes to alpha has_reads trees');
    assert.equal(alphaSnap.meta.activeConversations, 2, 'global activeConversations remains global');
    assert.equal(alphaSnap.meta.filteredActiveConversations, 0, 'alpha 0-read active chat is outside the has_reads filtered trees');
    const alphaAllSnap = (await httpReq(info.port, '/api/snapshot?projects=alpha&cohort=all&window=all', { headers: auth })).json;
    assert.equal(alphaAllSnap.meta.filteredGovernedTrees, 2, 'cohort=all alpha includes the governed active chat');
    assert.equal(alphaAllSnap.meta.filteredActiveConversations, 1, 'filteredActiveConversations scopes to alpha active chat');
    assert.equal(alphaSnap.meta.liveContextTokens, 25000, 'alpha 0-read active chat populates liveContext even under cohort=has_reads');
    assert.equal(alphaSnap.meta.mostRecentContextTokens, 25000);
    assert.equal(alphaSnap.meta.maxActiveContextTokens, 25000, 'excludes beta 85K active chat');
    assert.equal(alphaSnap.meta.liveContextProjName, 'Project Alpha');
    assert.equal(alphaSnap.meta.firewallZone, 'COLD');
    assert.ok(alphaSnap.meta.governedP50Tokens > 0);
    assert.ok(alphaSnap.meta.governedP90Tokens > 0);

    const alphaTs = (await httpReq(
      info.port,
      '/api/timeseries?projects=alpha&cohort=has_reads&window=all&bucket=1m',
      { headers: auth },
    )).json;
    assert.ok(alphaTs.startMs >= TS0 + 600000, `window=all startMs (${alphaTs.startMs}) starts at alpha earliest turn, after beta TS0 (${TS0})`);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Step 8 T5: host source filter, disambiguated duplicate projName, safe projParentHint, and Mode 4 peakCoordSource', async () => {
  const crypto = require('crypto');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s8-t5-'));
  const brain = path.join(tmp, 'brain');
  const claude = path.join(tmp, 'claude');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(path.join(claude, 'cl-proj'), { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const wsA = path.join(tmp, 'teamA', 'dup-app');
  const wsB = path.join(tmp, 'teamB', 'dup-app');
  const wsTemp = path.join(tmp, 'temp', 'dup-app');
  const wsDot = path.join(tmp, '.hidden', 'dup-app');
  for (const w of [wsA, wsB, wsTemp, wsDot]) fs.mkdirSync(path.join(w, '.git'), { recursive: true });

  const smallBody = listing(1, 30, 30, () => 'd'.repeat(40));

  // Antigravity tree under teamA/dup-app
  const CONV_AG_A = 'd5000001-0000-4000-8000-000000000001';
  writeTranscript(brain, CONV_AG_A, [
    planner(1, 10, { input: 20000, output: 50, calls: [readCall(path.join(wsA, 'a.js'), 1, 30)] }),
    generic(2, 11, smallBody),
    planner(3, 20, { input: 5000, cacheRead: 20000, output: 50, calls: [readCall(path.join(wsA, 'a.js'), 1, 30)] }),
    denied(4, 21, dupMsg('a.js', '1111aaaa', 2)),
    planner(5, 30, { input: 5000, cacheRead: 25000, output: 50 }),
  ]);

  // Antigravity tree under generic parent temp/dup-app
  const CONV_AG_TMP = 'd5000001-0000-4000-8000-000000000002';
  writeTranscript(brain, CONV_AG_TMP, [
    planner(1, 40, { input: 10000, output: 40, calls: [readCall(path.join(wsTemp, 't.js'), 1, 30)] }),
    generic(2, 41, smallBody),
  ]);

  // Antigravity tree under dot parent .hidden/dup-app
  const CONV_AG_DOT = 'd5000001-0000-4000-8000-000000000003';
  writeTranscript(brain, CONV_AG_DOT, [
    planner(1, 50, { input: 10000, output: 40, calls: [readCall(path.join(wsDot, 'h.js'), 1, 30)] }),
    generic(2, 51, smallBody),
  ]);

  // Claude Code tree under teamB/dup-app with coordPeak > 200K
  const clFile = path.join(wsB, 'big.js');
  const clRead = Array.from({ length: 100 }, (_, i) => `${i + 1}\t${'c'.repeat(50)}`).join('\n');
  fs.writeFileSync(
    path.join(claude, 'cl-proj', 'cl-dup-b.jsonl'),
    [
      { type: 'attachment', timestamp: iso(60), attachment: { type: 'hook_additional_context', content: '[token-governor] SessionStart' } },
      {
        type: 'assistant',
        timestamp: iso(61),
        cwd: wsB,
        message: {
          id: 'cl_m1',
          usage: { input_tokens: 5000, cache_creation_input_tokens: 0, cache_read_input_tokens: 205000, output_tokens: 100 },
          content: [{ type: 'tool_use', id: 'tu_cl_b', name: 'Read', input: { file_path: clFile, offset: 1, limit: 100 } }],
        },
      },
      {
        type: 'user',
        timestamp: iso(62),
        cwd: wsB,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_cl_b', content: clRead }] },
        toolUseResult: { file: { startLine: 1, numLines: 100, totalLines: 1200 } },
      },
      {
        type: 'assistant',
        timestamp: iso(63),
        cwd: wsB,
        message: {
          id: 'cl_m2',
          usage: { input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 215000, output_tokens: 60 },
          content: [{ type: 'text', text: 'done' }],
        },
      },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
  );

  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    claudeProjectsRoots: [claude],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => TS0 + 300000,
    resolveIdentity(ws) {
      if (!ws) return { ...E.UNASSIGNED };
      return {
        projId: crypto.createHash('sha256').update(String(ws)).digest('hex').slice(0, 12),
        projName: path.basename(String(ws)),
      };
    },
  });

  const srv = S.createDashboardServer({
    indexer: idx,
    port: 0,
    now: () => TS0 + 300000,
  });

  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const trees = idx.getTrees();
    assert.equal(trees.length, 4);
    for (const t of trees) {
      assert.deepEqual(Object.keys(t.project).sort(), ['projId', 'projName'], 'tree.project stays strictly { projId, projName }');
    }
    const tA = trees.find((t) => t.rootId === CONV_AG_A);
    const tB = trees.find((t) => t.source === 'claude');
    const tTmp = trees.find((t) => t.rootId === CONV_AG_TMP);
    const tDot = trees.find((t) => t.rootId === CONV_AG_DOT);
    assert.equal(tA.projParentHint, 'teamA');
    assert.equal(tB.projParentHint, 'teamB');
    assert.equal(Boolean(tTmp.projParentHint), false, 'generic temp parent rejected from projParentHint');
    assert.equal(Boolean(tDot.projParentHint), false, 'dot .hidden parent rejected from projParentHint');

    // 2-arg S.buildProjectsPayload(idx, now) works and disambiguates duplicate projNames
    const twoArg = S.buildProjectsPayload(idx, TS0 + 300000);
    const labels = twoArg.projects.map((p) => p.projLabel);
    assert.equal(new Set(labels).size, twoArg.projects.length, 'duplicate projName produces distinct projLabels');
    for (const lbl of labels) {
      assert.equal(/[\\/]/.test(lbl), false, 'projLabel never contains raw path separators');
      assert.ok(lbl.length > 0 && lbl.length <= 64);
    }

    // ?source=antigravity | claude | all across /api/snapshot, /api/timeseries, /api/projects
    const pAg = (await httpReq(info.port, '/api/projects?source=antigravity', { headers: auth })).json;
    const pCl = (await httpReq(info.port, '/api/projects?source=claude', { headers: auth })).json;
    const pAll = (await httpReq(info.port, '/api/projects?source=all', { headers: auth })).json;
    assert.equal(pAg.projects.length, 3);
    assert.equal(pCl.projects.length, 1);
    assert.equal(pAll.projects.length, 4);

    const sAg = (await httpReq(info.port, '/api/snapshot?source=antigravity&cohort=all&window=all', { headers: auth })).json;
    const sCl = (await httpReq(info.port, '/api/snapshot?source=claude&cohort=all&window=all', { headers: auth })).json;
    const sAll = (await httpReq(info.port, '/api/snapshot?source=all&cohort=all&window=all', { headers: auth })).json;
    assert.equal(sAg.overall.treeCount, 3);
    assert.equal(sCl.overall.treeCount, 1);
    assert.equal(sAll.overall.treeCount, 4);

    const tsAg = (await httpReq(info.port, `/api/timeseries?source=antigravity&cohort=all&startMs=${TS0}&endMs=${TS0 + 300000}&bucket=1m`, { headers: auth })).json;
    const tsCl = (await httpReq(info.port, `/api/timeseries?source=claude&cohort=all&startMs=${TS0}&endMs=${TS0 + 300000}&bucket=1m`, { headers: auth })).json;
    assert.ok(Math.abs(tsAg.summary.netTokens - sAg.kpis.totalSavedTokens) < 1e-6);
    assert.ok(Math.abs(tsCl.summary.netTokens - sCl.kpis.totalSavedTokens) < 1e-6);

    // Mode 4 sets meta.peakCoordTokens and meta.peakCoordSource === 'claude'
    const m4All = (await httpReq(info.port, '/api/snapshot?mode=4&source=all&cohort=all&window=all', { headers: auth })).json;
    assert.ok(m4All.meta.peakCoordTokens > 200000);
    assert.equal(m4All.meta.peakCoordSource, 'claude');
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Step 8 T6: bounded-window readCount/duration/depth, Mode 1-2 guardedRate floor, and indexer onProgress', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s8-t6-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_W = 'd6000001-0000-4000-8000-000000000001';
  const CONV_W2 = 'd6000001-0000-4000-8000-000000000002';
  const small = listing(1, 20, 20, () => 'w'.repeat(40));

  // CONV_W: 6 earlier turns with reads in [0..100s], plus 2 read-free turns in [620..640s]
  writeTranscript(brain, CONV_W, [
    planner(1, 0, { input: 5000, output: 30, calls: [readCall('/w/old.md', 1, 20)] }),
    generic(2, 1, small),
    planner(3, 20, { input: 1000, cacheRead: 5000, output: 30 }),
    planner(4, 40, { input: 1000, cacheRead: 6000, output: 30 }),
    planner(5, 60, { input: 1000, cacheRead: 7000, output: 30 }),
    planner(6, 80, { input: 1000, cacheRead: 8000, output: 30 }),
    planner(7, 100, { input: 1000, cacheRead: 9000, output: 30 }),
    planner(8, 620, { input: 1000, cacheRead: 10000, output: 30 }),
    planner(9, 640, { input: 1000, cacheRead: 11000, output: 30 }),
  ]);

  // CONV_W2: 1 earlier read at t=10s + 1 in-window read at t=630s (same project 'winp')
  writeTranscript(brain, CONV_W2, [
    planner(1, 10, { input: 5000, output: 30, calls: [readCall('/w/old2.md', 1, 20)] }),
    generic(2, 11, small),
    planner(3, 630, { input: 1000, cacheRead: 5000, output: 30, calls: [readCall('/w/new2.md', 1, 20)] }),
    generic(4, 631, small),
  ]);

  fs.writeFileSync(
    path.join(tel, 'events-2026-12.jsonl'),
    [
      JSON.stringify({ v: 1, ts: TS0 + 5000, ev: 'confirm_read', convId: CONV_W, projId: 'winp', projName: 'Win Proj' }),
      JSON.stringify({ v: 1, ts: TS0 + 15000, ev: 'confirm_read', convId: CONV_W2, projId: 'winp', projName: 'Win Proj' }),
    ].join('\n') + '\n',
  );

  const progress = [];
  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => TS0 + 900000,
    onProgress: (ev) => progress.push(ev),
  });
  const srv = S.createDashboardServer({ indexer: idx, port: 0, now: () => TS0 + 900000 });

  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    assert.ok(progress.length > 0, 'onProgress emits events during start()');
    assert.equal(progress[progress.length - 1].phase, 'done', 'onProgress finishes with phase: done');

    // Unbounded window=all sees whole-tree turns, duration, and both reads
    const fullAll = (await httpReq(info.port, '/api/snapshot?cohort=all&window=all', { headers: auth })).json;
    assert.equal(fullAll.projects[0].readCount, 3, 'window=all counts all 3 reads across CONV_W + CONV_W2');
    const fullDeep = (await httpReq(info.port, '/api/snapshot?cohort=all&window=all&depth=deep&duration=5to20m', { headers: auth })).json;
    assert.equal(fullDeep.overall.treeCount, 1, 'CONV_W is deep + 5to20m over full window');

    // Bounded window [600s, 900s] excludes outside-window turns and reads
    const wq = `startMs=${TS0 + 600000}&endMs=${TS0 + 900000}`;
    const bReads = (await httpReq(info.port, `/api/snapshot?cohort=has_reads&${wq}`, { headers: auth })).json;
    assert.equal(bReads.overall.treeCount, 1, 'only CONV_W2 has an in-window read');
    assert.equal(bReads.projects[0].readCount, 1, 'bounded window counts only the 1 in-window read');

    const bDeep = (await httpReq(info.port, `/api/snapshot?cohort=all&depth=deep&${wq}`, { headers: auth })).json;
    const bCold = (await httpReq(info.port, `/api/snapshot?cohort=all&depth=cold&${wq}`, { headers: auth })).json;
    const bDurLong = (await httpReq(info.port, `/api/snapshot?cohort=all&duration=5to20m&${wq}`, { headers: auth })).json;
    const bDurShort = (await httpReq(info.port, `/api/snapshot?cohort=all&duration=lt1m&${wq}`, { headers: auth })).json;
    assert.equal(bDeep.overall.treeCount, 0, 'bounded window sees only 2 turns in CONV_W (not deep)');
    assert.equal(bCold.overall.treeCount, 2, 'bounded window classifies both trees as cold');
    assert.equal(bDurLong.overall.treeCount, 0, 'bounded window sees < 1m elapsed (not 5to20m)');
    assert.equal(bDurShort.overall.treeCount, 2, 'bounded window classifies both trees as lt1m');

    // Mode 1-2 guardedRate floor scales turn1 floor with actualValue(t1, mode, cw) when turn1 is mostly cached
    const t1 = { convId: 'r', turnIdx: 0, tsMs: TS0 + 1000, input: 5000, cacheRead: 95000, output: 100, retryOutput: 0, ctx: 100000, isRoot: true };
    const t2 = { convId: 'r', turnIdx: 1, tsMs: TS0 + 2000, input: 2000, cacheRead: 98000, output: 100, retryOutput: 0, ctx: 100000, isRoot: true };
    const synFiltered = [{
      tree: { turn1Ctx: 100000 },
      turns: [t1, t2],
      events: [{ convId: 'r', turnIdx: 1, tier: '1b', tsMs: TS0 + 2000, uncached: 5000, cached: 500 }],
    }];
    const agg1 = E.aggregate(synFiltered, 1, 0.1);
    const agg2 = E.aggregate(synFiltered, 2);
    const agg3 = E.aggregate(synFiltered, 3);
    assert.ok(agg1.rate > (agg1.saved / (agg1.actual + agg1.saved + 100000)) * 100);
    assert.ok(agg1.rate > (agg1.saved / Math.max(agg1.actual + agg1.saved, 100000, 1)) * 100, 'Mode 1 scales turn1 floor below raw turn1Ctx');
    assert.ok(agg2.rate > (agg2.saved / Math.max(agg2.actual + agg2.saved, 100000, 1)) * 100, 'Mode 2 scales turn1 floor below raw turn1Ctx');
    assert.equal(agg3.rate, agg3.saved / Math.max(agg3.actual + agg3.saved, 100000, 1) * 100, 'Mode 3 retains turn1Ctx floor');
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Step 8 F1: stage-webgl.js handles webglcontextlost and webglcontextrestored without 2D fallback', () => {
  const vm = require('node:vm');
  const code = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'stage-webgl.js'), 'utf8');

  let called2d = false;
  const classes = new Set();
  const canvasListeners = {};
  const mockGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    TRIANGLES: 5,
    createShader() { return {}; },
    shaderSource() {},
    compileShader() {},
    getShaderParameter() { return true; },
    deleteShader() {},
    createProgram() { return {}; },
    attachShader() {},
    linkProgram() {},
    getProgramParameter() { return true; },
    deleteProgram() {},
    createVertexArray() { return {}; },
    getUniformLocation() { return {}; },
    viewport() {},
    useProgram() {},
    bindVertexArray() {},
    uniform2f() {},
    uniform1f() {},
    uniform3fv() {},
    drawArrays() {},
  };

  const canvas = {
    width: 0,
    height: 0,
    classList: {
      add(n) { classes.add(n); },
      remove(n) { classes.delete(n); },
      contains(n) { return classes.has(n); },
    },
    addEventListener(n, fn) { (canvasListeners[n] ||= []).push(fn); },
    getContext(kind) {
      if (kind === '2d') { called2d = true; return null; }
      if (kind === 'webgl2') return mockGl;
      return null;
    },
  };

  const sandbox = {
    window: {
      matchMedia() { return { matches: false }; },
      devicePixelRatio: 1,
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
    },
    document: {
      hidden: false,
      getElementById(id) { return id === 'stage-webgl' ? canvas : null; },
      addEventListener() {},
    },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
  };
  vm.runInNewContext(code, sandbox);

  assert.equal(sandbox.window.TGStage.isWebGL2(), true);
  assert.equal(called2d, false);
  assert.equal(classes.has('stage-webgl-fallback'), false);

  let prevented = false;
  for (const fn of canvasListeners.webglcontextlost || []) {
    fn({ preventDefault() { prevented = true; } });
  }
  assert.equal(prevented, true, 'webglcontextlost calls ev.preventDefault()');
  assert.equal(classes.has('stage-webgl-fallback'), true, 'webglcontextlost adds stage-webgl-fallback');
  assert.equal(sandbox.window.TGStage.isWebGL2(), false);
  assert.equal(called2d, false, 'webglcontextlost must NOT call getContext("2d")');

  for (const fn of canvasListeners.webglcontextrestored || []) fn({});
  assert.equal(sandbox.window.TGStage.isWebGL2(), true, 'webglcontextrestored restores isWebGL2()');
  assert.equal(classes.has('stage-webgl-fallback'), false, 'webglcontextrestored clears stage-webgl-fallback');
  assert.equal(called2d, false);
});

test('Step 8 F2-F4 & D1-D5: app.js VM behavior and index.html/styles.css accessibility/CSS checks', async () => {
  const vm = require('node:vm');
  const pubDir = path.join(__dirname, '..', 'dashboard', 'public');
  const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(pubDir, 'styles.css'), 'utf8');
  const appCode = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');

  // Static checks on index.html & styles.css
  assert.match(html, /class="proj-table-wrap"[^>]*role="table"/);
  assert.match(html, /role="columnheader"/);
  assert.match(html, /<canvas[^>]*id="timeseries-canvas"[^>]*role="img"[^>]*tabindex="0"/);
  assert.match(html, /id="reactor-title"[^>]*>[^<]*\s<br>/);
  assert.match(css, /\.proj-table-wrap\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /@media\s*\(max-width:\s*1359px\)/);

  // Rich queryable DOM mock
  const byId = new Map();
  const docListeners = {};
  const allEls = [];

  function parseSelector(sel) {
    return sel.trim().split(/\s+/).map((part) => {
      const mId = part.match(/#([A-Za-z0-9_-]+)/);
      const mTag = part.match(/^([A-Za-z0-9_-]+)/);
      const classes = [...part.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
      const attrs = [...part.matchAll(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g)].map((m) => [m[1], m[2]]);
      return { id: mId ? mId[1] : null, tag: mTag ? mTag[1].toUpperCase() : null, classes, attrs };
    });
  }

  function matchSimple(el, spec) {
    if (!el || typeof el !== 'object') return false;
    if (spec.id && el.id !== spec.id) return false;
    if (spec.tag && el.tagName !== spec.tag) return false;
    for (const c of spec.classes) {
      if (!el.classList || !el.classList.contains(c)) return false;
    }
    for (const [k, v] of spec.attrs) {
      const got = el.getAttribute(k);
      if (got === null || got === '') {
        if (!el._hasAttr || !el._hasAttr(k)) return false;
      }
      if (v !== undefined && got !== v) return false;
    }
    return true;
  }

  function matchComplex(el, parts) {
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function queryInside(root, sel) {
    const out = [];
    const groups = sel.split(',').map(parseSelector);
    const seen = new Set();
    const visit = (node) => {
      for (const parts of groups) {
        if (matchComplex(node, parts) && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
      for (const ch of node.children || []) visit(ch);
    };
    for (const ch of root.children || []) visit(ch);
    return out;
  }

  const gradStops = [];
  const mockCtx2d = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    shadowColor: '',
    shadowBlur: 0,
    save() {},
    restore() {},
    scale() {},
    setTransform() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    bezierCurveTo() {},
    quadraticCurveTo() {},
    arc() {},
    closePath() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    fillText() {},
    measureText(t) { return { width: String(t || '').length * 7 }; },
    createLinearGradient() {
      return {
        addColorStop(off, col) { gradStops.push([off, col]); },
      };
    },
  };

  function makeEl(tag = 'div', id = '', initAttrs = {}, initClasses = []) {
    const attrs = new Map();
    const classes = new Set(initClasses);
    const listeners = {};
    const dataset = {};
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      style: {},
      textContent: '',
      value: id === 'filter-duration' || id === 'filter-depth' ? 'all' : '',
      type: '',
      checked: false,
      disabled: false,
      width: 640,
      height: 240,
      tabIndex: 0,
      focusCount: 0,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      children: [],
      dataset,
      _hasAttr(k) { return attrs.has(k); },
      get className() { return [...classes].join(' '); },
      set className(v) {
        classes.clear();
        for (const c of String(v || '').trim().split(/\s+/)) if (c) classes.add(c);
      },
      classList: {
        add(...names) { for (const n of names) if (n) classes.add(n); },
        remove(...names) { for (const n of names) classes.delete(n); },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : !!force;
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(v);
        }
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(n, fn) { (listeners[n] ||= []).push(fn); },
      removeEventListener(n, fn) {
        if (listeners[n]) listeners[n] = listeners[n].filter((f) => f !== fn);
      },
      trigger(n, ev = {}) {
        const evt = {
          target: el,
          currentTarget: el,
          preventDefault() {},
          stopPropagation() {},
          ...ev,
        };
        for (const fn of listeners[n] || []) fn(evt);
        return evt;
      },
      focus() { el.focusCount++; },
      appendChild(child) {
        if (child && typeof child === 'object') {
          child.parentNode = el;
          child.parentElement = el;
          el.children.push(child);
          el.firstChild = el.children[0] || null;
        }
        return child;
      },
      removeChild(child) {
        const i = el.children.indexOf(child);
        if (i >= 0) el.children.splice(i, 1);
        el.firstChild = el.children[0] || null;
      },
      replaceChildren(...nodes) {
        el.children.length = 0;
        el.firstChild = null;
        for (const n of nodes) el.appendChild(n);
      },
      querySelectorAll(sel) { return queryInside(el, sel); },
      querySelector(sel) { return queryInside(el, sel)[0] || null; },
      closest(sel) {
        const groups = sel.split(',').map(parseSelector);
        let cur = el;
        while (cur) {
          for (const parts of groups) if (matchComplex(cur, parts)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      getBoundingClientRect() { return { width: 640, height: 240, left: 0, top: 0 }; },
      getContext(kind) { return id === 'timeseries-canvas' && kind === '2d' ? mockCtx2d : null; },
    };
    for (const [k, v] of Object.entries(initAttrs)) el.setAttribute(k, v);
    if (id) byId.set(id, el);
    allEls.push(el);
    return el;
  }

  const bodyEl = makeEl('body', 'doc-body');
  const htmlEl = makeEl('html', 'doc-html', { 'data-theme': 'astral-teal' });
  htmlEl.appendChild(bodyEl);

  function getEl(id) {
    if (!byId.has(id)) {
      const initCls = id === 'hud-tooltip' || id === 'project-popover' || id === 'timeseries-tooltip' || id === 'kpi-dist-sub' || id === 'kpi-ceiling-strip' || id === 'auth-banner' || id === 'coarsen-badge'
        ? ['hidden']
        : [];
      const el = makeEl(id === 'timeseries-canvas' ? 'canvas' : 'div', id, {}, initCls);
      bodyEl.appendChild(el);
    }
    return byId.get(id);
  }

  // Register button groups expected by app.js
  for (const w of ['15m', '1h', '6h', '24h', '7d', '30d', 'all']) {
    const b = makeEl('button', `btn-win-${w}`, { 'data-window': w, 'aria-pressed': w === 'all' ? 'true' : 'false' }, w === 'all' ? ['pill-btn', 'active'] : ['pill-btn']);
    bodyEl.appendChild(b);
  }
  for (const bkt of ['auto', '1m', '5m', '1h', '1d']) {
    const b = makeEl('button', `btn-bkt-${bkt}`, { 'data-bucket': bkt, 'aria-pressed': bkt === 'auto' ? 'true' : 'false' }, bkt === 'auto' ? ['pill-btn', 'active'] : ['pill-btn']);
    bodyEl.appendChild(b);
  }
  for (const m of ['1', '2', '3', '4']) {
    const b = makeEl('button', `btn-mode-${m}`, { 'data-mode': m, 'aria-pressed': m === '1' ? 'true' : 'false' }, m === '1' ? ['mode-btn', 'active'] : ['mode-btn']);
    bodyEl.appendChild(b);
  }
  for (const t of ['causal', 'verified', 'all']) {
    const b = makeEl('button', `btn-tier-${t}`, { 'data-tier': t, 'aria-pressed': t === 'verified' ? 'true' : 'false' }, t === 'verified' ? ['tier-btn', 'active'] : ['tier-btn']);
    bodyEl.appendChild(b);
  }
  for (const c of ['has_reads', 'governed', 'all', 'cold', 'deep']) {
    const b = makeEl('button', `btn-cohort-${c}`, { 'data-cohort': c, 'aria-pressed': c === 'has_reads' ? 'true' : 'false' }, c === 'has_reads' ? ['pill-btn', 'active'] : ['pill-btn']);
    bodyEl.appendChild(b);
  }
  for (const s of ['all', 'antigravity', 'claude']) {
    const b = makeEl('button', `btn-src-${s}`, { 'data-source': s, 'aria-pressed': s === 'all' ? 'true' : 'false' }, s === 'all' ? ['pill-btn', 'active'] : ['pill-btn']);
    bodyEl.appendChild(b);
  }
  for (const cw of ['0.1', '0.25']) {
    const b = makeEl('button', `btn-cw-${cw}`, { 'data-cw': cw, 'aria-pressed': cw === '0.1' ? 'true' : 'false' }, cw === '0.1' ? ['cw-btn', 'active'] : ['cw-btn']);
    bodyEl.appendChild(b);
  }
  for (const th of ['astral-teal', 'obsidian-razor']) {
    const b = makeEl('button', `btn-th-${th}`, { 'data-theme-choice': th, 'aria-pressed': th === 'astral-teal' ? 'true' : 'false' }, th === 'astral-teal' ? ['theme-btn', 'active'] : ['theme-btn']);
    bodyEl.appendChild(b);
  }
  for (const id of ['zone-pill-cold', 'zone-pill-warm', 'zone-pill-delegate', 'zone-pill-firewall', 'kpi-saved-pill', 'kpi-dist-sub', 'chart1-hide-zero', 'proj-rows', 'proj-total-label', 'proj-total-saved', 'proj-total-pct', 'mech-bar', 'mech-list', 'health-list', 'health-count', 'ts-canvas-wrap', 'timeseries-canvas', 'timeseries-tooltip', 'filter-start', 'filter-end', 'project-filter-btn', 'project-filter-label', 'project-popover', 'proj-select-all', 'proj-select-none', 'project-checklist', 'toggle-streamer', 'sse-pill', 'sse-label', 'hud-tooltip', 'hud-tooltip-title', 'hud-tooltip-body']) {
    getEl(id);
  }

  let currentSnap = {
    generatedAtMs: TS0 + 120000,
    meta: {
      mode: 1,
      tier: 'verified',
      cachedWeight: 0.1,
      firewallZone: 'COLD',
      liveContextTokens: 12000,
      mostRecentContextTokens: 12000,
      mostRecentFirewallZone: 'COLD',
      maxActiveContextTokens: 12000,
      liveContextProjName: 'dup-app (teamA)',
      activeConversations: 3,
      filteredActiveConversations: 1,
      totalTrees: 6,
      governedTrees: 5,
      filteredGovernedTrees: 2,
      governedP50Tokens: 12000,
      governedP90Tokens: 45000,
    },
    overall: {
      treeCount: 3,
      netSavedTokens: 15000,
      verifiedTokens: 15000,
      enforcedDirectTokens: 10000,
      guidedDirectTokens: 5000,
      negativeTokens: 0,
      calibratedTokens: 0,
      actualTokens: 85000,
      savingsPct: 15.0,
      p50Tokens: 0,
      p90Tokens: 0,
    },
    kpis: {
      totalSavedTokens: 15000,
      totalActualTokens: 85000,
      savingsPct: 15.0,
      p50Tokens: 0,
      p90Tokens: 0,
      enforcedDirectTokens: 10000,
      guidedDirectTokens: 5000,
      calibratedTokens: 0,
      peakSavedTokens: 0,
      ceilingMarginTokens: 123000,
    },
    projects: [
      { projId: 'dup-a', projName: 'dup-app', projLabel: 'dup-app (teamA)', treeCount: 1, netSavedTokens: 10000, verifiedTokens: 10000, enforcedDirectTokens: 10000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 50000, savingsPct: 16.7, p50Tokens: 10000, p90Tokens: 10000 },
      { projId: 'dup-b', projName: 'dup-app', projLabel: 'dup-app (teamB)', treeCount: 1, netSavedTokens: 5000, verifiedTokens: 5000, enforcedDirectTokens: 0, guidedDirectTokens: 5000, negativeTokens: 0, calibratedTokens: 0, actualTokens: 30000, savingsPct: 14.3, p50Tokens: 5000, p90Tokens: 5000 },
      { projId: 'zero-p', projName: 'zero-proj', projLabel: 'zero-proj', treeCount: 1, netSavedTokens: 0, verifiedTokens: 0, enforcedDirectTokens: 0, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 5000, savingsPct: 0, p50Tokens: 0, p90Tokens: 0 },
    ],
    mechanisms: [
      { key: '1a', label: 'Duplicate-read blocks', tokens: 10000, pct: 66.7 },
      { key: '1b', label: 'Range slicing', tokens: 5000, pct: 33.3 },
    ],
    mechanismsDetailed: [
      { key: '1a', label: 'Duplicate-read blocks', tokens: 10000, pct: 66.7 },
      { key: '1b_enforced', label: 'Range slicing (hook-enforced)', tokens: 0, pct: 0 },
      { key: '1b_guided', label: 'Bounded range reads (rule / voluntary)', tokens: 5000, pct: 33.3 },
      { key: '1d', label: 'Lean subagent shedding', tokens: 0, pct: 0 },
      { key: '2', label: 'Calibrated routing (local A/B)', tokens: 0, pct: 0 },
      { key: '1c_1e', label: 'Retry & over-delegation', tokens: 0, pct: 0 },
    ],
    gateHealth: [],
  };

  let currentTs = {
    startMs: TS0,
    endMs: TS0 + 180000,
    effectiveBucketMs: 60000,
    autoCoarsened: false,
    summary: { savedTokens: 15000, verifiedTokens: 15000, enforcedDirectTokens: 10000, guidedDirectTokens: 5000, calibratedTokens: 0, negativeTokens: 0, netTokens: 15000, deltaPeakTokens: 0 },
    buckets: [
      // 100% calibrated bucket (cal === pos) and negative bucket
      { tsMs: TS0, savedTokens: 10000, verifiedTokens: 0, enforcedDirectTokens: 0, guidedDirectTokens: 0, calibratedTokens: 10000, negativeTokens: 0, netTokens: 10000, peakSavedTokens: 0, turnCount: 1 },
      { tsMs: TS0 + 60000, savedTokens: 5000, verifiedTokens: 5000, enforcedDirectTokens: 3000, guidedDirectTokens: 2000, calibratedTokens: 0, negativeTokens: -4000, netTokens: 1000, peakSavedTokens: 0, turnCount: 1 },
      { tsMs: TS0 + 120000, savedTokens: 0, verifiedTokens: 0, enforcedDirectTokens: 0, guidedDirectTokens: 0, calibratedTokens: 0, negativeTokens: -2500, netTokens: -2500, peakSavedTokens: 0, turnCount: 1 },
    ],
  };

  const currentProjects = {
    projects: [
      { projId: 'dup-a', projName: 'dup-app', projLabel: 'dup-app (teamA)', treeCount: 1 },
      { projId: 'dup-b', projName: 'dup-app', projLabel: 'dup-app (teamB)', treeCount: 1 },
      { projId: 'zero-p', projName: 'zero-proj', projLabel: 'zero-proj', treeCount: 1 },
    ],
  };

  let openEs = null;
  function CapturingES() {
    this.readyState = 1;
    this.listeners = {};
    openEs = this;
  }
  CapturingES.prototype.addEventListener = function (n, fn) { this.listeners[n] = fn; };
  CapturingES.prototype.close = function () { this.readyState = 2; };

  let failFetchOnce = false;
  const timers = [];
  const sandbox = {
    window: {
      localStorage: { getItem() { return null; }, setItem() {} },
      matchMedia() { return { matches: false }; },
      EventSource: CapturingES,
      devicePixelRatio: 1,
      addEventListener() {},
      removeEventListener() {},
    },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: {
      hidden: false,
      documentElement: htmlEl,
      body: bodyEl,
      getElementById: getEl,
      querySelectorAll(sel) { return queryInside(htmlEl, sel); },
      querySelector(sel) { return queryInside(htmlEl, sel)[0] || null; },
      createElement(tag) { return makeEl(tag); },
      createElementNS(_ns, tag) { return makeEl(tag); },
      createTextNode(s) { return { textContent: s }; },
      addEventListener(n, fn) { (docListeners[n] ||= []).push(fn); },
    },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: CapturingES,
    URLSearchParams,
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    fetch: async (url) => {
      if (failFetchOnce) {
        failFetchOnce = false;
        throw new Error('offline sim');
      }
      const u = String(url);
      if (u.startsWith('/api/snapshot')) return { status: 200, ok: true, json: async () => currentSnap };
      if (u.startsWith('/api/timeseries')) return { status: 200, ok: true, json: async () => currentTs };
      return { status: 200, ok: true, json: async () => currentProjects };
    },
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((r) => setImmediate(r));

  const flush = async () => {
    while (timers.length > 0) {
      const fn = timers.shift();
      fn();
      await new Promise((r) => setImmediate(r));
    }
    await new Promise((r) => setImmediate(r));
  };

  // (a) #zone-pill-warm has NO 'hidden' class
  assert.equal(getEl('zone-pill-warm').classList.contains('hidden'), false, '#zone-pill-warm must not be hidden');

  // (b) #kpi-saved-pill uses filteredGovernedTrees (2 governed, not 5)
  assert.match(getEl('kpi-saved-pill').textContent, /\b2 governed\b/);

  // (c) #kpi-dist-sub shows governed P50/P90 note when kpis.p50Tokens === 0
  assert.equal(getEl('kpi-dist-sub').classList.contains('hidden'), false);
  assert.match(getEl('kpi-dist-sub').textContent, /12/);
  assert.match(getEl('kpi-dist-sub').textContent, /45/);

  // (d) #chart1-hide-zero defaults OFF (0-saved row visible) and clicking toggles hiding 0-saved rows
  const hideZeroBtn = getEl('chart1-hide-zero');
  assert.equal(hideZeroBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(getEl('proj-rows').children.length, 3, '0-saved project row shown when toggle defaults OFF');
  hideZeroBtn.trigger('click');
  assert.equal(hideZeroBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(getEl('proj-rows').children.length, 2, 'clicking #chart1-hide-zero hides 0-saved row');
  hideZeroBtn.trigger('click');
  assert.equal(getEl('proj-rows').children.length, 3, 'toggling back restores 0-saved row');

  // (f) Chart 2 canvas renders 100% calibrated + negative areaGrad and responds to ArrowRight / Escape
  assert.ok(gradStops.length > 0, 'Chart 2 canvas rendered gradient stops for calibrated/negative bars');
  const tsCanvas = getEl('timeseries-canvas');
  const tsTip = getEl('timeseries-tooltip');
  tsCanvas.trigger('keydown', { key: 'ArrowRight' });
  assert.equal(tsTip.classList.contains('hidden'), false, 'ArrowRight opens timeseries keyboard tooltip');
  tsCanvas.trigger('keydown', { key: 'Escape' });
  assert.equal(tsTip.classList.contains('hidden'), true, 'Escape closes timeseries tooltip');

  // (g) & (i) Popover Escape closes & focuses #project-filter-btn; #proj-select-all clears selectedProjects -> 'All projects'
  const popBtn = getEl('project-filter-btn');
  const popover = getEl('project-popover');
  popBtn.trigger('click');
  assert.equal(popover.classList.contains('hidden'), false);
  const checkInputs = queryInside(getEl('project-checklist'), 'input');
  assert.ok(checkInputs.length >= 2);
  checkInputs[0].checked = true;
  checkInputs[0].trigger('change');
  await flush();
  assert.notEqual(getEl('project-filter-label').textContent, 'All projects');
  getEl('proj-select-all').trigger('click');
  await flush();
  assert.equal(getEl('project-filter-label').textContent, 'All projects');

  const focusBefore = popBtn.focusCount;
  for (const fn of docListeners.keydown || []) fn({ key: 'Escape', target: popover, preventDefault() {} });
  assert.equal(popover.classList.contains('hidden'), true, 'Escape closes #project-popover');
  assert.ok(popBtn.focusCount > focusBefore, 'Escape calls focus() on #project-filter-btn');

  // (h) Custom date clear restores [data-window="all"] aria-pressed="true" & 'active'
  const winAllBtn = byId.get('btn-win-all');
  const fStart = getEl('filter-start');
  const fEnd = getEl('filter-end');
  fStart.value = '2026-12-16T02:00';
  fStart.trigger('change');
  await flush();
  assert.equal(winAllBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(winAllBtn.classList.contains('active'), false);
  fStart.value = '';
  fEnd.value = '';
  fStart.trigger('change');
  await flush();
  assert.equal(winAllBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(winAllBtn.classList.contains('active'), true);

  // (k) Streamer Mode masks duplicate projIds via distinct projLabels
  getEl('toggle-streamer').trigger('click');
  const streamerTexts = getEl('proj-rows').children.map((row) => {
    const nameEl = queryInside(row, '.proj-name-text')[0];
    return nameEl ? nameEl.textContent : '';
  });
  assert.ok(streamerTexts.some((t) => /^Project #\d+$/.test(t)), 'Streamer Mode masks project names');
  assert.equal(new Set(streamerTexts).size, 3, 'duplicate projIds remain distinct under Streamer Mode');
  getEl('toggle-streamer').trigger('click');

  // (e) Negative totals & negative mechanism pct rendering
  currentSnap = {
    ...currentSnap,
    overall: { ...currentSnap.overall, netSavedTokens: -5000, verifiedTokens: 0, enforcedDirectTokens: 0, guidedDirectTokens: 0, negativeTokens: -5000, actualTokens: 50000, savingsPct: -10.0 },
    kpis: { ...currentSnap.kpis, totalSavedTokens: -5000, totalActualTokens: 50000, savingsPct: -10.0, enforcedDirectTokens: 0, guidedDirectTokens: 0 },
    projects: [
      { projId: 'dup-a', projName: 'dup-app', projLabel: 'dup-app (teamA)', treeCount: 1, netSavedTokens: -5000, verifiedTokens: 0, enforcedDirectTokens: 0, guidedDirectTokens: 0, negativeTokens: -5000, calibratedTokens: 0, actualTokens: 50000, savingsPct: -11.1, p50Tokens: -5000, p90Tokens: -5000 },
    ],
    mechanismsDetailed: [
      { key: '1a', label: 'Duplicate-read blocks', tokens: 0, pct: 0 },
      { key: '1c_1e', label: 'Retry & over-delegation', tokens: -5000, pct: -100 },
    ],
  };
  openEs.listeners.update();
  await flush();
  assert.equal(getEl('proj-total-pct').classList.contains('is-neg'), true, '#proj-total-pct gets is-neg when negative');
  const mechPcts = queryInside(getEl('mech-list'), '.mech-pct');
  assert.ok(
    mechPcts.some((el) => el.classList.contains('is-neg') && el.textContent.trim() === '-100.0%'),
    'negative .mech-pct gets is-neg and renders signed percentage',
  );

  // (j) SSE 'offline' recovers to 'live' when readyState === 1 on successful refreshAll()
  failFetchOnce = true;
  if (openEs.listeners.error) openEs.listeners.error();
  openEs.readyState = 2;
  openEs.listeners.update();
  await flush();
  openEs.readyState = 1;
  openEs.listeners.update();
  await flush();
  assert.equal(getEl('sse-pill').classList.contains('state-live'), true, 'SSE pill recovers to state-live when readyState === 1 on refreshAll()');
  assert.equal(getEl('sse-label').textContent, 'LIVE');
});

test('PR #15 P2-1: clipped multi-agent peak cache key includes exact window bounds', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-pr15-p2-1-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_ROOT = 'e1500001-0000-4000-8000-000000000001';
  const CONV_C1 = 'e1500001-0000-4000-8000-000000000002';
  const CONV_C2 = 'e1500001-0000-4000-8000-000000000003';

  const slice1 = listing(1, 300, 1000, () => 'x'.repeat(55));
  const slice2 = listing(301, 700, 1000, () => 'y'.repeat(55));
  const tiny = listing(1, 5, 5, () => 'z'.repeat(10));

  writeTranscript(brain, CONV_ROOT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(99), content: 'delegate' },
    planner(1, 100, {
      input: 65000,
      output: 100,
      calls: [
        { id: 'c1', name: 'invoke_subagent', args: { Model: 'm', Prompt: 'child 1' } },
        { id: 'c2', name: 'invoke_subagent', args: { Model: 'm', Prompt: 'child 2' } },
      ],
    }),
    generic(2, 101, `Created the following subagent:\n{"conversationId": "${CONV_C1}"}`, { call_id: 'c1' }),
    generic(3, 102, `Created the following subagent:\n{"conversationId": "${CONV_C2}"}`, { call_id: 'c2' }),
  ]);

  // child1 has an enforced 1b chain: high saving at t=50s, smaller positive saving at t=250s,
  // with prior setup turns at t=-20s and t=-10s (outside both Window A and Window B).
  writeTranscript(brain, CONV_C1, [
    planner(1, -20, { input: 1000, output: 30, calls: [readCall('/w/big.md')] }),
    denied(2, -19, rangeMsg('big.md', 58000, 1000, 800)),
    planner(3, -10, { input: 1000, output: 30, calls: [readCall('/w/big.md', 1, 300)] }),
    generic(4, -9, slice1),
    planner(5, 50, { input: 2500, cacheRead: 62000, output: 30, calls: [readCall('/w/big.md', 301, 700)] }),
    generic(6, 51, slice2),
    planner(7, 250, { input: 2500, cacheRead: 62000, output: 30 }),
  ]);

  writeTranscript(brain, CONV_C2, [
    planner(1, 150, { input: 5000, output: 30, calls: [readCall('/w/tiny.txt', 1, 5)] }),
    generic(2, 151, tiny),
  ]);

  fs.writeFileSync(
    path.join(tel, 'events-2026-12.jsonl'),
    JSON.stringify({ v: 1, ts: TS0 + 105000, ev: 'noop', convId: CONV_ROOT, projId: 'clip-proj', projName: 'Clip Proj' }) + '\n',
  );

  const wAStart = TS0;
  const wAEnd = TS0 + 200000;
  const wBStart = TS0 + 80000;
  const wBEnd = TS0 + 300000;

  const idx1 = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => TS0 + 400000,
  });
  const srv1 = S.createDashboardServer({ indexer: idx1, port: 0, now: () => TS0 + 400000 });

  const idx2 = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => TS0 + 400000,
  });
  const srv2 = S.createDashboardServer({ indexer: idx2, port: 0, now: () => TS0 + 400000 });

  try {
    const info1 = await srv1.start();
    const auth1 = { Authorization: 'Bearer ' + info1.launchToken };
    const info2 = await srv2.start();
    const auth2 = { Authorization: 'Bearer ' + info2.launchToken };

    // Confirm both clipped windows share identical turns.length, turns[0], turns[last], and events.length.
    const fA = E.filterTrees(idx1.getTrees(), { windowStartMs: wAStart, windowEndMs: wAEnd })[0];
    const fB = E.filterTrees(idx1.getTrees(), { windowStartMs: wBStart, windowEndMs: wBEnd })[0];
    assert.equal(fA.turns.length, 3);
    assert.equal(fB.turns.length, 3);
    assert.equal(fA.turns[0].tsMs, TS0 + 100000);
    assert.equal(fB.turns[0].tsMs, TS0 + 100000);
    assert.equal(fA.turns[2].tsMs, TS0 + 150000);
    assert.equal(fB.turns[2].tsMs, TS0 + 150000);
    assert.equal(fA.events.length, 1);
    assert.equal(fB.events.length, 1);

    const qA = `mode=4&tier=verified&cohort=has_reads&startMs=${wAStart}&endMs=${wAEnd}`;
    const qB = `mode=4&tier=verified&cohort=has_reads&startMs=${wBStart}&endMs=${wBEnd}`;

    const snapA = (await httpReq(info1.port, `/api/snapshot?${qA}`, { headers: auth1 })).json;
    await httpReq(info1.port, `/api/timeseries?${qA}&bucket=1m`, { headers: auth1 });

    const snapB1 = (await httpReq(info1.port, `/api/snapshot?${qB}`, { headers: auth1 })).json;
    const tsB1 = (await httpReq(info1.port, `/api/timeseries?${qB}&bucket=1m`, { headers: auth1 })).json;

    const snapB2 = (await httpReq(info2.port, `/api/snapshot?${qB}`, { headers: auth2 })).json;
    const tsB2 = (await httpReq(info2.port, `/api/timeseries?${qB}&bucket=1m`, { headers: auth2 })).json;

    assert.ok(snapA.kpis.peakSavedTokens > snapB1.kpis.peakSavedTokens, 'Window A peak exceeds Window B peak');
    assert.ok(snapB1.kpis.peakSavedTokens > 0, 'Window B retains positive deltaPeak');
    assert.equal(snapB1.kpis.peakSavedTokens, snapB2.kpis.peakSavedTokens, 'Window B snapshot avoids stale Window A cache');
    assert.equal(tsB1.summary.deltaPeakTokens, tsB2.summary.deltaPeakTokens, 'Window B timeseries avoids stale Window A cache');
    assert.equal(snapB1.kpis.peakSavedTokens, tsB1.summary.deltaPeakTokens);
  } finally {
    await srv1.stop();
    await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR #15 P2-2: replay-only cached 1a savings excluded from bounded-window read detection', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-pr15-p2-2-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_R = 'e1500002-0000-4000-8000-000000000001';
  const docBody = listing(1, 50, 50, () => 'r'.repeat(40));

  writeTranscript(brain, CONV_R, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'start' },
    planner(1, 1, { input: 20000, output: 50, calls: [readCall('/r/doc.md', 1, 50)] }),
    generic(2, 2, docBody),
    planner(3, 10, { input: 2000, cacheRead: 20000, output: 50, calls: [readCall('/r/doc.md', 1, 50)] }),
    denied(4, 11, dupMsg('doc.md', 'deadbeef', 2)),
    planner(5, 20, { input: 1000, cacheRead: 21000, output: 50 }),
    planner(6, 620, { input: 1000, cacheRead: 22000, output: 50 }),
    planner(7, 640, { input: 1000, cacheRead: 23000, output: 50 }),
  ]);

  fs.writeFileSync(
    path.join(tel, 'events-2026-12.jsonl'),
    JSON.stringify({ v: 1, ts: TS0 + 11000, ev: 'deny_dup', convId: CONV_R, projId: 'replay-p', projName: 'Replay Proj' }) + '\n',
  );

  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => TS0 + 900000,
  });
  const srv = S.createDashboardServer({ indexer: idx, port: 0, now: () => TS0 + 900000 });

  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const winStart = TS0 + 600000;
    const winEnd = TS0 + 900000;
    const inWin = E.filterTrees(idx.getTrees(), { windowStartMs: winStart, windowEndMs: winEnd });
    assert.equal(inWin.length, 1);
    assert.equal(inWin[0].events.length, 2);
    assert.ok(inWin[0].events.every((e) => e.tier === '1a' && e.uncached === 0 && e.cached > 0), 'window carries replay-only 1a events');

    const wq = `startMs=${winStart}&endMs=${winEnd}`;
    const bReads = (await httpReq(info.port, `/api/snapshot?cohort=has_reads&${wq}`, { headers: auth })).json;
    assert.equal(bReads.overall.treeCount, 0, 'bounded cohort=has_reads excludes replay-only turns');
    assert.equal(bReads.projects.length, 0);

    const bAll = (await httpReq(info.port, `/api/snapshot?cohort=all&${wq}`, { headers: auth })).json;
    assert.equal(bAll.overall.treeCount, 1, 'bounded cohort=all retains the session');
    assert.equal(bAll.overall.readCount, 0, 'bounded cohort=all reports readCount === 0');
    assert.equal(bAll.projects[0].readCount, 0);

    const fullReads = (await httpReq(info.port, '/api/snapshot?cohort=has_reads&window=all', { headers: auth })).json;
    assert.equal(fullReads.overall.treeCount, 1, 'window=all + cohort=has_reads still includes the session');
    assert.ok(fullReads.overall.readCount >= 2, 'window=all preserves full readCount >= 2');

    // Synthetic mock tree lacking timestamp arrays must not count replay-only 1a events.
    const mockFiltered = {
      tree: { rootId: 'mock', members: [], turns: [{ tsMs: TS0 + 1000 }, { tsMs: TS0 + 620000 }] },
      turns: [{ tsMs: TS0 + 620000 }],
      events: [{ tier: '1a', tsMs: TS0 + 620000, uncached: 0, cached: 500 }],
    };
    assert.equal(S.estimateFilteredReadCount(mockFiltered, new Map(), winStart, winEnd, true), 0);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tier 2 calibrates from ab-summary.json written by scratch/run-ab-benchmark.ps1 (tgOff/tgOn combinedTotal.cumCtx)', async () => {
  // Shape mirrors the real benchmark output: run-ab-benchmark.ps1 writes { generatedAtUtc, suite,
  // symmetryChecks, tgOff, tgOn, observedDeltasCombined }, where tgOff/tgOn are run trees whose
  // combinedTotal.cumCtx is cumulative input context (cumUncachedIn + cumCacheRead) for coordinator + subagents.
  const runTree = (cumUncachedIn, cumCacheRead) => ({
    rootConversationId: '00000000-0000-4000-8000-0000000000aa',
    wallSeconds: 100,
    nodeCount: 3,
    subagentCount: 2,
    coordinator: {},
    subagents: [],
    subagentsAggregate: { count: 2 },
    combinedTotal: {
      conversations: 3, userPrompts: 4, turns: 20,
      cumCtx: cumUncachedIn + cumCacheRead, cumUncachedIn, cumCacheRead, cumOut: 5000,
    },
  });
  const realShaped = {
    generatedAtUtc: '2026-12-13T14:01:07.000Z',
    suite: 'fixture',
    symmetryChecks: { sameUserPromptCount: true, sameSubagentCount: true, warnings: [] },
    tgOff: runTree(200000, 800000), // cumCtx 1,000,000
    tgOn: runTree(160000, 640000), // cumCtx 800,000
    observedDeltasCombined: { cumCtxPct: -20 },
  };
  const cal = E.calibrateTier2([realShaped]);
  assert.ok(Math.abs(cal.savingsRate - 0.2) < 1e-9,
    `real-shaped ab-summary.json yields savingsRate 0.20 from tgOff/tgOn cumCtx (got ${cal.savingsRate})`);
  // Pooled by tokens across summaries, same as the baselineTokens/governedTokens shape.
  const pooled = E.calibrateTier2([realShaped, { baselineTokens: 1000000, governedTokens: 1000000 }]);
  assert.ok(Math.abs(pooled.savingsRate - 0.1) < 1e-9, `pooled savingsRate 0.10 (got ${pooled.savingsRate})`);
  // A tgOff/tgOn summary without combinedTotal.cumCtx carries no token data and is ignored.
  assert.deepEqual(E.calibrateTier2([{ tgOff: {}, tgOn: {} }]), { savingsRate: 0 });

  // End to end: the indexer loads the real-shaped file from abResultsDir.
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-t2ab-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const abDir = path.join(tmp, 'ab-results');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  fs.mkdirSync(path.join(abDir, '20261213-140107-fixture'), { recursive: true });
  fs.writeFileSync(path.join(abDir, '20261213-140107-fixture', 'ab-summary.json'), JSON.stringify(realShaped, null, 2));

  const ID_LEAN_ROOT = '44444444-0000-4000-8000-000000000001';
  const ID_LEAN_SUB = '44444444-0000-4000-8000-000000000002';
  const body = listing(1, 50, 50, () => 'm'.repeat(40));
  const dup = dupMsg('mod.js', '1234abcd', 2);
  writeTranscript(brain, ID_LEAN_ROOT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'build' },
    planner(1, 10, { input: 20000, cacheRead: 45000, output: 200, calls: [readCall('/w/mod.js', 1, 50)] }),
    generic(2, 11, body),
    planner(3, 30, { input: 5000, cacheRead: 65000, output: 150, calls: [readCall('/w/mod.js', 1, 50)] }),
    denied(4, 31, dup),
    planner(5, 60, {
      input: 4000, cacheRead: 72000, output: 150,
      calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-worker', Prompt: 'edit' } }],
    }),
    generic(6, 61, `{"conversationId": "${ID_LEAN_SUB}"}`),
    planner(7, 120, { input: 3000, cacheRead: 76000, output: 180 }),
  ]);
  writeTranscript(brain, ID_LEAN_SUB, [
    planner(1, 70, { input: 15000, cacheRead: 0, output: 120 }),
    planner(2, 85, { input: 3000, cacheRead: 15000, output: 120 }),
    planner(3, 100, { input: 2000, cacheRead: 18000, output: 120 }),
  ]);

  let idx = null;
  try {
    idx = createIndexer({
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      abResultsDir: abDir,
      watchTelemetry: false,
    });
    await idx.start();
    const leanTree = idx.getTrees().find((t) => t.rootId === ID_LEAN_ROOT);
    assert.equal(leanTree.hasLeanSubagent, true);
    assert.ok(Math.abs(leanTree.tier2Rate - 0.2) < 1e-9,
      `real-shaped ab-summary.json on disk calibrates tier2Rate=0.20 (got ${leanTree.tier2Rate})`);
    assert.ok(leanTree.tier2 > 0, 'qualifying lean-worker tree earns positive Tier-2 tokens from a real-shaped ab-summary.json');
  } finally {
    if (idx) idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tier 2 row is labeled when a negative pooled local A/B rate is clamped to 0 (measured values, no fallback)', async () => {
  // Token totals equal the two local runs on the dev PC (2026-12-13): pooled TG=ON used 8.05% more context.
  const realShaped = (off, on) => ({
    generatedAtUtc: '2026-12-13T13:25:47.000Z',
    tgOff: { rootConversationId: 'off', combinedTotal: { cumCtx: off } },
    tgOn: { rootConversationId: 'on', combinedTotal: { cumCtx: on } },
    observedDeltasCombined: {},
  });
  const runs = [realShaped(301443, 861942), realShaped(1306221, 875107)];

  const st = E.tier2CalibrationStatus(runs);
  assert.equal(st.summaryCount, 2);
  assert.equal(st.baselineTokens, 1607664);
  assert.equal(st.governedTokens, 1737049);
  assert.ok(Math.abs(st.rawRate - (1607664 - 1737049) / 1607664) < 1e-12, 'rawRate is the measured pooled rate');
  assert.equal(st.savingsRate, 0);
  assert.equal(st.clamped, true);
  assert.deepEqual(E.calibrateTier2(runs), { savingsRate: 0 }, 'calibrated rate stays clamped at 0');
  const pos = E.tier2CalibrationStatus([realShaped(1306221, 875107)]);
  assert.equal(pos.clamped, false);
  assert.ok(pos.savingsRate > 0.33 && pos.savingsRate < 0.331);
  const none = E.tier2CalibrationStatus([]);
  assert.equal(none.rawRate, null, 'no token data reports rawRate null, not a substituted value');
  assert.equal(none.clamped, false);

  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-t2clamp-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const abDir = path.join(tmp, 'ab-results');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  fs.mkdirSync(path.join(abDir, 'run-a'), { recursive: true });
  fs.mkdirSync(path.join(abDir, 'run-b'), { recursive: true });
  fs.writeFileSync(path.join(abDir, 'run-a', 'ab-summary.json'), JSON.stringify(runs[0]));
  fs.writeFileSync(path.join(abDir, 'run-b', 'ab-summary.json'), JSON.stringify(runs[1]));

  const ID_LEAN_ROOT = '55555555-0000-4000-8000-000000000001';
  const ID_LEAN_SUB = '55555555-0000-4000-8000-000000000002';
  writeTranscript(brain, ID_LEAN_ROOT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'build' },
    planner(1, 10, { input: 20000, cacheRead: 45000, output: 200, calls: [readCall('/w/mod.js', 1, 50)] }),
    generic(2, 11, listing(1, 50, 50, () => 'm'.repeat(40))),
    planner(3, 30, { input: 5000, cacheRead: 65000, output: 150, calls: [readCall('/w/mod.js', 1, 50)] }),
    denied(4, 31, dupMsg('mod.js', '1234abcd', 2)),
    planner(5, 60, {
      input: 4000, cacheRead: 72000, output: 150,
      calls: [{ name: 'invoke_subagent', args: { TypeName: 'lean-worker', Prompt: 'edit' } }],
    }),
    generic(6, 61, `{"conversationId": "${ID_LEAN_SUB}"}`),
    planner(7, 120, { input: 3000, cacheRead: 76000, output: 180 }),
  ]);
  writeTranscript(brain, ID_LEAN_SUB, [
    planner(1, 70, { input: 15000, cacheRead: 0, output: 120 }),
    planner(2, 85, { input: 3000, cacheRead: 15000, output: 120 }),
    planner(3, 100, { input: 2000, cacheRead: 18000, output: 120 }),
  ]);

  const expectedNote = 'Clamped to 0: pooled local A/B raw rate -8.05% (2 summaries, ' +
    'TG=OFF 1,607,664 vs TG=ON 1,737,049 cumulative input tokens)';
  let srv = null;
  try {
    srv = S.createDashboardServer({
      port: 0,
      now: () => TS0 + 400000,
      indexerOptions: { brainRoots: [{ path: brain, env: 'ide' }], telemetryDir: tel, abResultsDir: abDir, watchTelemetry: false },
    });
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };
    const q = (mode, tier) =>
      `/api/snapshot?mode=${mode}&cachedWeight=0.1&tier=${tier}&cohort=governed&startMs=${TS0}&endMs=${TS0 + 400000}&bucket=1m`;

    const snap = (await httpReq(info.port, q(3, 'all'), { headers: auth })).json;
    const cal = snap.meta.tier2Calibration;
    assert.equal(cal.source, 'ab-results');
    assert.equal(cal.clamped, true);
    assert.equal(cal.summaryCount, 2);
    assert.equal(cal.baselineTokens, 1607664);
    assert.equal(cal.governedTokens, 1737049);
    for (const list of [snap.mechanisms, snap.mechanismsDetailed]) {
      const row = list.find((m) => m.key === '2');
      assert.equal(row.tokens, 0, 'clamped calibration keeps Tier 2 at 0 tokens');
      assert.equal(row.note, expectedNote, 'Tier 2 row carries the clamp label with the measured raw rate');
      for (const other of list.filter((m) => m.key !== '2')) assert.equal(other.note, undefined);
    }
    assert.equal(snap.overall.calibratedTokens, 0);

    // The label only explains a clamped 0 where Tier 2 is in scope.
    const verifiedOnly = (await httpReq(info.port, q(3, 'verified'), { headers: auth })).json;
    assert.equal(verifiedOnly.mechanisms.find((m) => m.key === '2').note, undefined, 'no label when Tier 2 is not selected');
    const peak = (await httpReq(info.port, q(4, 'all'), { headers: auth })).json;
    assert.equal(peak.mechanisms.find((m) => m.key === '2').note, undefined, 'no label in Mode 4');
  } finally {
    if (srv) await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server: /api/timeseries per-project breakdown and /api/projects matchingTreeCount across filters', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tsproj-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const brain = path.join(tmp, 'brain');
  const claude = path.join(tmp, 'claude');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(claude, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_ALPHA = 'a1111111-0000-4000-8000-000000000001';
  const CONV_BETA = 'sess-beta-001';
  const CONV_GAMMA = 'c3333333-0000-4000-8000-000000000003';
  const nowMs = TS0 + 3600000;
  const wsFile = (name, file) => (process.platform === 'win32' ? `C:\\ws\\${name}\\${file}` : `/ws/${name}/${file}`);
  const wsDir = (name) => (process.platform === 'win32' ? `C:\\ws\\${name}` : `/ws/${name}`);

  // alpha: Antigravity, governed, 6 turns (deep), 310s (5to20m), events in buckets 3000s & 3300s
  const alphaSlice = listing(1, 100, 1200, () => 'a'.repeat(55));
  writeTranscript(brain, CONV_ALPHA, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(2999), content: 'alpha' },
    planner(1, 3000, { input: 30000, output: 100, calls: [readCall(wsFile('alpha', 'a.js'), 1, 100)] }),
    generic(2, 3001, alphaSlice),
    planner(3, 3060, { input: 5000, cacheRead: 30000, output: 100 }),
    planner(4, 3120, { input: 4000, cacheRead: 34000, output: 100 }),
    planner(5, 3180, { input: 3000, cacheRead: 37000, output: 100 }),
    planner(6, 3304, { input: 3000, cacheRead: 39000, output: 100, calls: [readCall(wsFile('alpha', 'a.js'), 1, 100)] }),
    denied(7, 3305, dupMsg('a.js', 'aa11bb22', 2)),
    planner(8, 3310, { input: 2000, cacheRead: 40000, output: 100 }),
  ]);

  // beta: Claude Code, governed, 3 turns (cold), 30s (lt1m), events in bucket 3300s
  const betaDir = path.join(claude, 'beta-proj');
  fs.mkdirSync(betaDir, { recursive: true });
  const betaLines = Array.from({ length: 80 }, (_, i) => `${i + 1}\t${'b'.repeat(55)}`).join('\n');
  fs.writeFileSync(
    path.join(betaDir, `${CONV_BETA}.jsonl`),
    [
      { type: 'attachment', timestamp: iso(3299), attachment: { type: 'hook_additional_context', content: '[token-governor] SessionStart' } },
      {
        type: 'assistant',
        timestamp: iso(3300),
        cwd: wsDir('beta'),
        message: {
          id: 'cb_1',
          usage: { input_tokens: 18000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 80 },
          content: [{ type: 'tool_use', id: 'tu_b1', name: 'Read', input: { file_path: wsFile('beta', 'b.js'), offset: 1, limit: 80 } }],
        },
      },
      {
        type: 'user',
        timestamp: iso(3301),
        cwd: wsDir('beta'),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_b1', content: betaLines }] },
        toolUseResult: { file: { startLine: 1, numLines: 80, totalLines: 1000 } },
      },
      {
        type: 'assistant',
        timestamp: iso(3315),
        cwd: wsDir('beta'),
        message: {
          id: 'cb_2',
          usage: { input_tokens: 4000, cache_creation_input_tokens: 0, cache_read_input_tokens: 18000, output_tokens: 60 },
          content: [{ type: 'tool_use', id: 'tu_b2', name: 'Read', input: { file_path: wsFile('beta', 'b.js'), offset: 1, limit: 80 } }],
        },
      },
      {
        type: 'user',
        timestamp: iso(3316),
        cwd: wsDir('beta'),
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu_b2',
            is_error: true,
            content: `<tool_use_error>PreToolUse:Read hook error: ${claudeHookDupMsg('b.js', 'lines 1-80 (offset: 1, limit: 80)', 'bb22cc33', false)}</tool_use_error>`,
          }],
        },
      },
      {
        type: 'assistant',
        timestamp: iso(3330),
        cwd: wsDir('beta'),
        message: { id: 'cb_3', usage: { input_tokens: 2000, cache_creation_input_tokens: 0, cache_read_input_tokens: 20000, output_tokens: 50 }, content: [{ type: 'text', text: 'done' }] },
      },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );

  // gamma: Antigravity, ungoverned, zero savings, 2 turns (cold), 20s (lt1m), outside 15m window
  writeTranscript(brain, CONV_GAMMA, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(59), content: 'gamma' },
    planner(1, 60, { input: 5000, output: 50, calls: [readCall(wsFile('gamma', 'g.txt'), 1, 20)] }),
    generic(2, 61, listing(1, 20, 20, () => 'g'.repeat(30))),
    planner(3, 80, { input: 1000, cacheRead: 5000, output: 40 }),
  ]);

  fs.writeFileSync(
    path.join(tel, 'events-2026-12.jsonl'),
    [
      { v: 1, ts: TS0 + 3001000, ev: 'confirm_read', convId: CONV_ALPHA, projId: 'alpha', projName: 'alpha' },
      { v: 1, ts: TS0 + 3305000, ev: 'deny_dup', convId: CONV_ALPHA, projId: 'alpha', projName: 'alpha' },
      { v: 1, ts: TS0 + 3316000, ev: 'deny_dup', convId: CONV_BETA, projId: 'beta', projName: 'beta' },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );

  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    claudeProjectsRoots: [claude],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => nowMs,
    inferWorkspace: (paths) => (Array.isArray(paths) && paths[0]) ? String(paths[0]) : '',
    resolveIdentity: (ws) => {
      const s = String(ws || '').replace(/\\/g, '/');
      if (s.includes('/alpha')) return { projId: 'alpha', projName: 'alpha' };
      if (s.includes('/beta')) return { projId: 'beta', projName: 'beta' };
      if (s.includes('/gamma')) return { projId: 'gamma', projName: 'gamma' };
      return { ...E.UNASSIGNED };
    },
  });

  const srv = S.createDashboardServer({ indexer: idx, port: 0, now: () => nowMs });
  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    // Verify /api/timeseries across Modes 1, 3, and 4
    for (const mode of [1, 3, 4]) {
      const ts = (await httpReq(info.port, `/api/timeseries?mode=${mode}&tier=verified&cohort=has_reads&window=15m&bucket=1m`, { headers: auth })).json;
      assert.equal(ts.projects.length, 2, `mode ${mode} 15m window includes alpha & beta`);
      assert.deepEqual(ts.projects.map((p) => p.projId).sort(), ['alpha', 'beta']);

      const emptyBuckets = ts.buckets.filter((b) => b.savedTokens === 0 && b.negativeTokens === 0);
      assert.ok(emptyBuckets.length > 0, `mode ${mode} includes empty buckets`);
      for (const eb of emptyBuckets) {
        assert.deepEqual(eb.byProject, [], `mode ${mode} empty bucket has byProject: []`);
      }

      for (const b of ts.buckets) {
        const sumSaved = b.byProject.reduce((s, p) => s + p.savedTokens, 0);
        const sumNet = b.byProject.reduce((s, p) => s + p.netTokens, 0);
        assert.ok(Math.abs(sumSaved - b.savedTokens) < 1e-6, `mode ${mode} bucket savedTokens conserved`);
        assert.ok(Math.abs(sumNet - b.netTokens) < 1e-6, `mode ${mode} bucket netTokens conserved`);
      }

      if (mode === 4) {
        const sumProjPeak = ts.projects.reduce((s, p) => s + p.savedTokens, 0);
        assert.ok(sumProjPeak > 0, 'mode 4 projects hold positive deltaPeak');
        assert.ok(Math.abs(sumProjPeak - ts.summary.deltaPeakTokens) < 1e-6, 'mode 4 ts.projects sums to deltaPeakTokens');
        const byProjTotal = ts.buckets.reduce((s, b) => s + b.byProject.reduce((x, p) => x + p.savedTokens, 0), 0);
        assert.ok(Math.abs(byProjTotal - ts.summary.deltaPeakTokens) < 1e-6, 'mode 4 buckets[].byProject sums to deltaPeakTokens');
      } else {
        const sharedBucket = ts.buckets.find((b) => b.tsMs === TS0 + 3300000);
        assert.ok(sharedBucket, 'shared bucket at TS0+3300s exists');
        assert.deepEqual(sharedBucket.byProject.map((p) => p.projId).sort(), ['alpha', 'beta'], `mode ${mode} shared bucket stacks alpha & beta`);
      }
    }

    // window=all includes zero-savings gamma in top-level projects
    const tsAll = (await httpReq(info.port, '/api/timeseries?mode=1&tier=verified&cohort=has_reads&window=all&bucket=1m', { headers: auth })).json;
    assert.deepEqual(tsAll.projects.map((p) => p.projId).sort(), ['alpha', 'beta', 'gamma']);
    const gammaEntry = tsAll.projects.find((p) => p.projId === 'gamma');
    assert.deepEqual([gammaEntry.treeCount, gammaEntry.savedTokens, gammaEntry.negativeTokens, gammaEntry.netTokens], [1, 0, 0, 0]);

    // ?projects=alpha scopes both buckets[].byProject and top-level projects strictly to alpha; clearing restores all
    const tsAlpha = (await httpReq(info.port, '/api/timeseries?mode=1&tier=verified&cohort=has_reads&window=all&bucket=1m&projects=alpha', { headers: auth })).json;
    assert.deepEqual(tsAlpha.projects.map((p) => p.projId), ['alpha']);
    for (const b of tsAlpha.buckets) {
      for (const bp of b.byProject) {
        assert.equal(bp.projId, 'alpha');
      }
    }
    const tsCleared = (await httpReq(info.port, '/api/timeseries?mode=1&tier=verified&cohort=has_reads&window=all&bucket=1m', { headers: auth })).json;
    assert.deepEqual(tsCleared.projects.map((p) => p.projId).sort(), ['alpha', 'beta', 'gamma']);

    // /api/projects keeps all-time treeCount intact while matchingTreeCount reflects window/cohort/depth/duration/source, ignoring ?projects=
    const byId = (res) => new Map(res.json.projects.map((p) => [p.projId, p]));

    const pWin15 = byId(await httpReq(info.port, '/api/projects?cohort=has_reads&window=15m&projects=alpha', { headers: auth }));
    assert.equal(pWin15.get('alpha').treeCount, 1);
    assert.equal(pWin15.get('alpha').matchingTreeCount, 1);
    assert.equal(pWin15.get('beta').treeCount, 1);
    assert.equal(pWin15.get('beta').matchingTreeCount, 1, 'ignores ?projects=alpha so sibling in-view count stays visible');
    assert.equal(pWin15.get('gamma').treeCount, 1);
    assert.equal(pWin15.get('gamma').matchingTreeCount, 0, 'gamma outside 15m window');

    const pGov = byId(await httpReq(info.port, '/api/projects?cohort=governed&window=all', { headers: auth }));
    assert.deepEqual([pGov.get('alpha').matchingTreeCount, pGov.get('beta').matchingTreeCount, pGov.get('gamma').matchingTreeCount], [1, 1, 0]);

    const pDeep = byId(await httpReq(info.port, '/api/projects?cohort=has_reads&window=all&depth=deep', { headers: auth }));
    assert.deepEqual([pDeep.get('alpha').matchingTreeCount, pDeep.get('beta').matchingTreeCount, pDeep.get('gamma').matchingTreeCount], [1, 0, 0]);

    const pDur = byId(await httpReq(info.port, '/api/projects?cohort=has_reads&window=all&duration=lt1m', { headers: auth }));
    assert.deepEqual([pDur.get('alpha').matchingTreeCount, pDur.get('beta').matchingTreeCount, pDur.get('gamma').matchingTreeCount], [0, 1, 1]);

    const pClaude = byId(await httpReq(info.port, '/api/projects?cohort=has_reads&window=all&source=claude', { headers: auth }));
    assert.deepEqual([...pClaude.keys()], ['beta']);
    assert.equal(pClaude.get('beta').treeCount, 1);
    assert.equal(pClaude.get('beta').matchingTreeCount, 1);

    // Backward compatibility of buildProjectsPayload signatures
    const p2Arg = S.buildProjectsPayload(idx, nowMs);
    assert.equal(p2Arg.projects.length, 3);
    for (const p of p2Arg.projects) assert.equal(p.matchingTreeCount, p.treeCount);

    const p3ArgStr = S.buildProjectsPayload(idx, nowMs, 'claude');
    assert.equal(p3ArgStr.projects.length, 1);
    assert.equal(p3ArgStr.projects[0].projId, 'beta');
    assert.equal(p3ArgStr.projects[0].matchingTreeCount, p3ArgStr.projects[0].treeCount);
  } finally {
    await srv.stop();
  }
});

test('frontend regressions: non-starving refresh, in-place checklist, popover isolation, date guard, cohort/depth conflict, and By Project Chart 2', async () => {
  const vm = require('node:vm');
  const pubDir = path.join(__dirname, '..', 'dashboard', 'public');
  const appCode = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');

  const pad2 = (n) => (n < 10 ? '0' + n : String(n));
  const fmtLocal = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };

  const byId = new Map();
  const docListeners = {};
  const allEls = [];

  function parseSelector(sel) {
    return sel.trim().split(/\s+/).map((part) => {
      const mId = part.match(/#([A-Za-z0-9_-]+)/);
      const mTag = part.match(/^([A-Za-z0-9_-]+)/);
      const classes = [...part.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
      const attrs = [...part.matchAll(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g)].map((m) => [m[1], m[2]]);
      return { id: mId ? mId[1] : null, tag: mTag ? mTag[1].toUpperCase() : null, classes, attrs };
    });
  }
  function matchSimple(el, spec) {
    if (!el || typeof el !== 'object') return false;
    if (spec.id && el.id !== spec.id) return false;
    if (spec.tag && el.tagName !== spec.tag) return false;
    for (const c of spec.classes) if (!el.classList || !el.classList.contains(c)) return false;
    for (const [k, v] of spec.attrs) {
      const got = el.getAttribute(k);
      if ((got === null || got === '') && (!el._hasAttr || !el._hasAttr(k))) return false;
      if (v !== undefined && got !== v) return false;
    }
    return true;
  }
  function matchComplex(el, parts) {
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  function queryInside(root, sel) {
    const out = [];
    const groups = sel.split(',').map(parseSelector);
    const seen = new Set();
    const visit = (node) => {
      for (const parts of groups) {
        if (matchComplex(node, parts) && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
      for (const ch of node.children || []) visit(ch);
    };
    for (const ch of root.children || []) visit(ch);
    return out;
  }

  const fillRectCalls = [];
  const mockCtx2d = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    shadowColor: '',
    shadowBlur: 0,
    save() {},
    restore() {},
    scale() {},
    setTransform() {},
    clearRect() {},
    fillRect(x, y, w, h) {
      const fsVal = this.fillStyle && this.fillStyle._gradCols
        ? { grad: this.fillStyle._gradCols.slice() }
        : this.fillStyle;
      fillRectCalls.push({ fillStyle: fsVal, x, y, w, h });
    },
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    bezierCurveTo() {},
    quadraticCurveTo() {},
    arc() {},
    closePath() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    fillText() {},
    measureText(t) { return { width: String(t || '').length * 7 }; },
    createLinearGradient() {
      const g = { _gradCols: [], addColorStop(_off, col) { g._gradCols.push(col); } };
      return g;
    },
  };

  function makeEl(tag = 'div', id = '', initAttrs = {}, initClasses = []) {
    const attrs = new Map();
    const classes = new Set(initClasses);
    const listeners = {};
    const dataset = {};
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      style: {},
      textContent: '',
      value: id === 'filter-duration' || id === 'filter-depth' ? 'all' : '',
      type: '',
      checked: false,
      disabled: false,
      scrollTop: 0,
      width: 640,
      height: 240,
      tabIndex: 0,
      focusCount: 0,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      children: [],
      dataset,
      _hasAttr(k) { return attrs.has(k); },
      get className() { return [...classes].join(' '); },
      set className(v) {
        classes.clear();
        for (const c of String(v || '').trim().split(/\s+/)) if (c) classes.add(c);
      },
      classList: {
        add(...names) { for (const n of names) if (n) classes.add(n); },
        remove(...names) { for (const n of names) classes.delete(n); },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : !!force;
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          dataset[camel] = String(v);
        }
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(n, fn) { (listeners[n] ||= []).push(fn); },
      removeEventListener(n, fn) {
        if (listeners[n]) listeners[n] = listeners[n].filter((f) => f !== fn);
      },
      trigger(n, ev = {}) {
        const evt = {
          target: el,
          currentTarget: el,
          preventDefault() {},
          stopPropagation() {},
          ...ev,
        };
        for (const fn of listeners[n] || []) fn(evt);
        return evt;
      },
      focus() { el.focusCount++; },
      appendChild(child) {
        if (child && typeof child === 'object') {
          child.parentNode = el;
          child.parentElement = el;
          el.children.push(child);
          el.firstChild = el.children[0] || null;
        }
        return child;
      },
      removeChild(child) {
        const i = el.children.indexOf(child);
        if (i >= 0) el.children.splice(i, 1);
        el.firstChild = el.children[0] || null;
      },
      replaceChildren(...nodes) {
        el.children.length = 0;
        el.firstChild = null;
        for (const n of nodes) el.appendChild(n);
      },
      querySelectorAll(sel) { return queryInside(el, sel); },
      querySelector(sel) { return queryInside(el, sel)[0] || null; },
      closest(sel) {
        const groups = sel.split(',').map(parseSelector);
        let cur = el;
        while (cur) {
          for (const parts of groups) if (matchComplex(cur, parts)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      getBoundingClientRect() { return { width: 640, height: 240, left: 0, top: 0 }; },
      getContext(kind) { return id === 'timeseries-canvas' && kind === '2d' ? mockCtx2d : null; },
    };
    for (const [k, v] of Object.entries(initAttrs)) el.setAttribute(k, v);
    if (id) byId.set(id, el);
    allEls.push(el);
    return el;
  }

  const bodyEl = makeEl('body', 'doc-body');
  const htmlEl = makeEl('html', 'doc-html', { 'data-theme': 'astral-teal' });
  htmlEl.appendChild(bodyEl);

  const HIDDEN_IDS = new Set([
    'hud-tooltip', 'project-popover', 'timeseries-tooltip', 'kpi-dist-sub',
    'kpi-ceiling-strip', 'auth-banner', 'coarsen-badge', 'ts-loading-pill', 'ts-reset-filters',
  ]);
  function getEl(id) {
    if (!byId.has(id)) {
      const el = makeEl(id === 'timeseries-canvas' ? 'canvas' : 'div', id, {}, HIDDEN_IDS.has(id) ? ['hidden'] : []);
      bodyEl.appendChild(el);
    }
    return byId.get(id);
  }

  for (const w of ['15m', '1h', '6h', '24h', '7d', '30d', 'all']) {
    bodyEl.appendChild(makeEl('button', `btn-win-${w}`, { 'data-window': w, 'aria-pressed': w === 'all' ? 'true' : 'false' }, w === 'all' ? ['pill-btn', 'active'] : ['pill-btn']));
  }
  for (const bkt of ['auto', '1m', '5m', '1h', '1d']) {
    bodyEl.appendChild(makeEl('button', `btn-bkt-${bkt}`, { 'data-bucket': bkt, 'aria-pressed': bkt === 'auto' ? 'true' : 'false' }, bkt === 'auto' ? ['pill-btn', 'active'] : ['pill-btn']));
  }
  for (const m of ['1', '2', '3', '4']) {
    bodyEl.appendChild(makeEl('button', `btn-mode-${m}`, { 'data-mode': m, 'aria-pressed': m === '1' ? 'true' : 'false' }, m === '1' ? ['mode-btn', 'active'] : ['mode-btn']));
  }
  for (const t of ['causal', 'verified', 'all']) {
    bodyEl.appendChild(makeEl('button', `btn-tier-${t}`, { 'data-tier': t, 'aria-pressed': t === 'verified' ? 'true' : 'false' }, t === 'verified' ? ['tier-btn', 'active'] : ['tier-btn']));
  }
  for (const c of ['has_reads', 'governed', 'all', 'cold', 'deep']) {
    bodyEl.appendChild(makeEl('button', `btn-cohort-${c}`, { 'data-cohort': c, 'aria-pressed': c === 'has_reads' ? 'true' : 'false' }, c === 'has_reads' ? ['pill-btn', 'active'] : ['pill-btn']));
  }
  for (const s of ['all', 'antigravity', 'claude']) {
    bodyEl.appendChild(makeEl('button', `btn-src-${s}`, { 'data-source': s, 'aria-pressed': s === 'all' ? 'true' : 'false' }, s === 'all' ? ['pill-btn', 'active'] : ['pill-btn']));
  }
  for (const cm of ['project', 'type']) {
    bodyEl.appendChild(makeEl('button', `btn-tscolor-${cm}`, { 'data-ts-color': cm, 'aria-pressed': cm === 'project' ? 'true' : 'false' }, cm === 'project' ? ['pill-btn', 'active'] : ['pill-btn']));
  }
  for (const cw of ['0.1', '0.25']) {
    bodyEl.appendChild(makeEl('button', `btn-cw-${cw}`, { 'data-cw': cw, 'aria-pressed': cw === '0.1' ? 'true' : 'false' }, cw === '0.1' ? ['cw-btn', 'active'] : ['cw-btn']));
  }
  for (const th of ['astral-teal', 'obsidian-razor']) {
    bodyEl.appendChild(makeEl('button', `btn-th-${th}`, { 'data-theme-choice': th, 'aria-pressed': th === 'astral-teal' ? 'true' : 'false' }, th === 'astral-teal' ? ['theme-btn', 'active'] : ['theme-btn']));
  }

  // Nest popover inside .rail-project-wrap[data-tip-title] to test HUD tooltip isolation
  const railProjWrap = makeEl('div', 'rail-project-wrap', { 'data-tip-title': 'Workspace Multi-Select Filter', 'data-tip-body': 'Filter projects.' }, ['rail-control', 'rail-project-wrap']);
  const projBtn = makeEl('button', 'project-filter-btn', { 'data-tip-title': 'Workspace Multi-Select Filter', 'data-tip-body': 'Filter projects.' });
  const projPopover = makeEl('div', 'project-popover', {}, ['project-popover', 'hidden']);
  const projChecklist = makeEl('div', 'project-checklist', {}, ['project-checklist']);
  const projSelectAll = makeEl('button', 'proj-select-all');
  const projSelectNone = makeEl('button', 'proj-select-none');
  projSelectNone.disabled = true;
  projPopover.appendChild(projSelectAll);
  projPopover.appendChild(projSelectNone);
  projPopover.appendChild(projChecklist);
  railProjWrap.appendChild(projBtn);
  railProjWrap.appendChild(projPopover);
  bodyEl.appendChild(railProjWrap);

  for (const id of [
    'zone-pill-cold', 'zone-pill-warm', 'zone-pill-delegate', 'zone-pill-firewall',
    'kpi-saved-pill', 'kpi-dist-sub', 'chart1-hide-zero', 'proj-rows', 'proj-total-label',
    'proj-total-saved', 'proj-total-pct', 'mech-bar', 'mech-list', 'health-list', 'health-count',
    'chart2-card', 'ts-scope-bar', 'ts-scope-summary', 'ts-filter-chips', 'ts-loading-pill',
    'ts-reset-filters', 'ts-project-legend', 'ts-canvas-wrap', 'timeseries-canvas',
    'timeseries-tooltip', 'filter-start', 'filter-end', 'filter-duration', 'filter-depth',
    'project-filter-label', 'toggle-streamer', 'sse-pill', 'sse-label',
    'hud-tooltip', 'hud-tooltip-title', 'hud-tooltip-body',
  ]) {
    getEl(id);
  }

  let currentSnap = {
    generatedAtMs: TS0 + 180000,
    meta: {
      mode: 1, tier: 'verified', cachedWeight: 0.1, firewallZone: 'COLD',
      liveContextTokens: 12000, mostRecentContextTokens: 12000, mostRecentFirewallZone: 'COLD',
      maxActiveContextTokens: 12000, liveContextProjName: 'alpha',
      activeConversations: 2, filteredActiveConversations: 2,
      totalTrees: 3, governedTrees: 2, filteredGovernedTrees: 2,
      governedP50Tokens: 6000, governedP90Tokens: 10000,
    },
    overall: {
      treeCount: 3, netSavedTokens: 16000, verifiedTokens: 16000,
      enforcedDirectTokens: 11000, guidedDirectTokens: 5000, negativeTokens: 0, calibratedTokens: 0,
      actualTokens: 80000, savingsPct: 16.7, p50Tokens: 6000, p90Tokens: 10000,
    },
    kpis: {
      totalSavedTokens: 16000, totalActualTokens: 80000, savingsPct: 16.7,
      p50Tokens: 6000, p90Tokens: 10000, enforcedDirectTokens: 11000, guidedDirectTokens: 5000,
      calibratedTokens: 0, peakSavedTokens: 7000, ceilingMarginTokens: 120000,
    },
    projects: [
      { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', treeCount: 1, netSavedTokens: 10000, verifiedTokens: 10000, enforcedDirectTokens: 7000, guidedDirectTokens: 3000, negativeTokens: 0, calibratedTokens: 0, actualTokens: 50000, savingsPct: 16.7, p50Tokens: 10000, p90Tokens: 10000 },
      { projId: 'beta', projName: 'beta', projLabel: 'beta', treeCount: 1, netSavedTokens: 6000, verifiedTokens: 6000, enforcedDirectTokens: 4000, guidedDirectTokens: 2000, negativeTokens: 0, calibratedTokens: 0, actualTokens: 30000, savingsPct: 16.7, p50Tokens: 6000, p90Tokens: 6000 },
      { projId: 'gamma', projName: 'gamma', projLabel: 'gamma', treeCount: 1, netSavedTokens: 0, verifiedTokens: 0, enforcedDirectTokens: 0, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 5000, savingsPct: 0, p50Tokens: 0, p90Tokens: 0 },
    ],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
  };

  let currentTs = {
    startMs: TS0,
    endMs: TS0 + 180000,
    effectiveBucketMs: 60000,
    autoCoarsened: false,
    summary: { savedTokens: 16000, verifiedTokens: 16000, enforcedDirectTokens: 11000, guidedDirectTokens: 5000, calibratedTokens: 0, negativeTokens: 0, netTokens: 16000, peakSavedTokens: 16000, deltaPeakTokens: 7000 },
    projects: [
      { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', treeCount: 1, savedTokens: 10000, negativeTokens: 0, netTokens: 10000 },
      { projId: 'beta', projName: 'beta', projLabel: 'beta', treeCount: 1, savedTokens: 6000, negativeTokens: 0, netTokens: 6000 },
      { projId: 'gamma', projName: 'gamma', projLabel: 'gamma', treeCount: 1, savedTokens: 0, negativeTokens: 0, netTokens: 0 },
    ],
    buckets: [
      {
        tsMs: TS0, savedTokens: 10000, verifiedTokens: 10000, enforcedDirectTokens: 7000, guidedDirectTokens: 3000,
        calibratedTokens: 0, negativeTokens: 0, netTokens: 10000, peakSavedTokens: 5000, turnCount: 2,
        byProject: [
          { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', savedTokens: 7000, negativeTokens: 0, netTokens: 7000 },
          { projId: 'beta', projName: 'beta', projLabel: 'beta', savedTokens: 3000, negativeTokens: 0, netTokens: 3000 },
        ],
      },
      {
        tsMs: TS0 + 60000, savedTokens: 6000, verifiedTokens: 6000, enforcedDirectTokens: 4000, guidedDirectTokens: 2000,
        calibratedTokens: 0, negativeTokens: 0, netTokens: 6000, peakSavedTokens: 2000, turnCount: 2,
        byProject: [
          { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', savedTokens: 3000, negativeTokens: 0, netTokens: 3000 },
          { projId: 'beta', projName: 'beta', projLabel: 'beta', savedTokens: 3000, negativeTokens: 0, netTokens: 3000 },
        ],
      },
    ],
  };

  let projectsCatalog = [
    { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', sources: ['antigravity'], treeCount: 1, matchingTreeCount: 1 },
    { projId: 'beta', projName: 'beta', projLabel: 'beta', sources: ['claude'], treeCount: 1, matchingTreeCount: 1 },
    { projId: 'gamma', projName: 'gamma', projLabel: 'gamma', sources: ['antigravity'], treeCount: 1, matchingTreeCount: 0 },
  ];

  let openEs = null;
  function CapturingES() {
    this.readyState = 1;
    this.listeners = {};
    openEs = this;
  }
  CapturingES.prototype.addEventListener = function (n, fn) { this.listeners[n] = fn; };
  CapturingES.prototype.close = function () { this.readyState = 2; };

  let abortCount = 0;
  class MockAbortController {
    constructor() { this.signal = { aborted: false }; }
    abort() { abortCount += 1; this.signal.aborted = true; }
  }

  const storageMap = new Map();
  const timers = [];
  const intervals = [];
  const fetchUrls = [];
  let holdFetches = false;
  let heldFetches = [];
  let returnEmptyProjectsOnClaude = false;

  const makePayloadForUrl = (u) => {
    if (u.startsWith('/api/snapshot')) return { status: 200, ok: true, json: async () => currentSnap };
    if (u.startsWith('/api/timeseries')) return { status: 200, ok: true, json: async () => currentTs };
    const sp = new URLSearchParams(u.split('?')[1] || '');
    const src = sp.get('source') || 'all';
    if (src === 'claude') {
      return {
        status: 200,
        ok: true,
        json: async () => ({ projects: returnEmptyProjectsOnClaude ? [] : projectsCatalog.filter((p) => p.sources.includes('claude')) }),
      };
    }
    return { status: 200, ok: true, json: async () => ({ projects: projectsCatalog }) };
  };

  const sandbox = {
    window: {
      localStorage: {
        getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
        setItem(k, v) { storageMap.set(String(k), String(v)); },
      },
      matchMedia() { return { matches: false }; },
      EventSource: CapturingES,
      devicePixelRatio: 1,
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener() {},
      removeEventListener() {},
    },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: {
      hidden: false,
      activeElement: null,
      documentElement: htmlEl,
      body: bodyEl,
      getElementById: getEl,
      querySelectorAll(sel) { return queryInside(htmlEl, sel); },
      querySelector(sel) { return queryInside(htmlEl, sel)[0] || null; },
      createElement(tag) { return makeEl(tag); },
      createElementNS(_ns, tag) { return makeEl(tag); },
      createTextNode(s) { return { textContent: s }; },
      addEventListener(n, fn) { (docListeners[n] ||= []).push(fn); },
    },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: CapturingES,
    AbortController: MockAbortController,
    URLSearchParams,
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval(fn) { intervals.push(fn); return intervals.length; },
    clearInterval() {},
    fetch(url) {
      const u = String(url);
      fetchUrls.push(u);
      if (holdFetches) {
        return new Promise((resolve) => {
          heldFetches.push(() => resolve(makePayloadForUrl(u)));
        });
      }
      return Promise.resolve(makePayloadForUrl(u));
    },
  };

  vm.runInNewContext(appCode, sandbox);
  await new Promise((r) => setImmediate(r));

  const flush = async () => {
    for (let guard = 0; guard < 20; guard++) {
      let ran = false;
      while (timers.length > 0) {
        const fn = timers.shift();
        fn();
        ran = true;
        await new Promise((r) => setImmediate(r));
      }
      await new Promise((r) => setImmediate(r));
      if (!ran && timers.length === 0) break;
    }
  };

  // 1. Non-starving background refresh & stale-timer cancellation under no-op clearTimeout
  await flush();
  const baseFetchCount = fetchUrls.length;
  holdFetches = true;
  byId.get('btn-win-24h').trigger('click');
  await new Promise((r) => setImmediate(r));
  assert.equal(heldFetches.length, 3, 'user filter fetch started 3 parallel calls');

  openEs.listeners.update();
  assert.ok(timers.length >= 1, 'SSE update scheduled debounce timer');
  // Execute fallback interval while inFlight & refreshTimer pending -> ignored
  for (const iv of intervals) iv();
  // Execute scheduled timer while user fetch is still inFlight -> queues 1 coalesced background refresh without aborting
  while (timers.length > 0) timers.shift()();
  assert.equal(abortCount, 0, 'background SSE/fallback must NOT abort slow user fetch');
  assert.equal(fetchUrls.length, baseFetchCount + 3, 'no overlapping background fetch while user fetch is inFlight');

  holdFetches = false;
  while (heldFetches.length > 0) heldFetches.shift()();
  await flush();
  assert.equal(fetchUrls.length, baseFetchCount + 6, 'exactly 1 coalesced background refresh ran after user fetch resolved');

  // Direct filter click cancels pending scheduleRefresh() timer even when clearTimeout is a no-op
  openEs.listeners.update();
  const staleTimer = timers.pop();
  assert.equal(typeof staleTimer, 'function');
  const beforeDirectCount = fetchUrls.length;
  byId.get('btn-win-all').trigger('click');
  await flush();
  assert.equal(fetchUrls.length, beforeDirectCount + 3);
  staleTimer();
  await flush();
  assert.equal(fetchUrls.length, beforeDirectCount + 3, 'stale scheduleRefresh timer is a no-op after direct filter click');

  // 2. In-place checklist DOM preservation + Clear button + Popover HUD tooltip isolation + Host switch pruning
  assert.equal(projSelectNone.disabled, true, '#proj-select-none starts disabled');
  assert.equal(projSelectNone.textContent, 'Clear');
  projChecklist.scrollTop = 42;
  const cbBefore = queryInside(projChecklist, 'input')[0];
  assert.ok(cbBefore);

  // Popover HUD tooltip isolation while open
  projBtn.trigger('click');
  assert.equal(projPopover.classList.contains('hidden'), false);
  for (const fn of docListeners.mouseover || []) fn({ target: cbBefore, clientX: 20, clientY: 20 });
  assert.equal(getEl('hud-tooltip').classList.contains('hidden'), true, 'mouseover inside #project-popover does not trigger HUD tooltip');
  for (const fn of docListeners.mouseover || []) fn({ target: projBtn, clientX: 20, clientY: 20 });
  assert.equal(getEl('hud-tooltip').classList.contains('hidden'), false, 'mouseover on #project-filter-btn outside popover still opens HUD tooltip');

  // Checkbox toggle preserves DOM node identity & scrollTop and enables Clear (1) immediately
  cbBefore.checked = true;
  cbBefore.trigger('change');
  assert.equal(projSelectNone.disabled, false, '#proj-select-none enabled immediately on checkbox toggle');
  assert.equal(projSelectNone.textContent, 'Clear (1)');
  await flush();
  assert.equal(queryInside(projChecklist, 'input')[0], cbBefore, 'checkbox DOM node preserved across toggle refresh');
  assert.equal(projChecklist.scrollTop, 42, 'checklist scrollTop preserved across toggle refresh');

  openEs.listeners.update();
  await flush();
  assert.equal(queryInside(projChecklist, 'input')[0], cbBefore, 'checkbox DOM node preserved across SSE refresh');
  assert.equal(projChecklist.scrollTop, 42, 'checklist scrollTop preserved across SSE refresh');

  // Clear button resets selection
  projSelectNone.trigger('click');
  await flush();
  assert.equal(getEl('project-filter-label').textContent, 'All projects');
  assert.equal(projSelectNone.disabled, true);
  assert.equal(fetchUrls[fetchUrls.length - 3].includes('projects='), false, 'Clear removes projects= param');

  // Host switch from all to claude prunes Antigravity-only selected project
  const cbAlpha = queryInside(projChecklist, 'input[data-proj-id="alpha"]')[0];
  cbAlpha.checked = true;
  cbAlpha.trigger('change');
  await flush();
  assert.ok(fetchUrls.slice(-3).some((u) => u.includes('projects=alpha')));
  byId.get('btn-src-claude').trigger('click');
  await flush();
  assert.equal(getEl('project-filter-label').textContent, 'All projects', 'switching to Claude prunes Antigravity-only project');
  const lastSnapAfterClaude = fetchUrls.filter((u) => u.startsWith('/api/snapshot')).pop();
  assert.ok(lastSnapAfterClaude.includes('source=claude'));
  assert.equal(lastSnapAfterClaude.includes('projects='), false);

  // Also test host switch when backend returns empty projects list for that host
  byId.get('btn-src-all').trigger('click');
  await flush();
  queryInside(projChecklist, 'input[data-proj-id="alpha"]')[0].checked = true;
  queryInside(projChecklist, 'input[data-proj-id="alpha"]')[0].trigger('change');
  await flush();
  returnEmptyProjectsOnClaude = true;
  projectsCatalog = projectsCatalog.map((p) => ({ projId: p.projId, projName: p.projName, projLabel: p.projLabel, treeCount: p.treeCount, matchingTreeCount: p.matchingTreeCount }));
  byId.get('btn-src-claude').trigger('click');
  await flush();
  assert.equal(getEl('project-filter-label').textContent, 'All projects', 'empty host project list also prunes stale selection cleanly');
  returnEmptyProjectsOnClaude = false;
  projectsCatalog = [
    { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', sources: ['antigravity'], treeCount: 1, matchingTreeCount: 1 },
    { projId: 'beta', projName: 'beta', projLabel: 'beta', sources: ['claude'], treeCount: 1, matchingTreeCount: 1 },
    { projId: 'gamma', projName: 'gamma', projLabel: 'gamma', sources: ['antigravity'], treeCount: 1, matchingTreeCount: 0 },
  ];
  byId.get('btn-src-all').trigger('click');
  await flush();

  // 3. Date guard & Cohort/Depth conflict
  const fStart = getEl('filter-start');
  const fEnd = getEl('filter-end');
  const expectedAutoEnd = fmtLocal(currentTs.endMs);
  assert.equal(fEnd.value, expectedAutoEnd, 'autoEndStr populated on filterEnd');
  fStart.value = fmtLocal(currentTs.startMs + 60000);
  fStart.trigger('change', { currentTarget: fStart });
  await flush();
  const snapDateStart = fetchUrls.filter((u) => u.startsWith('/api/snapshot')).pop();
  assert.ok(snapDateStart.includes('startMs='), 'startMs sent when editing filter-start');
  assert.equal(snapDateStart.includes('endMs='), false, 'autoEndStr does NOT pin endMs when editing filter-start');
  assert.equal(fEnd.value, '', 'autoEndStr cleared from filter-end');

  // Inverted start > end swaps cleanly
  const laterStr = fmtLocal(TS0 + 180000);
  const earlierStr = fmtLocal(TS0 + 60000);
  fStart.value = laterStr;
  fEnd.value = earlierStr;
  fEnd.trigger('change', { currentTarget: fEnd });
  await flush();
  assert.equal(fStart.value, earlierStr, 'inverted start > end swaps filter-start to earlier');
  assert.equal(fEnd.value, laterStr, 'inverted start > end swaps filter-end to later');
  fStart.value = '';
  fEnd.value = '';
  fStart.trigger('change', { currentTarget: fStart });
  await flush();

  // Cohort cold <-> depth deep mutual reset
  const fDepth = getEl('filter-depth');
  byId.get('btn-cohort-cold').trigger('click');
  await flush();
  assert.equal(byId.get('btn-cohort-cold').classList.contains('active'), true);
  fDepth.value = 'deep';
  fDepth.trigger('change');
  await flush();
  assert.equal(byId.get('btn-cohort-cold').classList.contains('active'), false, 'depth=deep resets cohort=cold');
  assert.equal(byId.get('btn-cohort-has_reads').classList.contains('active'), true);
  byId.get('btn-cohort-cold').trigger('click');
  await flush();
  assert.equal(fDepth.value, 'all', 'cohort=cold resets depth=deep back to all');

  // 4. By Project Chart 2 (including top-8 zero-saved threshold), Mode 4 By Type, Tooltip, Scope Bar, Click-to-Filter, Streamer Mode
  // Top-8 threshold: 8 positive-saved projects + 2 zero-saved projects must NOT produce "Other (N)"
  const savedTsProjs = currentTs.projects;
  const savedTsBuckets = currentTs.buckets;
  currentTs = {
    ...currentTs,
    projects: Array.from({ length: 8 }, (_, i) => ({
      projId: `p${i}`, projName: `p${i}`, projLabel: `p${i}`, treeCount: 1, savedTokens: 1000 - i * 50, negativeTokens: 0, netTokens: 1000 - i * 50,
    })).concat([
      { projId: 'z1', projName: 'z1', projLabel: 'z1', treeCount: 1, savedTokens: 0, negativeTokens: 0, netTokens: 0 },
      { projId: 'z2', projName: 'z2', projLabel: 'z2', treeCount: 1, savedTokens: 0, negativeTokens: 0, netTokens: 0 },
    ]),
    buckets: [{
      tsMs: TS0, savedTokens: 6600, verifiedTokens: 6600, enforcedDirectTokens: 4000, guidedDirectTokens: 2600,
      calibratedTokens: 0, negativeTokens: 0, netTokens: 6600, peakSavedTokens: 6600, turnCount: 8,
      byProject: Array.from({ length: 8 }, (_, i) => ({
        projId: `p${i}`, projName: `p${i}`, projLabel: `p${i}`, savedTokens: 1000 - i * 50, negativeTokens: 0, netTokens: 1000 - i * 50,
      })),
    }],
  };
  openEs.listeners.update();
  await flush();
  const legendTexts8 = queryInside(getEl('ts-project-legend'), '.ts-legend-name').map((el) => el.textContent);
  assert.equal(getEl('ts-project-legend').children.length, 8, '8 positive projects render 8 pills without Other');
  assert.equal(legendTexts8.length, 8);
  assert.equal(legendTexts8.some((t) => t.includes('Other (')), false, 'zero-saved projects never push 8th project into Other');

  // Restore 2-project fixture and assert By Project canvas colors & Mode 4 By Type split
  currentTs = { ...currentTs, projects: savedTsProjs, buckets: savedTsBuckets };
  fillRectCalls.length = 0;
  openEs.listeners.update();
  await flush();
  assert.ok(fillRectCalls.some((c) => c.fillStyle === '#2be3c6' || c.fillStyle === '#4ea8f5'), 'By Project draws PROJ_PALETTE bar segments');

  // Mode 4 + By Type draws enforced + guided segments
  byId.get('btn-tscolor-type').trigger('click');
  fillRectCalls.length = 0;
  byId.get('btn-mode-4').trigger('click');
  await flush();
  assert.ok(fillRectCalls.some((c) => Array.isArray(c.fillStyle && c.fillStyle.grad) && c.fillStyle.grad.includes('#34e89e')), 'Mode 4 By Type draws enforced segment');
  assert.ok(fillRectCalls.some((c) => Array.isArray(c.fillStyle && c.fillStyle.grad) && c.fillStyle.grad.includes('#4ea8f5')), 'Mode 4 By Type draws guided segment');
  byId.get('btn-mode-1').trigger('click');
  byId.get('btn-tscolor-project').trigger('click');
  await flush();

  // Streamer Mode masks .tt-proj-row names in tooltip as Project #N
  getEl('toggle-streamer').trigger('click');
  getEl('timeseries-canvas').trigger('keydown', { key: 'ArrowRight' });
  const ttProjNames = queryInside(getEl('timeseries-tooltip'), '.tt-proj-row .tt-proj-name').map((el) => el.textContent);
  assert.ok(ttProjNames.length >= 2, 'tooltip renders .tt-proj-row entries');
  assert.ok(ttProjNames.every((t) => /^Project #\d+$/.test(t)), 'tooltip masks project names under Streamer Mode');
  getEl('toggle-streamer').trigger('click');

  // Chart 1 .proj-name-cell click-to-filter + #ts-filter-chips + #ts-reset-filters
  const chart1NameCell = queryInside(getEl('proj-rows'), '.proj-name-cell')[0];
  assert.ok(chart1NameCell);
  chart1NameCell.trigger('click');
  await flush();
  assert.ok(fetchUrls.filter((u) => u.startsWith('/api/snapshot')).pop().includes('projects=alpha'), 'Chart 1 click filters to alpha');
  assert.ok(queryInside(getEl('ts-filter-chips'), '.ts-chip').length >= 1, '#ts-filter-chips renders active chip');
  assert.equal(getEl('ts-reset-filters').classList.contains('hidden'), false, '#ts-reset-filters becomes visible');

  getEl('ts-reset-filters').trigger('click');
  await flush();
  assert.equal(queryInside(getEl('ts-filter-chips'), '.ts-chip').length, 0, '#ts-reset-filters clears chips');
  assert.equal(getEl('ts-reset-filters').classList.contains('hidden'), true, '#ts-reset-filters hides again');
  assert.equal(fetchUrls.filter((u) => u.startsWith('/api/snapshot')).pop().includes('projects='), false);

  // Chart 2 #ts-project-legend pill click toggles projects= filter on and off
  const firstLegendPill = queryInside(getEl('ts-project-legend'), '.ts-legend-item')[0];
  assert.ok(firstLegendPill);
  firstLegendPill.trigger('click');
  await flush();
  assert.ok(fetchUrls.filter((u) => u.startsWith('/api/snapshot')).pop().includes('projects=alpha'), 'Legend pill click sets projects=alpha');
  queryInside(getEl('ts-project-legend'), '.ts-legend-item')[0].trigger('click');
  await flush();
  assert.equal(fetchUrls.filter((u) => u.startsWith('/api/snapshot')).pop().includes('projects='), false, 'Legend pill re-click clears projects=');
});

test('PR #17 Codex P2 regressions: Mode 2 multi-project negative 1b bucket reconciliation and unclipped viewport-clamped timeseries tooltip', async (t) => {
  // Part (a): Mode 2 multi-project bucket mixing positive 1b savings (projA) and negative 1b telescoping completion (projB)
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pr17-p2-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_A = 'e1000001-0000-4000-8000-000000000001';
  const CONV_B = 'e1000001-0000-4000-8000-000000000002';
  const wsFile = (name, file) => (process.platform === 'win32' ? `C:\\ws\\${name}\\${file}` : `/ws/${name}/${file}`);
  const nowMs = TS0 + 240000;

  const sliceA = listing(1, 200, 2000, () => 'a'.repeat(55));
  writeTranscript(brain, CONV_A, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(120), content: 'start a' },
    { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: iso(121), content: '[token-governor] bounded reads enabled' },
    planner(2, 125, { input: 20000, output: 80, calls: [readCall(wsFile('projA', 'a.md'), 1, 200)] }),
    generic(3, 126, sliceA),
    planner(4, 150, { input: 2000, cacheRead: 22000, output: 60 }),
  ]);

  const tele1 = listing(1, 500, 1000, () => 'x'.repeat(57));
  const tele2 = listing(501, 1000, 1000, () => 'x'.repeat(57));
  const rngTele = rangeMsg('b.md', 58000, 1000, 600);
  writeTranscript(brain, CONV_B, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'start b' },
    planner(1, 10, { input: 20000, output: 80, calls: [readCall(wsFile('projB', 'b.md'))] }),
    denied(2, 11, rngTele),
    planner(3, 20, { input: 2000, cacheRead: 21000, output: 80, calls: [readCall(wsFile('projB', 'b.md'), 1, 500)] }),
    generic(4, 21, tele1),
    planner(5, 70, { input: 2000, cacheRead: 29000, output: 80 }),
    planner(6, 130, { input: 2000, cacheRead: 30000, output: 80, calls: [readCall(wsFile('projB', 'b.md'), 501, 1000)] }),
    generic(7, 131, tele2),
    planner(8, 140, { input: 2000, cacheRead: 38000, output: 60 }),
  ]);

  fs.writeFileSync(
    path.join(tel, 'events-2026-12.jsonl'),
    [
      { v: 1, ts: TS0 + 126000, ev: 'confirm_read', convId: CONV_A, stepIdx: 3, ext: '.md', startLine: 1, endLine: 200, fullBytes: 120000, projId: 'projA', projName: 'projA' },
      { v: 1, ts: TS0 + 21000, ev: 'confirm_read', convId: CONV_B, stepIdx: 4, ext: '.md', startLine: 1, endLine: 500, fullBytes: 58000, projId: 'projB', projName: 'projB' },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );

  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    watchTelemetry: false,
    now: () => nowMs,
    inferWorkspace: (paths) => (Array.isArray(paths) && paths[0]) ? String(paths[0]) : '',
    resolveIdentity: (ws) => {
      const s = String(ws || '').replace(/\\/g, '/');
      if (s.includes('/projA')) return { projId: 'projA', projName: 'projA' };
      if (s.includes('/projB')) return { projId: 'projB', projName: 'projB' };
      return { ...E.UNASSIGNED };
    },
  });

  const srv = S.createDashboardServer({ indexer: idx, port: 0, now: () => nowMs });
  try {
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const m2Snap = (await httpReq(info.port, '/api/snapshot?mode=2&tier=verified&cohort=all&window=all', { headers: auth })).json;
    const m2Ts = (await httpReq(
      info.port,
      `/api/timeseries?mode=2&tier=verified&cohort=all&startMs=${TS0}&endMs=${TS0 + 240000}&bucket=1m`,
      { headers: auth },
    )).json;

    const sharedBucket = m2Ts.buckets.find((b) => b.tsMs === TS0 + 120000);
    assert.ok(sharedBucket, 'shared 1m bucket at TS0+120s exists');
    const bpA = sharedBucket.byProject.find((p) => p.projId === 'projA');
    const bpB = sharedBucket.byProject.find((p) => p.projId === 'projB');
    assert.ok(bpA && bpA.savedTokens > 0 && bpA.negativeTokens === 0, 'projA contributes positive savings in shared bucket');
    assert.ok(bpB && bpB.savedTokens === 0 && bpB.negativeTokens < 0, 'projB contributes negative 1b completion in shared bucket');
    assert.ok(sharedBucket.savedTokens > 0 && sharedBucket.negativeTokens < 0, 'shared bucket preserves both positive and negative tokens');

    let totalNetBuckets = 0;
    for (const b of m2Ts.buckets) {
      const sumSaved = b.byProject.reduce((s, p) => s + p.savedTokens, 0);
      const sumNeg = b.byProject.reduce((s, p) => s + p.negativeTokens, 0);
      const sumNet = b.byProject.reduce((s, p) => s + p.netTokens, 0);
      assert.ok(Math.abs(sumSaved - b.savedTokens) < 1e-6, 'bucket savedTokens matches sum(byProject.savedTokens)');
      assert.ok(Math.abs(sumNeg - b.negativeTokens) < 1e-6, 'bucket negativeTokens matches sum(byProject.negativeTokens)');
      assert.ok(Math.abs(sumNet - b.netTokens) < 1e-6, 'bucket netTokens matches sum(byProject.netTokens)');
      assert.equal(b.enforcedDirectTokens + b.guidedDirectTokens, b.verifiedTokens, 'bucket enforced + guided === verifiedTokens');
      totalNetBuckets += b.netTokens;
    }
    assert.ok(Math.abs(totalNetBuckets - m2Ts.summary.netTokens) < 1e-6, 'sum(buckets.netTokens) === ts.summary.netTokens');
    assert.ok(Math.abs(m2Ts.summary.netTokens - m2Snap.overall.netSavedTokens) < 1e-6, 'ts.summary.netTokens === snap.overall.netSavedTokens');
  } finally {
    await srv.stop();
  }

  // Part (b): #timeseries-tooltip outside #ts-canvas-wrap, fixed positioning, viewport clamping, and scroll hide
  const vm = require('node:vm');
  const pubDir = path.join(__dirname, '..', 'dashboard', 'public');
  const indexHtml = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(pubDir, 'styles.css'), 'utf8');
  const appCode = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');

  const wrapMatch = indexHtml.match(/<div id="ts-canvas-wrap"[\s\S]*?<\/div>/);
  assert.ok(wrapMatch && !wrapMatch[0].includes('id="timeseries-tooltip"'), '#timeseries-tooltip must not be nested inside #ts-canvas-wrap');
  assert.ok(
    /<\/main>\s*<\/div>\s*<div id="timeseries-tooltip"[^>]*><\/div>\s*<div id="hud-tooltip"/.test(indexHtml),
    '#timeseries-tooltip must be a direct child of <body> next to #hud-tooltip',
  );
  const tsTipRule = stylesCss.match(/\.ts-tooltip\s*\{([^}]*)\}/);
  assert.ok(
    tsTipRule && /position:\s*fixed\s*;/.test(tsTipRule[1]) && /z-index:\s*55\s*;/.test(tsTipRule[1]) && /max-height:\s*calc\(100vh\s*-\s*24px\)\s*;/.test(tsTipRule[1]),
    '.ts-tooltip must use position: fixed, z-index: 55, and viewport max-height',
  );

  const byId = new Map();
  const winListeners = {};
  const mockCtx2d = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left', textBaseline: 'alphabetic',
    globalAlpha: 1, shadowColor: '', shadowBlur: 0,
    save() {}, restore() {}, scale() {}, setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, bezierCurveTo() {}, quadraticCurveTo() {}, arc() {}, closePath() {},
    fill() {}, stroke() {}, setLineDash() {}, fillText() {},
    measureText(text) { return { width: String(text || '').length * 7 }; },
    createLinearGradient() { return { addColorStop() {} }; },
  };
  function parseSel(sel) {
    return sel.trim().split(/\s+/).map((part) => {
      const mId = part.match(/#([A-Za-z0-9_-]+)/);
      const mTag = part.match(/^([A-Za-z0-9_-]+)/);
      const classes = [...part.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
      const attrs = [...part.matchAll(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g)].map((m) => [m[1], m[2]]);
      return { id: mId ? mId[1] : null, tag: mTag ? mTag[1].toUpperCase() : null, classes, attrs };
    });
  }
  function matchSimple(el, spec) {
    if (!el || typeof el !== 'object') return false;
    if (spec.id && el.id !== spec.id) return false;
    if (spec.tag && el.tagName !== spec.tag) return false;
    for (const c of spec.classes) if (!el.classList || !el.classList.contains(c)) return false;
    for (const [k, v] of spec.attrs) {
      const got = el.getAttribute(k);
      if ((got === null || got === '') && (!el._hasAttr || !el._hasAttr(k))) return false;
      if (v !== undefined && got !== v) return false;
    }
    return true;
  }
  function queryInside(root, sel) {
    const out = [];
    const groups = sel.split(',').map(parseSel);
    const seen = new Set();
    const visit = (node) => {
      for (const parts of groups) {
        const last = parts[parts.length - 1];
        if (matchSimple(node, last) && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
      for (const ch of node.children || []) visit(ch);
    };
    for (const ch of root.children || []) visit(ch);
    return out;
  }
  function makeEl(tag = 'div', id = '', initAttrs = {}, initClasses = []) {
    const attrs = new Map();
    const classes = new Set(initClasses);
    const listeners = {};
    const dataset = {};
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      style: {},
      textContent: '',
      value: id === 'filter-duration' || id === 'filter-depth' ? 'all' : '',
      checked: false,
      disabled: false,
      width: 350,
      height: 224,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      children: [],
      dataset,
      _hasAttr(k) { return attrs.has(k); },
      get className() { return [...classes].join(' '); },
      set className(v) {
        classes.clear();
        for (const c of String(v || '').trim().split(/\s+/)) if (c) classes.add(c);
      },
      classList: {
        add(...names) { for (const n of names) if (n) classes.add(n); },
        remove(...names) { for (const n of names) classes.delete(n); },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : !!force;
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(n, fn) { (listeners[n] ||= []).push(fn); },
      trigger(n, ev = {}) {
        const evt = { target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of listeners[n] || []) fn(evt);
        return evt;
      },
      appendChild(child) {
        if (child && typeof child === 'object') {
          child.parentNode = el;
          child.parentElement = el;
          el.children.push(child);
          el.firstChild = el.children[0] || null;
        }
        return child;
      },
      removeChild(child) {
        const i = el.children.indexOf(child);
        if (i >= 0) el.children.splice(i, 1);
        el.firstChild = el.children[0] || null;
      },
      replaceChildren(...nodes) {
        el.children.length = 0;
        el.firstChild = null;
        for (const n of nodes) el.appendChild(n);
      },
      getBoundingClientRect() { return { left: 0, top: 0, width: 350, height: 224 }; },
      getContext(kind) { return id === 'timeseries-canvas' && kind === '2d' ? mockCtx2d : null; },
    };
    for (const [k, v] of Object.entries(initAttrs)) el.setAttribute(k, v);
    if (id) byId.set(id, el);
    return el;
  }

  const bodyEl = makeEl('body', 'doc-body');
  const htmlEl = makeEl('html', 'doc-html', { 'data-theme': 'astral-teal' });
  htmlEl.appendChild(bodyEl);
  const HIDDEN_IDS = new Set([
    'hud-tooltip', 'project-popover', 'timeseries-tooltip', 'kpi-dist-sub',
    'kpi-ceiling-strip', 'auth-banner', 'coarsen-badge', 'ts-loading-pill', 'ts-reset-filters',
  ]);
  const getEl = (id) => {
    if (!byId.has(id)) {
      const el = makeEl(id === 'timeseries-canvas' ? 'canvas' : 'div', id, {}, HIDDEN_IDS.has(id) ? ['hidden'] : []);
      bodyEl.appendChild(el);
    }
    return byId.get(id);
  };
  for (const m of ['1', '2', '3', '4']) {
    bodyEl.appendChild(makeEl('button', `btn-mode-${m}`, { 'data-mode': m, 'aria-pressed': m === '1' ? 'true' : 'false' }, m === '1' ? ['mode-btn', 'active'] : ['mode-btn']));
  }
  const tsWrap = getEl('ts-canvas-wrap');
  const tsTip = getEl('timeseries-tooltip');
  tsWrap.getBoundingClientRect = () => ({ left: 10, top: 600, width: 350, height: 224 });
  tsTip.getBoundingClientRect = () => ({ width: 240, height: 310 });

  const fiveProjs = Array.from({ length: 5 }, (_, i) => ({
    projId: `p${i + 1}`, projName: `p${i + 1}`, projLabel: `p${i + 1}`, treeCount: 1, savedTokens: 1000 - i * 100, negativeTokens: 0, netTokens: 1000 - i * 100,
  }));
  const mockSnap = {
    generatedAtMs: TS0 + 180000,
    meta: {
      mode: 1, tier: 'verified', cachedWeight: 0.1, firewallZone: 'COLD',
      liveContextTokens: 8000, mostRecentContextTokens: 8000, mostRecentFirewallZone: 'COLD',
      maxActiveContextTokens: 8000, liveContextProjName: 'p1',
      activeConversations: 1, filteredActiveConversations: 1, totalTrees: 5, governedTrees: 5, filteredGovernedTrees: 5,
    },
    overall: {
      treeCount: 5, netSavedTokens: 4000, verifiedTokens: 4000,
      enforcedDirectTokens: 3000, guidedDirectTokens: 1000, negativeTokens: 0, calibratedTokens: 0,
      actualTokens: 20000, savingsPct: 16.7, p50Tokens: 800, p90Tokens: 1000,
    },
    kpis: {
      totalSavedTokens: 4000, totalActualTokens: 20000, savingsPct: 16.7,
      p50Tokens: 800, p90Tokens: 1000, enforcedDirectTokens: 3000, guidedDirectTokens: 1000,
      calibratedTokens: 0, peakSavedTokens: 2000, ceilingMarginTokens: 120000,
    },
    projects: fiveProjs.map((p) => ({
      projId: p.projId, projName: p.projName, projLabel: p.projLabel, treeCount: 1,
      netSavedTokens: p.netTokens, verifiedTokens: p.savedTokens, enforcedDirectTokens: p.savedTokens,
      guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 4000, savingsPct: 16.7,
      p50Tokens: p.savedTokens, p90Tokens: p.savedTokens,
    })),
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
  };
  const mockTs = {
    startMs: TS0,
    endMs: TS0 + 120000,
    effectiveBucketMs: 60000,
    autoCoarsened: false,
    summary: {
      savedTokens: 4000, verifiedTokens: 4000, enforcedDirectTokens: 3000, guidedDirectTokens: 1000,
      calibratedTokens: 0, negativeTokens: 0, netTokens: 4000, peakSavedTokens: 4000, deltaPeakTokens: 2000,
    },
    projects: fiveProjs,
    buckets: [{
      tsMs: TS0, savedTokens: 4000, verifiedTokens: 4000, enforcedDirectTokens: 3000, guidedDirectTokens: 1000,
      calibratedTokens: 0, negativeTokens: 0, netTokens: 4000, peakSavedTokens: 2000, turnCount: 5,
      byProject: fiveProjs,
    }],
  };

  function MockES() { this.readyState = 1; }
  MockES.prototype.addEventListener = function () {};
  MockES.prototype.close = function () {};

  const vmTimers = [];
  const sandbox = {
    window: {
      localStorage: { getItem() { return null; }, setItem() {} },
      matchMedia() { return { matches: false }; },
      EventSource: MockES,
      devicePixelRatio: 1,
      innerWidth: 390,
      innerHeight: 844,
      addEventListener(n, fn) { (winListeners[n] ||= []).push(fn); },
      removeEventListener() {},
    },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: {
      hidden: false,
      activeElement: null,
      documentElement: htmlEl,
      body: bodyEl,
      getElementById: getEl,
      querySelectorAll(sel) { return queryInside(htmlEl, sel); },
      querySelector(sel) { return queryInside(htmlEl, sel)[0] || null; },
      createElement(tag) { return makeEl(tag); },
      createElementNS(_ns, tag) { return makeEl(tag); },
      createTextNode(s) { return { textContent: s }; },
      addEventListener() {},
    },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: MockES,
    URLSearchParams,
    setTimeout(fn) { vmTimers.push(fn); return vmTimers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    fetch(url) {
      const u = String(url);
      if (u.startsWith('/api/snapshot')) return Promise.resolve({ status: 200, ok: true, json: async () => mockSnap });
      if (u.startsWith('/api/timeseries')) return Promise.resolve({ status: 200, ok: true, json: async () => mockTs });
      return Promise.resolve({
        status: 200,
        ok: true,
        json: async () => ({
          projects: fiveProjs.map((p) => ({
            projId: p.projId, projName: p.projName, projLabel: p.projLabel, sources: ['antigravity'], treeCount: 1, matchingTreeCount: 1,
          })),
        }),
      });
    },
  };

  vm.runInNewContext(appCode, sandbox);
  for (let i = 0; i < 6; i++) {
    while (vmTimers.length > 0) vmTimers.shift()();
    await new Promise((r) => setImmediate(r));
  }

  getEl('timeseries-canvas').trigger('keydown', { key: 'ArrowRight' });
  assert.equal(tsTip.classList.contains('hidden'), false, 'ArrowRight shows #timeseries-tooltip');
  assert.equal(queryInside(tsTip, '.tt-proj-row').length, 5, '5-project bucket renders 5 .tt-proj-row rows');
  const tipTop = parseInt(tsTip.style.top, 10);
  const tipLeft = parseInt(tsTip.style.left, 10);
  assert.ok(Number.isFinite(tipTop) && tipTop >= 12 && tipTop <= 522, `tooltip top ${tipTop} clamped inside 844px viewport`);
  assert.ok(Number.isFinite(tipLeft) && tipLeft >= 12 && tipLeft <= 138, `tooltip left ${tipLeft} clamped inside 390px viewport`);

  assert.ok(Array.isArray(winListeners.scroll) && winListeners.scroll.length >= 1, 'window scroll listener registered');
  for (const fn of winListeners.scroll) fn();
  assert.equal(tsTip.classList.contains('hidden'), true, 'window scroll hides #timeseries-tooltip');
});

test('PR #17 Codex P2-3: Mode 2 positive-bucket project with 0 window-wide savedTokens stays in legend and stack palette', async () => {
  const vm = require('node:vm');
  const appCode = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'app.js'), 'utf8');
  const byId = new Map();
  const fillRectCalls = [];
  const mockCtx2d = {
    setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
    closePath() {}, stroke() {}, fill() {}, save() {}, restore() {}, setLineDash() {}, arc() {}, fillText() {},
    fillRect(x, y, w, h) { fillRectCalls.push({ x, y, w, h, fillStyle: this.fillStyle }); },
    createLinearGradient() { return { addColorStop() {} }; },
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left', textBaseline: 'alphabetic',
    shadowColor: '', shadowBlur: 0, globalAlpha: 1,
  };
  const queryInside = (root, sel) => {
    const out = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      for (const c of n.children || []) {
        const cls = (c.className || '').split(/\s+/);
        if (sel === '.ts-legend-item' && cls.includes('ts-legend-item')) out.push(c);
        else if (sel === '.ts-legend-name' && cls.includes('ts-legend-name')) out.push(c);
        else if (sel === '.ts-legend-swatch' && cls.includes('ts-legend-swatch')) out.push(c);
        else if (sel === '[data-ts-color]' && c.getAttribute && c.getAttribute('data-ts-color')) out.push(c);
        else if (sel === '[data-mode]' && c.getAttribute && c.getAttribute('data-mode')) out.push(c);
        walk(c);
      }
    };
    walk(root);
    return out;
  };
  const makeEl = (tag = 'div', id = '', initAttrs = {}, initClasses = []) => {
    const attrs = new Map();
    const classes = new Set(initClasses);
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      style: {},
      textContent: '',
      children: [],
      firstChild: null,
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').trim().split(/\s+/)) if (c) classes.add(c); },
      classList: {
        add(...n) { for (const x of n) if (x) classes.add(x); },
        remove(...n) { for (const x of n) classes.delete(x); },
        toggle(x, force) { const nx = force === undefined ? !classes.has(x) : !!force; if (nx) classes.add(x); else classes.delete(x); return nx; },
        contains(x) { return classes.has(x); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      addEventListener() {},
      appendChild(c) { if (c && typeof c === 'object') { c.parentNode = el; c.parentElement = el; el.children.push(c); el.firstChild = el.children[0] || null; } return c; },
      removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); el.firstChild = el.children[0] || null; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 240 }; },
      getContext(k) { return id === 'timeseries-canvas' && k === '2d' ? mockCtx2d : null; },
    };
    for (const [k, v] of Object.entries(initAttrs)) el.setAttribute(k, v);
    if (id) byId.set(id, el);
    return el;
  };
  const bodyEl = makeEl('body', 'doc-body');
  const htmlEl = makeEl('html', 'doc-html', { 'data-theme': 'astral-teal' });
  htmlEl.appendChild(bodyEl);
  const getEl = (id) => {
    if (!byId.has(id)) bodyEl.appendChild(makeEl(id === 'timeseries-canvas' ? 'canvas' : 'div', id));
    return byId.get(id);
  };
  for (const cm of ['project', 'type']) {
    bodyEl.appendChild(makeEl('button', `btn-tscolor-${cm}`, { 'data-ts-color': cm, 'aria-pressed': cm === 'project' ? 'true' : 'false' }, cm === 'project' ? ['pill-btn', 'active'] : ['pill-btn']));
  }
  for (const m of ['1', '2', '3', '4']) {
    bodyEl.appendChild(makeEl('button', `btn-mode-${m}`, { 'data-mode': m, 'aria-pressed': m === '2' ? 'true' : 'false' }, m === '2' ? ['mode-btn', 'active'] : ['mode-btn']));
  }
  for (const id of [
    'ts-canvas-wrap', 'timeseries-canvas', 'timeseries-tooltip', 'ts-project-legend',
    'ts-scope-bar', 'ts-scope-summary', 'ts-filter-chips', 'ts-loading-pill', 'ts-reset-filters',
    'proj-rows', 'proj-total-label', 'proj-total-saved', 'proj-total-pct',
    'mech-bar', 'mech-list', 'health-list', 'health-count', 'filter-start', 'filter-end',
    'filter-duration', 'filter-depth', 'project-filter-btn', 'project-filter-label',
    'project-popover', 'project-checklist', 'proj-select-all', 'proj-select-none',
    'toggle-streamer', 'toggle-gpu', 'gpu-label-cinema', 'gpu-label-low',
    'zone-pill-cold', 'zone-pill-warm', 'zone-pill-delegate', 'zone-pill-firewall',
    'kpi-saved-card', 'kpi-saved-label', 'kpi-saved-value', 'kpi-saved-pill', 'kpi-saved-sub',
    'kpi-p50-col', 'kpi-p50-value', 'kpi-p90-col', 'kpi-p90-value', 'kpi-dist-sub', 'kpi-ceiling-strip',
    'reactor-donut-wrap', 'reactor-svg', 'savings-donut-track', 'savings-donut-fill',
    'reactor-ticks', 'reactor-donut-tip', 'reactor-title', 'reactor-pct', 'reactor-sub',
    'live-ctx-dock', 'reactor-badge', 'reactor-ctx-val',
    'ctx-seg-cold', 'ctx-seg-warm', 'ctx-seg-delegate', 'ctx-seg-firewall', 'ctx-bar-marker',
    'sse-pill', 'sse-label', 'last-sync', 'auth-banner', 'coarsen-badge', 'cached-weight-group',
  ]) {
    getEl(id);
  }
  const mockSnap = {
    generatedAtMs: TS0 + 180000,
    meta: { mode: 2, tier: 'verified', cachedWeight: 0.1, firewallZone: 'COLD', liveContextTokens: 0, mostRecentContextTokens: 0, mostRecentFirewallZone: 'COLD', maxActiveContextTokens: 0 },
    overall: { treeCount: 2, netSavedTokens: 4500, verifiedTokens: 4500, enforcedDirectTokens: 4500, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 10000, savingsPct: 31.0, p50Tokens: 2250, p90Tokens: 4500 },
    kpis: { totalSavedTokens: 4500, totalActualTokens: 10000, savingsPct: 31.0, p50Tokens: 2250, p90Tokens: 4500, enforcedDirectTokens: 4500, guidedDirectTokens: 0, calibratedTokens: 0, peakSavedTokens: 0, ceilingMarginTokens: 135000 },
    projects: [
      { projId: 'projA', projName: 'projA', projLabel: 'projA', treeCount: 1, netSavedTokens: 5000, verifiedTokens: 5000, enforcedDirectTokens: 5000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 6000, savingsPct: 45.5, p50Tokens: 5000, p90Tokens: 5000 },
      { projId: 'projB', projName: 'projB', projLabel: 'projB', treeCount: 1, netSavedTokens: -500, verifiedTokens: 0, enforcedDirectTokens: 0, guidedDirectTokens: 0, negativeTokens: -500, calibratedTokens: 0, actualTokens: 4000, savingsPct: 0, p50Tokens: -500, p90Tokens: -500 },
    ],
    mechanisms: [], mechanismsDetailed: [], gateHealth: [],
  };
  const mockTs = {
    startMs: TS0, endMs: TS0 + 120000, effectiveBucketMs: 60000, autoCoarsened: false,
    summary: { savedTokens: 4500, verifiedTokens: 4500, enforcedDirectTokens: 4500, guidedDirectTokens: 0, calibratedTokens: 0, negativeTokens: 0, netTokens: 4500, peakSavedTokens: 5000, deltaPeakTokens: 0 },
    // Window-wide projects has projB savedTokens: 0 (net -500 after telescoping in bucket 1),
    // yet bucket 0 has a +3672 positive bar for projB!
    projects: [
      { projId: 'projA', projName: 'projA', projLabel: 'projA', treeCount: 1, savedTokens: 5000, negativeTokens: 0, netTokens: 5000 },
      { projId: 'projB', projName: 'projB', projLabel: 'projB', treeCount: 1, savedTokens: 0, negativeTokens: -500, netTokens: -500 },
    ],
    buckets: [
      {
        tsMs: TS0, savedTokens: 3672, verifiedTokens: 3672, enforcedDirectTokens: 3672, guidedDirectTokens: 0,
        calibratedTokens: 0, negativeTokens: 0, netTokens: 3672, peakSavedTokens: 0, turnCount: 1,
        byProject: [{ projId: 'projB', projName: 'projB', projLabel: 'projB', savedTokens: 3672, negativeTokens: 0, netTokens: 3672 }],
      },
      {
        tsMs: TS0 + 60000, savedTokens: 5000, verifiedTokens: 5000, enforcedDirectTokens: 5000, guidedDirectTokens: 0,
        calibratedTokens: 0, negativeTokens: -4172, netTokens: 828, peakSavedTokens: 0, turnCount: 2,
        byProject: [
          { projId: 'projA', projName: 'projA', projLabel: 'projA', savedTokens: 5000, negativeTokens: 0, netTokens: 5000 },
          { projId: 'projB', projName: 'projB', projLabel: 'projB', savedTokens: 0, negativeTokens: -4172, netTokens: -4172 },
        ],
      },
    ],
  };
  function MockES() { this.readyState = 1; }
  MockES.prototype.addEventListener = function () {};
  MockES.prototype.close = function () {};
  const vmTimers = [];
  const sandbox = {
    window: { localStorage: { getItem() { return null; }, setItem() {} }, matchMedia() { return { matches: false }; }, EventSource: MockES, devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: { hidden: false, activeElement: null, documentElement: htmlEl, body: bodyEl, getElementById: getEl, querySelectorAll(sel) { return queryInside(htmlEl, sel); }, createElement(t) { return makeEl(t); }, createElementNS(_ns, t) { return makeEl(t); }, createTextNode(s) { return { textContent: s }; }, addEventListener() {} },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: MockES,
    URLSearchParams,
    setTimeout(fn) { vmTimers.push(fn); return vmTimers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    fetch(url) {
      const u = String(url);
      if (u.startsWith('/api/snapshot')) return Promise.resolve({ status: 200, ok: true, json: async () => mockSnap });
      if (u.startsWith('/api/timeseries')) return Promise.resolve({ status: 200, ok: true, json: async () => mockTs });
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ projects: [{ projId: 'projA', projName: 'projA', projLabel: 'projA', sources: ['antigravity'], treeCount: 1, matchingTreeCount: 1 }, { projId: 'projB', projName: 'projB', projLabel: 'projB', sources: ['antigravity'], treeCount: 1, matchingTreeCount: 1 }] }) });
    },
  };
  vm.runInNewContext(appCode, sandbox);
  for (let i = 0; i < 4; i++) {
    while (vmTimers.length > 0) vmTimers.shift()();
    await new Promise((r) => setImmediate(r));
  }

  const legendEl = getEl('ts-project-legend');
  const legendItems = queryInside(legendEl, '.ts-legend-item');
  const legendNames = queryInside(legendEl, '.ts-legend-name').map((el) => el.textContent);
  assert.equal(legendItems.length, 2, 'both projA and positive-bucket projB appear as interactive legend pills');
  assert.deepEqual(new Set(legendNames), new Set(['projA', 'projB']), 'no missing projB and no Other pill');

  const projBItem = legendItems.find((item) => queryInside(item, '.ts-legend-name')[0]?.textContent === 'projB');
  const projBSwatch = queryInside(projBItem, '.ts-legend-swatch')[0]?.style?.background;
  assert.ok(projBSwatch && projBSwatch !== '#7c95a6', `projB swatch uses palette color, got ${projBSwatch}`);
  const projAFills = fillRectCalls.filter((c) => typeof c.fillStyle === 'string');
  assert.equal(projAFills.some((c) => c.fillStyle === '#7c95a6'), false, 'positive buckets never fall back to gray OTHER_PROJ_COLOR');
  assert.equal(projAFills.some((c) => c.fillStyle === projBSwatch), true, 'drawTimeseries paints projB positive bucket with its exact legend swatch color');
});

test('buildSnapshotPayload: gateHealthSummary aggregates untruncated per-event totals beyond MAX_GATE_HEALTH 50 cap', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-gh-summary-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_GH_1 = '11111111-1111-4111-8111-111111111101';
  const CONV_GH_2 = '11111111-1111-4111-8111-111111111102';
  const CONV_GH_3 = '11111111-1111-4111-8111-111111111103';
  const CONV_GH_4 = '11111111-1111-4111-8111-111111111104';
  let idx = null;
  try {
    // CONV_GH_1 (alpha): early FIREWALL (>= 135K) at TS0 + 10s, followed by 30 duplicate-read denials
    // (30 DENY_DUP + 30 RETRY_TAX = 60 newer events) that push FIREWALL past the 50-item gateHealth cap.
    const bodyA = listing(1, 50, 50, () => 'y'.repeat(40));
    const dupA = dupMsg('a.md', '0123abcd', 2);
    const steps1 = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'go' },
      planner(1, 10, { input: 145000, output: 100, calls: [readCall('/w/a.md', 1, 50)] }),
      generic(2, 12, bodyA),
    ];
    let stepNum = 3;
    let secNum = 20;
    for (let i = 0; i < 30; i++) {
      steps1.push(planner(stepNum++, secNum, { input: 1000, cacheRead: 2000, output: 100, calls: [readCall('/w/a.md', 1, 50)] }));
      steps1.push(denied(stepNum++, secNum + 1, dupA));
      secNum += 2;
    }
    writeTranscript(brain, CONV_GH_1, steps1);

    // CONV_GH_2 (beta): early DELEGATE (>= 80K, < 135K) at TS0 + 5s.
    writeTranscript(brain, CONV_GH_2, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(4), content: 'mid' },
      planner(1, 5, { input: 92000, output: 80, calls: [readCall('/w/b.md', 1, 20)] }),
      generic(2, 6, listing(1, 20, 20, () => 'z'.repeat(30))),
    ]);

    // CONV_GH_3 + CONV_GH_4 (gamma, with secret path name to verify sanitization): cold over-delegation.
    writeTranscript(brain, CONV_GH_3, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(7), content: 'quick' },
      planner(1, 8, { input: 20000, output: 50, calls: [{ name: 'invoke_subagent', args: { Model: 'm', Prompt: 'tiny', Role: 'worker', TypeName: 'lean-worker' } }] }),
      generic(2, 9, `Created the following subagent:\n{"conversationId": "${CONV_GH_4}"}`),
      planner(3, 15, { input: 21000, output: 50 }),
    ]);
    writeTranscript(brain, CONV_GH_4, [
      planner(1, 11, { input: 30000, output: 40 }),
      planner(2, 12, { input: 30000, output: 40 }),
    ]);

    fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'), [
      JSON.stringify({ v: 1, ts: TS0 + 11000, ev: 'confirm_read', convId: CONV_GH_1, projId: 'alpha', projName: 'Project Alpha' }),
      JSON.stringify({ v: 1, ts: TS0 + 6000, ev: 'confirm_read', convId: CONV_GH_2, projId: 'beta', projName: 'Project Beta' }),
      JSON.stringify({ v: 1, ts: TS0 + 9000, ev: 'noop', convId: CONV_GH_3, projId: 'gamma', projName: '/secret/home/alice/repo' }),
    ].join('\n') + '\n');

    idx = createIndexer({
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      watchTelemetry: false,
      now: () => TS0 + 300000,
    });
    await idx.start();

    const snap = S.buildSnapshotPayload(
      idx,
      S.parseQueryParams(new URLSearchParams('mode=1&tier=verified&cohort=all&window=all')),
      TS0 + 300000,
    );

    assert.equal(snap.gateHealth.length, 50, 'snap.gateHealth remains capped at MAX_GATE_HEALTH=50');
    assert.equal(snap.gateHealth.some((g) => g.tag === 'FIREWALL'), false, 'older FIREWALL is pushed out of top-50 flat slice');
    assert.ok(snap.gateHealthSummary && typeof snap.gateHealthSummary === 'object', 'snap.gateHealthSummary present');
    assert.equal(snap.gateHealthSummary.shownLimit, 50);
    assert.ok(snap.gateHealthSummary.totalCount > 50, `expected untruncated totalCount > 50, got ${snap.gateHealthSummary.totalCount}`);

    const groupSum = snap.gateHealthSummary.groups.reduce((acc, g) => acc + g.count, 0);
    assert.equal(groupSum, snap.gateHealthSummary.totalCount, 'group counts sum to totalCount');

    const byTag = new Map(snap.gateHealthSummary.groups.map((g) => [g.tag, g]));
    assert.equal(byTag.get('FIREWALL').count, 1);
    assert.ok(byTag.get('FIREWALL').maxTokens >= 145000);
    assert.equal(byTag.get('FIREWALL').totalTokens, 0);
    assert.equal(byTag.get('FIREWALL').recentAlerts.length, 1);
    assert.equal(byTag.get('FIREWALL').recentAlerts[0].projName, 'Project Alpha');

    assert.equal(byTag.get('DELEGATE').count, 1);
    assert.ok(byTag.get('DELEGATE').maxTokens >= 92000);

    assert.equal(byTag.get('OVER_DELEGATE').count, 1);
    assert.ok(byTag.get('OVER_DELEGATE').totalTokens > 0);
    assert.equal(byTag.get('OVER_DELEGATE').projects[0].projName.includes('/secret/'), false, 'OS path sanitized in summary projects');

    assert.equal(byTag.get('RETRY_TAX').count, 29);
    assert.ok(byTag.get('RETRY_TAX').totalTokens > 0);

    assert.equal(byTag.get('DENY_DUP').count, 29);
    assert.ok(byTag.get('DENY_DUP').totalTokens > 0);
    assert.equal(byTag.get('DENY_DUP').recentAlerts.length, 29);
  } finally {
    if (idx) idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Chart 1 column sorting and Gate Health event filter & group-by-event VM checks', async () => {
  const vm = require('node:vm');
  const pubDir = path.join(__dirname, '..', 'dashboard', 'public');
  const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(pubDir, 'styles.css'), 'utf8');
  const appCode = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');

  for (const col of ['project', 'saved', 'scale', 'p50', 'p90', 'pct']) {
    assert.ok(html.includes(`data-sort-col="${col}"`), `index.html contains sortable column ${col}`);
  }
  assert.ok(html.includes('id="health-group-toggle"'), 'index.html contains #health-group-toggle');
  for (const fTag of ['ALL', 'FIREWALL', 'DELEGATE', 'OVER_DELEGATE', 'RETRY_TAX', 'DENY_DUP']) {
    assert.ok(html.includes(`data-health-filter="${fTag}"`), `index.html contains Gate Health filter ${fTag}`);
  }
  assert.match(css, /\.col-sort-btn/);
  assert.match(css, /\.health-group-card/);

  const byId = new Map();
  const docListeners = {};

  function parseSelector(sel) {
    return sel.trim().split(/\s+/).map((part) => {
      const mId = part.match(/#([A-Za-z0-9_-]+)/);
      const mTag = part.match(/^([A-Za-z0-9_-]+)/);
      const classes = [...part.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
      const attrs = [...part.matchAll(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g)].map((m) => [m[1], m[2]]);
      return { id: mId ? mId[1] : null, tag: mTag ? mTag[1].toUpperCase() : null, classes, attrs };
    });
  }
  function matchSimple(el, spec) {
    if (!el || typeof el !== 'object') return false;
    if (spec.id && el.id !== spec.id) return false;
    if (spec.tag && el.tagName !== spec.tag) return false;
    for (const c of spec.classes) if (!el.classList || !el.classList.contains(c)) return false;
    for (const [k, v] of spec.attrs) {
      const got = el.getAttribute(k);
      if ((got === null || got === '') && (!el._hasAttr || !el._hasAttr(k))) return false;
      if (v !== undefined && got !== v) return false;
    }
    return true;
  }
  function matchComplex(el, parts) {
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  function queryInside(root, sel) {
    const out = [];
    const groups = sel.split(',').map(parseSelector);
    const seen = new Set();
    const visit = (node) => {
      for (const parts of groups) {
        if (matchComplex(node, parts) && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
      for (const ch of node.children || []) visit(ch);
    };
    for (const ch of root.children || []) visit(ch);
    return out;
  }

  const mockCtx2d = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left', textBaseline: 'alphabetic', globalAlpha: 1,
    save() {}, restore() {}, scale() {}, setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, bezierCurveTo() {}, quadraticCurveTo() {}, arc() {}, closePath() {},
    fill() {}, stroke() {}, setLineDash() {}, fillText() {},
    measureText(t) { return { width: String(t || '').length * 7 }; },
    createLinearGradient() { return { addColorStop() {} }; },
  };

  function makeEl(tag = 'div', id = '', initAttrs = {}, initClasses = []) {
    const attrs = new Map();
    const classes = new Set(initClasses);
    const listeners = {};
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      style: {},
      textContent: '',
      value: id === 'filter-duration' || id === 'filter-depth' ? 'all' : '',
      width: 640,
      height: 240,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      children: [],
      _hasAttr(k) { return attrs.has(k); },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').trim().split(/\s+/)) if (c) classes.add(c); },
      classList: {
        add(...n) { for (const x of n) if (x) classes.add(x); },
        remove(...n) { for (const x of n) classes.delete(x); },
        toggle(x, force) { const nx = force === undefined ? !classes.has(x) : !!force; if (nx) classes.add(x); else classes.delete(x); return nx; },
        contains(x) { return classes.has(x); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      addEventListener(n, fn) { (listeners[n] ||= []).push(fn); },
      trigger(n, ev = {}) {
        const evt = { target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of listeners[n] || []) fn(evt);
        return evt;
      },
      appendChild(c) { if (c && typeof c === 'object') { c.parentNode = el; c.parentElement = el; el.children.push(c); el.firstChild = el.children[0] || null; } return c; },
      removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); el.firstChild = el.children[0] || null; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 240 }; },
      getContext(k) { return id === 'timeseries-canvas' && k === '2d' ? mockCtx2d : null; },
    };
    for (const [k, v] of Object.entries(initAttrs)) el.setAttribute(k, v);
    if (id) byId.set(id, el);
    return el;
  }

  const bodyEl = makeEl('body', 'doc-body');
  const htmlEl = makeEl('html', 'doc-html', { 'data-theme': 'astral-teal' });
  htmlEl.appendChild(bodyEl);
  const getEl = (id) => {
    if (!byId.has(id)) bodyEl.appendChild(makeEl(id === 'timeseries-canvas' ? 'canvas' : 'div', id));
    return byId.get(id);
  };

  // Sortable header cells + buttons
  const sortDefs = [
    ['chart1-head-proj', 'project', 'descending', false],
    ['chart1-head-saved', 'saved', 'descending', true],
    ['chart1-head-scale', 'scale', 'none', false],
    ['chart1-head-p50', 'p50', 'none', false],
    ['chart1-head-p90', 'p90', 'none', false],
    ['chart1-head-pct', 'pct', 'none', false],
  ];
  for (const [hid, col, ariaSort, isDefault] of sortDefs) {
    const hCell = makeEl('span', hid, { role: 'columnheader', 'aria-sort': hid === 'chart1-head-saved' ? ariaSort : 'none' });
    const hBtn = makeEl('button', `sort-btn-${col}`, { 'data-sort-col': col }, isDefault ? ['col-sort-btn', 'is-sorted', 'sort-desc'] : ['col-sort-btn']);
    hCell.appendChild(hBtn);
    bodyEl.appendChild(hCell);
  }

  // Gate Health filter bar + group toggle
  const healthToggleBtn = makeEl('button', 'health-group-toggle', { 'aria-pressed': 'false' }, ['pill-btn', 'pill-sm']);
  bodyEl.appendChild(healthToggleBtn);
  const healthFilterBar = makeEl('div', 'health-filter-bar', { role: 'group' }, ['health-filter-bar']);
  for (const fTag of ['ALL', 'FIREWALL', 'DELEGATE', 'OVER_DELEGATE', 'RETRY_TAX', 'DENY_DUP']) {
    const fb = makeEl('button', `hf-${fTag}`, { 'data-health-filter': fTag, 'aria-pressed': fTag === 'ALL' ? 'true' : 'false' }, fTag === 'ALL' ? ['pill-btn', 'pill-sm', 'health-filter-btn', 'active'] : ['pill-btn', 'pill-sm', 'health-filter-btn']);
    fb.textContent = fTag === 'ALL' ? 'All' : fTag;
    healthFilterBar.appendChild(fb);
  }
  bodyEl.appendChild(healthFilterBar);

  for (const id of [
    'proj-rows', 'proj-total-label', 'proj-total-saved', 'proj-total-pct', 'chart1-hide-zero',
    'mech-bar', 'mech-list', 'health-list', 'health-count',
    'ts-canvas-wrap', 'timeseries-canvas', 'timeseries-tooltip', 'ts-project-legend',
    'ts-scope-bar', 'ts-scope-summary', 'ts-filter-chips', 'ts-loading-pill', 'ts-reset-filters',
    'filter-start', 'filter-end', 'filter-duration', 'filter-depth',
    'project-filter-btn', 'project-filter-label', 'project-popover', 'project-checklist', 'proj-select-all', 'proj-select-none',
    'toggle-streamer', 'toggle-gpu', 'gpu-label-cinema', 'gpu-label-low',
    'zone-pill-cold', 'zone-pill-warm', 'zone-pill-delegate', 'zone-pill-firewall',
    'kpi-saved-card', 'kpi-saved-label', 'kpi-saved-value', 'kpi-saved-pill', 'kpi-saved-sub',
    'kpi-p50-col', 'kpi-p50-value', 'kpi-p90-col', 'kpi-p90-value', 'kpi-dist-sub', 'kpi-ceiling-strip',
    'reactor-donut-wrap', 'reactor-svg', 'savings-donut-track', 'savings-donut-fill',
    'reactor-ticks', 'reactor-donut-tip', 'reactor-title', 'reactor-pct', 'reactor-sub',
    'live-ctx-dock', 'reactor-badge', 'reactor-ctx-val',
    'ctx-seg-cold', 'ctx-seg-warm', 'ctx-seg-delegate', 'ctx-seg-firewall', 'ctx-bar-marker',
    'sse-pill', 'sse-label', 'last-sync', 'auth-banner', 'coarsen-badge', 'cached-weight-group',
  ]) {
    getEl(id);
  }

  const fwAlert1 = { tsMs: TS0 + 10000, severity: 'critical', tag: 'FIREWALL', message: 'Coordinator reached 150000 tokens (>= 135K firewall ceiling)', projId: 'zeta', projName: 'zeta', projLabel: 'zeta', convId: 'c1' };
  const fwAlert2 = { tsMs: TS0 + 8000, severity: 'critical', tag: 'FIREWALL', message: 'Coordinator reached 138000 tokens (>= 135K firewall ceiling)', projId: 'alpha', projName: 'alpha', projLabel: 'alpha', convId: 'c2' };
  const rtAlert1 = { tsMs: TS0 + 90000, severity: 'warn', tag: 'RETRY_TAX', message: 'Hook denial retry cost 450 weighted tokens', projId: 'mid', projName: 'mid', projLabel: 'mid', convId: 'c3' };
  const ddAlert1 = { tsMs: TS0 + 120000, severity: 'info', tag: 'DENY_DUP', message: 'Blocked duplicate read (600 tokens avoided on turn 1)', projId: 'alpha', projName: 'alpha', projLabel: 'alpha', convId: 'c4' };
  const ddAlert2 = { tsMs: TS0 + 115000, severity: 'info', tag: 'DENY_DUP', message: 'Blocked duplicate read (400 tokens avoided on turn 1)', projId: 'zeta', projName: 'zeta', projLabel: 'zeta', convId: 'c5' };

  const mockSnap = {
    generatedAtMs: TS0 + 180000,
    meta: { mode: 1, tier: 'verified', cachedWeight: 0.1, firewallZone: 'COLD', liveContextTokens: 0, mostRecentContextTokens: 0, mostRecentFirewallZone: 'COLD', maxActiveContextTokens: 0, totalTrees: 3, governedTrees: 3, filteredGovernedTrees: 3, activeConversations: 0, filteredActiveConversations: 0 },
    overall: { treeCount: 3, netSavedTokens: 16500, verifiedTokens: 16500, enforcedDirectTokens: 16500, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 50000, savingsPct: 24.8, p50Tokens: 5000, p90Tokens: 9000 },
    kpis: { totalSavedTokens: 16500, totalActualTokens: 50000, savingsPct: 24.8, p50Tokens: 5000, p90Tokens: 9000, enforcedDirectTokens: 16500, guidedDirectTokens: 0, calibratedTokens: 0, peakSavedTokens: 0, ceilingMarginTokens: 135000 },
    // Intentionally crafted so every column sorts into a unique order:
    // saved desc: zeta (9000), mid (5000), alpha (2500)
    // project asc: alpha, mid, zeta
    // scale (p90-p50) desc: mid (11000), alpha (5000), zeta (1000)
    // p50 desc: zeta (8000), mid (1000), alpha (4000)? Wait:
    // Let's make:
    // - zeta:  saved=9000, p50=7000, p90=8000  (spread=1000), pct=12.0
    // - mid:   saved=5000, p50=1000, p90=12000 (spread=11000), pct=40.0
    // - alpha: saved=2500, p50=4000, p90=9000  (spread=5000), pct=25.0
    projects: [
      { projId: 'zeta', projName: 'zeta', projLabel: 'zeta', treeCount: 1, readCount: 3, netSavedTokens: 9000, verifiedTokens: 9000, enforcedDirectTokens: 9000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 66000, savingsPct: 12.0, p50Tokens: 7000, p90Tokens: 8000 },
      { projId: 'mid', projName: 'mid', projLabel: 'mid', treeCount: 1, readCount: 2, netSavedTokens: 5000, verifiedTokens: 5000, enforcedDirectTokens: 5000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 7500, savingsPct: 40.0, p50Tokens: 1000, p90Tokens: 12000 },
      { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', treeCount: 1, readCount: 4, netSavedTokens: 2500, verifiedTokens: 2500, enforcedDirectTokens: 2500, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 7500, savingsPct: 25.0, p50Tokens: 4000, p90Tokens: 9000 },
    ],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [ddAlert1, ddAlert2],
    gateHealthSummary: {
      totalCount: 53,
      shownLimit: 50,
      groups: [
        {
          tag: 'FIREWALL', severity: 'critical', count: 2, latestTsMs: TS0 + 10000, totalTokens: 0, maxTokens: 150000, projectCount: 2,
          projects: [
            { projId: 'zeta', projName: 'zeta', projLabel: 'zeta', count: 1, latestTsMs: TS0 + 10000 },
            { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', count: 1, latestTsMs: TS0 + 8000 },
          ],
          recentAlerts: [fwAlert1, fwAlert2],
        },
        {
          tag: 'RETRY_TAX', severity: 'warn', count: 1, latestTsMs: TS0 + 90000, totalTokens: 450, maxTokens: 450, projectCount: 1,
          projects: [{ projId: 'mid', projName: 'mid', projLabel: 'mid', count: 1, latestTsMs: TS0 + 90000 }],
          recentAlerts: [rtAlert1],
        },
        {
          tag: 'DENY_DUP', severity: 'info', count: 50, latestTsMs: TS0 + 120000, totalTokens: 12000, maxTokens: 600, projectCount: 2,
          projects: [
            { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', count: 30, latestTsMs: TS0 + 120000 },
            { projId: 'zeta', projName: 'zeta', projLabel: 'zeta', count: 20, latestTsMs: TS0 + 115000 },
          ],
          recentAlerts: [ddAlert1, ddAlert2],
        },
      ],
    },
  };

  function MockES() { this.readyState = 1; }
  MockES.prototype.addEventListener = function () {};
  MockES.prototype.close = function () {};
  const vmTimers = [];
  const sandbox = {
    window: { localStorage: { getItem() { return null; }, setItem() {} }, matchMedia() { return { matches: false }; }, EventSource: MockES, devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: { hidden: false, activeElement: null, documentElement: htmlEl, body: bodyEl, getElementById: getEl, querySelectorAll(sel) { return queryInside(htmlEl, sel); }, createElement(t) { return makeEl(t); }, createElementNS(_ns, t) { return makeEl(t); }, createTextNode(s) { return { textContent: s }; }, addEventListener(n, fn) { (docListeners[n] ||= []).push(fn); } },
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: MockES,
    URLSearchParams,
    setTimeout(fn) { vmTimers.push(fn); return vmTimers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    fetch(url) {
      const u = String(url);
      if (u.startsWith('/api/snapshot')) return Promise.resolve({ status: 200, ok: true, json: async () => mockSnap });
      if (u.startsWith('/api/timeseries')) return Promise.resolve({ status: 200, ok: true, json: async () => ({ startMs: TS0, endMs: TS0 + 180000, effectiveBucketMs: 60000, autoCoarsened: false, summary: { savedTokens: 0, negativeTokens: 0, netTokens: 0 }, projects: [], buckets: [] }) });
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ projects: [] }) });
    },
  };

  vm.runInNewContext(appCode, sandbox);
  for (let i = 0; i < 4; i++) {
    while (vmTimers.length > 0) vmTimers.shift()();
    await new Promise((r) => setImmediate(r));
  }

  const rowNames = () => queryInside(getEl('proj-rows'), '.proj-name-text').map((el) => el.textContent);

  // 1. Chart 1 default & column click sorting (ascending / descending)
  assert.deepEqual(rowNames(), ['zeta', 'mid', 'alpha'], 'default sort is saved desc');
  assert.equal(getEl('chart1-head-saved').getAttribute('aria-sort'), 'descending');

  getEl('sort-btn-saved').trigger('click');
  assert.deepEqual(rowNames(), ['alpha', 'mid', 'zeta'], 'clicking saved toggles to asc');
  assert.equal(getEl('chart1-head-saved').getAttribute('aria-sort'), 'ascending');
  assert.equal(getEl('sort-btn-saved').classList.contains('sort-asc'), true);

  getEl('sort-btn-project').trigger('click');
  assert.deepEqual(rowNames(), ['alpha', 'mid', 'zeta'], 'project defaults to asc');
  assert.equal(getEl('chart1-head-proj').getAttribute('aria-sort'), 'ascending');
  getEl('sort-btn-project').trigger('click');
  assert.deepEqual(rowNames(), ['zeta', 'mid', 'alpha'], 'project second click sorts desc');
  assert.equal(getEl('chart1-head-proj').getAttribute('aria-sort'), 'descending');

  getEl('sort-btn-scale').trigger('click');
  assert.deepEqual(rowNames(), ['mid', 'alpha', 'zeta'], 'scale sorts by P90-P50 spread desc');
  getEl('sort-btn-scale').trigger('click');
  assert.deepEqual(rowNames(), ['zeta', 'alpha', 'mid'], 'scale second click sorts asc');

  getEl('sort-btn-p50').trigger('click');
  assert.deepEqual(rowNames(), ['zeta', 'alpha', 'mid'], 'p50 sorts desc');
  getEl('sort-btn-p50').trigger('click');
  assert.deepEqual(rowNames(), ['mid', 'alpha', 'zeta'], 'p50 second click sorts asc');

  getEl('sort-btn-p90').trigger('click');
  assert.deepEqual(rowNames(), ['mid', 'alpha', 'zeta'], 'p90 sorts desc');
  getEl('sort-btn-p90').trigger('click');
  assert.deepEqual(rowNames(), ['zeta', 'alpha', 'mid'], 'p90 second click sorts asc');

  getEl('sort-btn-pct').trigger('click');
  assert.deepEqual(rowNames(), ['mid', 'alpha', 'zeta'], 'pct sorts desc');
  getEl('sort-btn-pct').trigger('click');
  assert.deepEqual(rowNames(), ['zeta', 'alpha', 'mid'], 'pct second click sorts asc');

  // 2. Gate Health filtering (including alerts outside top-50 global slice) and zero-match empty state
  assert.equal(getEl('health-count').textContent, '2 of 53 events');
  assert.equal(getEl('hf-ALL').textContent, 'All (53)');
  assert.equal(getEl('hf-FIREWALL').textContent, 'FIREWALL (2)');
  assert.equal(getEl('hf-DELEGATE').textContent, 'DELEGATE');

  getEl('hf-FIREWALL').trigger('click');
  assert.equal(getEl('health-count').textContent, '2 FIREWALL');
  assert.equal(getEl('hf-FIREWALL').getAttribute('aria-pressed'), 'true');
  assert.equal(getEl('health-list').children.length, 2, 'FIREWALL filter restores alerts from gateHealthSummary.recentAlerts');

  getEl('hf-DELEGATE').trigger('click');
  assert.equal(getEl('health-count').textContent, '0 DELEGATE');
  assert.match(getEl('health-list').children[0].textContent || queryInside(getEl('health-list'), '.health-msg')[0].textContent, /No DELEGATE events/);

  // 3. Group by event + expand/collapse + Streamer Mode masking inside grouped cards
  getEl('hf-ALL').trigger('click');
  healthToggleBtn.trigger('click');
  assert.equal(healthToggleBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(getEl('health-count').textContent, '3 groups / 53 events');
  const groupCards = queryInside(getEl('health-list'), '.health-group-card');
  assert.equal(groupCards.length, 3, 'renders 3 grouped event cards');
  const groupTotals = queryInside(getEl('health-list'), '.health-group-total').map((el) => el.textContent);
  assert.deepEqual(groupTotals, ['2 events', '1 event', '50 events']);
  const groupMsgs = queryInside(getEl('health-list'), '.health-msg').map((el) => el.textContent);
  assert.match(groupMsgs[0], /Peak 150,000 tokens/);
  assert.match(groupMsgs[1], /Total retry cost: 450/);
  assert.match(groupMsgs[2], /Total avoided: 12,000/);

  const fwHeadBtn = queryInside(groupCards[0], '.health-group-head')[0];
  assert.equal(fwHeadBtn.getAttribute('aria-expanded'), 'false');
  fwHeadBtn.trigger('click');
  const expandedCards = queryInside(getEl('health-list'), '.health-group-card');
  const fwHeadAfter = queryInside(expandedCards[0], '.health-group-head')[0];
  assert.equal(fwHeadAfter.getAttribute('aria-expanded'), 'true');
  const nestedRows = queryInside(expandedCards[0], '.health-group-items .health-row');
  assert.equal(nestedRows.length, 2, 'expanding FIREWALL group renders its 2 recent alerts');

  // Streamer Mode masks project chips in grouped cards, nested alerts, and sorts masked names alphabetically
  getEl('sort-btn-project').trigger('click');
  getEl('toggle-streamer').trigger('click');
  assert.ok(rowNames().every((n) => /^Project #\d+$/.test(n)), 'Chart 1 sorted with Streamer Mode masks');
  const maskedHealthProjects = queryInside(getEl('health-list'), '.health-proj').map((el) => el.textContent);
  assert.ok(maskedHealthProjects.some((t) => /^Project #\d+/.test(t)), 'grouped health projects masked in Streamer Mode');
  assert.equal(maskedHealthProjects.some((t) => /\bzeta\b|\balpha\b|\bmid\b/.test(t)), false, 'no raw project names leak in Gate Health under Streamer Mode');

  // Collapse FIREWALL group
  const fwHeadToCollapse = queryInside(queryInside(getEl('health-list'), '.health-group-card')[0], '.health-group-head')[0];
  fwHeadToCollapse.trigger('click');
  assert.equal(queryInside(getEl('health-list'), '.health-group-items').length, 0, 'clicking group header collapses items');
});

test('Tier 1b credits hook-enforced slicing on adaptively denied <= 32 KB file (e.g. 20 KB at max 300-line span)', () => {
  const fileMid = '/repo/mid.md';
  const line = (i) => 'm'.repeat(46); // ~50 bytes/line with prefix -> 400 lines ~= 20 KB
  const recordsEnforced = [
    planner(1, 1, { calls: [readCall(fileMid)] }),
    denied(2, 2, rangeMsg('mid.md', 20000, 400, 300)),
    planner(3, 3, { calls: [readCall(fileMid, 1, 150)], input: 2000, cacheRead: 1000, output: 100 }),
    generic(4, 4, listing(1, 150, 400, line)),
    planner(5, 5, { calls: [], input: 2200, cacheRead: 1200, output: 100 }),
  ];
  const aEnforced = E.analyzeConversation(recordsEnforced, { convId: 'conv-1b-adaptive-enf', bytesPerToken: 4.0 });
  const ev1bEnf = aEnforced.events.filter((e) => e.tier === '1b');
  assert.equal(ev1bEnf.length, 1, 'adaptively denied 20 KB file receives Tier 1b credit');
  assert.equal(ev1bEnf[0].enforced, true, 'credited Tier 1b event is marked hook-enforced');
  assert.ok(ev1bEnf[0].uncached > 0, 'Tier 1b uncached savings > 0');

  // Same 20 KB file read bounded voluntarily WITHOUT deny_range remains excluded from Tier 1b
  const recordsVoluntary = [
    planner(1, 1, { calls: [readCall(fileMid, 1, 150)], input: 2000, cacheRead: 1000, output: 100 }),
    generic(2, 2, listing(1, 150, 400, line)),
    planner(3, 3, { calls: [], input: 2200, cacheRead: 1200, output: 100 }),
  ];
  const aVol = E.analyzeConversation(recordsVoluntary, { convId: 'conv-1b-adaptive-vol', bytesPerToken: 4.0 });
  assert.equal(aVol.events.filter((e) => e.tier === '1b').length, 0, 'voluntary bounded read on <= 32 KB file stays excluded');
});

test('Stage 2: Chart 2 compactions bucket alignment & rolling invariance (Antigravity + Claude)', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s2-comp-'));
  const brain = path.join(tmp, 'brain');
  const claudeRoot = path.join(tmp, 'claude');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(path.join(claudeRoot, 'proj-c'), { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const ID_AG = '66666666-0000-4000-8000-000000000001';
  const ID_CL = '66666666-0000-4000-8000-000000000002';
  const fileBig = '/w/big.js';
  const bigLine = () => 'x'.repeat(55);

  // Antigravity: compaction CHECKPOINT at TS0 + 75s (minute TS0 + 60s)
  writeTranscript(brain, ID_AG, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(10), content: 'inspect' },
    planner(1, 20, { input: 2000, cacheRead: 1000, output: 100, calls: [readCall(fileBig, 1, 100)] }),
    generic(2, 21, listing(1, 100, 1000, bigLine)),
    { step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', created_at: iso(75), content: '# Resuming from a compaction of 1 turns' },
    planner(4, 80, { input: 1500, cacheRead: 500, output: 100 }),
  ]);

  // Claude: compact_boundary without timestamp (falls back to first epoch-1 turn at iso(190), minute TS0 + 180s)
  // followed by isCompactSummary (must count as ONE compaction, not two).
  const clLines = [
    { type: 'user', timestamp: iso(125), cwd: '/w/proj', message: { role: 'user', content: 'read' } },
    {
      type: 'assistant', timestamp: iso(130),
      message: {
        id: 'm1', model: 'claude-sonnet-4',
        usage: { input_tokens: 800, cache_creation_input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 50 },
        content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/w/proj/a.js', offset: 1, limit: 50 } }],
      },
    },
    {
      type: 'user', timestamp: iso(132),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '1: ok\n2: ok' }] },
      toolUseResult: { type: 'text', file: { filePath: '/w/proj/a.js', content: 'ok\nok', numLines: 2, startLine: 1, totalLines: 2 } },
    },
    { type: 'system', subtype: 'compact_boundary' },
    { type: 'user', timestamp: iso(188), isCompactSummary: true, message: { role: 'user', content: 'summary' } },
    {
      type: 'assistant', timestamp: iso(190),
      message: {
        id: 'm2', model: 'claude-sonnet-4',
        usage: { input_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 500, output_tokens: 40 },
        content: [],
      },
    },
  ];
  fs.writeFileSync(path.join(claudeRoot, 'proj-c', ID_CL + '.jsonl'), clLines.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    claudeProjectsRoots: [claudeRoot],
    telemetryDir: tel,
    pricingPath: null,
    watchTelemetry: false,
    now: () => TS0 + 600000,
    resolveIdentity: () => ({ projId: 'p-comp', projName: 'comp-proj' }),
  });

  try {
    await idx.start();
    const q1 = S.parseQueryParams(new URLSearchParams({
      mode: '1', tier: 'verified', cohort: 'all',
      startMs: String(TS0), endMs: String(TS0 + 600000), bucket: '1m',
    }));
    const q2 = S.parseQueryParams(new URLSearchParams({
      mode: '1', tier: 'verified', cohort: 'all',
      startMs: String(TS0 + 60000), endMs: String(TS0 + 660000), bucket: '1m',
    }));
    const ts1 = S.buildTimeseriesPayload(idx, q1, TS0 + 600000);
    const ts2 = S.buildTimeseriesPayload(idx, q2, TS0 + 660000);
    assert.equal(ts1.summary.compactions, 2);
    assert.equal(ts2.summary.compactions, 2);

    const b1Min1 = ts1.buckets.find((b) => b.tsMs === TS0 + 60000);
    const b1Min3 = ts1.buckets.find((b) => b.tsMs === TS0 + 180000);
    const b2Min1 = ts2.buckets.find((b) => b.tsMs === TS0 + 60000);
    const b2Min3 = ts2.buckets.find((b) => b.tsMs === TS0 + 180000);
    assert.equal(b1Min1.compactions, 1);
    assert.equal(b1Min3.compactions, 1);
    assert.deepEqual(b2Min1, b1Min1, 'completed compaction bucket stays invariant across rolling refresh');
    assert.deepEqual(b2Min3, b1Min3, 'completed Claude compaction bucket stays invariant across rolling refresh');

    const q4 = S.parseQueryParams(new URLSearchParams({
      mode: '4', tier: 'verified', cohort: 'all',
      startMs: String(TS0), endMs: String(TS0 + 600000), bucket: '1m',
    }));
    const ts4 = S.buildTimeseriesPayload(idx, q4, TS0 + 600000);
    assert.equal(ts4.summary.compactions, 2);
    assert.equal(ts4.buckets.find((b) => b.tsMs === TS0 + 60000).compactions, 1);
    assert.equal(ts4.buckets.find((b) => b.tsMs === TS0 + 180000).compactions, 1);
  } finally {
    idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 2: /api/sessions anonymization, project & event filtering, limit clamping, and HEAD', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s2-sess-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const ID_FW = '77777777-0000-4000-8000-000000000001';
  const ID_RT = '77777777-0000-4000-8000-000000000002';
  const ID_CLN = '77777777-0000-4000-8000-000000000003';

  const bigLine = () => 'f'.repeat(50);
  // Session 1 (proj-alpha): hits FIREWALL (>= 135K) + DENY_DUP
  writeTranscript(brain, ID_FW, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: 'fw' },
    planner(1, 10, { input: 10000, cacheRead: 130000, output: 200, calls: [readCall('/alpha/a.js', 1, 10)] }),
    generic(2, 11, listing(1, 10, 10, bigLine)),
    planner(3, 20, { input: 2000, cacheRead: 138000, output: 150, calls: [readCall('/alpha/a.js', 1, 10)] }),
    denied(4, 21, dupMsg('a.js', 'abcd1234', 2)),
    planner(5, 30, { input: 1000, cacheRead: 140000, output: 100 }),
  ]);

  // Session 2 (proj-beta): hits RETRY_TAX (1c)
  writeTranscript(brain, ID_RT, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(100), content: 'rt' },
    planner(1, 110, { input: 1000, cacheRead: 1000, output: 50, calls: [readCall('/beta/b.js')] }),
    denied(2, 111, rangeMsg('b.js', 50000, 1000, 600)),
    planner(3, 120, { input: 800, cacheRead: 1200, output: 80, calls: [readCall('/beta/b.js', 1, 50)] }),
    generic(4, 121, listing(1, 50, 1000, bigLine)),
    planner(5, 130, { input: 900, cacheRead: 1500, output: 90 }),
  ]);

  // Session 3 (proj-alpha): clean newest session with no alerts
  writeTranscript(brain, ID_CLN, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(200), content: 'clean' },
    planner(1, 210, { input: 500, cacheRead: 500, output: 60, calls: [readCall('/alpha/c.js', 1, 20)] }),
    generic(2, 211, listing(1, 20, 20, bigLine)),
  ]);

  let srv = null;
  try {
    srv = S.createDashboardServer({
      port: 0,
      now: () => TS0 + 400000,
      indexerOptions: {
        brainRoots: [{ path: brain, env: 'ide' }],
        telemetryDir: tel,
        pricingPath: null,
        watchTelemetry: false,
        inferWorkspace: (paths) => (Array.isArray(paths) && paths.some((p) => String(p).includes('beta')))
          ? path.join(tmp, 'ws-beta')
          : path.join(tmp, 'ws-alpha'),
        resolveIdentity: (ws) => ws && ws.includes('beta')
          ? { projId: 'proj-beta', projName: 'beta-app' }
          : { projId: 'proj-alpha', projName: 'alpha-app' },
      },
    });
    const info = await srv.start();
    const auth = { Authorization: 'Bearer ' + info.launchToken };

    const allRes = await httpReq(info.port, '/api/sessions?mode=1&tier=verified&cohort=all&window=all', { headers: auth });
    assert.equal(allRes.status, 200);
    assert.equal(allRes.json.totalMatching, 3);
    assert.equal(allRes.json.limit, 100);
    assert.deepEqual(
      allRes.json.sessions.map((s) => [s.sessionIndex, s.sessionLabel, s.projId]),
      [[1, 'Session #1', 'proj-alpha'], [2, 'Session #2', 'proj-beta'], [3, 'Session #3', 'proj-alpha']],
    );
    assert.equal(allRes.json.sessions[0].lastActiveMs, TS0 + 210000);
    assert.equal(allRes.json.sessions[2].firewallZone, 'FIREWALL');
    assert.deepEqual(allRes.json.sessions[2].alerts, ['FIREWALL', 'DENY_DUP']);
    assert.ok(allRes.json.sessions[1].alerts.includes('RETRY_TAX'));

    // Strict anonymization check: zero convIds, rootIds, members, or raw OS paths.
    for (const s of allRes.json.sessions) {
      assert.equal('convId' in s, false);
      assert.equal('rootId' in s, false);
      assert.equal('members' in s, false);
    }
    assert.equal(allRes.text.includes(ID_FW), false);
    assert.equal(allRes.text.includes(ID_RT), false);
    assert.equal(allRes.text.includes(ID_CLN), false);
    assert.equal(allRes.text.includes(tmp), false);

    const byProj = (await httpReq(info.port, '/api/sessions?cohort=all&window=all&projects=proj-beta', { headers: auth })).json;
    assert.equal(byProj.totalMatching, 1);
    assert.equal(byProj.sessions[0].projId, 'proj-beta');

    const byEv = (await httpReq(info.port, '/api/sessions?cohort=all&window=all&event=FIREWALL', { headers: auth })).json;
    assert.equal(byEv.totalMatching, 1);
    assert.equal(byEv.event, 'FIREWALL');
    assert.deepEqual(byEv.sessions[0].alerts, ['FIREWALL', 'DENY_DUP']);

    const clampLow = (await httpReq(info.port, '/api/sessions?cohort=all&window=all&limit=0', { headers: auth })).json;
    assert.equal(clampLow.limit, 1);
    assert.equal(clampLow.sessions.length, 1);
    assert.equal(clampLow.totalMatching, 3);

    const clampHigh = (await httpReq(info.port, '/api/sessions?cohort=all&window=all&limit=999', { headers: auth })).json;
    assert.equal(clampHigh.limit, 200);
    assert.equal(clampHigh.sessions.length, 3);

    const headRes = await httpReq(info.port, '/api/sessions?cohort=all', { method: 'HEAD', headers: auth });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.text, '');
    assert.equal(headRes.headers['x-content-type-options'], 'nosniff');
  } finally {
    if (srv) await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 2: usageBreakdown, Mode 1 weights, efficiency, byModel pricing, and abScorecard', async () => {
  const { loadPricingConfig } = require('../dashboard/indexer');
  assert.equal(E.actualValue({ input: 1500, rawInput: 500, cacheCreate: 1000, cacheRead: 2000, output: 500, ctx: 3500 }, 1), 2200);
  assert.equal(
    E.actualValue({ input: 1500, rawInput: 500, cacheCreate: 1000, cacheRead: 2000, output: 500, ctx: 3500 }, 1, 0.1, { outputWeight: 1, cacheWriteWeight: 1 }),
    2200,
  );
  assert.equal(
    E.actualValue({ input: 1500, rawInput: 500, cacheCreate: 1000, cacheRead: 2000, output: 500, ctx: 3500 }, 1, 0.1, { outputWeight: 5, cacheWriteWeight: 2 }),
    5200,
  );

  // Sequential multi-slice count checks consecutive distinct bounded reads on the same file.
  const sliceConv = E.analyzeConversation([
    planner(1, 10, { calls: [readCall('/s/file.js', 1, 50)] }),
    generic(2, 11, listing(1, 50, 200, () => 's'.repeat(20))),
    planner(3, 20, { calls: [readCall('/s/file.js', 51, 100)] }),
    generic(4, 21, listing(51, 100, 200, () => 's'.repeat(20))),
    planner(5, 30, { calls: [readCall('/s/file.js', 51, 100)] }),
    generic(6, 31, listing(51, 100, 200, () => 's'.repeat(20))),
  ], { convId: 'conv-slices' });
  assert.equal(sliceConv.sequentialMultiSliceCount, 1);

  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-s2-snap-'));
  const brain = path.join(tmp, 'brain');
  const claudeRoot = path.join(tmp, 'claude');
  const tel = path.join(tmp, 'tel');
  const abDir = path.join(tmp, 'ab-results');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(path.join(claudeRoot, 'proj-m'), { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  fs.mkdirSync(path.join(abDir, 'run-1'), { recursive: true });

  // Fail-open pricing tests.
  const missingPricing = path.join(tmp, 'missing.json');
  assert.deepEqual(loadPricingConfig(missingPricing), { loaded: false, models: {} });
  const badPricing = path.join(tmp, 'bad.json');
  fs.writeFileSync(badPricing, '{not-json');
  assert.deepEqual(loadPricingConfig(badPricing), { loaded: false, models: {} });
  const negPricing = path.join(tmp, 'neg.json');
  fs.writeFileSync(negPricing, JSON.stringify({
    models: {
      bad: { inputPer1M: -1, outputPer1M: 5 },
      good: { inputPer1M: 2, outputPer1M: 10 },
    },
  }));
  const negLoaded = loadPricingConfig(negPricing);
  assert.equal(negLoaded.loaded, true);
  assert.equal('bad' in negLoaded.models, false);
  assert.equal(negLoaded.models.good.cacheWritePer1M, 0);
  assert.equal(negLoaded.models.good.longCtxMultiplier, 1);

  // Paired ab-summary.json without cumCacheCreate (verifies null when absent across paired runs).
  const abSummary = {
    tgOff: {
      wallSeconds: 100,
      combinedTotal: { cumCtx: 100000, cumUncachedIn: 20000, cumCacheRead: 80000, cumOut: 4000, turns: 10, totalReads: 8, blockedReads: 0 },
    },
    tgOn: {
      wallSeconds: 80,
      combinedTotal: { cumCtx: 75000, cumUncachedIn: 15000, cumCacheRead: 60000, cumOut: 3000, turns: 8, totalReads: 6, blockedReads: 2 },
    },
  };
  fs.writeFileSync(path.join(abDir, 'run-1', 'ab-summary.json'), JSON.stringify(abSummary));

  // Governed Claude conversation with 2 turns (1 long-context >= 200k), 1 retry turn, and sequential slicing.
  const ID_CL = '88888888-0000-4000-8000-000000000001';
  const clRecs = [
    { type: 'user', timestamp: iso(0), cwd: '/w/p', message: { role: 'user', content: 'start' } },
    {
      type: 'assistant', timestamp: iso(10),
      message: {
        id: 'cm1', model: 'claude-sonnet-4',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 200 },
        content: [{ type: 'tool_use', id: 'ctu1', name: 'Read', input: { file_path: '/w/p/big.js' } }],
      },
    },
    {
      type: 'user', timestamp: iso(12),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'ctu1', is_error: true, content: 'tool call denied by pre-tool hook: big.js is 50000 bytes (1000 lines). Pass both StartLine and EndLine (max 600-line span, e.g. StartLine: 1, EndLine: 600) ' }],
      },
    },
    {
      type: 'assistant', timestamp: iso(20),
      message: {
        id: 'cm2', model: 'claude-sonnet-4',
        usage: { input_tokens: 5000, cache_creation_input_tokens: 10000, cache_read_input_tokens: 200000, output_tokens: 500 },
        content: [{ type: 'tool_use', id: 'ctu2', name: 'Read', input: { file_path: '/w/p/big.js', offset: 1, limit: 100 } }],
      },
    },
    {
      type: 'user', timestamp: iso(22),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ctu2', content: '1: a\n2: b' }] },
      toolUseResult: { type: 'text', file: { filePath: '/w/p/big.js', content: 'a\nb', numLines: 2, startLine: 1, totalLines: 1000 } },
    },
    {
      type: 'assistant', timestamp: iso(30),
      message: {
        id: 'cm3', model: 'claude-sonnet-4',
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 50000, output_tokens: 100 },
        content: [{ type: 'tool_use', id: 'ctu3', name: 'Read', input: { file_path: '/w/p/big.js', offset: 101, limit: 100 } }],
      },
    },
    {
      type: 'user', timestamp: iso(32),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ctu3', content: '101: c\n102: d' }] },
      toolUseResult: { type: 'text', file: { filePath: '/w/p/big.js', content: 'c\nd', numLines: 2, startLine: 101, totalLines: 1000 } },
    },
  ];
  fs.writeFileSync(path.join(claudeRoot, 'proj-m', ID_CL + '.jsonl'), clRecs.map((r) => JSON.stringify(r)).join('\n') + '\n');

  // Ungoverned Antigravity conversation (model: 'unconfigured-model')
  const ID_AG = '88888888-0000-4000-8000-000000000002';
  writeTranscript(brain, ID_AG, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(40), content: 'ag' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(50), model: 'unconfigured-model', input_tokens: 1000, cache_read_tokens: 3000, output_tokens: 300, thinking: '', tool_calls: [readCall('/w/p/small.js', 1, 10)] },
    generic(2, 51, listing(1, 10, 10, () => 'u'.repeat(20))),
  ]);

  const validPricing = path.join(tmp, 'pricing.local.json');
  fs.writeFileSync(validPricing, JSON.stringify({
    models: {
      'claude-sonnet-4': {
        inputPer1M: 3.0,
        cacheWritePer1M: 3.75,
        cacheReadPer1M: 0.3,
        outputPer1M: 15.0,
        longCtxThreshold: 200000,
        longCtxMultiplier: 2.0,
      },
    },
  }));

  let srvUnpriced = null;
  let srvPriced = null;
  try {
    srvUnpriced = S.createDashboardServer({
      port: 0,
      now: () => TS0 + 200000,
      indexerOptions: {
        brainRoots: [{ path: brain, env: 'ide' }],
        claudeProjectsRoots: [claudeRoot],
        telemetryDir: tel,
        abResultsDir: abDir,
        pricingPath: missingPricing,
        watchTelemetry: false,
        resolveIdentity: () => ({ projId: 'proj-m', projName: 'model-proj' }),
      },
    });
    const info1 = await srvUnpriced.start();
    const auth1 = { Authorization: 'Bearer ' + info1.launchToken };
    const snap1 = (await httpReq(info1.port, '/api/snapshot?mode=1&tier=verified&cohort=all&window=all', { headers: auth1 })).json;
    assert.equal(snap1.meta.pricingConfigured, false);
    assert.equal(snap1.meta.outputWeight, 1);
    assert.equal(snap1.meta.cacheWriteWeight, 1);
    for (const m of snap1.byModel) {
      assert.equal(m.priced, false);
      assert.equal(m.estimatedUsd, null);
    }
    assert.ok(snap1.abScorecard);
    assert.equal(snap1.abScorecard.summaryCount, 1);
    assert.equal(snap1.abScorecard.rawSavingsRatePct, 25);
    assert.equal(snap1.abScorecard.cumCtx.delta, -25000);
    assert.equal(snap1.abScorecard.cumCtx.deltaPct, -25);
    assert.equal(snap1.abScorecard.cumCacheCreate, null);
    assert.equal(snap1.abScorecard.wallSeconds.delta, -20);

    await srvUnpriced.stop();
    srvUnpriced = null;

    srvPriced = S.createDashboardServer({
      port: 0,
      now: () => TS0 + 200000,
      indexerOptions: {
        brainRoots: [{ path: brain, env: 'ide' }],
        claudeProjectsRoots: [claudeRoot],
        telemetryDir: tel,
        abResultsDir: abDir,
        pricingPath: validPricing,
        watchTelemetry: false,
        resolveIdentity: () => ({ projId: 'proj-m', projName: 'model-proj' }),
      },
    });
    const info2 = await srvPriced.start();
    const auth2 = { Authorization: 'Bearer ' + info2.launchToken };
    const snapBase = (await httpReq(info2.port, '/api/snapshot?mode=1&tier=verified&cohort=all&window=all', { headers: auth2 })).json;
    const snapExplicitDef = (await httpReq(info2.port, '/api/snapshot?mode=1&tier=verified&cohort=all&window=all&outputWeight=1&cacheWriteWeight=1', { headers: auth2 })).json;
    assert.equal(snapBase.overall.actualTokens, snapExplicitDef.overall.actualTokens);

    const snapWeighted = (await httpReq(info2.port, '/api/snapshot?mode=1&tier=verified&cohort=all&window=all&outputWeight=5&cacheWriteWeight=1.25', { headers: auth2 })).json;
    assert.equal(snapWeighted.meta.outputWeight, 5);
    assert.equal(snapWeighted.meta.cacheWriteWeight, 1.25);
    assert.ok(snapWeighted.overall.actualTokens > snapBase.overall.actualTokens);
    assert.equal(snapWeighted.kpis.totalActualTokens, snapWeighted.overall.actualTokens);

    assert.equal(snapBase.meta.pricingConfigured, true);
    assert.deepEqual(snapBase.usageBreakdown, {
      rawInputTokens: 8000,
      cacheCreateTokens: 12000,
      cacheReadTokens: 263000,
      outputTokens: 1100,
      totalInputTokens: 283000,
      cacheHitRatePct: (263000 / 283000) * 100,
      outputSharePct: (1100 / 284100) * 100,
      longContextTurns200k: 1,
      totalTurns: 4,
      compactionCount: 0,
    });

    assert.equal(snapBase.efficiency.userPrompts, 2);
    assert.equal(snapBase.efficiency.turnsPerPrompt, 2);
    assert.equal(snapBase.efficiency.outputPerPrompt, 550);
    assert.equal(snapBase.efficiency.denialRetryTurns, 1);
    assert.equal(snapBase.efficiency.denialRetryRatePct, 25);
    assert.equal(snapBase.efficiency.sequentialMultiSliceCount, 1);
    assert.ok(snapBase.efficiency.frictionPenaltyTokens > 0);
    assert.ok(snapBase.efficiency.grossPositiveSavedTokens >= 0);
    assert.equal(snapBase.efficiency.observationalByCohort.governed.treeCount, 1);
    assert.equal(snapBase.efficiency.observationalByCohort.governed.turnsPerPrompt, 3);
    assert.equal(snapBase.efficiency.observationalByCohort.ungoverned.treeCount, 1);
    assert.equal(snapBase.efficiency.observationalByCohort.ungoverned.turnsPerPrompt, 1);
    assert.equal(snapBase.efficiency.observationalByCohort.ungoverned.cacheHitRatePct, 75);

    const claudeModel = snapBase.byModel.find((m) => m.model === 'claude-sonnet-4');
    const unconfModel = snapBase.byModel.find((m) => m.model === 'unconfigured-model');
    assert.equal(claudeModel.priced, true);
    assert.equal(claudeModel.longContextTurns200k, 1);
    // Turn 1: (1000*3 + 2000*3.75 + 10000*0.3 + 200*15)/1e6 = 0.0165
    // Turn 2 (ctx=215000 >= 200k -> 2x): ((5000*3 + 10000*3.75 + 200000*0.3 + 500*15)/1e6)*2 = 0.12*2 = 0.24
    // Turn 3: (1000*3 + 0 + 50000*0.3 + 100*15)/1e6 = 0.0195
    // Total = 0.276
    assert.ok(Math.abs(claudeModel.estimatedUsd - 0.276) < 1e-9, `expected 0.276, got ${claudeModel.estimatedUsd}`);
    assert.equal(unconfModel.priced, false);
    assert.equal(unconfModel.estimatedUsd, null);
  } finally {
    if (srvUnpriced) await srvUnpriced.stop();
    if (srvPriced) await srvPriced.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createStage3FrontendHarness({ getSnap, getTs, getSessions }) {
  const vm = require('node:vm');
  const pubDir = path.join(__dirname, '..', 'dashboard', 'public');
  const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const appCode = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');

  const byId = new Map();
  const docListeners = {};
  const fetchUrls = [];
  const vmTimers = [];

  const canvasTrace = {
    lineDashCalls: [],
    moveToCalls: [],
    lineToCalls: [],
    fillTextCalls: [],
    fillRectCalls: [],
    strokeRectCalls: [],
    strokeCalls: 0,
  };
  const mockCtx2d = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left', textBaseline: 'alphabetic', globalAlpha: 1,
    save() {}, restore() {}, scale() {}, setTransform() {}, clearRect() {},
    fillRect(x, y, w, h) { canvasTrace.fillRectCalls.push({ x, y, w, h, fillStyle: this.fillStyle }); },
    strokeRect(x, y, w, h) { canvasTrace.strokeRectCalls.push({ x, y, w, h, strokeStyle: this.strokeStyle }); },
    beginPath() {},
    moveTo(x, y) { canvasTrace.moveToCalls.push({ x, y }); },
    lineTo(x, y) { canvasTrace.lineToCalls.push({ x, y }); },
    bezierCurveTo() {}, quadraticCurveTo() {}, arc() {}, closePath() {},
    fill() {},
    stroke() { canvasTrace.strokeCalls += 1; },
    setLineDash(arr) { canvasTrace.lineDashCalls.push(Array.isArray(arr) ? arr.slice() : []); },
    fillText(text, x, y) { canvasTrace.fillTextCalls.push({ text: String(text), x, y, fillStyle: this.fillStyle }); },
    measureText(t) { return { width: String(t || '').length * 7 }; },
    createLinearGradient() { return { addColorStop() {} }; },
  };

  function parseSelector(sel) {
    return sel.trim().split(/\s+/).map((part) => {
      const mId = part.match(/#([A-Za-z0-9_-]+)/);
      const mTag = part.match(/^([A-Za-z0-9_-]+)/);
      const classes = [...part.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
      const attrs = [...part.matchAll(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g)].map((m) => [m[1], m[2]]);
      return { id: mId ? mId[1] : null, tag: mTag ? mTag[1].toUpperCase() : null, classes, attrs };
    });
  }
  function matchSimple(el, spec) {
    if (!el || typeof el !== 'object') return false;
    if (spec.id && el.id !== spec.id) return false;
    if (spec.tag && el.tagName !== spec.tag) return false;
    for (const c of spec.classes) if (!el.classList || !el.classList.contains(c)) return false;
    for (const [k, v] of spec.attrs) {
      const got = typeof el.getAttribute === 'function' ? el.getAttribute(k) : '';
      if ((got === null || got === '') && (!el._hasAttr || !el._hasAttr(k))) return false;
      if (v !== undefined && got !== v) return false;
    }
    return true;
  }
  function matchComplex(el, parts) {
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  function queryInside(root, sel) {
    const out = [];
    const groups = sel.split(',').map(parseSelector);
    const seen = new Set();
    const visit = (node) => {
      for (const parts of groups) {
        if (matchComplex(node, parts) && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
      for (const ch of node.children || []) visit(ch);
    };
    for (const ch of root.children || []) visit(ch);
    return out;
  }
  function textOf(node) {
    if (!node || typeof node !== 'object') return '';
    let out = typeof node.textContent === 'string' ? node.textContent : '';
    for (const ch of node.children || []) {
      out += textOf(ch);
    }
    return out;
  }

  let docObj = null;
  function makeEl(tag = 'div', id = '', initAttrs = {}, initClasses = []) {
    const attrs = new Map();
    const classes = new Set(initClasses);
    const listeners = {};
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      style: {},
      textContent: '',
      value: id === 'filter-duration' || id === 'filter-depth' ? 'all' : '',
      width: 640,
      height: 240,
      offsetWidth: id === 'timeseries-tooltip' ? 220 : 280,
      offsetHeight: id === 'timeseries-tooltip' ? 180 : 96,
      parentNode: null,
      parentElement: null,
      firstChild: null,
      children: [],
      _focusCount: 0,
      _hasAttr(k) { return attrs.has(k); },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').trim().split(/\s+/)) if (c) classes.add(c); },
      classList: {
        add(...n) { for (const x of n) if (x) classes.add(x); },
        remove(...n) { for (const x of n) classes.delete(x); },
        toggle(x, force) { const nx = force === undefined ? !classes.has(x) : !!force; if (nx) classes.add(x); else classes.delete(x); return nx; },
        contains(x) { return classes.has(x); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : ''; },
      addEventListener(n, fn) { (listeners[n] ||= []).push(fn); },
      focus() {
        el._focusCount += 1;
        if (docObj) docObj.activeElement = el;
      },
      trigger(n, ev = {}) {
        const evt = { target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of listeners[n] || []) fn(evt);
        return evt;
      },
      appendChild(c) {
        if (c && typeof c === 'object') {
          c.parentNode = el;
          c.parentElement = el;
          el.children.push(c);
          el.firstChild = el.children[0] || null;
        }
        return c;
      },
      removeChild(c) {
        const i = el.children.indexOf(c);
        if (i >= 0) el.children.splice(i, 1);
        el.firstChild = el.children[0] || null;
      },
      getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 240 }; },
      getContext(k) { return id === 'timeseries-canvas' && k === '2d' ? mockCtx2d : null; },
    };
    for (const [k, v] of Object.entries(initAttrs)) el.setAttribute(k, v);
    if (id) byId.set(id, el);
    return el;
  }

  const bodyEl = makeEl('body', 'doc-body');
  const htmlEl = makeEl('html', 'doc-html', { 'data-theme': 'astral-teal' });
  htmlEl.appendChild(bodyEl);
  docObj = {
    hidden: false,
    activeElement: null,
    documentElement: htmlEl,
    body: bodyEl,
    getElementById(id) {
      if (!byId.has(id)) bodyEl.appendChild(makeEl(id === 'timeseries-canvas' ? 'canvas' : 'div', id));
      return byId.get(id);
    },
    querySelectorAll(sel) { return queryInside(htmlEl, sel); },
    createElement(t) { return makeEl(t); },
    createElementNS(_ns, t) { return makeEl(t); },
    createTextNode(s) { return { textContent: s }; },
    addEventListener(n, fn) { (docListeners[n] ||= []).push(fn); },
  };
  const getEl = (id) => docObj.getElementById(id);

  // Mode controls + Mode 1 weight groups
  const modeGroup = makeEl('div', 'mode-group', { role: 'group' }, ['mode-group']);
  for (const m of ['1', '2', '3', '4']) {
    const mb = makeEl('button', `mode-btn-${m}`, { 'data-mode': m, 'aria-pressed': m === '1' ? 'true' : 'false' }, m === '1' ? ['mode-btn', 'active'] : ['mode-btn']);
    modeGroup.appendChild(mb);
  }
  bodyEl.appendChild(modeGroup);

  const cwGroup = makeEl('div', 'cached-weight-group', { role: 'group' }, ['cw-group']);
  for (const cw of ['0.1', '0.25']) {
    cwGroup.appendChild(makeEl('button', `cw-btn-${cw}`, { 'data-cw': cw, 'aria-pressed': cw === '0.1' ? 'true' : 'false' }, cw === '0.1' ? ['cw-btn', 'active'] : ['cw-btn']));
  }
  bodyEl.appendChild(cwGroup);

  const owGroup = makeEl('div', 'output-weight-group', { role: 'group' }, ['cw-group']);
  for (const ow of ['1', '3', '5']) {
    owGroup.appendChild(makeEl('button', `ow-btn-${ow}`, { 'data-ow': ow, 'aria-pressed': ow === '1' ? 'true' : 'false' }, ow === '1' ? ['ow-btn', 'active'] : ['ow-btn']));
  }
  bodyEl.appendChild(owGroup);

  const cwwGroup = makeEl('div', 'cache-write-weight-group', { role: 'group' }, ['cw-group']);
  for (const cww of ['1', '1.25']) {
    cwwGroup.appendChild(makeEl('button', `cww-btn-${cww}`, { 'data-cww': cww, 'aria-pressed': cww === '1' ? 'true' : 'false' }, cww === '1' ? ['cww-btn', 'active'] : ['cww-btn']));
  }
  bodyEl.appendChild(cwwGroup);

  // Cohort + Tier controls so tests can trigger refreshes cleanly
  const tierGroup = makeEl('div', 'tier-group', { role: 'group' }, ['tier-group']);
  for (const tr of ['causal', 'verified', 'all']) {
    tierGroup.appendChild(makeEl('button', `tier-btn-${tr}`, { 'data-tier': tr, 'aria-pressed': tr === 'verified' ? 'true' : 'false' }, tr === 'verified' ? ['tier-btn', 'active'] : ['tier-btn']));
  }
  bodyEl.appendChild(tierGroup);

  // Gate Health filter bar + group toggle
  bodyEl.appendChild(makeEl('button', 'health-group-toggle', { 'aria-pressed': 'false' }, ['pill-btn', 'pill-sm']));
  const healthFilterBar = makeEl('div', 'health-filter-bar', { role: 'group' }, ['health-filter-bar']);
  for (const fTag of ['ALL', 'FIREWALL', 'DELEGATE', 'OVER_DELEGATE', 'RETRY_TAX', 'DENY_DUP']) {
    healthFilterBar.appendChild(makeEl('button', `hf-${fTag}`, { 'data-health-filter': fTag, 'aria-pressed': fTag === 'ALL' ? 'true' : 'false' }, fTag === 'ALL' ? ['pill-btn', 'pill-sm', 'health-filter-btn', 'active'] : ['pill-btn', 'pill-sm', 'health-filter-btn']));
  }
  bodyEl.appendChild(healthFilterBar);

  // Session Drawer + Diagnostics + Core dashboard containers
  const drawer = makeEl('div', 'session-drawer', { role: 'dialog', 'aria-modal': 'true' }, ['session-drawer-backdrop', 'hidden']);
  const drawerCard = makeEl('div', 'session-drawer-card', {}, ['session-drawer-card']);
  drawerCard.appendChild(makeEl('h2', 'session-drawer-title', {}, ['session-drawer-title']));
  drawerCard.appendChild(makeEl('div', 'session-drawer-sub', {}, ['session-drawer-sub']));
  drawerCard.appendChild(makeEl('button', 'session-drawer-close', {}, ['pill-btn', 'pill-sm', 'session-drawer-close']));
  drawerCard.appendChild(makeEl('div', 'session-drawer-body', {}, ['session-drawer-body']));
  drawer.appendChild(drawerCard);
  bodyEl.appendChild(drawer);

  for (const id of [
    'proj-rows', 'proj-total-label', 'proj-total-saved', 'proj-total-pct', 'chart1-hide-zero',
    'mech-bar', 'mech-list', 'health-list', 'health-count',
    'ts-canvas-wrap', 'timeseries-canvas', 'timeseries-tooltip', 'ts-project-legend',
    'ts-scope-bar', 'ts-scope-summary', 'ts-filter-chips', 'ts-loading-pill', 'ts-reset-filters',
    'filter-start', 'filter-end', 'filter-duration', 'filter-depth',
    'project-filter-btn', 'project-filter-label', 'project-popover', 'project-checklist', 'proj-select-all', 'proj-select-none',
    'toggle-streamer', 'toggle-gpu', 'gpu-label-cinema', 'gpu-label-low',
    'zone-pill-cold', 'zone-pill-warm', 'zone-pill-delegate', 'zone-pill-firewall',
    'kpi-saved-card', 'kpi-saved-label', 'kpi-saved-value', 'kpi-saved-pill', 'kpi-saved-sub',
    'kpi-p50-col', 'kpi-p50-value', 'kpi-p90-col', 'kpi-p90-value', 'kpi-dist-sub', 'kpi-ceiling-strip', 'kpi-ceiling-value',
    'reactor-donut-wrap', 'reactor-svg', 'savings-donut-track', 'savings-donut-fill',
    'reactor-ticks', 'reactor-donut-tip', 'reactor-title', 'reactor-pct', 'reactor-sub',
    'live-ctx-dock', 'reactor-badge', 'reactor-ctx-val',
    'ctx-seg-cold', 'ctx-seg-warm', 'ctx-seg-delegate', 'ctx-seg-firewall', 'ctx-bar-marker',
    'sse-pill', 'sse-label', 'last-sync', 'auth-banner', 'coarsen-badge',
    'usage-mix-bar', 'usage-mix-chips', 'efficiency-grid', 'observational-cohort-box',
    'pricing-status-pill', 'model-usage-table', 'ab-scorecard',
    'hud-tooltip', 'hud-tooltip-title', 'hud-tooltip-body',
  ]) {
    getEl(id);
  }

  function MockES() { this.readyState = 1; }
  MockES.prototype.addEventListener = function () {};
  MockES.prototype.close = function () {};

  const sandbox = {
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      localStorage: { getItem() { return null; }, setItem() {} },
      matchMedia() { return { matches: false }; },
      EventSource: MockES,
      devicePixelRatio: 1,
      addEventListener() {},
      removeEventListener() {},
    },
    location: { search: '', pathname: '/' },
    history: { replaceState() {} },
    document: docObj,
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    EventSource: MockES,
    URLSearchParams,
    setTimeout(fn) { vmTimers.push(fn); return vmTimers.length; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    fetch(url) {
      const u = String(url);
      fetchUrls.push(u);
      if (u.startsWith('/api/snapshot')) return Promise.resolve({ status: 200, ok: true, json: async () => getSnap(u) });
      if (u.startsWith('/api/timeseries')) return Promise.resolve({ status: 200, ok: true, json: async () => getTs(u) });
      if (u.startsWith('/api/sessions')) return Promise.resolve({ status: 200, ok: true, json: async () => getSessions(u) });
      if (u.startsWith('/api/projects')) {
        const snap = getSnap(u);
        return Promise.resolve({
          status: 200,
          ok: true,
          json: async () => ({
            projects: (snap.projects || []).map((p) => ({
              projId: p.projId,
              projName: p.projName,
              projLabel: p.projLabel,
              treeCount: p.treeCount,
              matchingTreeCount: p.treeCount,
            })),
          }),
        });
      }
      return Promise.resolve({ status: 200, ok: true, json: async () => ({}) });
    },
  };

  async function flushVm() {
    for (let i = 0; i < 4; i++) {
      while (vmTimers.length > 0) vmTimers.shift()();
      await new Promise((r) => setImmediate(r));
    }
  }

  vm.runInNewContext(appCode, sandbox);
  return {
    html,
    sandbox,
    docObj,
    docListeners,
    getEl,
    queryInside,
    textOf,
    fetchUrls,
    canvasTrace,
    flushVm,
  };
}

test('Stage 3: Chart 2 compaction markers, session drill-down isolation, and Mode 1 weight controls VM checks', async () => {
  const fwAlert = { tsMs: TS0 + 10000, severity: 'critical', tag: 'FIREWALL', message: 'Coordinator reached 142000 tokens (>= 135K firewall ceiling)', projId: 'alpha', projName: 'alpha', projLabel: 'alpha', convId: 'raw-conv-secret-111' };
  const mockSnap = {
    generatedAtMs: TS0 + 180000,
    meta: {
      mode: 1, tier: 'verified', cachedWeight: 0.1, outputWeight: 1, cacheWriteWeight: 1,
      firewallZone: 'FIREWALL', liveContextTokens: 142000, mostRecentContextTokens: 142000, mostRecentFirewallZone: 'FIREWALL', maxActiveContextTokens: 142000,
      totalTrees: 2, governedTrees: 2, filteredGovernedTrees: 2, activeConversations: 1, filteredActiveConversations: 1,
      pricingConfigured: false,
    },
    overall: { treeCount: 2, netSavedTokens: 10000, verifiedTokens: 10000, enforcedDirectTokens: 10000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 40000, savingsPct: 20.0, p50Tokens: 5000, p90Tokens: 6000 },
    kpis: { totalSavedTokens: 10000, totalActualTokens: 40000, savingsPct: 20.0, p50Tokens: 5000, p90Tokens: 6000, enforcedDirectTokens: 10000, guidedDirectTokens: 0, calibratedTokens: 0, peakSavedTokens: 0, ceilingMarginTokens: 0 },
    projects: [
      { projId: 'beta', projName: 'beta', projLabel: 'beta', treeCount: 1, readCount: 3, netSavedTokens: 6000, verifiedTokens: 6000, enforcedDirectTokens: 6000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 20000, savingsPct: 23.1, p50Tokens: 6000, p90Tokens: 6000 },
      { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', treeCount: 1, readCount: 4, netSavedTokens: 4000, verifiedTokens: 4000, enforcedDirectTokens: 4000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 20000, savingsPct: 16.7, p50Tokens: 4000, p90Tokens: 4000 },
    ],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [fwAlert],
    gateHealthSummary: {
      totalCount: 1,
      shownLimit: 50,
      groups: [
        {
          tag: 'FIREWALL', severity: 'critical', count: 1, latestTsMs: TS0 + 10000, totalTokens: 0, maxTokens: 142000, projectCount: 1,
          projects: [{ projId: 'alpha', projName: 'alpha', projLabel: 'alpha', count: 1, latestTsMs: TS0 + 10000 }],
          recentAlerts: [fwAlert],
        },
      ],
    },
    usageBreakdown: { rawInputTokens: 1000, cacheCreateTokens: 500, cacheReadTokens: 2000, outputTokens: 200, totalInputTokens: 3500, cacheHitRatePct: 57.1, outputSharePct: 5.4, longContextTurns200k: 0, totalTurns: 2, compactionCount: 3 },
    efficiency: { userPrompts: 1, turnsPerPrompt: 2, outputPerPrompt: 200, denialRetryTurns: 0, denialRetryRatePct: 0, frictionPenaltyTokens: 0, grossPositiveSavedTokens: 10000, frictionLossPct: 0, sequentialMultiSliceCount: 0, observationalByCohort: { governed: { treeCount: 2, turnsPerPrompt: 2, outputPerPrompt: 200, cacheHitRatePct: 57.1 }, ungoverned: { treeCount: 0, turnsPerPrompt: 0, outputPerPrompt: 0, cacheHitRatePct: 0 } } },
    byModel: [],
    abScorecard: null,
  };
  const mockTs = {
    startMs: TS0,
    endMs: TS0 + 120000,
    effectiveBucketMs: 60000,
    autoCoarsened: false,
    summary: { savedTokens: 10000, negativeTokens: 0, netTokens: 10000, treeCount: 2 },
    projects: [
      { projId: 'beta', projName: 'beta', projLabel: 'beta', savedTokens: 6000, negativeTokens: 0, netTokens: 6000, treeCount: 1 },
      { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', savedTokens: 4000, negativeTokens: 0, netTokens: 4000, treeCount: 1 },
    ],
    buckets: [
      {
        tsMs: TS0, savedTokens: 4000, enforcedDirectTokens: 4000, guidedDirectTokens: 0, negativeTokens: 0, netTokens: 4000, compactions: 1,
        byProject: [{ projId: 'alpha', projName: 'alpha', projLabel: 'alpha', savedTokens: 4000, negativeTokens: 0, netTokens: 4000 }],
      },
      {
        tsMs: TS0 + 60000, savedTokens: 6000, enforcedDirectTokens: 6000, guidedDirectTokens: 0, negativeTokens: 0, netTokens: 6000, compactions: 2,
        byProject: [{ projId: 'beta', projName: 'beta', projLabel: 'beta', savedTokens: 6000, negativeTokens: 0, netTokens: 6000 }],
      },
    ],
  };

  const vmH = createStage3FrontendHarness({
    getSnap: () => mockSnap,
    getTs: () => mockTs,
    getSessions: (u) => {
      const qs = new URLSearchParams(u.split('?')[1] || '');
      const evFilter = qs.get('event') || '';
      return {
        totalMatching: 1,
        limit: 100,
        event: evFilter,
        sessions: [{
          sessionIndex: 1,
          sessionLabel: 'Session #1',
          convId: 'raw-conv-secret-111',
          projId: 'alpha',
          projName: 'alpha',
          projLabel: 'alpha',
          source: 'antigravity',
          isGoverned: true,
          turnCount: 6,
          subagentCount: 1,
          userPrompts: 2,
          compactionCount: 1,
          peakRootCtx: 142000,
          firewallZone: 'FIREWALL',
          netSavedTokens: 4000,
          savingsPct: 16.7,
          lastActiveMs: TS0 + 50000,
          alerts: ['FIREWALL'],
        }],
      };
    },
  });

  for (const reqId of ['output-weight-group', 'cache-write-weight-group', 'usage-mix-card', 'model-cost-card', 'session-drawer']) {
    assert.ok(vmH.html.includes(`id="${reqId}"`), `index.html contains #${reqId}`);
  }
  await vmH.flushVm();

  // 1. Chart 2 compaction markers: dashed line + badge ('C', 'C2'), legend item, and tooltip row
  assert.equal(vmH.canvasTrace.lineDashCalls.some((d) => d.length === 2 && d[0] === 3 && d[1] === 3), true, 'drawTimeseries draws dashed line for compaction markers');
  assert.ok(vmH.canvasTrace.strokeCalls > 0 && vmH.canvasTrace.moveToCalls.length > 0 && vmH.canvasTrace.lineToCalls.length > 0);
  assert.equal(vmH.canvasTrace.fillTextCalls.some((c) => c.text === 'C'), true, 'drawTimeseries renders C badge for 1 compaction');
  assert.equal(vmH.canvasTrace.fillTextCalls.some((c) => c.text === 'C2'), true, 'drawTimeseries renders C2 badge for 2 compactions');
  assert.equal(vmH.queryInside(vmH.getEl('ts-project-legend'), '.ts-legend-name').some((el) => el.textContent === 'Compaction'), true, 'legend renders Compaction item');

  const tsCanvas = vmH.getEl('timeseries-canvas');
  tsCanvas.trigger('keydown', { key: 'ArrowRight' });
  const tipEl = vmH.getEl('timeseries-tooltip');
  assert.equal(tipEl.classList.contains('hidden'), false, 'ArrowRight opens Chart 2 tooltip');
  assert.match(vmH.textOf(tipEl), /Compactions:1/, 'bucket 0 tooltip includes Compactions: 1');
  tsCanvas.trigger('keydown', { key: 'ArrowRight' });
  assert.match(vmH.textOf(tipEl), /Compactions:2/, 'bucket 1 tooltip includes Compactions: 2');

  // 2. Session Drill-Down & .proj-name-cell isolation
  vmH.fetchUrls.length = 0;
  const projCells = vmH.queryInside(vmH.getEl('proj-rows'), '.proj-name-cell');
  const alphaCell = projCells.find((el) => vmH.textOf(el).includes('alpha'));
  assert.ok(alphaCell, 'found .proj-name-cell for alpha');
  alphaCell.trigger('click');
  await vmH.flushVm();
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/snapshot') && u.includes('projects=alpha')), true, 'clicking .proj-name-cell filters snapshot by project');
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/sessions')), false, 'clicking .proj-name-cell never fetches /api/sessions');
  assert.equal(vmH.getEl('session-drawer').classList.contains('hidden'), true, 'clicking .proj-name-cell keeps #session-drawer hidden');

  // Clear project selection so subsequent checks test full-scope URLs cleanly
  vmH.queryInside(vmH.getEl('proj-rows'), '.proj-name-cell').find((el) => vmH.textOf(el).includes('alpha')).trigger('click');
  await vmH.flushVm();

  vmH.fetchUrls.length = 0;
  const projRows = vmH.queryInside(vmH.getEl('proj-rows'), '.proj-row');
  const alphaRow = projRows.find((r) => vmH.textOf(r).includes('alpha'));
  const alphaSessBtn = vmH.queryInside(alphaRow, '.proj-sessions-btn')[0];
  assert.ok(alphaSessBtn, 'Chart 1 row includes .proj-sessions-btn');
  alphaSessBtn.trigger('click');
  await vmH.flushVm();

  const drawerEl = vmH.getEl('session-drawer');
  assert.equal(drawerEl.classList.contains('hidden'), false, 'clicking .proj-sessions-btn opens #session-drawer');
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/sessions') && u.includes('projects=alpha')), true, '.proj-sessions-btn fetches /api/sessions with projects filter');
  const drawerBodyText = vmH.textOf(vmH.getEl('session-drawer-body'));
  assert.equal(drawerBodyText.includes('Session #1'), true, 'drawer renders anonymized Session #1 row');
  assert.equal(vmH.textOf(drawerEl).includes('raw-conv-secret-111'), false, 'drawer never exposes raw convId');
  assert.equal(vmH.docObj.activeElement, vmH.getEl('session-drawer-close'), 'opening drawer moves focus to #session-drawer-close');

  vmH.getEl('session-drawer-close').trigger('click');
  assert.equal(drawerEl.classList.contains('hidden'), true, 'clicking #session-drawer-close closes #session-drawer');
  assert.equal(vmH.docObj.activeElement, alphaSessBtn, 'closing drawer restores focus to trigger button');

  // Gate Health .health-sessions-btn + Streamer Mode masking inside open drawer + Escape close
  vmH.fetchUrls.length = 0;
  const healthSessBtn = vmH.queryInside(vmH.getEl('health-list'), '.health-sessions-btn')[0];
  assert.ok(healthSessBtn, 'Gate Health alert renders .health-sessions-btn');
  healthSessBtn.trigger('click');
  await vmH.flushVm();
  assert.equal(drawerEl.classList.contains('hidden'), false, 'clicking .health-sessions-btn opens #session-drawer');
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/sessions') && u.includes('event=FIREWALL')), true, '.health-sessions-btn fetches /api/sessions with event= filter');

  vmH.getEl('toggle-streamer').trigger('click');
  const maskedDrawerText = vmH.textOf(vmH.getEl('session-drawer-body'));
  assert.match(maskedDrawerText, /Project #\d+/, 'Streamer Mode masks project names inside open drawer rows');
  assert.equal(maskedDrawerText.includes('alpha'), false, 'no raw project name leaks in open drawer under Streamer Mode');
  vmH.getEl('toggle-streamer').trigger('click');

  for (const fn of vmH.docListeners.keydown || []) fn({ key: 'Escape' });
  assert.equal(drawerEl.classList.contains('hidden'), true, 'pressing Escape closes #session-drawer');
  assert.equal(vmH.docObj.activeElement, healthSessBtn, 'Escape restores focus to Gate Health trigger button');

  // 3. Mode 1 Output & Cache-Write weights + Mode 2 hiding
  assert.equal(vmH.getEl('output-weight-group').classList.contains('hidden'), false);
  assert.equal(vmH.getEl('cache-write-weight-group').classList.contains('hidden'), false);

  vmH.fetchUrls.length = 0;
  vmH.getEl('ow-btn-3').trigger('click');
  await vmH.flushVm();
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/snapshot') && u.includes('outputWeight=3')), true);
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/timeseries') && u.includes('outputWeight=3')), true);
  assert.equal(vmH.getEl('kpi-saved-sub').textContent.includes('3x out'), true, 'kpi-saved-sub reflects 3x out weight');

  vmH.fetchUrls.length = 0;
  vmH.getEl('cww-btn-1.25').trigger('click');
  await vmH.flushVm();
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/snapshot') && u.includes('outputWeight=3') && u.includes('cacheWriteWeight=1.25')), true);
  assert.equal(vmH.fetchUrls.some((u) => u.startsWith('/api/timeseries') && u.includes('outputWeight=3') && u.includes('cacheWriteWeight=1.25')), true);
  assert.equal(vmH.getEl('kpi-saved-sub').textContent.includes('3x out, 1.25x cache-write'), true, 'kpi-saved-sub reflects both Mode 1 weights');

  vmH.fetchUrls.length = 0;
  vmH.getEl('mode-btn-2').trigger('click');
  await vmH.flushVm();
  assert.equal(vmH.getEl('output-weight-group').classList.contains('hidden'), true, 'Mode 2 hides #output-weight-group');
  assert.equal(vmH.getEl('cache-write-weight-group').classList.contains('hidden'), true, 'Mode 2 hides #cache-write-weight-group');
  assert.equal(vmH.fetchUrls.some((u) => u.includes('outputWeight=') || u.includes('cacheWriteWeight=')), false, 'Mode 2 omits Mode 1 weights from API queries');
});

test('Stage 3: renderDiagnostics usage mix, observational cohort split, pricing toggle, and paired A/B scorecard VM checks', async () => {
  let pricingEnabled = false;
  const makeSnap = () => ({
    generatedAtMs: TS0 + 180000,
    meta: {
      mode: 1, tier: 'all', cachedWeight: 0.1, outputWeight: 1, cacheWriteWeight: 1,
      firewallZone: 'COLD', liveContextTokens: 25000, mostRecentContextTokens: 25000, mostRecentFirewallZone: 'COLD', maxActiveContextTokens: 25000,
      totalTrees: 2, governedTrees: 1, filteredGovernedTrees: 1, activeConversations: 1, filteredActiveConversations: 1,
      pricingConfigured: pricingEnabled,
      tier2Calibration: {
        source: 'scratch/ab-results/run1/ab-summary.json',
        summaryCount: 1,
        baselineTokens: 100000,
        governedTokens: 105200,
        rawRate: -0.052,
        savingsRate: 0,
        clamped: true,
      },
    },
    overall: { treeCount: 2, netSavedTokens: 11700, verifiedTokens: 12000, enforcedDirectTokens: 10000, guidedDirectTokens: 2000, negativeTokens: -300, calibratedTokens: 0, actualTokens: 50000, savingsPct: 19.0, p50Tokens: 5850, p90Tokens: 11700 },
    kpis: { totalSavedTokens: 11700, totalActualTokens: 50000, savingsPct: 19.0, p50Tokens: 5850, p90Tokens: 11700, enforcedDirectTokens: 10000, guidedDirectTokens: 2000, calibratedTokens: 0, peakSavedTokens: 0, ceilingMarginTokens: 110000 },
    projects: [
      { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', treeCount: 2, readCount: 5, netSavedTokens: 11700, verifiedTokens: 12000, enforcedDirectTokens: 10000, guidedDirectTokens: 2000, negativeTokens: -300, calibratedTokens: 0, actualTokens: 50000, savingsPct: 19.0, p50Tokens: 5850, p90Tokens: 11700 },
    ],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
    gateHealthSummary: { totalCount: 0, shownLimit: 50, groups: [] },
    usageBreakdown: {
      rawInputTokens: 8000,
      cacheCreateTokens: 12000,
      cacheReadTokens: 263000,
      outputTokens: 1100,
      totalInputTokens: 283000,
      cacheHitRatePct: (263000 / 283000) * 100,
      outputSharePct: (1100 / 284100) * 100,
      longContextTurns200k: 1,
      totalTurns: 4,
      compactionCount: 1,
    },
    efficiency: {
      userPrompts: 2,
      turnsPerPrompt: 2.0,
      outputPerPrompt: 550,
      denialRetryTurns: 1,
      denialRetryRatePct: 25.0,
      frictionPenaltyTokens: 300,
      grossPositiveSavedTokens: 12000,
      frictionLossPct: 2.5,
      sequentialMultiSliceCount: 1,
      observationalByCohort: {
        governed: { treeCount: 1, turnsPerPrompt: 3.0, outputPerPrompt: 600, cacheHitRatePct: 95.0 },
        ungoverned: { treeCount: 1, turnsPerPrompt: 1.0, outputPerPrompt: 500, cacheHitRatePct: 75.0 },
      },
    },
    byModel: [
      { model: 'claude-sonnet-4', turns: 3, rawInputTokens: 7000, cacheCreateTokens: 12000, cacheReadTokens: 260000, outputTokens: 800, longContextTurns200k: 1, priced: pricingEnabled, estimatedUsd: pricingEnabled ? 0.276 : null },
      { model: 'unconfigured-model', turns: 1, rawInputTokens: 1000, cacheCreateTokens: 0, cacheReadTokens: 3000, outputTokens: 300, longContextTurns200k: 0, priced: false, estimatedUsd: null },
    ],
    abScorecard: {
      summaryCount: 1,
      rawSavingsRatePct: -5.2,
      cumCtx: { off: 100000, on: 105200, delta: 5200, deltaPct: 5.2 },
      cumUncachedIn: { off: 20000, on: 18000, delta: -2000, deltaPct: -10.0 },
      cumCacheCreate: { off: 5000, on: 4000, delta: -1000, deltaPct: -20.0 },
      cumCacheRead: { off: 75000, on: 83200, delta: 8200, deltaPct: 10.9 },
      cumOut: { off: 4000, on: 3500, delta: -500, deltaPct: -12.5 },
      turns: { off: 10, on: 9, delta: -1, deltaPct: -10.0 },
      wallSeconds: { off: 60, on: 48, delta: -12, deltaPct: -20.0 },
      totalReads: { off: 8, on: 6, delta: -2, deltaPct: -25.0 },
      blockedReads: { off: 0, on: 2, delta: 2, deltaPct: null },
    },
  });

  const vmH = createStage3FrontendHarness({
    getSnap: makeSnap,
    getTs: () => ({ startMs: TS0, endMs: TS0 + 180000, effectiveBucketMs: 60000, autoCoarsened: false, summary: { savedTokens: 0, negativeTokens: 0, netTokens: 0 }, projects: [], buckets: [] }),
    getSessions: () => ({ totalMatching: 0, limit: 100, event: '', sessions: [] }),
  });

  await vmH.flushVm();

  // 1. Usage mix bar + chips + efficiency grid + observational cohort disclaimer
  const mixSegs = vmH.queryInside(vmH.getEl('usage-mix-bar'), '.mix-seg');
  assert.equal(mixSegs.length, 4, 'usage-mix-bar renders all 4 segments > 0.2%');
  const mixChipText = vmH.textOf(vmH.getEl('usage-mix-chips'));
  for (const lbl of ['Raw Input', 'Cache Write', 'Cache Read', 'Output']) {
    assert.equal(mixChipText.includes(lbl), true, `usage-mix-chips contains ${lbl}`);
  }
  const effStats = vmH.queryInside(vmH.getEl('efficiency-grid'), '.eff-stat');
  assert.equal(effStats.length, 6, 'efficiency-grid renders 6 summary stats');
  const obsText = vmH.textOf(vmH.getEl('observational-cohort-box'));
  assert.equal(obsText.includes('Observational cohort split (not causal)'), true);
  assert.equal(obsText.includes('Governed (1 trees)'), true);
  assert.equal(obsText.includes('Ungoverned (1 trees)'), true);

  // 2. Unpriced -> Priced transition in #model-usage-table + #pricing-status-pill
  const pill = vmH.getEl('pricing-status-pill');
  assert.equal(pill.textContent, 'Unpriced');
  assert.equal(pill.classList.contains('is-priced'), false);
  const unpricedCells = vmH.queryInside(vmH.getEl('model-usage-table'), '.cost-unpriced');
  assert.equal(unpricedCells.length, 2, 'both models show Unpriced when pricingConfigured is false');
  assert.equal(vmH.queryInside(vmH.getEl('model-usage-table'), '.cost-priced').length, 0);

  pricingEnabled = true;
  vmH.getEl('tier-btn-all').trigger('click');
  await vmH.flushVm();

  assert.equal(pill.textContent, 'Local Rate Card (1 priced)');
  assert.equal(pill.classList.contains('is-priced'), true);
  const pricedCells = vmH.queryInside(vmH.getEl('model-usage-table'), '.cost-priced');
  assert.equal(pricedCells.length, 1);
  assert.equal(pricedCells[0].textContent, '$0.2760');
  assert.equal(vmH.queryInside(vmH.getEl('model-usage-table'), '.cost-unpriced').length, 1, 'unconfigured model stays Unpriced');

  // 3. Paired A/B scorecard: TG=OFF vs TG=ON, Cache Write, deltas, honest unclamped raw % + clamped status
  const abText = vmH.textOf(vmH.getEl('ab-scorecard'));
  assert.equal(abText.includes('Paired A/B Calibration Scorecard'), true);
  assert.equal(abText.includes('1 paired | Unclamped raw: -5.2% | Tier 2: 0.0% (clamped to 0%)'), true);
  assert.equal(abText.includes('Cache Write'), true, 'ab-scorecard includes cumCacheCreate row');
  assert.equal(abText.includes('Off 100K -> On 105K'), true);
  assert.equal(abText.includes('Delta +5.2K (+5.2%)'), true);
  assert.equal(abText.includes('Off 5.0K -> On 4.0K'), true);
  assert.equal(abText.includes('Delta -1.0K (-20.0%)'), true);
});

test('PR #19 Codex P2-1: bounded window scopes userPrompts and sequentialMultiSliceCount across snapshot and sessions', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-p2-win-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_W = '99999999-1111-4111-8111-111111111101';
  let idx = null;
  try {
    writeTranscript(brain, CONV_W, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(10), content: 'slice one' },
      planner(1, 12, { input: 1000, output: 100, calls: [readCall('/w/big.md', 1, 20)] }),
      generic(2, 13, listing(1, 20, 200, () => 'x'.repeat(30))),
      planner(3, 14, { input: 1200, output: 100, calls: [readCall('/w/big.md', 21, 40)] }),
      generic(4, 15, listing(21, 40, 200, () => 'y'.repeat(30))),
      { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(100), content: 'later prompt' },
      planner(6, 102, { input: 2000, output: 300, calls: [readCall('/w/other.md', 1, 10)] }),
      generic(7, 103, listing(1, 10, 50, () => 'z'.repeat(30))),
    ]);
    fs.writeFileSync(
      path.join(tel, 'events-2026-12.jsonl'),
      JSON.stringify({ v: 1, ts: TS0 + 16000, ev: 'confirm_read', convId: CONV_W, projId: 'winproj', projName: 'WinProj' }) + '\n',
    );

    idx = createIndexer({
      brainRoots: [{ path: brain, env: 'ide' }],
      telemetryDir: tel,
      watchTelemetry: false,
      now: () => TS0 + 150000,
    });
    await idx.start();

    const fullSnap = S.buildSnapshotPayload(
      idx,
      S.parseQueryParams(new URLSearchParams('mode=1&tier=verified&cohort=all&window=all')),
      TS0 + 150000,
    );
    assert.equal(fullSnap.efficiency.userPrompts, 2);
    assert.equal(fullSnap.efficiency.turnsPerPrompt, 1.5);
    assert.equal(fullSnap.efficiency.sequentialMultiSliceCount, 1);

    const boundedParams = S.parseQueryParams(
      new URLSearchParams(`mode=1&tier=verified&cohort=all&startMs=${TS0 + 90000}&endMs=${TS0 + 120000}`),
    );
    const winSnap = S.buildSnapshotPayload(idx, boundedParams, TS0 + 150000);
    assert.equal(winSnap.efficiency.userPrompts, 1, 'only the in-window prompt is counted');
    assert.equal(winSnap.efficiency.turnsPerPrompt, 1, 'in-window turn / in-window prompt');
    assert.equal(winSnap.efficiency.outputPerPrompt, 300, 'in-window output / in-window prompt');
    assert.equal(winSnap.efficiency.sequentialMultiSliceCount, 0, 'earlier sequential slice outside window excluded');
    assert.equal(winSnap.efficiency.observationalByCohort.governed.turnsPerPrompt, 1);

    const winSessions = S.buildSessionsPayload(idx, boundedParams, TS0 + 150000);
    assert.equal(winSessions.sessions.length, 1);
    assert.equal(winSessions.sessions[0].userPrompts, 1);
  } finally {
    if (idx) idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR #19 Codex P2-2: pollOnce and sweepOnce bump version and notify onChange when pricing.local.json changes', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-p2-price-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const pricingFile = path.join(tmp, 'pricing.local.json');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });

  const CONV_P = '99999999-1111-4111-8111-111111111102';
  writeTranscript(brain, CONV_P, [planner(1, 10, { input: 500, output: 50 })]);

  const changes = [];
  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    pricingPath: pricingFile,
    watchTelemetry: false,
    pollMs: 600000,
    sweepMs: 600000,
    now: () => TS0 + 20000,
    onChange: (ids) => changes.push(ids),
  });
  try {
    await idx.start();
    changes.length = 0;
    const v0 = idx.getVersion();

    // Unchanged absent pricing file: idle polls must NOT increment version or notify.
    idx.pollOnce();
    idx.sweepOnce();
    assert.equal(idx.getVersion(), v0);
    assert.equal(changes.length, 0);
    assert.equal(idx.getPricingConfig().loaded, false);

    // Adding pricing.local.json while transcripts are idle notifies via pollOnce.
    fs.writeFileSync(pricingFile, JSON.stringify({
      models: { 'm-test': { inputPer1M: 2.0, cacheWritePer1M: 2.5, cacheReadPer1M: 0.2, outputPer1M: 10.0 } },
    }));
    idx.pollOnce();
    const v1 = idx.getVersion();
    assert.ok(v1 > v0, 'pollOnce bumps version on pricing creation');
    assert.equal(changes.length, 1, 'pollOnce calls onChange on pricing creation');
    assert.equal(idx.getPricingConfig().loaded, true);

    // Repeating idle polls with unchanged pricing file stays silent.
    idx.pollOnce();
    idx.sweepOnce();
    assert.equal(idx.getVersion(), v1);
    assert.equal(changes.length, 1);

    // Editing rate card notifies via sweepOnce.
    fs.writeFileSync(pricingFile, JSON.stringify({
      models: { 'm-test': { inputPer1M: 3.0, cacheWritePer1M: 3.75, cacheReadPer1M: 0.3, outputPer1M: 15.0 } },
    }));
    idx.sweepOnce();
    const v2 = idx.getVersion();
    assert.ok(v2 > v1, 'sweepOnce bumps version on pricing update');
    assert.equal(changes.length, 2, 'sweepOnce calls onChange on pricing update');
    assert.equal(idx.getPricingConfig().models['m-test'].outputPer1M, 15.0);

    // Deleting pricing.local.json notifies via pollOnce.
    fs.unlinkSync(pricingFile);
    idx.pollOnce();
    assert.ok(idx.getVersion() > v2, 'pollOnce bumps version on pricing deletion');
    assert.equal(changes.length, 3, 'pollOnce calls onChange on pricing deletion');
    assert.equal(idx.getPricingConfig().loaded, false);
  } finally {
    idx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('savings-engine: event model/ctx attribution on 1a/1b/1c/1d/1e and buildAbScorecard quotaBuckets pooling', () => {
  const CONV_R = '99999999-2222-4222-8222-111111111101';
  const CONV_S = '99999999-2222-4222-8222-111111111102';
  const CONV_OR = '99999999-2222-4222-8222-111111111103';
  const CONV_OS = '99999999-2222-4222-8222-111111111104';

  const bigBody = listing(1, 50, 50, () => 'y'.repeat(40));
  const dup = dupMsg('a.md', '0123abcd', 2);
  const slice1 = listing(1, 300, 1000, () => 'x'.repeat(55));
  const rng = rangeMsg('big.md', 58000, 1000, 600);

  const rootConv = E.analyzeConversation([
    { ...planner(1, 10, { input: 50000, cacheRead: 0, output: 100, calls: [readCall('/w/a.md', 1, 50)] }), model: 'm-root-0' },
    generic(2, 12, bigBody),
    { ...planner(3, 20, { input: 1000, cacheRead: 51000, output: 100, calls: [readCall('/w/a.md', 1, 50)] }), model: 'm-root-1' },
    denied(4, 22, dup),
    { ...planner(5, 30, { input: 1000, cacheRead: 53000, output: 100, calls: [readCall('/w/big.md')] }), model: 'm-root-2' },
    denied(6, 32, rng),
    { ...planner(7, 40, { input: 400, cacheRead: 55000, output: 50, calls: [readCall('/w/big.md', 1, 300)] }), model: 'm-root-3' },
    generic(8, 42, slice1),
    {
      ...planner(9, 50, {
        input: 2000,
        cacheRead: 68000,
        output: 100,
        calls: [{ name: 'invoke_subagent', args: { Model: 'm-sub', Prompt: 'work', Role: 'worker', TypeName: 'lean-worker' } }],
      }),
      model: 'm-root-4',
    },
    generic(10, 52, `Created the following subagent:\n{"conversationId": "${CONV_S}"}`),
    { ...planner(11, 60, { input: 3000, cacheRead: 72000, output: 80 }), model: 'm-root-5' },
  ], { convId: CONV_R });

  const subConv = E.analyzeConversation([
    { ...planner(1, 55, { input: 8000, cacheRead: 0, output: 50 }), model: 'm-sub-0' },
    { ...planner(2, 58, { input: 1000, cacheRead: 8500, output: 40 }), model: 'm-sub-1' },
  ], { convId: CONV_S, role: 'sub' });

  const treeMain = E.analyzeTree(
    { rootId: CONV_R, members: [CONV_R, CONV_S], parentOf: { [CONV_S]: CONV_R } },
    new Map([[CONV_R, rootConv], [CONV_S, subConv]]),
    { baselines: { ide: { research: 40000, self: 40000 } }, envOf: () => 'ide' },
  );

  for (const tier of ['1a', '1b', '1c', '1d']) {
    assert.equal(treeMain.events.some((e) => e.tier === tier), true, `expected ${tier} event in main tree`);
  }
  const ev1c = treeMain.events.find((e) => e.tier === '1c');
  assert.equal(ev1c.model, 'm-root-3');
  assert.equal(ev1c.ctx, 55400);
  assert.deepEqual([ev1c.uncached, ev1c.cached, ev1c.retryOutput], [-400, -55000, -50]);

  const overRoot = E.analyzeConversation([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(100), content: 'quick' },
    {
      ...planner(1, 105, {
        input: 20000,
        cacheRead: 0,
        output: 50,
        calls: [{ name: 'invoke_subagent', args: { Model: 'm-over', Prompt: 'tiny', Role: 'worker', TypeName: 'lean-worker' } }],
      }),
      model: 'm-over-root-0',
    },
    generic(2, 106, `Created the following subagent:\n{"conversationId": "${CONV_OS}"}`),
    { ...planner(3, 120, { input: 1000, cacheRead: 20000, output: 50 }), model: 'm-over-root-1' },
  ], { convId: CONV_OR });

  const overSub = E.analyzeConversation([
    { ...planner(1, 110, { input: 30000, cacheRead: 0, output: 40 }), model: 'm-over-sub-0' },
    { ...planner(2, 112, { input: 1000, cacheRead: 30000, output: 40 }), model: 'm-over-sub-1' },
    { ...planner(3, 114, { input: 1000, cacheRead: 31000, output: 40 }), model: 'm-over-sub-2' },
  ], { convId: CONV_OS, role: 'sub' });

  const treeOver = E.analyzeTree(
    { rootId: CONV_OR, members: [CONV_OR, CONV_OS], parentOf: { [CONV_OS]: CONV_OR } },
    new Map([[CONV_OR, overRoot], [CONV_OS, overSub]]),
    { baselines: { ide: { research: 40000, self: 40000 } }, envOf: () => 'ide' },
  );
  assert.equal(treeOver.events.some((e) => e.tier === '1e'), true, 'expected 1e over-delegation event');

  for (const analyzed of [treeMain, treeOver]) {
    const turnByKey = new Map(analyzed.turns.map((u) => [`${u.convId}#${u.turnIdx}`, u]));
    for (const ev of analyzed.events) {
      const turn = turnByKey.get(`${ev.convId}#${ev.turnIdx}`);
      assert.ok(turn, `event ${ev.tier} must resolve to a turn`);
      assert.equal(typeof ev.ctx, 'number');
      assert.equal(Number.isFinite(ev.ctx), true);
      assert.equal(ev.ctx, turn.ctx, `${ev.tier} ctx matches turn.ctx`);
      assert.equal(typeof ev.model, 'string');
      assert.equal(ev.model, turn.model, `${ev.tier} model matches turn.model`);
    }
  }

  // buildAbScorecard quotaBuckets pooling (exposed via tier2CalibrationStatus().scorecard).
  const scEmpty = E.tier2CalibrationStatus([
    { tgOff: { combinedTotal: { cumCtx: 1000 } }, tgOn: { combinedTotal: { cumCtx: 800 } } },
  ]).scorecard;
  assert.deepEqual(scEmpty.quotaBuckets, []);

  const sc = E.tier2CalibrationStatus([
    {
      tgOff: {
        combinedTotal: { cumCtx: 1000 },
        quota: { deltaUsedPctByBucket: { 'gemini-5h': 10, '3p-weekly': 4, 'only-off': 2, 'reset-hit': null } },
      },
      tgOn: {
        combinedTotal: { cumCtx: 800 },
        quota: { deltaUsedPctByBucket: { 'gemini-5h': 6, '3p-weekly': 4, 'only-on': 3, 'reset-hit': 1 } },
      },
    },
    {
      tgOff: {
        combinedTotal: { cumCtx: 1000 },
        quota: { deltaUsedPctByBucket: { 'gemini-5h': 5, '3p-weekly': Number.NaN, 'zero-off': 0 } },
      },
      tgOn: {
        combinedTotal: { cumCtx: 800 },
        quota: { deltaUsedPctByBucket: { 'gemini-5h': 4, '3p-weekly': 2, 'zero-off': 2 } },
      },
    },
  ]).scorecard;

  assert.deepEqual(sc.quotaBuckets.map((b) => b.bucketId), ['3p-weekly', 'gemini-5h', 'zero-off']);
  assert.deepEqual(sc.quotaBuckets[0], {
    bucketId: '3p-weekly',
    offPct: 4,
    onPct: 4,
    deltaPct: 0,
    relativeDeltaPct: 0,
    pairCount: 1,
  });
  assert.equal(sc.quotaBuckets[1].bucketId, 'gemini-5h');
  assert.equal(sc.quotaBuckets[1].pairCount, 2);
  assert.equal(sc.quotaBuckets[1].offPct, 15);
  assert.equal(sc.quotaBuckets[1].onPct, 10);
  assert.equal(sc.quotaBuckets[1].deltaPct, -5);
  assert.ok(Math.abs(sc.quotaBuckets[1].relativeDeltaPct - (-100 / 3)) < 1e-9);
  assert.deepEqual(sc.quotaBuckets[2], {
    bucketId: 'zero-off',
    offPct: 0,
    onPct: 2,
    deltaPct: 2,
    relativeDeltaPct: null,
    pairCount: 1,
  });
});

test('quota-snapshot.js: Agy/Claude parsing, statusline formatting, debounce, TOCTOU guards, and CLI stdin modes', async (t) => {
  const { spawnSync } = require('child_process');
  const Q = require('../dashboard/quota-snapshot');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-qs-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. parseAgyUsageJson
  assert.equal(Q.parseAgyUsageJson({ status: 'ERROR', command: { data: { groups: [] } } }, TS0), null);
  const agy = Q.parseAgyUsageJson({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            buckets: [
              { id: 'gemini-5h', remaining_fraction: 0.75, reset_time: '2026-12-21T12:00:00Z', disabled: false },
              { id: 'gemini-weekly', remaining_fraction: 1.5, reset_time: '2026-12-28T00:00:00Z', disabled: false },
              { id: '3p-weekly', remaining_fraction: -0.2, reset_time: 'not-a-timestamp', disabled: false },
              { id: '3p-5h', remaining_fraction: 0.5, reset_time: null, disabled: true },
              { id: 'nan-bucket', remaining_fraction: Number.NaN, disabled: false },
              { id: 'bad id!', remaining_fraction: 0.5, disabled: false },
            ],
          },
        ],
      },
    },
  }, TS0);
  assert.equal(agy.source, 'antigravity');
  assert.equal(agy.ts, TS0);
  assert.deepEqual(agy.buckets['gemini-5h'], {
    usedPct: 25,
    remainingPct: 75,
    resetAt: '2026-12-21T12:00:00Z',
    disabled: false,
  });
  assert.deepEqual(agy.buckets['gemini-weekly'], {
    usedPct: 0,
    remainingPct: 100,
    resetAt: '2026-12-28T00:00:00Z',
    disabled: false,
  });
  assert.deepEqual(agy.buckets['3p-weekly'], {
    usedPct: 100,
    remainingPct: 0,
    resetAt: null,
    disabled: false,
  });
  assert.equal(agy.buckets['3p-5h'].disabled, true);
  assert.equal(agy.buckets['nan-bucket'], undefined);
  assert.equal(agy.buckets['bad id!'], undefined);

  // 2. parseClaudeStatusLineJson & formatClaudeStatusLine
  const cl = Q.parseClaudeStatusLineJson({
    rate_limits: {
      five_hour: { used_percentage: 42.4, resets_at: 1797854400 },
      seven_day: { used_percentage: 120, resets_at: 1798372800000 },
    },
  }, TS0);
  assert.equal(cl.source, 'claude');
  assert.deepEqual(cl.buckets['claude-5h'], {
    usedPct: 42.4,
    remainingPct: 57.6,
    resetAt: new Date(1797854400 * 1000).toISOString(),
    disabled: false,
  });
  assert.deepEqual(cl.buckets['claude-7d'], {
    usedPct: 100,
    remainingPct: 0,
    resetAt: new Date(1798372800000).toISOString(),
    disabled: false,
  });
  assert.equal(Q.formatClaudeStatusLine(cl), '5h: 42% | 7d: 100%');
  assert.equal(Q.formatClaudeStatusLine(null), '');
  assert.equal(Q.formatClaudeStatusLine({ buckets: {} }), '');

  // 3. appendQuotaSnapshot guards (path, record, ASCII, MAX_LINE_BYTES, symlink, dedupeMs)
  const snapFile = path.join(tmp, 'quota-snapshots.jsonl');
  assert.deepEqual(Q.appendQuotaSnapshot('relative/quota.jsonl', cl), { ok: false, written: false, reason: 'unsafe_path' });
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, { v: 2, ts: TS0, source: 'claude', buckets: cl.buckets }), { ok: false, written: false, reason: 'invalid_record' });

  const nonAsciiRec = {
    v: 1,
    ts: TS0,
    source: 'claude',
    buckets: { 'claude-5h': { usedPct: 10, remainingPct: 90, resetAt: '2026-12-21T00:00:00Z\u00e9', disabled: false } },
  };
  assert.equal(Q.appendQuotaSnapshot(snapFile, nonAsciiRec).ok, false);

  const hugeBuckets = {};
  for (let i = 0; i < 25; i++) {
    hugeBuckets[`bucket_${String(i).padStart(2, '0')}_${'x'.repeat(30)}`] = {
      usedPct: 10,
      remainingPct: 90,
      resetAt: '2026-12-21T00:00:00Z',
      disabled: false,
    };
  }
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, { v: 1, ts: TS0, source: 'antigravity', buckets: hugeBuckets }), {
    ok: false,
    written: false,
    reason: 'line_too_large',
  });

  // Mock-fs symlink guard (always runs regardless of OS symlink permissions)
  const fakeSymlinkFs = {
    ...fs,
    lstatSync(p, opts) {
      if (path.resolve(p) === path.resolve(snapFile)) {
        return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
      }
      return fs.lstatSync(p, opts);
    },
  };
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, cl, { fs: fakeSymlinkFs }), {
    ok: false,
    written: false,
    reason: 'not_regular_file',
  });

  // Real symlink target check when OS permits symlink creation
  const realTarget = path.join(tmp, 'real-target.jsonl');
  const linkPath = path.join(tmp, 'sym-quota.jsonl');
  fs.writeFileSync(realTarget, '');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(realTarget, linkPath, 'file');
    symlinkCreated = true;
  } catch (err) {
    if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) throw err;
  }
  if (symlinkCreated) {
    assert.deepEqual(Q.appendQuotaSnapshot(linkPath, cl), { ok: false, written: false, reason: 'not_regular_file' });
    assert.equal(fs.readFileSync(realTarget, 'utf8'), '');
  }

  // dedupeMs behavior + mixed source isolation
  const clSnap = (ts, pct) => ({
    v: 1,
    ts,
    source: 'claude',
    buckets: { 'claude-5h': { usedPct: pct, remainingPct: 100 - pct, resetAt: '2026-12-21T12:00:00Z', disabled: false } },
  });
  const agySnap = (ts, pct) => ({
    v: 1,
    ts,
    source: 'antigravity',
    buckets: { 'gemini-5h': { usedPct: pct, remainingPct: 100 - pct, resetAt: '2026-12-21T12:00:00Z', disabled: false } },
  });

  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, clSnap(TS0, 12), { dedupeMs: 300000 }), { ok: true, written: true });
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, clSnap(TS0 + 1000, 12), { dedupeMs: 300000 }), {
    ok: true,
    written: false,
    skipped: 'debounced',
  });
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, agySnap(TS0 + 2000, 12), { dedupeMs: 300000 }), { ok: true, written: true });
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, clSnap(TS0 + 3000, 12), { dedupeMs: 300000 }), {
    ok: true,
    written: false,
    skipped: 'debounced',
  });
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, clSnap(TS0 + 4000, 13), { dedupeMs: 300000 }), { ok: true, written: true });
  assert.deepEqual(Q.appendQuotaSnapshot(snapFile, clSnap(TS0 + 4000 + 300000, 13), { dedupeMs: 300000 }), { ok: true, written: true });

  const writtenText = fs.readFileSync(snapFile, 'utf8');
  assert.equal(/[^\x01-\x7F]/.test(writtenText), false, 'written snapshots must be pure ASCII');
  assert.equal(writtenText.trim().split(/\r?\n/).length, 4);

  // 4. Subprocess CLI tests (--stdin-json & --claude-statusline)
  const quotaScript = path.join(__dirname, '..', 'dashboard', 'quota-snapshot.js');
  const cliSnapPath = path.join(tmp, 'cli-stdin.jsonl');
  const cliTelDir = path.join(tmp, 'cli-tel');
  fs.mkdirSync(cliTelDir, { recursive: true });
  const subEnv = { ...process.env, TOKEN_GOVERNOR_TELEMETRY_DIR: cliTelDir };

  const resAgy = spawnSync(process.execPath, [quotaScript, '--stdin-json', '--snapshots-path', cliSnapPath], {
    input: JSON.stringify({
      status: 'SUCCESS',
      command: { data: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 0.8, reset_time: '2026-12-21T12:00:00Z', disabled: false }] }] } },
    }),
    encoding: 'utf8',
    env: subEnv,
    timeout: 15000,
  });
  assert.equal(resAgy.status, 0, resAgy.stderr);
  assert.equal(resAgy.stdout.includes('[OK] antigravity quota snapshot:'), true);
  assert.equal(fs.readFileSync(cliSnapPath, 'utf8').trim().split(/\r?\n/).length, 1);

  const resClaude = spawnSync(process.execPath, [quotaScript, '--claude-statusline', '--telemetry-dir', cliTelDir], {
    input: JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 25, resets_at: 1797854400 },
        seven_day: { used_percentage: 10, resets_at: 1798372800 },
      },
    }),
    encoding: 'utf8',
    env: subEnv,
    timeout: 15000,
  });
  assert.equal(resClaude.status, 0, resClaude.stderr);
  assert.equal(resClaude.stdout.trim(), '5h: 25% | 7d: 10%');
  const claudeOutLines = fs.readFileSync(path.join(cliTelDir, Q.QUOTA_SNAPSHOTS_FILE), 'utf8').trim().split(/\r?\n/);
  assert.equal(claudeOutLines.length, 1);
  assert.equal(JSON.parse(claudeOutLines[0]).source, 'claude');
});

test('indexer: loadQuotaSnapshots guards and live pollOnce/sweepOnce reload on idle transcripts', async (t) => {
  const { loadQuotaSnapshots } = require('../dashboard/indexer');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-idxq-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.deepEqual(loadQuotaSnapshots(path.join(tmp, 'missing.jsonl')), []);

  const badFile = path.join(tmp, 'mixed.jsonl');
  fs.writeFileSync(badFile, '');
  assert.deepEqual(loadQuotaSnapshots(badFile), []);

  fs.writeFileSync(badFile, [
    'not json',
    JSON.stringify({ v: 2, ts: TS0, source: 'claude', buckets: { 'claude-5h': { usedPct: 10, remainingPct: 90, resetAt: null, disabled: false } } }),
    JSON.stringify({ v: 1, ts: TS0, source: 'other', buckets: { 'claude-5h': { usedPct: 10, remainingPct: 90, resetAt: null, disabled: false } } }),
    JSON.stringify({ v: 1, ts: TS0, source: 'claude', buckets: { 'claude-5h': { usedPct: 105, remainingPct: 0, resetAt: null, disabled: false } } }),
    JSON.stringify({ v: 1, ts: TS0, source: 'claude', buckets: { 'claude-5h': { usedPct: 10, remainingPct: 90, resetAt: 'bad-ts', disabled: false } } }),
    JSON.stringify({ v: 1, ts: TS0, source: 'claude', buckets: {} }),
    JSON.stringify({ v: 1, ts: TS0 + 2000, source: 'antigravity', buckets: { 'gemini-5h': { usedPct: 20, remainingPct: 80, resetAt: null, disabled: false } } }),
    JSON.stringify({ v: 1, ts: TS0 + 1000, source: 'claude', buckets: { 'claude-5h': { usedPct: 10, remainingPct: 90, resetAt: null, disabled: false } } }),
  ].join('\n') + '\n');
  const loaded = loadQuotaSnapshots(badFile);
  assert.equal(loaded.length, 2);
  assert.deepEqual(loaded.map((s) => s.ts), [TS0 + 1000, TS0 + 2000]);

  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const quotaFile = path.join(tmp, 'quota-snapshots.jsonl');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  writeTranscript(brain, '99999999-3333-4333-8333-111111111101', [planner(1, 10, { input: 500, output: 50 })]);

  const changes = [];
  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    quotaSnapshotsPath: quotaFile,
    watchTelemetry: false,
    pollMs: 600000,
    sweepMs: 600000,
    now: () => TS0 + 50000,
    onChange: (ids) => changes.push(ids),
  });
  t.after(() => idx.stop());

  await idx.start();
  changes.length = 0;
  const v0 = idx.getVersion();

  idx.pollOnce();
  idx.sweepOnce();
  assert.equal(idx.getVersion(), v0);
  assert.equal(changes.length, 0);
  assert.deepEqual(idx.getQuotaSnapshots(), []);

  const rec1 = { v: 1, ts: TS0 + 1000, source: 'antigravity', buckets: { 'gemini-5h': { usedPct: 12, remainingPct: 88, resetAt: null, disabled: false } } };
  fs.writeFileSync(quotaFile, JSON.stringify(rec1) + '\n');
  idx.pollOnce();
  const v1 = idx.getVersion();
  assert.ok(v1 > v0, 'pollOnce bumps version when quota snapshots appear');
  assert.equal(changes.length, 1, 'pollOnce triggers onChange for new quota snapshot');
  assert.equal(idx.getQuotaSnapshots().length, 1);

  idx.pollOnce();
  idx.sweepOnce();
  assert.equal(idx.getVersion(), v1, 'identical quota snapshots must not bump version');
  assert.equal(changes.length, 1, 'identical quota snapshots must not trigger onChange');

  const rec2 = { v: 1, ts: TS0 + 2000, source: 'antigravity', buckets: { 'gemini-5h': { usedPct: 18, remainingPct: 82, resetAt: null, disabled: false } } };
  fs.appendFileSync(quotaFile, JSON.stringify(rec2) + '\n');
  idx.sweepOnce();
  assert.ok(idx.getVersion() > v1, 'sweepOnce bumps version when quota snapshots update');
  assert.equal(changes.length, 2, 'sweepOnce triggers onChange on quota snapshot append');
  assert.equal(idx.getQuotaSnapshots().length, 2);
});

test('server: subscriptionSavings costWeighted, per-model savedUsd/costSavingsPct, and quotaCalibration intervals', async (t) => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-sub-'));
  const brain = path.join(tmp, 'brain');
  const tel = path.join(tmp, 'tel');
  const pricingFile = path.join(tmp, 'pricing.local.json');
  const quotaFile = path.join(tmp, 'quota-snapshots.jsonl');
  fs.mkdirSync(brain, { recursive: true });
  fs.mkdirSync(tel, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const CONV_PA = '99999999-4444-4444-8444-111111111101';
  const CONV_PA_SUB = '99999999-4444-4444-8444-111111111102';
  const CONV_PB = '99999999-4444-4444-8444-111111111103';

  const bigBody = listing(1, 50, 50, () => 'y'.repeat(40));
  const dup = dupMsg('a.md', '0123abcd', 2);
  const slice1 = listing(1, 300, 1000, () => 'x'.repeat(55));
  const rng = rangeMsg('big.md', 58000, 1000, 600);

  writeTranscript(brain, CONV_PA, [
    { ...planner(1, 10, { input: 50000, cacheRead: 0, output: 100, calls: [readCall('/w/a.md', 1, 50)] }), model: 'gemini-2.5-pro' },
    generic(2, 11, bigBody),
    { ...planner(3, 12, { input: 1000, cacheRead: 51000, output: 100, calls: [readCall('/w/a.md', 1, 50)] }), model: 'gemini-2.5-pro' },
    denied(4, 13, dup),
    { ...planner(5, 15, { input: 1000, cacheRead: 53000, output: 100, calls: [readCall('/w/big.md')] }), model: 'gemini-2.5-pro' },
    denied(6, 16, rng),
    { ...planner(7, 18, { input: 400, cacheRead: 199600, output: 50, calls: [readCall('/w/big.md', 1, 300)] }), model: 'gemini-2.5-pro' },
    generic(8, 19, slice1),
    {
      ...planner(9, 25, {
        input: 2000,
        cacheRead: 208000,
        output: 100,
        calls: [{ name: 'invoke_subagent', args: { Model: 'gemini-2.5-pro', Prompt: 'work', Role: 'worker', TypeName: 'lean-worker' } }],
      }),
      model: 'gemini-2.5-pro',
    },
    generic(10, 26, `Created the following subagent:\n{"conversationId": "${CONV_PA_SUB}"}`),
    { ...planner(11, 30, { input: 10000, cacheRead: 0, output: 500 }), model: 'unconfigured-model' },
  ]);
  writeTranscript(brain, CONV_PA_SUB, [
    { ...planner(1, 27, { input: 8000, cacheRead: 0, output: 50 }), model: 'gemini-2.5-pro' },
  ]);
  writeTranscript(brain, CONV_PB, [
    { ...planner(1, 50, { input: 100000, cacheRead: 100000, output: 1000 }), model: 'gemini-2.5-pro' },
  ]);

  fs.writeFileSync(path.join(tel, 'events-2026-12.jsonl'), [
    JSON.stringify({ v: 1, ts: TS0 + 14000, ev: 'confirm_read', convId: CONV_PA, projId: 'projA', projName: 'Project A' }),
    JSON.stringify({ v: 1, ts: TS0 + 51000, ev: 'confirm_read', convId: CONV_PB, projId: 'projB', projName: 'Project B' }),
  ].join('\n') + '\n');

  const rateGem = { inputPer1M: 1, cacheWritePer1M: 0, cacheReadPer1M: 0.1, outputPer1M: 10, longCtxThreshold: 200000, longCtxMultiplier: 2 };
  fs.writeFileSync(pricingFile, JSON.stringify({ models: { 'gemini-2.5-pro': rateGem } }));

  const resetC1 = '2026-12-16T07:00:00Z';
  const resetC2 = '2026-12-16T12:00:00Z';
  const mkSnap = (ts, gemUsed, tpUsed, resetAt) => ({
    v: 1,
    ts,
    source: 'antigravity',
    buckets: {
      'gemini-5h': { usedPct: gemUsed, remainingPct: 100 - gemUsed, resetAt, disabled: false },
      '3p-5h': { usedPct: tpUsed, remainingPct: 100 - tpUsed, resetAt, disabled: false },
    },
  });
  fs.writeFileSync(quotaFile, [
    mkSnap(TS0 + 5000, 10, 20, resetC1),
    mkSnap(TS0 + 35000, 14, 25, resetC1),
    mkSnap(TS0 + 65000, 20, 30, resetC1),
    mkSnap(TS0 + 75000, 100, 40, resetC1),
    mkSnap(TS0 + 85000, 5, 10, resetC2),
    mkSnap(TS0 + 95000, 5, 10, resetC2),
  ].map((s) => JSON.stringify(s)).join('\n') + '\n');

  const idx = createIndexer({
    brainRoots: [{ path: brain, env: 'ide' }],
    telemetryDir: tel,
    pricingPath: pricingFile,
    quotaSnapshotsPath: quotaFile,
    baselines: { ide: { research: 40000, self: 40000 } },
    watchTelemetry: false,
    now: () => TS0 + 120000,
  });
  t.after(() => idx.stop());
  await idx.start();

  // Filter strictly to projA within [TS0, TS0 + 40000]: projB stays outside the window & project filter,
  // yet still pools into account-wide quota calibration interval [35s, 65s].
  const params = S.parseQueryParams(
    new URLSearchParams(`mode=1&tier=verified&cohort=all&projects=projA&startMs=${TS0}&endMs=${TS0 + 40000}`),
  );
  const snap = S.buildSnapshotPayload(idx, params, TS0 + 120000);
  assert.equal(snap.meta.pricingConfigured, true);
  assert.equal(snap.meta.quotaSnapshotsLoaded, true);

  const gem = snap.byModel.find((m) => m.model === 'gemini-2.5-pro');
  const unconf = snap.byModel.find((m) => m.model === 'unconfigured-model');
  assert.ok(gem && unconf);
  assert.equal(gem.priced, true);
  assert.equal(gem.longContextTurns200k, 2);
  assert.equal(unconf.priced, false);
  assert.equal(unconf.estimatedUsd, null);
  assert.equal(unconf.savedUsd, null);
  assert.equal(unconf.costSavingsPct, null);

  // Verify exact longCtxMultiplier-matched turn USD & event saved USD on projA tree.
  const treeA = idx.getTrees().find((tr) => tr.rootId === CONV_PA);
  let expGemTurnUsd = 0;
  let expGrossSavedUsd = 0;
  let expFrictionUsd = 0;
  for (const u of treeA.turns) {
    if (u.model !== 'gemini-2.5-pro') continue;
    expGemTurnUsd += S.computeTurnUsd(u.rawInput, u.cacheCreate, u.cacheRead, u.output, u.ctx, rateGem);
  }
  for (const ev of treeA.events) {
    if (ev.model !== 'gemini-2.5-pro') continue;
    const evUsd = S.computeEventSavedUsd(ev, ev.ctx, rateGem);
    if (evUsd >= 0) expGrossSavedUsd += evUsd;
    else expFrictionUsd += Math.abs(evUsd);
  }
  assert.equal(treeA.events.some((ev) => ev.model === 'unconfigured-model'), true, 'unconfigured-model turn events are excluded from priced USD');
  const expNetSavedUsd = expGrossSavedUsd - expFrictionUsd;
  assert.ok(expGrossSavedUsd > 0 && expFrictionUsd > 0, 'both positive savings and negative 1c friction contribute');
  const ev200k = treeA.events.find((ev) => ev.ctx >= 200000 && ev.model === 'gemini-2.5-pro');
  assert.ok(ev200k);
  assert.ok(Math.abs(S.computeEventSavedUsd(ev200k, 200000, rateGem) - 2 * S.computeEventSavedUsd(ev200k, 199999, rateGem)) < 1e-12, 'longCtxMultiplier applies identically to saved USD');
  assert.ok(Math.abs(gem.estimatedUsd - expGemTurnUsd) < 1e-12);
  assert.ok(Math.abs(gem.savedUsd - expNetSavedUsd) < 1e-12);
  const expCostSavingsPct = (expNetSavedUsd / (expGemTurnUsd + expNetSavedUsd)) * 100;
  assert.ok(Math.abs(gem.costSavingsPct - expCostSavingsPct) < 1e-9);

  const cw = snap.subscriptionSavings.costWeighted;
  assert.equal(cw.pricedModelCount, 1);
  assert.equal(cw.unpricedModelCount, 1);
  assert.ok(Math.abs(cw.pricedActualUsd - expGemTurnUsd) < 1e-12);
  assert.ok(Math.abs(cw.grossSavedUsd - expGrossSavedUsd) < 1e-12);
  assert.ok(Math.abs(cw.frictionUsd - expFrictionUsd) < 1e-12);
  assert.ok(Math.abs(cw.pricedSavedUsd - expNetSavedUsd) < 1e-12);
  assert.ok(Math.abs(cw.costWeightedSavingsPct - expCostSavingsPct) < 1e-9);

  const gemTokens = gem.rawInputTokens + gem.cacheCreateTokens + gem.cacheReadTokens + gem.outputTokens;
  const unconfTokens = unconf.rawInputTokens + unconf.cacheCreateTokens + unconf.cacheReadTokens + unconf.outputTokens;
  assert.ok(cw.pricedCoveragePct > 0 && cw.pricedCoveragePct < 100);
  assert.ok(Math.abs(cw.pricedCoveragePct - (gemTokens / (gemTokens + unconfTokens)) * 100) < 1e-9);

  // Quota calibration: projB turn at 50s (2x ctx=200k => $0.24) + projA intervals
  const projBUsd = 0.24;
  const expPctPerUsd = (4 + 6) / (expGemTurnUsd + projBUsd);
  const qc = snap.subscriptionSavings.quotaCalibration;
  assert.equal(qc.snapshotCount, 6);
  assert.equal(qc.calibratedBucketCount, 1);

  const gemBucket = qc.buckets.find((b) => b.bucketId === 'gemini-5h');
  const tpBucket = qc.buckets.find((b) => b.bucketId === '3p-5h');
  assert.equal(gemBucket.calibrated, true);
  assert.equal(gemBucket.validIntervals, 2, 'saturated (>=99.999), reset-crossing, and 0-spend intervals must be skipped');
  assert.ok(Math.abs(gemBucket.windowActualUsd - expGemTurnUsd) < 1e-12, 'window spend stays scoped to projA + bounded window');
  assert.ok(Math.abs(gemBucket.pctPerUsd - expPctPerUsd) < 1e-9);
  assert.ok(Math.abs(gemBucket.impliedBudgetUsd - (100 / expPctPerUsd)) < 1e-9);
  assert.ok(Math.abs(gemBucket.estimatedActualQuotaPts - (expGemTurnUsd * expPctPerUsd)) < 1e-9);
  assert.ok(Math.abs(gemBucket.estimatedSavedQuotaPts - (expNetSavedUsd * expPctPerUsd)) < 1e-9);

  assert.equal(tpBucket.calibrated, false);
  assert.equal(tpBucket.validIntervals, 0);
  assert.equal(tpBucket.estimatedSavedQuotaPts, null);
});

test('Stage 3: subscription savings UI (#model-usage-table Saved USD/%, #subscription-quota-box, and #ab-scorecard quotaBuckets) VM checks', async () => {
  let populated = false;
  const makeSnap = () => ({
    generatedAtMs: TS0 + 180000,
    meta: {
      mode: 1, tier: 'all', cachedWeight: 0.1, outputWeight: 1, cacheWriteWeight: 1,
      firewallZone: 'COLD', liveContextTokens: 25000, mostRecentContextTokens: 25000, mostRecentFirewallZone: 'COLD', maxActiveContextTokens: 25000,
      totalTrees: 2, governedTrees: 1, filteredGovernedTrees: 1, activeConversations: 1, filteredActiveConversations: 1,
      pricingConfigured: populated,
      quotaSnapshotsLoaded: populated,
      tier2Calibration: populated
        ? { source: 'scratch/ab-results/run1/ab-summary.json', summaryCount: 2, baselineTokens: 100000, governedTokens: 85000, rawRate: 0.15, savingsRate: 0.15, clamped: false }
        : null,
    },
    overall: { treeCount: 2, netSavedTokens: 10000, verifiedTokens: 10000, enforcedDirectTokens: 10000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 40000, savingsPct: 20.0, p50Tokens: 5000, p90Tokens: 5000 },
    kpis: { totalSavedTokens: 10000, totalActualTokens: 40000, savingsPct: 20.0, p50Tokens: 5000, p90Tokens: 5000, enforcedDirectTokens: 10000, guidedDirectTokens: 0, calibratedTokens: 0, peakSavedTokens: 0, ceilingMarginTokens: 110000 },
    projects: [
      { projId: 'alpha', projName: 'alpha', projLabel: 'alpha', treeCount: 2, readCount: 4, netSavedTokens: 10000, verifiedTokens: 10000, enforcedDirectTokens: 10000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 40000, savingsPct: 20.0, p50Tokens: 5000, p90Tokens: 5000 },
    ],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
    gateHealthSummary: { totalCount: 0, shownLimit: 50, groups: [] },
    usageBreakdown: {
      rawInputTokens: 8000, cacheCreateTokens: 12000, cacheReadTokens: 200000, outputTokens: 1100,
      totalInputTokens: 220000, cacheHitRatePct: 90.9, outputSharePct: 0.5, longContextTurns200k: 1, totalTurns: 4, compactionCount: 0,
    },
    efficiency: {
      userPrompts: 2, turnsPerPrompt: 2.0, outputPerPrompt: 550, denialRetryTurns: 1, denialRetryRatePct: 25.0,
      frictionPenaltyTokens: 200, grossPositiveSavedTokens: 10200, frictionLossPct: 2.0, sequentialMultiSliceCount: 0,
      observationalByCohort: {
        governed: { treeCount: 1, turnsPerPrompt: 2.0, outputPerPrompt: 550, cacheHitRatePct: 91.0 },
        ungoverned: { treeCount: 1, turnsPerPrompt: 2.0, outputPerPrompt: 550, cacheHitRatePct: 85.0 },
      },
    },
    byModel: populated
      ? [
          { model: 'claude-sonnet-4', turns: 2, rawInputTokens: 5000, cacheCreateTokens: 10000, cacheReadTokens: 150000, outputTokens: 600, longContextTurns200k: 1, priced: true, estimatedUsd: 0.276, savedUsd: 0.05, costSavingsPct: 15.3374 },
          { model: 'gemini-2.5-pro', turns: 1, rawInputTokens: 2000, cacheCreateTokens: 2000, cacheReadTokens: 45000, outputTokens: 300, longContextTurns200k: 0, priced: true, estimatedUsd: 0.12, savedUsd: -0.012, costSavingsPct: -11.1111 },
          { model: 'unconfigured-model', turns: 1, rawInputTokens: 1000, cacheCreateTokens: 0, cacheReadTokens: 5000, outputTokens: 200, longContextTurns200k: 0, priced: false, estimatedUsd: null, savedUsd: null, costSavingsPct: null },
        ]
      : [
          { model: 'claude-sonnet-4', turns: 2, rawInputTokens: 5000, cacheCreateTokens: 10000, cacheReadTokens: 150000, outputTokens: 600, longContextTurns200k: 1, priced: false, estimatedUsd: null, savedUsd: null, costSavingsPct: null },
          { model: 'unconfigured-model', turns: 1, rawInputTokens: 1000, cacheCreateTokens: 0, cacheReadTokens: 5000, outputTokens: 200, longContextTurns200k: 0, priced: false, estimatedUsd: null, savedUsd: null, costSavingsPct: null },
        ],
    subscriptionSavings: populated
      ? {
          costWeighted: {
            pricedActualUsd: 0.396,
            pricedSavedUsd: 0.038,
            grossSavedUsd: 0.05,
            frictionUsd: 0.012,
            costWeightedSavingsPct: 8.7558,
            pricedCoveragePct: 88.5,
            pricedModelCount: 2,
            unpricedModelCount: 1,
          },
          quotaCalibration: {
            snapshotCount: 4,
            calibratedBucketCount: 1,
            buckets: [
              {
                bucketId: 'gemini-5h',
                label: 'Gemini 5h',
                source: 'antigravity',
                window: '5h',
                pool: 'antigravity-gemini',
                snapshotCount: 3,
                latestTs: TS0 + 120000,
                latestUsedPct: 18,
                latestRemainingPct: 82,
                latestResetAt: '2026-12-16T07:00:00Z',
                disabled: false,
                calibrated: true,
                validIntervals: 2,
                pctPerUsd: 10,
                impliedBudgetUsd: 10,
                windowActualUsd: 0.12,
                windowSavedUsd: 0.038,
                windowCostSavingsPct: 24.05,
                estimatedActualQuotaPts: 1.2,
                estimatedSavedQuotaPts: 0.38,
              },
              {
                bucketId: 'claude-5h',
                label: 'Claude Code 5h',
                source: 'claude',
                window: '5h',
                pool: 'claude',
                snapshotCount: 1,
                latestTs: TS0 + 100000,
                latestUsedPct: 22,
                latestRemainingPct: 78,
                latestResetAt: '2026-12-16T07:00:00Z',
                disabled: false,
                calibrated: false,
                validIntervals: 0,
                pctPerUsd: null,
                impliedBudgetUsd: null,
                windowActualUsd: 0.276,
                windowSavedUsd: 0.05,
                windowCostSavingsPct: 15.34,
                estimatedActualQuotaPts: null,
                estimatedSavedQuotaPts: null,
              },
              {
                bucketId: '3p-5h',
                label: 'Antigravity 3P 5h',
                source: 'antigravity',
                window: '5h',
                pool: 'antigravity-3p',
                snapshotCount: 1,
                latestTs: TS0 + 90000,
                latestUsedPct: 0,
                latestRemainingPct: 100,
                latestResetAt: null,
                disabled: true,
                calibrated: false,
                validIntervals: 0,
                pctPerUsd: null,
                impliedBudgetUsd: null,
                windowActualUsd: 0,
                windowSavedUsd: 0,
                windowCostSavingsPct: null,
                estimatedActualQuotaPts: null,
                estimatedSavedQuotaPts: null,
              },
            ],
          },
        }
      : {
          costWeighted: {
            pricedActualUsd: 0,
            pricedSavedUsd: 0,
            grossSavedUsd: 0,
            frictionUsd: 0,
            costWeightedSavingsPct: null,
            pricedCoveragePct: 0,
            pricedModelCount: 0,
            unpricedModelCount: 2,
          },
          quotaCalibration: {
            snapshotCount: 0,
            calibratedBucketCount: 0,
            buckets: [],
          },
        },
    abScorecard: populated
      ? {
          summaryCount: 2,
          rawSavingsRatePct: 15.0,
          cumCtx: { off: 100000, on: 85000, delta: -15000, deltaPct: -15.0 },
          cumUncachedIn: { off: 20000, on: 16000, delta: -4000, deltaPct: -20.0 },
          cumCacheCreate: { off: 5000, on: 4000, delta: -1000, deltaPct: -20.0 },
          cumCacheRead: { off: 75000, on: 65000, delta: -10000, deltaPct: -13.3 },
          cumOut: { off: 4000, on: 3500, delta: -500, deltaPct: -12.5 },
          turns: { off: 10, on: 8, delta: -2, deltaPct: -20.0 },
          wallSeconds: { off: 60, on: 45, delta: -15, deltaPct: -25.0 },
          totalReads: { off: 8, on: 6, delta: -2, deltaPct: -25.0 },
          blockedReads: { off: 0, on: 2, delta: 2, deltaPct: null },
          quotaBuckets: [
            { bucketId: 'gemini-5h', offPct: 12.5, onPct: 8.0, deltaPct: -4.5, relativeDeltaPct: -36.0, pairCount: 2 },
          ],
        }
      : null,
  });

  const vmH = createStage3FrontendHarness({
    getSnap: makeSnap,
    getTs: () => ({ startMs: TS0, endMs: TS0 + 180000, effectiveBucketMs: 60000, autoCoarsened: false, summary: { savedTokens: 0, negativeTokens: 0, netTokens: 0 }, projects: [], buckets: [] }),
    getSessions: () => ({ totalMatching: 0, limit: 100, event: '', sessions: [] }),
  });

  await vmH.flushVm();

  // 1. Initial unpriced / uncalibrated state
  const mTable = vmH.getEl('model-usage-table');
  assert.equal(vmH.queryInside(mTable, '.cost-priced').length, 0);
  assert.equal(vmH.queryInside(mTable, '.cost-unpriced').length, 2);
  const emptySavedCells = vmH.queryInside(mTable, '.cost-saved-unpriced');
  assert.equal(emptySavedCells.length, 2);
  assert.equal(emptySavedCells[0].textContent, '--');

  const sqBox = vmH.getEl('subscription-quota-box');
  assert.equal(vmH.queryInside(sqBox, '.sub-quota-empty').length, 1);
  assert.equal(vmH.queryInside(sqBox, '.sub-quota-pill.is-uncalibrated').some((p) => p.textContent === 'Uncalibrated'), true);
  assert.equal(
    vmH.queryInside(sqBox, '.sub-quota-note').some((n) => n.textContent.includes('proportional estimate, not counterfactual ground truth')),
    true,
  );

  // 2. Priced + calibrated + A/B quotaBuckets state
  populated = true;
  vmH.getEl('tier-btn-all').trigger('click');
  await vmH.flushVm();

  const pricedUsdCells = vmH.queryInside(mTable, '.cost-priced');
  assert.equal(pricedUsdCells.length, 2);
  assert.deepEqual(pricedUsdCells.map((c) => c.textContent), ['$0.2760', '$0.1200']);
  assert.equal(vmH.queryInside(mTable, '.cost-unpriced').length, 1);

  const savedCells = vmH.queryInside(mTable, '.cost-saved-val');
  assert.equal(savedCells.length, 2);
  assert.equal(vmH.queryInside(mTable, '.cost-saved-val.is-positive').length, 1);
  assert.equal(vmH.queryInside(mTable, '.cost-saved-val.is-negative').length, 1);
  assert.equal(savedCells[0].textContent, '+$0.0500 (+15.3%)');
  assert.equal(savedCells[1].textContent, '-$0.0120 (-11.1%)');
  assert.equal(vmH.queryInside(mTable, '.cost-saved-unpriced').length, 1);
  assert.equal(vmH.queryInside(mTable, '.cost-saved-unpriced')[0].textContent, '--');

  const cwSummaryText = vmH.textOf(vmH.queryInside(sqBox, '.sub-cost-summary')[0]);
  assert.equal(cwSummaryText.includes('Cost-Weighted Savings %'), true);
  assert.equal(cwSummaryText.includes('+8.8%'), true);

  const bucketCards = vmH.queryInside(sqBox, '.sub-bucket-card');
  assert.equal(bucketCards.length, 3);
  assert.equal(vmH.queryInside(sqBox, '.sub-bucket-bar').length, 3);
  assert.equal(vmH.queryInside(sqBox, '.sub-quota-pill.is-calibrated').length, 3);
  assert.equal(vmH.queryInside(sqBox, '.sub-quota-pill.is-uncalibrated').length, 1);
  assert.equal(vmH.queryInside(sqBox, '.sub-quota-pill.is-disabled').length, 1);
  assert.equal(vmH.textOf(bucketCards[0]).includes('+0.38% pts'), true);
  assert.equal(vmH.textOf(bucketCards[1]).includes('Uncalibrated (0 valid non-reset intervals spanning priced activity)'), true);
  assert.equal(vmH.textOf(bucketCards[2]).includes('Disabled'), true);
  assert.equal(
    vmH.queryInside(sqBox, '.sub-quota-note').some((n) => n.textContent.includes('proportional estimate, not counterfactual ground truth')),
    true,
  );

  const abBox = vmH.getEl('ab-scorecard');
  const abText = vmH.textOf(abBox);
  assert.equal(abText.includes('Paired A/B Calibration Scorecard'), true);
  assert.equal(abText.includes('Cache Write'), true);
  assert.equal(abText.includes('Measured Paired A/B Quota Delta'), true);
  assert.equal(vmH.queryInside(abBox, '.ab-quota-section').length, 1);
  const abQuotaCards = vmH.queryInside(abBox, '.ab-quota-card');
  assert.equal(abQuotaCards.length, 1);
  assert.equal(vmH.textOf(abQuotaCards[0]).includes('gemini-5h (2 paired)'), true);
  assert.equal(vmH.textOf(abQuotaCards[0]).includes('Off 12.50% -> On 8.00%'), true);
  assert.equal(vmH.textOf(abQuotaCards[0]).includes('Delta -4.50% pts (-36.0%)'), true);
});

test('Stage 3: Paired A/B Calibration Scorecard plain-language tooltips in empty and populated states', async () => {
  let activeAb = null;
  let activeT2 = { summaryCount: 0, baselineTokens: 0, governedTokens: 0, rawRate: null, savingsRate: 0, clamped: false };
  const makeSnap = () => ({
    generatedAtMs: TS0 + 180000,
    meta: {
      mode: 1, tier: 'all', cachedWeight: 0.1, outputWeight: 1, cacheWriteWeight: 1,
      firewallZone: 'COLD', liveContextTokens: 12000, mostRecentContextTokens: 12000, mostRecentFirewallZone: 'COLD', maxActiveContextTokens: 12000,
      totalTrees: 1, governedTrees: 1, filteredGovernedTrees: 1, activeConversations: 0, filteredActiveConversations: 0,
      pricingConfigured: false,
      quotaSnapshotsLoaded: false,
      tier2Calibration: activeT2,
    },
    overall: { treeCount: 1, netSavedTokens: 1000, verifiedTokens: 1000, enforcedDirectTokens: 1000, guidedDirectTokens: 0, negativeTokens: 0, calibratedTokens: 0, actualTokens: 10000, savingsPct: 9.1, p50Tokens: 1000, p90Tokens: 1000 },
    kpis: { totalSavedTokens: 1000, totalActualTokens: 10000, savingsPct: 9.1, p50Tokens: 1000, p90Tokens: 1000, enforcedDirectTokens: 1000, guidedDirectTokens: 0, calibratedTokens: 0, peakSavedTokens: 0, ceilingMarginTokens: 123000 },
    projects: [],
    mechanisms: [],
    mechanismsDetailed: [],
    gateHealth: [],
    gateHealthSummary: { totalCount: 0, shownLimit: 50, groups: [] },
    usageBreakdown: { rawInputTokens: 5000, cacheCreateTokens: 0, cacheReadTokens: 4500, outputTokens: 500, totalInputTokens: 9500, cacheHitRatePct: 47.4, outputSharePct: 5.0, longContextTurns200k: 0, totalTurns: 2, compactionCount: 0 },
    efficiency: {
      userPrompts: 1, turnsPerPrompt: 2.0, outputPerPrompt: 500, denialRetryTurns: 0, denialRetryRatePct: 0,
      frictionPenaltyTokens: 0, grossPositiveSavedTokens: 1000, frictionLossPct: 0, sequentialMultiSliceCount: 0,
      observationalByCohort: {
        governed: { treeCount: 1, turnsPerPrompt: 2.0, outputPerPrompt: 500, cacheHitRatePct: 47.4 },
        ungoverned: { treeCount: 0, turnsPerPrompt: 0, outputPerPrompt: 0, cacheHitRatePct: 0 },
      },
    },
    byModel: [],
    subscriptionSavings: {
      costWeighted: { pricedActualUsd: null, pricedSavedUsd: null, grossSavedUsd: null, frictionUsd: null, costWeightedSavingsPct: null, pricedCoveragePct: 0, pricedModelCount: 0, unpricedModelCount: 0 },
      quotaCalibration: { snapshotCount: 0, calibratedBucketCount: 0, buckets: [] },
    },
    abScorecard: activeAb,
  });

  const vmH = createStage3FrontendHarness({
    getSnap: makeSnap,
    getTs: () => ({ startMs: TS0, endMs: TS0 + 180000, effectiveBucketMs: 60000, autoCoarsened: false, summary: { savedTokens: 0, negativeTokens: 0, netTokens: 0 }, projects: [], buckets: [] }),
    getSessions: () => ({ totalMatching: 0, limit: 100, event: '', sessions: [] }),
  });

  await vmH.flushVm();

  // 1. Empty state still exposes header tooltip + info icon while keeping header text clean
  const abBox = vmH.getEl('ab-scorecard');
  const emptyHeads = vmH.queryInside(abBox, '.ab-score-head');
  assert.equal(emptyHeads.length, 1);
  assert.equal(emptyHeads[0].getAttribute('tabindex'), '0');
  assert.equal(emptyHeads[0].getAttribute('data-tip-title'), 'What is the Paired A/B Calibration Scorecard?');
  assert.equal(emptyHeads[0].getAttribute('data-tip-body').includes('Token Governor turned OFF and once with it turned ON'), true);
  assert.equal(emptyHeads[0].getAttribute('data-tip-body').includes('safely locks at 0.0%'), true);
  assert.equal(vmH.queryInside(abBox, '.ab-info-icon').length, 1);
  assert.equal(vmH.textOf(abBox).includes('Paired A/B Calibration Scorecard'), true);

  // 2. Populated state wires plain-English tooltips on header, all 9 metric cards, and quota delta section
  activeT2 = { summaryCount: 2, baselineTokens: 1607664, governedTokens: 1737049, rawRate: -0.0805, savingsRate: 0, clamped: true };
  activeAb = {
    summaryCount: 2,
    rawSavingsRatePct: -8.05,
    cumCtx: { off: 1607664, on: 1737049, delta: 129385, deltaPct: 8.05 },
    cumUncachedIn: { off: 347960, on: 396969, delta: 49009, deltaPct: 14.08 },
    cumCacheCreate: { off: 5000, on: 4000, delta: -1000, deltaPct: -20.0 },
    cumCacheRead: { off: 1259704, on: 1340080, delta: 80376, deltaPct: 6.38 },
    cumOut: { off: 75001, on: 90719, delta: 15718, deltaPct: 20.96 },
    turns: { off: 28, on: 36, delta: 8, deltaPct: 28.57 },
    wallSeconds: { off: 585.6, on: 831.5, delta: 245.9, deltaPct: 41.99 },
    totalReads: { off: 33, on: 48, delta: 15, deltaPct: 45.45 },
    blockedReads: { off: 0, on: 0, delta: 0, deltaPct: null },
    quotaBuckets: [
      { bucketId: 'gemini-weekly', offPct: 5.0, onPct: 3.5, deltaPct: -1.5, relativeDeltaPct: -30.0, pairCount: 2 },
    ],
  };
  vmH.getEl('tier-btn-all').trigger('click');
  await vmH.flushVm();

  const popHeads = vmH.queryInside(abBox, '.ab-score-head');
  assert.equal(popHeads.length, 1);
  assert.equal(popHeads[0].getAttribute('data-tip-title'), 'What is the Paired A/B Calibration Scorecard?');
  const metricCards = vmH.queryInside(abBox, '.ab-metric-card').filter((c) => !c.classList.contains('ab-quota-card'));
  assert.equal(metricCards.length, 9);
  for (const mc of metricCards) {
    assert.equal(mc.getAttribute('tabindex'), '0');
    assert.equal(Boolean(mc.getAttribute('data-tip-title')), true);
    assert.equal(mc.getAttribute('data-tip-body').length > 20, true);
  }
  const qHeads = vmH.queryInside(abBox, '.ab-quota-head');
  assert.equal(qHeads.length, 1);
  assert.equal(qHeads[0].getAttribute('tabindex'), '0');
  assert.equal(qHeads[0].getAttribute('data-tip-title'), 'Measured Paired A/B Quota Delta');
  const qCards = vmH.queryInside(abBox, '.ab-quota-card');
  assert.equal(qCards.length, 1);
  assert.equal(qCards[0].getAttribute('tabindex'), '0');
  assert.equal(qCards[0].getAttribute('data-tip-title'), 'gemini-weekly (A/B Quota Delta)');
  assert.equal(vmH.textOf(abBox).includes('Off 1.6M -> On 1.7M'), true);
});



test('Stage 3 audit fixes: symlink/proto guards, negative-friction null pct, ISO reset equality, and 0-snapshot setup panel', async () => {
  const QS = require('../dashboard/quota-snapshot');
  const { loadQuotaSnapshots, MAX_QUOTA_SNAPSHOT_BYTES } = require('../dashboard/indexer');

  // 1a. Same-dir symlink race rejected via post-open lstatSync(resolvedFile), never lstatSync(realFile)
  const validRec = {
    v: 1,
    ts: TS0 + 1000,
    source: 'antigravity',
    buckets: { 'gemini-5h': { usedPct: 12, remainingPct: 88, resetAt: '2026-12-21T07:00:00Z', disabled: false } },
  };
  const mkWinStat = (opts = {}) => ({
    dev: 1n,
    ino: opts.ino || 100n,
    nlink: 1n,
    size: 0n,
    isSymbolicLink: () => Boolean(opts.symlink),
    isDirectory: () => Boolean(opts.dir),
    isFile: () => Boolean(opts.file),
  });
  const mockDir = 'C:\\tg-mock\\tel';
  const mockTarget = 'C:\\tg-mock\\tel\\quota-snapshots.jsonl';
  const mockSibling = 'C:\\tg-mock\\tel\\events-2026-12.jsonl';

  let lstatTargetCalls = 0;
  let lstatRealCalls = 0;
  let writeCalls = 0;
  let closeCalls = 0;
  const symlinkRaceFs = {
    constants: fs.constants,
    lstatSync: (p) => {
      if (p === 'C:\\' || p === 'C:\\tg-mock' || p === mockDir) return mkWinStat({ dir: true });
      if (p === mockTarget) {
        lstatTargetCalls += 1;
        return mkWinStat({ file: true, symlink: lstatTargetCalls >= 2 });
      }
      if (p === mockSibling) {
        lstatRealCalls += 1;
        return mkWinStat({ file: true });
      }
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    realpathSync: Object.assign((p) => (p === mockTarget ? mockSibling : p), {
      native: (p) => (p === mockTarget ? mockSibling : p),
    }),
    openSync: () => 7,
    fstatSync: () => mkWinStat({ file: true }),
    writeSync: () => { writeCalls += 1; },
    closeSync: () => { closeCalls += 1; },
  };
  const resSym = QS.appendQuotaSnapshot(mockTarget, validRec, { fs: symlinkRaceFs, platform: 'win32' });
  assert.deepEqual(resSym, { ok: false, written: false, reason: 'realpath_mismatch' });
  assert.equal(writeCalls, 0);
  assert.equal(closeCalls, 1);
  assert.equal(lstatRealCalls, 0, 'must not call lstatSync(realFile)');

  // 1b. Same-dir sibling realFile mismatch rejected even if lstatSync(resolvedFile) looked regular
  writeCalls = 0;
  closeCalls = 0;
  const realMismatchFs = {
    ...symlinkRaceFs,
    lstatSync: (p) => {
      if (p === 'C:\\' || p === 'C:\\tg-mock' || p === mockDir) return mkWinStat({ dir: true });
      if (p === mockTarget) return mkWinStat({ file: true });
      if (p === mockSibling) return mkWinStat({ file: true });
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  };
  const resSibling = QS.appendQuotaSnapshot(mockTarget, validRec, { fs: realMismatchFs, platform: 'win32' });
  assert.deepEqual(resSibling, { ok: false, written: false, reason: 'realpath_mismatch' });
  assert.equal(writeCalls, 0);
  assert.equal(closeCalls, 1);

  // 1c. Banned prototype keys rejected in parseAgyUsageJson, appendQuotaSnapshot, and loadQuotaSnapshots
  const bannedOnly = QS.parseAgyUsageJson({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{
          buckets: [
            { id: '__proto__', remaining_fraction: 0.5, disabled: false },
            { id: 'constructor', remaining_fraction: 0.5, disabled: false },
            { id: 'prototype', remaining_fraction: 0.5, disabled: false },
          ],
        }],
      },
    },
  }, TS0 + 1000);
  assert.equal(bannedOnly, null);

  const mixed = QS.parseAgyUsageJson({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{
          buckets: [
            { id: '__proto__', remaining_fraction: 0.2, disabled: false },
            { id: 'constructor', remaining_fraction: 0.3, disabled: false },
            { id: 'prototype', remaining_fraction: 0.4, disabled: false },
            { id: 'gemini-5h', remaining_fraction: 0.8, disabled: false },
          ],
        }],
      },
    },
  }, TS0 + 1000);
  assert.ok(mixed);
  assert.equal(Object.getPrototypeOf(mixed.buckets), null);
  assert.deepEqual(Object.keys(mixed.buckets), ['gemini-5h']);

  for (const bannedKey of ['__proto__', 'constructor', 'prototype']) {
    const badRec = JSON.parse(
      '{"v":1,"ts":' + (TS0 + 1000) + ',"source":"antigravity","buckets":{"' + bannedKey + '":{"usedPct":10,"remainingPct":90,"resetAt":null,"disabled":false}}}',
    );
    let wroteBanned = 0;
    const resBad = QS.appendQuotaSnapshot(mockTarget, badRec, {
      fs: { ...realMismatchFs, writeSync: () => { wroteBanned += 1; } },
      platform: 'win32',
    });
    assert.deepEqual(resBad, { ok: false, written: false, reason: 'invalid_record' });
    assert.equal(wroteBanned, 0);
  }

  // 1d. loadQuotaSnapshots bounded openSync/fstatSync/readSync path + banned keys + null prototype
  const snapLine = '{"v":1,"ts":' + (TS0 + 2000) + ',"source":"antigravity","buckets":{' +
    '"__proto__":{"usedPct":1,"remainingPct":99,"resetAt":null,"disabled":false},' +
    '"constructor":{"usedPct":2,"remainingPct":98,"resetAt":null,"disabled":false},' +
    '"prototype":{"usedPct":3,"remainingPct":97,"resetAt":null,"disabled":false},' +
    '"gemini-5h":{"usedPct":15,"remainingPct":85,"resetAt":"2026-12-21T07:00:00Z","disabled":false}' +
    '}}\n';
  const snapBuf = Buffer.from(snapLine, 'utf8');
  let openFlagsSeen = null;
  let readOffset = 0;
  let idxCloseCalls = 0;
  const boundedFs = {
    constants: fs.constants,
    lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true, size: snapBuf.length }),
    openSync: (_p, flags) => { openFlagsSeen = flags; return 9; },
    fstatSync: () => ({ isFile: () => true, size: snapBuf.length }),
    readSync: (_fd, buf, off, len) => {
      if (readOffset >= snapBuf.length) return 0;
      const n = Math.min(len, snapBuf.length - readOffset);
      snapBuf.copy(buf, off, readOffset, readOffset + n);
      readOffset += n;
      return n;
    },
    closeSync: () => { idxCloseCalls += 1; },
    readFileSync: () => { throw new Error('must use bounded openSync/readSync path'); },
  };
  const loaded = loadQuotaSnapshots(mockTarget, boundedFs);
  assert.equal(openFlagsSeen, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  assert.equal(idxCloseCalls, 1);
  assert.equal(loaded.length, 1);
  assert.equal(Object.getPrototypeOf(loaded[0].buckets), null);
  assert.deepEqual(Object.keys(loaded[0].buckets), ['gemini-5h']);

  let overReadBytes = 0;
  let overCloseCalls = 0;
  const oversizeStreamFs = {
    constants: fs.constants,
    lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true, size: 64 }),
    openSync: () => 10,
    fstatSync: () => ({ isFile: () => true, size: 64 }),
    readSync: (_fd, buf, off, len) => {
      if (overReadBytes > MAX_QUOTA_SNAPSHOT_BYTES) return 0;
      buf.fill(0x20, off, off + len);
      overReadBytes += len;
      return len;
    },
    closeSync: () => { overCloseCalls += 1; },
  };
  assert.deepEqual(loadQuotaSnapshots(mockTarget, oversizeStreamFs), []);
  assert.equal(overCloseCalls, 1);
  assert.ok(overReadBytes > MAX_QUOTA_SNAPSHOT_BYTES);

  // 2. Negative friction exceeding actual USD (actual + saved <= 0, saved < 0) yields null pcts
  const negConvId = '88888888-4444-4444-8444-111111111101';
  const negTree = {
    rootId: negConvId,
    members: [negConvId],
    source: 'antigravity',
    env: 'ide',
    project: { projId: 'projNeg', projName: 'projNeg' },
    isGoverned: true,
    hasReads: true,
    cohort: 'governed',
    startMs: TS0 + 1000,
    endMs: TS0 + 5000,
    durationMs: 4000,
    readCount: 1,
    turns: [{
      convId: negConvId,
      turnIdx: 0,
      tsMs: TS0 + 2000,
      model: 'gemini-2.5-pro',
      rawInput: 1000,
      input: 1000,
      cacheCreate: 0,
      cacheRead: 0,
      output: 0,
      ctx: 1000,
    }],
    events: [{
      convId: negConvId,
      turnIdx: 0,
      tsMs: TS0 + 3000,
      tier: '1c',
      model: 'gemini-2.5-pro',
      ctx: 1000,
      uncached: -5000,
      cached: 0,
      retryOutput: 0,
      savedTokens: -5000,
    }],
    userPrompts: 1,
    compactions: 0,
    sequentialMultiSlices: 0,
  };
  const negPricing = {
    loaded: true,
    models: {
      'gemini-2.5-pro': { inputPer1M: 1, cacheWritePer1M: 0, cacheReadPer1M: 0, outputPer1M: 10, longCtxThreshold: null, longCtxMultiplier: 1 },
    },
  };
  const mockIdx = {
    getTrees: () => [negTree],
    listConversations: () => [{ convId: negConvId, source: 'antigravity', env: 'ide', projId: 'projNeg', projName: 'projNeg', lastActivityMs: TS0 + 5000 }],
    getActiveConvIds: () => [],
    getVersion: () => 1,
    getPricingConfig: () => negPricing,
    getQuotaSnapshots: () => [],
    getTier2CalibrationStatus: () => null,
  };
  const negParams = S.parseQueryParams(new URLSearchParams(`mode=1&tier=all&cohort=all&startMs=${TS0}&endMs=${TS0 + 60000}`));
  const negSnap = S.buildSnapshotPayload(mockIdx, negParams, TS0 + 60000);
  const negGem = negSnap.byModel.find((m) => m.model === 'gemini-2.5-pro');
  assert.ok(negGem);
  assert.equal(negGem.estimatedUsd, 0.001);
  assert.equal(negGem.savedUsd, -0.005);
  assert.equal(negGem.costSavingsPct, null);
  assert.equal(negSnap.subscriptionSavings.costWeighted.pricedActualUsd, 0.001);
  assert.equal(negSnap.subscriptionSavings.costWeighted.pricedSavedUsd, -0.005);
  assert.equal(negSnap.subscriptionSavings.costWeighted.costWeightedSavingsPct, null);
  const negBucket = negSnap.subscriptionSavings.quotaCalibration.buckets.find((b) => b.bucketId === 'gemini-5h');
  assert.equal(negBucket.windowCostSavingsPct, null);
  assert.equal(negBucket.windowActualUsd, 0.001);
  assert.equal(negBucket.windowSavedUsd, -0.005);

  // 3. quotaCalibration ISO resetAt equality & cross-reset / single-sided / >5h exclusions
  const calBase = Date.parse('2026-12-21T05:00:00Z');
  const calTree = {
    rootId: 'cal-root',
    source: 'antigravity',
    turns: [{ tsMs: calBase + 1000, model: 'gemini-2.5-pro', rawInput: 1000000, input: 1000000, cacheCreate: 0, cacheRead: 0, output: 0, ctx: 1000000 }],
  };
  const calPoolTotals = {
    'antigravity-gemini': { actualUsd: 1, savedUsd: 0, pricedTurns: 1 },
    'antigravity-3p': { actualUsd: 0, savedUsd: 0, pricedTurns: 0 },
    claude: { actualUsd: 0, savedUsd: 0, pricedTurns: 0 },
  };
  const runCalPair = (t1, u1, r1, t2, u2, r2, turnTs) => {
    const tr = { ...calTree, turns: [{ ...calTree.turns[0], tsMs: turnTs }] };
    const snaps = [
      { v: 1, ts: t1, source: 'antigravity', buckets: { 'gemini-5h': { usedPct: u1, remainingPct: 100 - u1, resetAt: r1, disabled: false } } },
      { v: 1, ts: t2, source: 'antigravity', buckets: { 'gemini-5h': { usedPct: u2, remainingPct: 100 - u2, resetAt: r2, disabled: false } } },
    ];
    const res = S.buildSubscriptionQuotaCalibration([tr], negPricing, snaps, calPoolTotals);
    return res.buckets.find((b) => b.bucketId === 'gemini-5h');
  };
  const eqIso = runCalPair(calBase, 10, '2026-12-21T07:00:00Z', calBase + 1800000, 15, '2026-12-21T07:00:00.000Z', calBase + 60000);
  assert.equal(eqIso.calibrated, true);
  assert.equal(eqIso.validIntervals, 1);
  assert.equal(eqIso.pctPerUsd, 5);
  const atReset = runCalPair(Date.parse('2026-12-21T06:50:00Z'), 10, '2026-12-21T07:00:00Z', Date.parse('2026-12-21T07:00:00Z'), 15, '2026-12-21T07:00:00Z', Date.parse('2026-12-21T06:55:00Z'));
  assert.equal(atReset.calibrated, false);
  assert.equal(atReset.validIntervals, 0);
  const singleSided = runCalPair(calBase, 10, '2026-12-21T07:00:00Z', calBase + 1800000, 15, null, calBase + 60000);
  assert.equal(singleSided.calibrated, false);
  assert.equal(singleSided.validIntervals, 0);
  const mismatched = runCalPair(calBase, 10, '2026-12-21T07:00:00Z', calBase + 1800000, 15, '2026-12-21T08:00:00Z', calBase + 60000);
  assert.equal(mismatched.calibrated, false);
  assert.equal(mismatched.validIntervals, 0);
  const gapTooWide = runCalPair(calBase, 10, null, calBase + 18e6 + 1, 15, null, calBase + 60000);
  assert.equal(gapTooWide.calibrated, false);
  assert.equal(gapTooWide.validIntervals, 0);
  const gapExact = runCalPair(calBase, 10, null, calBase + 18e6, 15, null, calBase + 60000);
  assert.equal(gapExact.calibrated, true);
  assert.equal(gapExact.validIntervals, 1);

  // 4. Frontend VM: negative friction renders '--' pct + -$... USD, and 0 snapshots with active spend still renders setup panel
  const vmH = createStage3FrontendHarness({
    getSnap: () => negSnap,
    getTs: () => ({ startMs: TS0, endMs: TS0 + 60000, effectiveBucketMs: 60000, autoCoarsened: false, summary: { savedTokens: 0, negativeTokens: 0, netTokens: 0 }, projects: [], buckets: [] }),
    getSessions: () => ({ totalMatching: 0, limit: 100, event: '', sessions: [] }),
  });
  await vmH.flushVm();

  const mTable = vmH.getEl('model-usage-table');
  assert.equal(vmH.queryInside(mTable, '.cost-priced').length, 1);
  assert.equal(vmH.queryInside(mTable, '.cost-priced')[0].textContent, '$0.0010');
  assert.equal(vmH.queryInside(mTable, '.cost-unpriced').length, 0);
  const negSavedCells = vmH.queryInside(mTable, '.cost-saved-val.is-negative');
  assert.equal(negSavedCells.length, 1);
  assert.equal(negSavedCells[0].textContent, '-$0.0050 (--)');

  const sqBox = vmH.getEl('subscription-quota-box');
  const cwItems = vmH.queryInside(sqBox, '.sub-cost-item');
  assert.equal(vmH.queryInside(cwItems[0], '.sub-cost-value')[0].textContent, '--');
  assert.equal(vmH.queryInside(cwItems[1], '.sub-cost-value.is-negative')[0].textContent, '-$0.0050');
  assert.equal(vmH.queryInside(sqBox, '.sub-quota-empty').length, 1);
  const sqText = vmH.textOf(sqBox);
  assert.equal(sqText.includes('pwsh -NoProfile -File ./dashboard.ps1 -SnapshotQuota'), true);
  assert.equal(sqText.includes('node ./dashboard/quota-snapshot.js --claude-statusline'), true);
  assert.ok(vmH.queryInside(sqBox, '.sub-bucket-card').length >= 1);
});

test('PR #20 Codex P2 fixes: retry cache-write pricing split and snapshot file-size bound including pending record', () => {
  const QS = require('../dashboard/quota-snapshot');

  // 1. Claude Tier 1c retry preserves rawInput / cacheCreate split (and falls back via matched turn)
  const ts1 = TS0 + 1000;
  const ts2 = TS0 + 2000;
  const claudeRecs = [
    { type: 'user', timestamp: new Date(TS0).toISOString(), message: { role: 'user', content: 'read file' } },
    {
      type: 'assistant',
      timestamp: new Date(ts1).toISOString(),
      message: {
        id: 'm1',
        model: 'claude-sonnet-4',
        usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
        content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/repo/big.txt' } }],
      },
    },
    {
      type: 'user',
      timestamp: new Date(ts1 + 100).toISOString(),
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tu1',
          is_error: true,
          content: '[token-governor] big.txt is 45000 bytes (1200 lines). Pass explicit offset and limit (max 600-line span).',
        }],
      },
    },
    {
      type: 'assistant',
      timestamp: new Date(ts2).toISOString(),
      message: {
        id: 'm2',
        model: 'claude-sonnet-4',
        usage: { input_tokens: 0, cache_creation_input_tokens: 10000, cache_read_input_tokens: 0, output_tokens: 0 },
        content: [{ type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: '/repo/big.txt', offset: 1, limit: 100 } }],
      },
    },
  ];
  const conv = E.analyzeConversation(claudeRecs, { convId: 'conv-1c-cw', source: 'claude' });
  const c1 = conv.events.find((ev) => ev.tier === '1c');
  assert.ok(c1, 'expected Tier 1c retry event');
  assert.equal(c1.uncached, -10000);
  assert.equal(c1.retryRawInput, 0);
  assert.equal(c1.retryCacheCreate, -10000);

  const tree = E.analyzeTree(
    { rootId: conv.convId, members: [conv.convId], parentOf: {} },
    new Map([[conv.convId, conv]]),
    { envOf: () => 'claude' },
  );
  const pricing = {
    loaded: true,
    models: {
      'claude-sonnet-4': { inputPer1M: 3.0, cacheWritePer1M: 3.75, cacheReadPer1M: 0.3, outputPer1M: 15.0, longCtxThreshold: null, longCtxMultiplier: 1 },
    },
  };
  const mockIndexer = {
    getTrees: () => [tree],
    getActiveConvIds: () => [],
    getTier2CalibrationStatus: () => ({ summaryCount: 0, baselineTokens: 0, governedTokens: 0, rawRate: null, savingsRate: 0, clamped: false, scorecard: null }),
    getPricingConfig: () => pricing,
    getQuotaSnapshots: () => [],
    getVersion: () => 1,
    listConversations: () => [{ convId: conv.convId, source: 'claude', projId: 'p1', projName: 'p1' }],
  };
  const snap = S.buildSnapshotPayload(mockIndexer, S.parseQueryParams(new URLSearchParams('window=all')), TS0 + 10000);
  const mRow = snap.byModel.find((m) => m.model === 'claude-sonnet-4');
  assert.ok(mRow);
  assert.ok(Math.abs(mRow.savedUsd - (-0.0375)) < 1e-9, `expected -0.0375 friction, got ${mRow.savedUsd}`);
  assert.ok(Math.abs(snap.subscriptionSavings.costWeighted.frictionUsd - 0.0375) < 1e-9);

  // Fallback path when legacy 1c event lacks retryRawInput/retryCacheCreate fields
  const fallbackTurn = { rawInput: 0, cacheCreate: 10000, cacheRead: 0, output: 0, ctx: 10000, model: 'claude-sonnet-4' };
  const fallbackUsd = S.computeEventSavedUsd(
    { tier: '1c', uncached: -10000, cached: 0, retryOutput: 0 },
    10000,
    pricing.models['claude-sonnet-4'],
    fallbackTurn,
  );
  assert.ok(Math.abs(fallbackUsd - (-0.0375)) < 1e-9, `expected fallback -0.0375, got ${fallbackUsd}`);

  // 2. appendQuotaSnapshot checks size + lineBytes <= MAX_FILE_BYTES pre-open and post-open
  const validRec = {
    v: 1,
    ts: TS0 + 1000,
    source: 'antigravity',
    buckets: { 'gemini-5h': { usedPct: 12, remainingPct: 88, resetAt: '2026-12-21T07:00:00Z', disabled: false } },
  };
  const lineBytes = Buffer.byteLength(JSON.stringify(validRec) + '\n', 'utf8');
  const mockDir = 'C:\\tg-mock\\cap';
  const mockTarget = 'C:\\tg-mock\\cap\\quota-snapshots.jsonl';
  const makeCapFs = (preSize, fdSize) => {
    let writes = 0;
    const mkStat = (opts = {}) => ({
      dev: 1n,
      ino: 200n,
      nlink: 1n,
      size: BigInt(opts.size || 0),
      isSymbolicLink: () => false,
      isDirectory: () => Boolean(opts.dir),
      isFile: () => Boolean(opts.file),
    });
    const fakeFs = {
      constants: fs.constants,
      lstatSync: (p) => {
        if (p === 'C:\\' || p === 'C:\\tg-mock' || p === mockDir) return mkStat({ dir: true });
        if (p === mockTarget) return mkStat({ file: true, size: preSize });
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
      realpathSync: Object.assign((p) => p, { native: (p) => p }),
      openSync: () => 9,
      fstatSync: () => mkStat({ file: true, size: fdSize }),
      writeSync: () => { writes += 1; },
      closeSync: () => {},
    };
    return { fakeFs, getWrites: () => writes };
  };

  // Pre-open overflow (1 byte short of cap)
  const preOver = makeCapFs(QS.MAX_FILE_BYTES - 1, QS.MAX_FILE_BYTES - 1);
  assert.deepEqual(
    QS.appendQuotaSnapshot(mockTarget, validRec, { fs: preOver.fakeFs, platform: 'win32' }),
    { ok: false, written: false, reason: 'file_too_large' },
  );
  assert.equal(preOver.getWrites(), 0);

  // Post-open race growth beyond cap
  const fdOver = makeCapFs(QS.MAX_FILE_BYTES - lineBytes, QS.MAX_FILE_BYTES - lineBytes + 1);
  assert.deepEqual(
    QS.appendQuotaSnapshot(mockTarget, validRec, { fs: fdOver.fakeFs, platform: 'win32' }),
    { ok: false, written: false, reason: 'file_too_large_fd' },
  );
  assert.equal(fdOver.getWrites(), 0);

  // Exact fit succeeds
  const exactFit = makeCapFs(QS.MAX_FILE_BYTES - lineBytes, QS.MAX_FILE_BYTES - lineBytes);
  assert.deepEqual(
    QS.appendQuotaSnapshot(mockTarget, validRec, { fs: exactFit.fakeFs, platform: 'win32' }),
    { ok: true, written: true },
  );
  assert.equal(exactFit.getWrites(), 1);
});

test('PR #20 Codex P2 fix: quotaCalibration retains spend from eligible unchanged-quota intervals', () => {
  const base = Date.parse('2026-12-21T02:00:00Z');
  const rC1 = '2026-12-21T12:00:00Z';
  const rC2 = '2026-12-21T17:00:00Z';
  const pricing = {
    loaded: true,
    models: {
      'gemini-2.5-pro': { inputPer1M: 1, cacheWritePer1M: 0, cacheReadPer1M: 0, outputPer1M: 0, longCtxThreshold: null, longCtxMultiplier: 1 },
    },
  };
  const poolTotals = {
    'antigravity-gemini': { actualUsd: 2, savedUsd: 0, pricedTurns: 2 },
    'antigravity-3p': { actualUsd: 0, savedUsd: 0, pricedTurns: 0 },
    claude: { actualUsd: 0, savedUsd: 0, pricedTurns: 0 },
  };
  const mkTurn = (tsMs) => ({ tsMs, model: 'gemini-2.5-pro', rawInput: 1000000, input: 1000000, cacheCreate: 0, cacheRead: 0, output: 0, ctx: 1000000 });
  const mkSnap = (ts, usedPct, resetAt) => ({
    v: 1,
    ts,
    source: 'antigravity',
    buckets: { 'gemini-5h': { usedPct, remainingPct: 100 - usedPct, resetAt, disabled: false } },
  });
  const evalCal = (snaps, turnTimes) => {
    const tr = { rootId: 'cal-zero', source: 'antigravity', turns: turnTimes.map(mkTurn) };
    return S.buildSubscriptionQuotaCalibration([tr], pricing, snaps, poolTotals).buckets.find((b) => b.bucketId === 'gemini-5h');
  };

  // 1. Mid-cycle flat snapshot invariance: 10% -> $1 -> 10% -> $1 -> 11% matches 10% -> $2 -> 11%
  const withFlat = evalCal(
    [mkSnap(base, 10, rC1), mkSnap(base + 3600e3, 10, rC1), mkSnap(base + 7200e3, 11, rC1)],
    [base + 1800e3, base + 5400e3],
  );
  const withoutFlat = evalCal(
    [mkSnap(base, 10, rC1), mkSnap(base + 7200e3, 11, rC1)],
    [base + 1800e3, base + 5400e3],
  );
  assert.equal(withFlat.calibrated, true);
  assert.equal(withFlat.validIntervals, 1);
  assert.ok(Math.abs(withFlat.pctPerUsd - 0.5) < 1e-9);
  assert.ok(Math.abs(withFlat.impliedBudgetUsd - 200) < 1e-9);
  assert.equal(withFlat.pctPerUsd, withoutFlat.pctPerUsd);

  // 2. Async meter lag: 10% -> $1 -> 10% -> $0 -> 11%
  const asyncLag = evalCal(
    [mkSnap(base, 10, rC1), mkSnap(base + 3600e3, 10, rC1), mkSnap(base + 7200e3, 11, rC1)],
    [base + 1800e3],
  );
  assert.equal(asyncLag.calibrated, true);
  assert.equal(asyncLag.validIntervals, 1);
  assert.ok(Math.abs(asyncLag.pctPerUsd - 1) < 1e-9);
  assert.ok(Math.abs(asyncLag.impliedBudgetUsd - 100) < 1e-9);

  // 3. Flat-only sequence stays Uncalibrated
  const flatOnly = evalCal(
    [mkSnap(base, 10, rC1), mkSnap(base + 3600e3, 10, rC1)],
    [base + 1800e3],
  );
  assert.equal(flatOnly.calibrated, false);
  assert.equal(flatOnly.pctPerUsd, null);
  assert.equal(flatOnly.validIntervals, 0);

  // 4. Cycle reset clears carried zero-delta spend
  const afterReset = evalCal(
    [mkSnap(base, 10, rC1), mkSnap(base + 3600e3, 10, rC1), mkSnap(base + 7200e3, 0, rC2), mkSnap(base + 10800e3, 5, rC2)],
    [base + 1800e3, base + 9000e3],
  );
  assert.equal(afterReset.calibrated, true);
  assert.equal(afterReset.validIntervals, 1);
  assert.ok(Math.abs(afterReset.pctPerUsd - 5) < 1e-9);

  // 5. Null-resetAt chained window bound: 0h -> 4h ($1, flat) -> 8h ($1, +1%) drops expired carry-forward
  const expiredCarry = evalCal(
    [mkSnap(base, 10, null), mkSnap(base + 4 * 3600e3, 10, null), mkSnap(base + 8 * 3600e3, 11, null)],
    [base + 2 * 3600e3, base + 6 * 3600e3],
  );
  assert.equal(expiredCarry.calibrated, true);
  assert.equal(expiredCarry.validIntervals, 1);
  assert.ok(Math.abs(expiredCarry.pctPerUsd - 1) < 1e-9);

  // Null-resetAt within 5h keeps both intervals
  const withinCarry = evalCal(
    [mkSnap(base, 10, null), mkSnap(base + 2 * 3600e3, 10, null), mkSnap(base + 4 * 3600e3, 11, null)],
    [base + 3600e3, base + 3 * 3600e3],
  );
  assert.equal(withinCarry.calibrated, true);
  assert.equal(withinCarry.validIntervals, 1);
  assert.ok(Math.abs(withinCarry.pctPerUsd - 0.5) < 1e-9);
});



test('parseClaudeStatusLineJson and formatClaudeStatusLine support weekly-only, model-specific, and spend buckets', () => {
  const QS = require('../dashboard/quota-snapshot');
  const now = Date.parse('2026-12-21T22:00:00Z');

  // Weekly-only Ultra plan (no five_hour)
  const ultraOnly = QS.parseClaudeStatusLineJson({
    rate_limits: { seven_day: { used_percentage: 62.4, resets_at: '2026-12-26T22:00:00Z' } },
  }, now);
  assert.ok(ultraOnly);
  assert.equal(ultraOnly.source, 'claude');
  assert.deepEqual(Object.keys(ultraOnly.buckets), ['claude-7d']);
  assert.equal(ultraOnly.buckets['claude-7d'].usedPct, 62.4);
  assert.equal(ultraOnly.buckets['claude-7d'].remainingPct, 37.6);
  assert.equal(ultraOnly.buckets['claude-7d'].resetAt, '2026-12-26T22:00:00Z');
  assert.equal(QS.formatClaudeStatusLine(ultraOnly), '7d: 62%');

  // Standard 5h + 7d output remains unchanged
  const std = QS.parseClaudeStatusLineJson({
    rate_limits: {
      five_hour: { used_percentage: 15, resets_at: '2026-12-22T03:00:00Z' },
      seven_day: { used_percentage: 62, resets_at: '2026-12-26T22:00:00Z' },
    },
  }, now);
  assert.equal(QS.formatClaudeStatusLine(std), '5h: 15% | 7d: 62%');

  // seven_day + seven_day_fable + seven_day_opus + seven_day_sonnet + spend_limit + generic family
  const multi = QS.parseClaudeStatusLineJson({
    rate_limits: {
      seven_day: { used_percentage: 62 },
      seven_day_fable: { used_percentage: 21 },
      seven_day_opus: { used_percentage: 14 },
      seven_day_sonnet: { used_percentage: 8 },
      spend_limit: { used_percentage: 44 },
      seven_day_custom_v2: { used_percentage: 9 },
      seven_day___proto__: { used_percentage: 50 },
      seven_day_: { used_percentage: 50 },
      'seven_day_---': { used_percentage: 50 },
      'seven_day_fable-__proto__': { used_percentage: 50 },
      __proto__: { used_percentage: 50 },
    },
  }, now);
  assert.ok(multi);
  assert.deepEqual(Object.keys(multi.buckets).sort(), [
    'claude-7d',
    'claude-7d-custom_v2',
    'claude-7d-fable',
    'claude-7d-opus',
    'claude-7d-sonnet',
    'claude-spend',
  ]);
  assert.equal(
    QS.formatClaudeStatusLine(multi),
    '7d: 62% | 7d-custom_v2: 9% | 7d-fable: 21% | 7d-opus: 14% | 7d-sonnet: 8% | spend: 44%',
  );
});

test('buildManualClaudeRecord, parseCliArgs, and quota-snapshot CLI validate manual Claude flags strictly', () => {
  const { spawnSync } = require('child_process');
  const QS = require('../dashboard/quota-snapshot');
  const scriptPath = path.resolve(__dirname, '..', 'dashboard', 'quota-snapshot.js');
  const now = Date.parse('2026-12-21T22:00:00Z');

  // Implicit mode=claude when weekly flags are passed without --claude
  const parsed = QS.parseCliArgs([
    '--claude-7d=62',
    '--claude-7d-fable', '21.5',
    '--claude-5h', '5',
    '--claude-bucket', 'opus=14',
    '--claude-bucket', 'claude-spend=33',
    '--claude-reset-at', '2026-12-26T22:00:00Z',
    '--claude-5h-reset-at', '2026-12-22T03:00:00Z',
  ]);
  assert.equal(parsed.mode, 'claude');
  const built = QS.buildManualClaudeRecord(parsed, now);
  assert.equal(built.ok, true);
  assert.equal(built.record.source, 'claude');
  assert.equal(built.record.buckets['claude-7d'].usedPct, 62);
  assert.equal(built.record.buckets['claude-7d'].remainingPct, 38);
  assert.equal(built.record.buckets['claude-7d'].resetAt, '2026-12-26T22:00:00Z');
  assert.equal(built.record.buckets['claude-7d-fable'].usedPct, 21.5);
  assert.equal(built.record.buckets['claude-7d-fable'].resetAt, '2026-12-26T22:00:00Z');
  assert.equal(built.record.buckets['claude-7d-opus'].usedPct, 14);
  assert.equal(built.record.buckets['claude-7d-opus'].resetAt, '2026-12-26T22:00:00Z');
  assert.equal(built.record.buckets['claude-5h'].usedPct, 5);
  assert.equal(built.record.buckets['claude-5h'].resetAt, '2026-12-22T03:00:00Z');
  assert.equal(built.record.buckets['claude-spend'].usedPct, 33);
  assert.equal(built.record.buckets['claude-spend'].resetAt, null);

  // Strict rejection cases
  const badCases = [
    { claude7d: '-1' },
    { claude7d: '101' },
    { claude7d: 'abc' },
    { claude7d: '' },
    { claude7d: '   ' },
    { claude7d: '62%' },
    { claude7d: 50, claudeResetAt: 'not-a-date' },
    { claude7d: 50, claudeResetAt: '' },
    { claude5h: 10, claude5hResetAt: 'bad' },
    {},
    { claudeBuckets: ['__proto__=10'] },
    { claudeBuckets: ['constructor=10'] },
    { claudeBuckets: ['claude-7d-=20'] },
    { claudeBuckets: ['claude-7d-__proto__=20'] },
    { claudeBuckets: ['fable-__proto__=20'] },
    { claudeBuckets: ['___=20'] },
    { claudeBuckets: ['fable=105'] },
    { claudeBuckets: ['missingeq'] },
    { claude7d: 50, unknownClaudeFlags: ['--claude-typo'] },
    QS.parseCliArgs(['--claude-7d', 'bad', '--claude-7d', '62']),
    QS.parseCliArgs(['--claude-7d-fable', '10', '--claude-bucket', 'fable=20']),
    QS.parseCliArgs(['--claude-bucket', 'fable=10', '--claude-bucket', 'FABLE=20']),
    QS.parseCliArgs(['--claude-bucket', 'claude-7d=10', '--claude-7d', '20']),
    QS.parseCliArgs(['--claude-7d', '62', '--antigravity']),
    QS.parseCliArgs(['--claude-7d', '62', '--stdin-json']),
    QS.parseCliArgs(['--antigravity', '--stdin-json']),
    QS.parseCliArgs(['--claude', '--antigravity']),
    QS.parseCliArgs(['--telemetry-dir', '--claude-7d', '62']),
    QS.parseCliArgs(['--claude-7d']),
    QS.parseCliArgs(['--claude7d', '62']),
  ];
  for (const c of badCases) {
    const r = QS.buildManualClaudeRecord(c, now);
    assert.equal(r.ok, false, 'Expected failure for ' + JSON.stringify(c));
  }

  // CLI writes to isolated telemetry dir and rejects unknown flag
  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-claude-cli-'));
  try {
    const okRun = spawnSync(process.execPath, [
      scriptPath,
      '--telemetry-dir', tmpDir,
      '--claude-7d', '62',
      '--claude-7d-fable', '21',
      '--claude-bucket', 'haiku=7',
      '--claude-reset-at', '2026-12-26T22:00:00Z',
    ], { encoding: 'utf8', shell: false });
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /^\[OK\] claude quota snapshot:/);
    const snapPath = path.join(tmpDir, QS.QUOTA_SNAPSHOTS_FILE);
    const lines = fs.readFileSync(snapPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.source, 'claude');
    assert.equal(rec.buckets['claude-7d'].usedPct, 62);
    assert.equal(rec.buckets['claude-7d-fable'].usedPct, 21);
    assert.equal(rec.buckets['claude-7d-haiku'].usedPct, 7);
    assert.equal(rec.buckets['claude-5h'], undefined);

    const typoRun = spawnSync(process.execPath, [
      scriptPath,
      '--telemetry-dir', tmpDir,
      '--claude-typo', '10',
    ], { encoding: 'utf8', shell: false });
    assert.equal(typoRun.status, 1);
    assert.match(typoRun.stderr, /Unknown Claude flag/);

    const cliRejectCases = [
      { args: ['--telemetry-dir', tmpDir, '--claude-7d', 'bad', '--claude-7d', '62'], re: /Duplicate flag: --claude-7d/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-7d-fable', '10', '--claude-bucket', 'fable=20'], re: /Duplicate or colliding/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-bucket', 'fable=10', '--claude-bucket', 'FABLE=20'], re: /Duplicate or colliding/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-bucket', 'claude-7d=10', '--claude-7d', '20'], re: /Duplicate or colliding/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-7d', '62', '--antigravity'], re: /cannot be combined/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-7d', '62', '--stdin-json'], re: /cannot be combined/ },
      { args: ['--telemetry-dir', tmpDir, '--antigravity', '--stdin-json'], re: /Conflicting mode flags/ },
      { args: ['--telemetry-dir', tmpDir, '--claude', '--antigravity'], re: /Conflicting mode flags/ },
      { args: ['--telemetry-dir', '--claude-7d', '62'], re: /Missing value for flag --telemetry-dir/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-7d'], re: /Missing value for flag --claude-7d/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-7d', '-1'], re: /Out-of-range percentage/ },
      { args: ['--telemetry-dir', tmpDir, '--claude7d', '62'], re: /Unknown flag\(s\): --claude7d/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-bucket', 'claude-7d-=20'], re: /Invalid --claude-bucket/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-bucket', 'claude-7d-__proto__=20'], re: /Invalid --claude-bucket/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-bucket', 'fable-__proto__=20'], re: /Invalid --claude-bucket/ },
      { args: ['--telemetry-dir', tmpDir, '--claude-bucket', '___=20'], re: /Invalid --claude-bucket/ },
    ];
    for (const c of cliRejectCases) {
      const r = spawnSync(process.execPath, [scriptPath, ...c.args], { encoding: 'utf8', shell: false });
      assert.equal(r.status, 1, 'Expected exit 1 for ' + c.args.join(' '));
      assert.match(r.stderr, c.re, 'Unexpected stderr for ' + c.args.join(' ') + ': ' + r.stderr);
    }

    // --claude-statusline stays strictly fail-open exit 0 even with an unknown flag
    const statusFailOpen = spawnSync(process.execPath, [
      scriptPath,
      '--claude-statusline',
      '--telemetry-dir', tmpDir,
      '--unknown-future-flag',
    ], { input: '{}', encoding: 'utf8', shell: false });
    assert.equal(statusFailOpen.status, 0, statusFailOpen.stderr);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildSubscriptionQuotaCalibration isolates claude-7d-fable spend and leaves unmapped custom buckets uncalibrated', () => {
  const base = Date.parse('2026-12-21T00:00:00Z');
  const resetAt = '2026-12-27T00:00:00Z';
  const pricing = {
    loaded: true,
    models: {
      'claude-fable-5-2': { inputPer1M: 10, cacheWritePer1M: 0, cacheReadPer1M: 0, outputPer1M: 0, longCtxThreshold: null, longCtxMultiplier: 1 },
      'claude-opus-5-5': { inputPer1M: 100, cacheWritePer1M: 0, cacheReadPer1M: 0, outputPer1M: 0, longCtxThreshold: null, longCtxMultiplier: 1 },
      'claude-custom_v2-1': { inputPer1M: 20, cacheWritePer1M: 0, cacheReadPer1M: 0, outputPer1M: 0, longCtxThreshold: null, longCtxMultiplier: 1 },
    },
  };
  const turns = [
    { convId: 'c1', turnIdx: 1, tsMs: base + 1000, model: 'claude-fable-5-2', rawInput: 100000, cacheCreate: 0, cacheRead: 0, output: 0, ctx: 100000 },
    { convId: 'c1', turnIdx: 2, tsMs: base + 2000, model: 'claude-opus-5-5', rawInput: 100000, cacheCreate: 0, cacheRead: 0, output: 0, ctx: 100000 },
    { convId: 'c1', turnIdx: 3, tsMs: base + 3000, model: 'claude-custom_v2-1', rawInput: 100000, cacheCreate: 0, cacheRead: 0, output: 0, ctx: 100000 },
  ];
  const events = [
    { convId: 'c1', turnIdx: 1, tsMs: base + 1000, tier: '1a', model: 'claude-fable-5-2', uncached: 100000, cached: 0, ctx: 100000 },
    { convId: 'c1', turnIdx: 2, tsMs: base + 2000, tier: '1a', model: 'claude-opus-5-5', uncached: 100000, cached: 0, ctx: 100000 },
    { convId: 'c1', turnIdx: 3, tsMs: base + 3000, tier: '1a', model: 'claude-custom_v2-1', uncached: 100000, cached: 0, ctx: 100000 },
  ];
  const tree = { rootId: 'c1', source: 'claude', members: ['c1'], isGoverned: true, turns, events, prompts: [], compactions: [], sequentialMultiSlices: 0 };
  const evalFiltered = [{ tree, turns, events }];

  // When no claude-7d-fable snapshot exists, it is omitted
  const withoutFable = S.buildSubscriptionQuotaCalibration([tree], pricing, [
    { v: 1, ts: base, source: 'claude', buckets: { 'claude-7d': { usedPct: 30, remainingPct: 70, resetAt, disabled: false } } },
  ], {});
  assert.equal(withoutFable.buckets.find((b) => b.bucketId === 'claude-7d-fable'), undefined);

  // With claude-7d-fable, claude-7d-custom_v2, claude-7d, claude-custom, and invalid family keys
  const snaps = [
    {
      v: 1, ts: base, source: 'claude',
      buckets: {
        'claude-7d': { usedPct: 30, remainingPct: 70, resetAt, disabled: false },
        'claude-7d-fable': { usedPct: 10, remainingPct: 90, resetAt, disabled: false },
        'claude-7d-custom_v2': { usedPct: 15, remainingPct: 85, resetAt, disabled: false },
        'claude-7d-': { usedPct: 20, remainingPct: 80, resetAt, disabled: false },
        'claude-7d-__proto__': { usedPct: 20, remainingPct: 80, resetAt, disabled: false },
        'claude-7d-fable-__proto__': { usedPct: 20, remainingPct: 80, resetAt, disabled: false },
        'claude-7d-___': { usedPct: 20, remainingPct: 80, resetAt, disabled: false },
        'claude-custom': { usedPct: 50, remainingPct: 50, resetAt, disabled: false },
      },
    },
    {
      v: 1, ts: base + 5000, source: 'claude',
      buckets: {
        'claude-7d': { usedPct: 40, remainingPct: 60, resetAt, disabled: false },
        'claude-7d-fable': { usedPct: 20, remainingPct: 80, resetAt, disabled: false },
        'claude-7d-custom_v2': { usedPct: 25, remainingPct: 75, resetAt, disabled: false },
        'claude-7d-': { usedPct: 30, remainingPct: 70, resetAt, disabled: false },
        'claude-7d-__proto__': { usedPct: 30, remainingPct: 70, resetAt, disabled: false },
        'claude-7d-fable-__proto__': { usedPct: 30, remainingPct: 70, resetAt, disabled: false },
        'claude-7d-___': { usedPct: 30, remainingPct: 70, resetAt, disabled: false },
        'claude-custom': { usedPct: 60, remainingPct: 40, resetAt, disabled: false },
      },
    },
  ];
  const analytics = S.buildUsageEfficiencyAndModels(evalFiltered, {}, pricing, base, base + 10000, true, null, ['fable', 'custom_v2', '', '__proto__', '___', 'fable-__proto__']);
  assert.equal(Object.prototype.hasOwnProperty.call(analytics.poolTotals, 'claude:__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(analytics.poolTotals, 'claude:'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(analytics.poolTotals, 'claude:___'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(analytics.poolTotals, 'claude:fable-__proto__'), false);
  const cal = S.buildSubscriptionQuotaCalibration([tree], pricing, snaps, analytics.poolTotals, null);

  assert.equal(cal.buckets.find((b) => b.bucketId === 'claude-7d-'), undefined);
  assert.equal(cal.buckets.find((b) => b.bucketId === 'claude-7d-__proto__'), undefined);
  assert.equal(cal.buckets.find((b) => b.bucketId === 'claude-7d-fable-__proto__'), undefined);
  assert.equal(cal.buckets.find((b) => b.bucketId === 'claude-7d-___'), undefined);

  const customV2 = cal.buckets.find((b) => b.bucketId === 'claude-7d-custom_v2');
  assert.ok(customV2);
  assert.equal(customV2.pool, 'claude:custom_v2');
  assert.equal(customV2.calibrated, true);
  assert.equal(customV2.validIntervals, 1);
  assert.ok(Math.abs(customV2.pctPerUsd - 5) < 1e-9);
  assert.ok(Math.abs(customV2.windowActualUsd - 2) < 1e-9);
  assert.ok(Math.abs(customV2.windowSavedUsd - 2) < 1e-9);

  const fable = cal.buckets.find((b) => b.bucketId === 'claude-7d-fable');
  assert.ok(fable);
  assert.equal(fable.pool, 'claude:fable');
  assert.equal(fable.calibrated, true);
  assert.equal(fable.validIntervals, 1);
  assert.ok(Math.abs(fable.pctPerUsd - 10) < 1e-9);
  assert.ok(Math.abs(fable.impliedBudgetUsd - 10) < 1e-9);
  assert.ok(Math.abs(fable.windowActualUsd - 1) < 1e-9);
  assert.ok(Math.abs(fable.windowSavedUsd - 1) < 1e-9);
  assert.ok(Math.abs(fable.windowCostSavingsPct - 50) < 1e-9);
  assert.ok(Math.abs(fable.estimatedActualQuotaPts - 10) < 1e-9);
  assert.ok(Math.abs(fable.estimatedSavedQuotaPts - 10) < 1e-9);

  const overall7d = cal.buckets.find((b) => b.bucketId === 'claude-7d');
  assert.ok(overall7d);
  assert.equal(overall7d.pool, 'claude');
  assert.equal(overall7d.calibrated, true);
  assert.ok(Math.abs(overall7d.pctPerUsd - (10 / 13)) < 1e-9);
  assert.ok(Math.abs(overall7d.windowActualUsd - 13) < 1e-9);
  assert.ok(Math.abs(overall7d.windowSavedUsd - 13) < 1e-9);

  const custom = cal.buckets.find((b) => b.bucketId === 'claude-custom');
  assert.ok(custom);
  assert.equal(custom.pool, null);
  assert.equal(custom.calibrated, false);
  assert.equal(custom.validIntervals, 0);
  assert.equal(custom.pctPerUsd, null);
  assert.equal(custom.impliedBudgetUsd, null);
  assert.equal(custom.windowActualUsd, 0);
  assert.equal(custom.windowSavedUsd, 0);
  assert.equal(custom.windowCostSavingsPct, null);
  assert.equal(custom.estimatedActualQuotaPts, null);
  assert.equal(custom.estimatedSavedQuotaPts, null);
  assert.equal(custom.latestUsedPct, 60);

  // Direct call without poolTotals['claude:fable'] must NOT fall back to poolTotals['claude']
  const noFallback = S.buildSubscriptionQuotaCalibration([tree], pricing, snaps, { claude: { actualUsd: 11, savedUsd: 11, pricedTurns: 2 } }, null);
  const fableNoFb = noFallback.buckets.find((b) => b.bucketId === 'claude-7d-fable');
  assert.equal(fableNoFb.windowActualUsd, 0);
  assert.equal(fableNoFb.windowSavedUsd, 0);
  assert.equal(fableNoFb.windowCostSavingsPct, null);

  // buildSnapshotPayload wires extra Claude family poolTotals automatically
  const mockIndexer = {
    getTrees: () => [tree],
    getConversations: () => [{ convId: 'c1', rootId: 'c1', source: 'claude', projectId: 'p1', projectName: 'proj', turns: 2 }],
    getActiveConvIds: () => [],
    getTier2CalibrationStatus: () => null,
    getPricingConfig: () => pricing,
    getQuotaSnapshots: () => snaps,
    getVersion: () => 1,
    getReadStats: () => ({}),
    getIndexMeta: () => ({}),
  };
  const snapPayload = S.buildSnapshotPayload(
    mockIndexer,
    S.parseQueryParams(new URLSearchParams('cohort=all&window=all')),
    base + 10000,
  );
  const snapFable = snapPayload.subscriptionSavings.quotaCalibration.buckets.find((b) => b.bucketId === 'claude-7d-fable');
  assert.ok(snapFable);
  assert.equal(snapFable.calibrated, true);
  assert.ok(Math.abs(snapFable.windowActualUsd - 1) < 1e-9);
  assert.ok(Math.abs(snapFable.windowSavedUsd - 1) < 1e-9);
});

test('dashboard.ps1 -SnapshotQuota supports manual Claude weekly flags without invoking agy and validates args', (t) => {
  const { spawnSync } = require('child_process');
  const pwshProbe = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' });
  if (pwshProbe.error || pwshProbe.status !== 0) {
    t.skip('pwsh not available on PATH');
    return;
  }
  const QS = require('../dashboard/quota-snapshot');
  const ps1Path = path.resolve(__dirname, '..', 'dashboard.ps1');
  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-ps1-claude-'));
  try {
    const env = { ...process.env, TOKEN_GOVERNOR_TELEMETRY_DIR: tmpDir };
    const okRun = spawnSync('pwsh', [
      '-NoProfile', '-File', ps1Path,
      '-SnapshotQuota',
      '-Claude7d', '62',
      '-Claude7dFable', '21',
      '-ClaudeBucket', 'opus=14,sonnet=20',
      '-ClaudeResetAt', '2026-12-26T22:00:00Z',
    ], { env, encoding: 'utf8', shell: false });
    assert.equal(okRun.status, 0, (okRun.stdout || '') + (okRun.stderr || ''));
    const snapPath = path.join(tmpDir, QS.QUOTA_SNAPSHOTS_FILE);
    const lines = fs.readFileSync(snapPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.source, 'claude');
    assert.equal(rec.buckets['claude-7d'].usedPct, 62);
    assert.equal(rec.buckets['claude-7d'].resetAt, '2026-12-26T22:00:00Z');
    assert.equal(rec.buckets['claude-7d-fable'].usedPct, 21);
    assert.equal(rec.buckets['claude-7d-fable'].resetAt, '2026-12-26T22:00:00Z');
    assert.equal(rec.buckets['claude-7d-opus'].usedPct, 14);
    assert.equal(rec.buckets['claude-7d-opus'].resetAt, '2026-12-26T22:00:00Z');
    assert.equal(rec.buckets['claude-7d-sonnet'].usedPct, 20);
    assert.equal(rec.buckets['claude-7d-sonnet'].resetAt, '2026-12-26T22:00:00Z');
    assert.equal(rec.buckets['claude-5h'], undefined);

    const ps1RejectCases = [
      ['-SnapshotQuota', '-Claude7d', '105'],
      ['-SnapshotQuota', '-ClaudeBucket', 'opus=14,'],
      ['-SnapshotQuota', '-ClaudeBucket', ',opus=14'],
      ['-SnapshotQuota', '-ClaudeBucket', 'a=1,,b=2'],
      ['-SnapshotQuota', '-ClaudeBucket', ''],
      ['-Check', '-Claude7d', '50'],
      ['-Once', '-Claude7d', '50'],
      ['-Port', '47821', '-Claude7d', '50'],
      ['-NoOpen', '-Claude7d', '50'],
      ['-SnapshotQuota:$false', '-Claude7d', '50'],
    ];
    for (const args of ps1RejectCases) {
      const r = spawnSync('pwsh', ['-NoProfile', '-File', ps1Path, ...args], { env, encoding: 'utf8', shell: false });
      assert.notEqual(r.status, 0, 'Expected non-zero exit for: ' + args.join(' '));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
