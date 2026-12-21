'use strict';
// Token Governor dashboard: pure savings math (no I/O, zero dependencies).
// Implements Phase 2 B (GENERIC parsing, denial normalization, backfill
// pairing) and Phase 2 C (epochs, Tier 1a-1e, Tier 2, two-stage filtering,
// four metric modes, bucketed timeseries).

const PAGE_LINES = 800;
const PAGE_BYTES = 46080;
const MAX_BUCKETS = 1440;
const DEFAULT_BYTES_PER_TOKEN = 4.0;
const BPT_MIN = 3.2;
const BPT_MAX = 4.8;
const BPT_MIN_PAIRS = 10;
const DEFAULT_BYTES_PER_LINE = 63.0;
const ROLE_MAX_SPAN = Object.freeze({ coord: 600, sub: 800 });
const ROLE_MAX_BYTES = Object.freeze({ coord: 32000, sub: 36000 });
const MODE1_WEIGHTS = Object.freeze({ uncached: 1.0, cached: 0.10, cachedAlt: 0.25, output: 1.0, retryOutput: 3.0 });
const COLD_CTX_LIMIT = 60000;
const COLD_READ_TOKENS = 45000;
const COLD_READ_BYTES = 160000;
const TIER2_MIN_TURNS = 6;
const TIER2_MIN_CUM_CTX = 120000;
const PEAK_CEILING = 135000;
const BINARY_FALLBACK_TOKENS = 258;
const COMPACT_PREFIX = '# Resuming from a compaction';
const UNASSIGNED = Object.freeze({ projId: 'unassigned', projName: 'General / No Workspace' });

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.svgz', '.heic']);
const MEDIA_EXTS = new Set(['.pdf', '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.mov', '.m4a', '.flac', '.avi', '.mkv']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'Read']);

const TS_HEADER_RE = /^(?:Created At:[^\r\n]*\r?\nCompleted At:[^\r\n]*\r?\n)+/;
const NO_EOL_RE = /\r?\n\(no newline at end of file\)\r?$/;
const SHOWING_RE = /^Showing lines (\d+)-(\d+) of (\d+)/;
const PARTIAL_RE = /^Partial read \(lines (\d+)-(\d+) of (\d+)\)\. Showing bytes (\d+)-(\d+) of (\d+)([^\r\n]*)/;
const WRAPPER_RE = /^(?:Encountered error in (?:step|tool) execution|Hook denied tool execution|tool call denied by pre-tool hook):\s*/i;
const DENY_DUP_RE = /Identical content \(.+?, SHA-256 ([0-9a-f]{8}), unchanged on disk\)[^]*?step (\d+|earlier|in-flight)/;
const DENY_RANGE_RE = /([^\r\n:\\/]+) is (\d+) bytes \((\d+) lines\)\. Pass both StartLine and EndLine \(max (\d+)-line span/;
const CLAUDE_DENY_RANGE_RE = /(?:\[token-governor\]\s*)?([^\r\n:\\/]+) is (\d+) bytes \((\d+) lines\)\. Pass explicit offset and limit \(max (\d+)-line span/;
// The Claude hook's range label may itself contain parentheses, e.g.
// "lines 1-30 (offset: 1, limit: 30)", so match lazily up to the fixed
// ", SHA-256 <sha8>, unchanged on disk) is already in" suffix.
const CLAUDE_DENY_DUP_RE = /(?:\[token-governor\]\s*)?Identical content for ([^\r\n]+?) \(([^\r\n]*?), SHA-256 ([0-9a-f]{8}), unchanged on disk\) is already in (?:flight or )?active context/i;
const CLAUDE_TOOL_USE_ERROR_OPEN_RE = /^<tool_use_error>\s*/i;
const CLAUDE_TOOL_USE_ERROR_CLOSE_RE = /\s*<\/tool_use_error>$/i;
const CLAUDE_HOOK_ERROR_PREFIX_RE = /^PreToolUse:Read hook error:\s*/i;
const SYS_REMINDER_OPEN = '<system-reminder>';
const SYS_REMINDER_CLOSE = '</system-reminder>';
const CLAUDE_LINE_NUM_RE = /(?:^|\n)\s*(\d+)(?:\t|\u2192)/g;
const CLAUDE_AGENT_ID_RE = /(?:\\?"?agent_?Id\\?"?\s*[:=]\s*\\?"?|agentId:\s*)([A-Za-z0-9._-]{1,64})/i;
const CONV_ID_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/;

function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function parseTsMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return NaN;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
}

// ---------------------------------------------------------------------------
// B.1 GENERIC parsing

function stripTimestampHeaders(content) {
  if (typeof content !== 'string') return '';
  return content.replace(TS_HEADER_RE, '');
}

// Some hosts wrap tool output as {"output":"..."}; unwrap when present.
function unwrapOutputJson(body) {
  if (typeof body !== 'string' || !body.startsWith('{"output":')) return body;
  try {
    const o = JSON.parse(body);
    if (o && typeof o.output === 'string') return o.output;
  } catch { /* keep raw */ }
  return body;
}

// Sum of byte lengths of the "1: ".."N: " line prefixes, O(log10 N).
function totalLinePrefixBytes(n) {
  n = Math.floor(num(n));
  if (n <= 0) return 0;
  let sum = 0;
  let lo = 1;
  let digits = 1;
  while (lo <= n) {
    const hi = Math.min(n, lo * 10 - 1);
    sum += (hi - lo + 1) * (digits + 2);
    lo *= 10;
    digits += 1;
  }
  return sum;
}

// Parse a read_file GENERIC record body. req = { startLine, endLine } (requested).
function parseGenericRead(content, req = {}) {
  const afterTs = unwrapOutputJson(stripTimestampHeaders(content));
  const body = afterTs.replace(NO_EOL_RE, '');
  const nl = body.indexOf('\n');
  const statusLine = (nl >= 0 ? body.slice(0, nl) : body).replace(/\r$/, '');
  const out = {
    ok: false,
    kind: null,
    statusStart: null,
    statusEnd: null,
    total: null,
    startByte: 0,
    endByte: null,
    rangeBytes: null,
    prefixedBodyBytes: 0,
    X_ret: null,
    Y_ret: null,
    returnedLines: 0,
    isByteTruncatedPartial: false,
    bodyAfterTimestamps: afterTs,
  };
  let m = SHOWING_RE.exec(statusLine);
  if (m) {
    out.kind = 'showing';
    out.statusStart = Number(m[1]);
    out.statusEnd = Number(m[2]);
    out.total = Number(m[3]);
  } else if ((m = PARTIAL_RE.exec(statusLine))) {
    out.kind = 'partial';
    out.statusStart = Number(m[1]);
    out.statusEnd = Number(m[2]);
    out.total = Number(m[3]);
    out.startByte = Number(m[4]);
    out.endByte = Number(m[5]);
    out.rangeBytes = Number(m[6]);
    out.isByteTruncatedPartial = out.endByte < out.rangeBytes;
  } else {
    return out;
  }
  out.ok = true;
  const bodyAfterStatusLine = nl >= 0 ? body.slice(nl + 1) : '';
  out.prefixedBodyBytes = Buffer.byteLength(bodyAfterStatusLine, 'utf8');
  const X_req = num(req.startLine, out.statusStart);
  const Y_req = num(req.endLine, out.statusEnd);
  const matches = [...bodyAfterStatusLine.matchAll(/(?:^|\n)(\d+): /g)];
  if (matches.length > 0) {
    const firstNum = Number(matches[0][1]);
    const lastNum = Number(matches[matches.length - 1][1]);
    out.X_ret = (!/^\d+: /.test(bodyAfterStatusLine) && out.startByte > 0) ? Math.max(X_req, firstNum - 1) : firstNum;
    out.Y_ret = lastNum;
    out.returnedLines = out.Y_ret - out.X_ret + 1;
  } else {
    out.X_ret = Y_req;
    out.Y_ret = Y_req;
    out.returnedLines = bodyAfterStatusLine.length > 0 ? 1 : 0;
  }
  return out;
}

function stripSystemReminders(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!/<system-reminder>/i.test(text)) return text;
  const lower = /[A-Z]/.test(text)
    ? text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
    : text;

  const len = text.length;
  let start = 0;
  let stripped = false;

  while (start < len) {
    let p = start;
    while (p < len && (text[p] === ' ' || text[p] === '\t' || text[p] === '\r' || text[p] === '\n')) p++;
    if (!lower.startsWith(SYS_REMINDER_OPEN, p)) break;
    const closeIdx = lower.indexOf(SYS_REMINDER_CLOSE, p + SYS_REMINDER_OPEN.length);
    if (closeIdx < 0) break;
    let afterClose = closeIdx + SYS_REMINDER_CLOSE.length;
    while (afterClose < len && (text[afterClose] === ' ' || text[afterClose] === '\t')) afterClose++;
    if (afterClose < len && text[afterClose] !== '\n' && text[afterClose] !== '\r') break;
    start = afterClose;
    stripped = true;
  }

  let end = len;
  while (end > start) {
    let q = end;
    while (q > start && (text[q - 1] === ' ' || text[q - 1] === '\t' || text[q - 1] === '\r' || text[q - 1] === '\n')) q--;
    const closePos = q - SYS_REMINDER_CLOSE.length;
    if (closePos < start + SYS_REMINDER_OPEN.length) break;
    if (!lower.startsWith(SYS_REMINDER_CLOSE, closePos)) break;
    const openPos = lower.lastIndexOf(SYS_REMINDER_OPEN, closePos - 1);
    if (openPos < start) break;
    if (lower.indexOf(SYS_REMINDER_CLOSE, openPos + SYS_REMINDER_OPEN.length) !== closePos) break;
    let lineStart = openPos;
    while (lineStart > start && (text[lineStart - 1] === ' ' || text[lineStart - 1] === '\t')) lineStart--;
    if (lineStart > start && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') break;
    end = lineStart;
    stripped = true;
  }

  if (!stripped) return text;
  let s = start;
  while (s < end && (text[s] === '\r' || text[s] === '\n')) s++;
  let e = end;
  let nlCount = 0;
  let firstTrailingNl = end;
  while (e > s) {
    if (text[e - 1] === '\n') {
      nlCount++;
      e--;
      if (e > s && text[e - 1] === '\r') e--;
      firstTrailingNl = e;
    } else {
      break;
    }
  }
  const out = nlCount >= 2 ? text.slice(s, firstTrailingNl) + '\n' : text.slice(s, end);
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') return out;
  }
  return '';
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const b of content) {
      if (typeof b === 'string') parts.push(b);
      else if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
    return parts.join('\n');
  }
  return '';
}

function containsTokenGovernor(v) {
  if (typeof v === 'string') return v.includes('[token-governor]');
  if (Array.isArray(v)) {
    for (const item of v) {
      if (containsTokenGovernor(item)) return true;
    }
  } else if (v && typeof v === 'object') {
    if (typeof v.text === 'string' && v.text.includes('[token-governor]')) return true;
    if (typeof v.content === 'string' && v.content.includes('[token-governor]')) return true;
  }
  return false;
}

function hasNonEmptyUserText(message) {
  if (!message || typeof message !== 'object') return false;
  const c = message.content;
  if (typeof c === 'string') return c.trim().length > 0;
  if (Array.isArray(c)) {
    for (const b of c) {
      if (typeof b === 'string' && b.trim().length > 0) return true;
      if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0) {
        return true;
      }
    }
  }
  return false;
}

function parseClaudeRead(contentText, toolUseResult, req = {}) {
  if (contentText && typeof contentText === 'object' && !Array.isArray(contentText) && contentText._parsed) {
    return { ...contentText._parsed };
  }
  const rawText = typeof contentText === 'string' ? contentText : extractToolResultText(contentText);
  const strippedContent = stripSystemReminders(rawText);
  if (toolUseResult && typeof toolUseResult === 'object' && toolUseResult.file && typeof toolUseResult.file === 'object' && num(toolUseResult.file.numLines, 0) > 0) {
    const f = toolUseResult.file;
    const X_ret = Math.max(1, num(f.startLine, req && req.startLine ? req.startLine : 1));
    const returnedLines = num(f.numLines, 0);
    const Y_ret = X_ret + returnedLines - 1;
    const total = Math.max(Y_ret, num(f.totalLines, Y_ret));
    const totalKnown = num(f.totalLines, 0) > 0;
    let prefixedBodyBytes = 0;
    if (strippedContent.length > 0) {
      prefixedBodyBytes = Buffer.byteLength(strippedContent, 'utf8');
    } else if (typeof f.content === 'string') {
      prefixedBodyBytes = Buffer.byteLength(f.content, 'utf8') + totalLinePrefixBytes(Y_ret) - totalLinePrefixBytes(X_ret - 1);
    }
    return {
      ok: true,
      kind: 'claude_read',
      statusStart: X_ret,
      statusEnd: Y_ret,
      total,
      totalKnown,
      startByte: 0,
      endByte: null,
      rangeBytes: null,
      prefixedBodyBytes,
      X_ret,
      Y_ret,
      returnedLines,
      isByteTruncatedPartial: false,
    };
  }
  const matches = [...strippedContent.matchAll(CLAUDE_LINE_NUM_RE)];
  if (matches.length > 0) {
    const X_ret = Number(matches[0][1]);
    const Y_ret = Number(matches[matches.length - 1][1]);
    const returnedLines = Math.max(1, Y_ret - X_ret + 1);
    const total = Math.max(Y_ret, num(req && req.totalLines, 0));
    // Without file metadata the last returned line is not the end of the
    // file, so the total is only known when the caller supplies it.
    const totalKnown = num(req && req.totalLines, 0) > 0;
    const prefixedBodyBytes = Buffer.byteLength(strippedContent, 'utf8');
    return {
      ok: true,
      kind: 'claude_read',
      statusStart: X_ret,
      statusEnd: Y_ret,
      total,
      totalKnown,
      startByte: 0,
      endByte: null,
      rangeBytes: null,
      prefixedBodyBytes,
      X_ret,
      Y_ret,
      returnedLines,
      isByteTruncatedPartial: false,
    };
  }
  return {
    ok: false,
    kind: null,
    statusStart: null,
    statusEnd: null,
    total: null,
    startByte: 0,
    endByte: null,
    rangeBytes: null,
    prefixedBodyBytes: 0,
    X_ret: null,
    Y_ret: null,
    returnedLines: 0,
    isByteTruncatedPartial: false,
  };
}

function isSaturated(r) {
  return r.returnedLines >= PAGE_LINES || r.prefixedBodyBytes >= PAGE_BYTES || !!r.isByteTruncatedPartial;
}

// ---------------------------------------------------------------------------
// B.2 Denial normalization

function stripErrorWrappers(text) {
  let s = typeof text === 'string' ? text.trim() : '';
  for (let guard = 0; guard < 8; guard++) {
    const before = s;
    while (WRAPPER_RE.test(s)) s = s.replace(WRAPPER_RE, '').trim();
    // Claude Code wrappers: <tool_use_error>...</tool_use_error> and a
    // leading "PreToolUse:Read hook error:" prefix (never emitted by Antigravity).
    s = s.replace(CLAUDE_TOOL_USE_ERROR_OPEN_RE, '').replace(CLAUDE_TOOL_USE_ERROR_CLOSE_RE, '').trim();
    s = s.replace(CLAUDE_HOOK_ERROR_PREFIX_RE, '').trim();
    if (s === before) break;
  }
  return s;
}

// Normalize a Claude Read `pages` argument the same way the Claude hook's
// parsePagesOption does ("2" -> "2-2", "1 - 5" -> "1-5"); missing or empty
// -> ''. Unparseable values are kept trimmed so they only match themselves.
function normalizeReadPages(raw) {
  if (raw === undefined || raw === null) return '';
  const s = String(raw).trim();
  if (s === '') return '';
  const m = /^(\d{1,6})(?:\s*-\s*(\d{1,6}))?$/.exec(s);
  if (!m) return 'invalid:' + s.slice(0, 64);
  const p1 = Number(m[1]);
  const p2 = m[2] !== undefined ? Number(m[2]) : p1;
  if (!(p1 >= 1 && p2 >= p1)) return 'invalid:' + s.slice(0, 64);
  return p1 + '-' + p2;
}

function normalizeDenial(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const bodyAfterTimestamps = stripTimestampHeaders(typeof rec.content === 'string' ? rec.content : '');
  const rawErr = (typeof rec.error === 'string' && rec.error) ? rec.error : bodyAfterTimestamps;
  const text = stripErrorWrappers(rawErr);
  const denyMsgBytes = Buffer.byteLength(text, 'utf8');
  let m = DENY_DUP_RE.exec(text);
  if (m) {
    const step = /^\d+$/.test(m[2]) ? Number(m[2]) : m[2];
    return { kind: 'deny_dup', sha8: m[1], citedStep: step, denyMsgBytes, text };
  }
  m = CLAUDE_DENY_DUP_RE.exec(text);
  if (m) {
    return { kind: 'deny_dup', sha8: m[3].toLowerCase(), citedStep: 'earlier', denyMsgBytes, text };
  }
  m = DENY_RANGE_RE.exec(text);
  if (m) {
    return {
      kind: 'deny_range',
      fileName: m[1].trim(),
      fullBytes: Number(m[2]),
      totalLines: Number(m[3]),
      maxSpan: Number(m[4]),
      denyMsgBytes,
      text,
    };
  }
  m = CLAUDE_DENY_RANGE_RE.exec(text);
  if (m) {
    return {
      kind: 'deny_range',
      fileName: m[1].replace(/^.*\[token-governor\]\s*/i, '').replace(/^<tool_use_error>\s*/i, '').trim(),
      fullBytes: Number(m[2]),
      totalLines: Number(m[3]),
      maxSpan: Number(m[4]),
      denyMsgBytes,
      text,
    };
  }
  return null;
}

// fullPrefixedBytes per B.2 confirm_read rules (a) -> (b) -> (c).
function fullPrefixedBytesFor(p) {
  const total = num(p.total, 0);
  if (p.kind === 'partial' && num(p.X_req) === 1 && num(p.Y_req) === total && num(p.rangeBytes, 0) > 0) {
    return { value: p.rangeBytes, source: 'a' };
  }
  if (p.fullBytes !== null && p.fullBytes !== undefined && num(p.fullBytes, -1) >= 0 && total > 0) {
    return { value: p.fullBytes + totalLinePrefixBytes(total), source: 'b' };
  }
  const maxSpan = num(p.roleMaxSpan, ROLE_MAX_SPAN.coord);
  if (total > maxSpan && num(p.prefixedBodyBytes, 0) > 0) {
    return { value: Math.round(p.prefixedBodyBytes * (total / Math.max(1, p.returnedLines))), source: 'c' };
  }
  return { value: null, source: null };
}

// ---------------------------------------------------------------------------
// C.1 Epochs

function isClaudeCompactBoundary(rec) {
  return !!rec && rec.type === 'system' && rec.subtype === 'compact_boundary';
}

function isClaudeCompactSummary(rec) {
  return !!rec && rec.type === 'user' && rec.isCompactSummary === true;
}

function isEpochBoundary(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.type === 'CHECKPOINT' && rec.source === 'SYSTEM' &&
    typeof rec.content === 'string' && rec.content.startsWith(COMPACT_PREFIX)) {
    return true;
  }
  return isClaudeCompactBoundary(rec) || isClaudeCompactSummary(rec);
}

function assignEpochs(records) {
  const out = new Array(records.length);
  let e = 0;
  let sawClaudeBoundary = false;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec && rec.type === 'assistant') {
      sawClaudeBoundary = false;
    }
    if (isClaudeCompactBoundary(rec)) {
      e += 1;
      sawClaudeBoundary = true;
    } else if (isClaudeCompactSummary(rec)) {
      if (!sawClaudeBoundary) e += 1;
      sawClaudeBoundary = false;
    } else if (isEpochBoundary(rec)) {
      e += 1;
      sawClaudeBoundary = false;
    }
    out[i] = e;
  }
  return out;
}

function estimateBytesPerToken(pairs) {
  if (!Array.isArray(pairs) || pairs.length < BPT_MIN_PAIRS) return DEFAULT_BYTES_PER_TOKEN;
  let b = 0;
  let t = 0;
  for (const p of pairs) {
    if (p && p.bytes > 0 && p.tokens > 0) { b += p.bytes; t += p.tokens; }
  }
  if (t <= 0) return DEFAULT_BYTES_PER_TOKEN;
  return Math.min(BPT_MAX, Math.max(BPT_MIN, b / t));
}

// ---------------------------------------------------------------------------
// Path helpers (pure, platform-neutral)

function normalizeTargetPath(p) {
  if (typeof p !== 'string' || !p) return '';
  let s = p.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(s) || s.startsWith('//')) s = s.toLowerCase();
  return s.replace(/\/+$/, '');
}

function extOf(p) {
  const s = String(p || '');
  const base = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i).toLowerCase() : '';
}

function baseNameOf(p) {
  const s = String(p || '');
  return s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1);
}

// ---------------------------------------------------------------------------
// Conversation analysis

// Build turns + paired reads from raw transcript records. Zero disk opens.
function extractConversation(records, opts = {}) {
  const role = opts.role === 'sub' ? 'sub' : 'coord';
  const epochs = assignEpochs(records);
  const turns = [];
  const reads = [];
  const childRefs = new Set();
  const childTypes = {};
  const childSpawnCtx = {};
  const userInputRecIdxs = [];
  const userPromptEntries = [];
  let pending = [];
  const claudeTurnsByKey = new Map();
  const claudeUsageByTurn = new Map();
  const pendingById = new Map();
  const claudePendingNoId = [];
  const seenClaudeToolUseIds = new Set();
  let userPrompts = 0;
  let hasTokenGovernorSystemNotice = false;
  let currentTurn = null;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || typeof rec !== 'object') continue;
    if (rec.type === 'USER_INPUT') {
      userPrompts += 1;
      userInputRecIdxs.push(i);
      userPromptEntries.push({ recIdx: i, tsMs: parseTsMs(rec.created_at || rec.timestamp) });
    }
    if (rec.type === 'SYSTEM_MESSAGE' && typeof rec.content === 'string' && rec.content.includes('[token-governor]')) {
      hasTokenGovernorSystemNotice = true;
    }
    if (rec.type === 'tg_notice' || rec._tgNotice === true) {
      hasTokenGovernorSystemNotice = true;
      if (rec.type === 'tg_notice') continue;
    }
    if (rec.type === 'attachment') {
      if (rec.attachment && rec.attachment.type === 'hook_additional_context' && containsTokenGovernor(rec.attachment.content)) {
        hasTokenGovernorSystemNotice = true;
      }
      continue;
    }
    if (rec.type === 'system') {
      if (containsTokenGovernor(rec.content) || containsTokenGovernor(rec.hookAdditionalContext)) {
        hasTokenGovernorSystemNotice = true;
      }
      continue;
    }
    if (rec.type === 'assistant') {
      const msg = rec.message && typeof rec.message === 'object' ? rec.message : null;
      const rawModel = (msg && typeof msg.model === 'string' && msg.model.trim())
        ? msg.model
        : (typeof rec.model === 'string' ? rec.model : '');
      const cleanModel = rawModel.trim().slice(0, 120);
      const rawKey = (msg && typeof msg.id === 'string' && msg.id) ||
        (typeof rec.msgId === 'string' && rec.msgId) ||
        (typeof rec.requestId === 'string' && rec.requestId) ||
        '';
      const mapKey = rawKey ? (epochs[i] + '|' + rawKey) : '';
      let turn = mapKey ? claudeTurnsByKey.get(mapKey) : null;
      const ts = parseTsMs(rec.timestamp || rec.created_at);
      if (!turn) {
        turn = {
          idx: turns.length,
          recIdx: i,
          stepIndex: i,
          tsMs: ts,
          epoch: epochs[i],
          model: cleanModel,
          rawInput: 0,
          cacheCreate: 0,
          input: 0,
          cacheRead: 0,
          output: 0,
          ctx: 0,
          calls: [],
          results: [],
          hasSubagentSpawn: false,
        };
        turns.push(turn);
        claudeUsageByTurn.set(turn, { rawIn: 0, cacheCreate: 0, cacheRead: 0, output: 0 });
        if (mapKey) claudeTurnsByKey.set(mapKey, turn);
      } else {
        if (!Number.isFinite(turn.tsMs) && Number.isFinite(ts)) {
          turn.tsMs = ts;
        }
        if (!turn.model && cleanModel) {
          turn.model = cleanModel;
        }
      }
      const u = (msg && msg.usage && typeof msg.usage === 'object')
        ? msg.usage
        : (rec.usage && typeof rec.usage === 'object' ? rec.usage : null);
      if (u) {
        const st = claudeUsageByTurn.get(turn);
        st.rawIn = Math.max(st.rawIn, num(u.input_tokens));
        st.cacheCreate = Math.max(st.cacheCreate, num(u.cache_creation_input_tokens));
        st.cacheRead = Math.max(st.cacheRead, num(u.cache_read_input_tokens));
        st.output = Math.max(st.output, num(u.output_tokens));
        turn.rawInput = st.rawIn;
        turn.cacheCreate = st.cacheCreate;
        turn.input = st.rawIn + st.cacheCreate;
        turn.cacheRead = st.cacheRead;
        turn.output = st.output;
        turn.ctx = turn.input + turn.cacheRead;
      }
      const rawToolUses = Array.isArray(rec.toolUses)
        ? rec.toolUses
        : (msg && Array.isArray(msg.content) ? msg.content.filter((b) => b && b.type === 'tool_use') : []);
      for (const b of rawToolUses) {
        if (!b || typeof b !== 'object') continue;
        const callId = typeof b.id === 'string' ? b.id.trim() : '';
        if (callId) {
          if (seenClaudeToolUseIds.has(callId)) continue;
          seenClaudeToolUseIds.add(callId);
        }
        const name = typeof b.name === 'string' ? b.name : '';
        const rawArgs = b.args && typeof b.args === 'object'
          ? b.args
          : (b.input && typeof b.input === 'object' ? b.input : {});
        const call = { name, args: rawArgs, callId };
        const ci = turn.calls.length;
        turn.calls.push(call);
        const item = { call, ci, turn };
        if (callId) pendingById.set(callId, item);
        else claudePendingNoId.push(item);
      }
      continue;
    }
    if (rec.type === 'user') {
      if (containsTokenGovernor(rec.hookText)) {
        hasTokenGovernorSystemNotice = true;
      }
      const msg = rec.message && typeof rec.message === 'object' ? rec.message : null;
      const isCompactTr = Array.isArray(rec.toolResults);
      const trList = isCompactTr
        ? rec.toolResults
        : (msg && Array.isArray(msg.content) ? msg.content.filter((b) => b && b.type === 'tool_result') : []);
      if (trList.length === 0) {
        const isPrompt = rec.isUserPrompt === true ||
          (!rec.isMeta && !rec.isCompactSummary && !rec.isVisibleInTranscriptOnly && hasNonEmptyUserText(msg));
        if (isPrompt) {
          userPrompts += 1;
          userInputRecIdxs.push(i);
          userPromptEntries.push({ recIdx: i, tsMs: parseTsMs(rec.timestamp || rec.created_at) });
        }
        continue;
      }
      const matchedPairs = trList.map((tr) => {
        const tid = tr && typeof tr.tool_use_id === 'string' ? tr.tool_use_id.trim() : '';
        let p = null;
        if (tid && pendingById.has(tid)) {
          p = pendingById.get(tid);
          pendingById.delete(tid);
        } else if (!tid && claudePendingNoId.length > 0) {
          p = claudePendingNoId.shift();
        }
        return { tr, tid, p };
      });
      const readPairCount = matchedPairs.filter((x) => x.p && x.p.call.name === 'Read').length;
      const agentPairCount = matchedPairs.filter((x) => x.p && (x.p.call.name === 'Agent' || x.p.call.name === 'Task')).length;
      for (const { tr, tid, p } of matchedPairs) {
        if (!p || !tr) continue;
        const compactItem = isCompactTr || tr._compact === true || typeof tr.resBytes === 'number';
        const isError = tr.is_error === true;
        const text = compactItem
          ? (typeof tr.denialText === 'string' ? tr.denialText : '')
          : extractToolResultText(tr.content);
        const resBytes = compactItem ? num(tr.resBytes, 0) : Buffer.byteLength(text, 'utf8');
        let trToolUseResult = null;
        if (!compactItem) {
          if (tr.toolUseResult && typeof tr.toolUseResult === 'object') {
            trToolUseResult = tr.toolUseResult;
          } else if (rec.toolUseResult && typeof rec.toolUseResult === 'object') {
            if (trList.length === 1) trToolUseResult = rec.toolUseResult;
            else if (p.call.name === 'Read' && readPairCount === 1 && rec.toolUseResult.file) trToolUseResult = rec.toolUseResult;
            else if ((p.call.name === 'Agent' || p.call.name === 'Task') && agentPairCount === 1 && (rec.toolUseResult.agentId || rec.toolUseResult.agent_id)) trToolUseResult = rec.toolUseResult;
          }
        }
        const preParsed = compactItem
          ? (tr.readParsed || null)
          : (tr.content && typeof tr.content === 'object' && !Array.isArray(tr.content) && tr.content._parsed ? tr.content._parsed : null);
        const preAgentId = compactItem && typeof tr.agentId === 'string' ? tr.agentId : '';

        const result = { recIdx: i, name: p.call.name, bytes: resBytes, status: isError ? 'ERROR' : 'SUCCESS', read: null };
        p.turn.results.push(result);

        if (!isError && (p.call.name === 'Agent' || p.call.name === 'Task')) {
          p.turn.hasSubagentSpawn = true;
          const typeName = safeTypeName(p.call.args.subagent_type);
          const agentId = preAgentId || extractClaudeAgentId(trToolUseResult, text);
          const childConvId = agentId ? makeClaudeSubagentConvId(opts.convId, agentId) : '';
          if (childConvId) {
            childRefs.add(childConvId);
            if (typeName && !childTypes[childConvId]) childTypes[childConvId] = typeName;
            if (!Number.isFinite(childSpawnCtx[childConvId])) childSpawnCtx[childConvId] = p.turn.ctx;
          }
        }
        if (p.call.name !== 'Read') continue;
        const a = p.call.args;
        const targetPath = typeof a.file_path === 'string' ? a.file_path : '';
        const hasOffset = a.offset !== undefined && a.offset !== null;
        const hasLimit = a.limit !== undefined && a.limit !== null && num(a.limit, 0) > 0;
        const X_req = hasLimit
          ? (hasOffset ? Math.max(1, num(a.offset, 1)) : 1)
          : (hasOffset ? Math.max(1, num(a.offset, 1)) : null);
        const Y_req = hasLimit ? (X_req + num(a.limit) - 1) : null;
        const bounded = hasLimit;
        const read = {
          recIdx: i,
          turnIdx: p.turn.idx,
          stepIndex: i,
          plannerStep: p.turn.stepIndex,
          callId: p.call.callId || tid,
          tsMs: parseTsMs(rec.timestamp || rec.created_at),
          epoch: epochs[i],
          targetPath,
          fileKey: normalizeTargetPath(targetPath),
          ext: extOf(targetPath),
          X_req,
          Y_req,
          byteOffReq: 0,
          pages: normalizeReadPages(a.pages),
          bounded,
          outcome: 'other',
          parsed: null,
          denial: null,
        };
        // Only error results (raw is_error === true, or a compacted record that
        // carries denialText, which the indexer stores for is_error only) can be
        // hook denials. A successful Read of a file whose body merely quotes the
        // denial wording must never be classified as a denial.
        const denialEligible = isError || (compactItem && typeof tr.denialText === 'string' && tr.denialText.length > 0);
        const denial = (text && denialEligible)
          ? normalizeDenial({ content: text })
          : null;
        if (denial) {
          read.outcome = denial.kind;
          read.denial = denial;
        } else if (!isError) {
          const parsed = preParsed
            ? { ...preParsed }
            : (compactItem ? { ok: false } : parseClaudeRead(text, trToolUseResult, { startLine: X_req, endLine: Y_req }));
          if (parsed && parsed.ok) {
            read.outcome = 'read';
            read.parsed = parsed;
          } else {
            read.outcome = 'read_raw';
          }
        }
        result.read = read;
        reads.push(read);
      }
      continue;
    }
    if (rec.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      const rawIn = num(rec.input_tokens);
      const cleanModel = typeof rec.model === 'string' ? rec.model.trim().slice(0, 120) : '';
      currentTurn = {
        idx: turns.length,
        recIdx: i,
        stepIndex: num(rec.step_index, i),
        tsMs: parseTsMs(rec.created_at),
        epoch: epochs[i],
        model: cleanModel,
        rawInput: rawIn,
        cacheCreate: 0,
        input: rawIn,
        cacheRead: num(rec.cache_read_tokens),
        output: num(rec.output_tokens),
        calls: calls.map((c) => {
          const rawId = c && (c.id || c.call_id || c.callId || c.tool_call_id || '');
          return {
            name: c && typeof c.name === 'string' ? c.name : '',
            args: c && c.args && typeof c.args === 'object' ? c.args : {},
            callId: typeof rawId === 'string' ? rawId.trim() : '',
          };
        }),
        results: [],
        hasSubagentSpawn: false,
      };
      currentTurn.ctx = currentTurn.input + currentTurn.cacheRead;
      turns.push(currentTurn);
      pending = currentTurn.calls.map((c, ci) => ({ call: c, ci, turn: currentTurn }));
      // manage_subagents.ConversationIds holds real child ids; never scrape
      // free-text args (Prompt etc.), which may mention unrelated UUIDs.
      for (const c of currentTurn.calls) {
        if (isManageSubagentCall(c.name) && Array.isArray(c.args.ConversationIds)) {
          for (const v of c.args.ConversationIds) {
            const u = typeof v === 'string' ? exactUuid(v) : '';
            if (u) childRefs.add(u);
          }
        }
      }
      continue;
    }
    if (rec.type === 'GENERIC') {
      const rawRecId = rec.tool_call_id || rec.call_id || rec.callId || '';
      const recCallId = typeof rawRecId === 'string' ? rawRecId.trim() : '';
      let p = null;
      if (recCallId) {
        const matchIdx = pending.findIndex((item) => item.call.callId === recCallId);
        if (matchIdx >= 0) p = pending.splice(matchIdx, 1)[0];
      }
      if (!p) p = pending.shift();
      if (!p) continue;
      const content = typeof rec.content === 'string' ? rec.content : '';
      const resBytes = Buffer.byteLength(stripTimestampHeaders(content), 'utf8');
      const result = { recIdx: i, name: p.call.name, bytes: resBytes, status: rec.status, read: null };
      p.turn.results.push(result);
      if (rec.status !== 'ERROR' && isInvokeSubagentCall(p.call.name)) {
        p.turn.hasSubagentSpawn = true;
        const typeName = safeTypeName(p.call.args.TypeName);
        for (const u of conversationIdFields(content)) {
          childRefs.add(u);
          if (typeName && !childTypes[u]) childTypes[u] = typeName;
          if (!Number.isFinite(childSpawnCtx[u])) childSpawnCtx[u] = p.turn.ctx;
        }
      }
      if (!READ_TOOLS.has(p.call.name)) continue;
      const a = p.call.args;
      const targetPath = typeof a.Path === 'string' ? a.Path : (typeof a.AbsolutePath === 'string' ? a.AbsolutePath : '');
      const hasStart = a.StartLine !== undefined && a.StartLine !== null;
      const hasEnd = a.EndLine !== undefined && a.EndLine !== null;
      const read = {
        recIdx: i,
        turnIdx: p.turn.idx,
        stepIndex: num(rec.step_index, i),
        plannerStep: p.turn.stepIndex,
        callId: p.call.callId || recCallId,
        tsMs: parseTsMs(rec.created_at),
        epoch: epochs[i],
        targetPath,
        fileKey: normalizeTargetPath(targetPath),
        ext: extOf(targetPath),
        X_req: hasStart ? num(a.StartLine) : null,
        Y_req: hasEnd ? num(a.EndLine) : null,
        byteOffReq: num(a.ByteOffset, 0),
        bounded: hasStart && hasEnd,
        outcome: 'other',
        parsed: null,
        denial: null,
      };
      const denial = (rec.status === 'ERROR' || typeof rec.error === 'string' || WRAPPER_RE.test(stripTimestampHeaders(content)))
        ? normalizeDenial(rec) : null;
      if (denial) {
        read.outcome = denial.kind;
        read.denial = denial;
      } else if (rec.status !== 'ERROR') {
        const parsed = parseGenericRead(content, { startLine: read.X_req, endLine: read.Y_req });
        if (parsed.ok) {
          read.outcome = 'read';
          read.parsed = parsed;
          delete parsed.bodyAfterTimestamps;
        } else {
          read.outcome = 'read_raw'; // confirmed non-line output (binary/media)
        }
      }
      result.read = read;
      reads.push(read);
    }
  }
  const firstTurnTsByEpoch = new Map();
  for (const t of turns) {
    if (Number.isFinite(t.tsMs) && !firstTurnTsByEpoch.has(t.epoch)) {
      firstTurnTsByEpoch.set(t.epoch, t.tsMs);
    }
  }
  const compactionTsMs = [];
  let compactionCount = 0;
  let prevEpoch = 0;
  for (let i = 0; i < records.length; i++) {
    const e = epochs[i];
    if (e > prevEpoch && e >= 1) {
      compactionCount += 1;
      const rec = records[i];
      const recTs = rec ? parseTsMs(rec.timestamp || rec.created_at) : NaN;
      const ts = Number.isFinite(recTs) ? recTs : firstTurnTsByEpoch.get(e);
      if (Number.isFinite(ts)) compactionTsMs.push(ts);
    }
    prevEpoch = e;
  }

  const sliceGroups = new Map();
  for (const r of reads) {
    if ((r.outcome === 'read' || r.outcome === 'read_raw') && r.bounded && r.fileKey) {
      const gk = r.epoch + '|' + r.fileKey;
      if (!sliceGroups.has(gk)) sliceGroups.set(gk, []);
      sliceGroups.get(gk).push(r);
    }
  }
  let sequentialMultiSliceCount = 0;
  const sequentialMultiSliceTsMs = [];
  for (const list of sliceGroups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.turnIdx - b.turnIdx) || (a.recIdx - b.recIdx));
    for (let j = 1; j < list.length; j++) {
      const r1 = list[j - 1];
      const r2 = list[j];
      if (r2.turnIdx === r1.turnIdx + 1 && (r1.X_req !== r2.X_req || r1.Y_req !== r2.Y_req)) {
        sequentialMultiSliceCount += 1;
        const pairTs = Number.isFinite(r2.tsMs)
          ? r2.tsMs
          : (turns[r2.turnIdx] && Number.isFinite(turns[r2.turnIdx].tsMs) ? turns[r2.turnIdx].tsMs : NaN);
        if (Number.isFinite(pairTs)) sequentialMultiSliceTsMs.push(pairTs);
      }
    }
  }
  sequentialMultiSliceTsMs.sort((a, b) => a - b);

  const userPromptTsMs = [];
  for (const entry of userPromptEntries) {
    if (Number.isFinite(entry.tsMs)) {
      userPromptTsMs.push(entry.tsMs);
      continue;
    }
    let fallbackTs = NaN;
    for (const t of turns) {
      if (t.recIdx >= entry.recIdx && Number.isFinite(t.tsMs)) {
        fallbackTs = t.tsMs;
        break;
      }
    }
    if (!Number.isFinite(fallbackTs)) {
      for (let ti = turns.length - 1; ti >= 0; ti--) {
        if (Number.isFinite(turns[ti].tsMs)) {
          fallbackTs = turns[ti].tsMs;
          break;
        }
      }
    }
    if (Number.isFinite(fallbackTs)) userPromptTsMs.push(fallbackTs);
  }
  userPromptTsMs.sort((a, b) => a - b);

  const tsList = turns.map((t) => t.tsMs).filter(Number.isFinite);
  return {
    convId: opts.convId || '',
    role,
    subType: safeTypeName(opts.subType) || opts.subType || null,
    turns,
    reads,
    epochs,
    compactionTsMs,
    compactionCount,
    sequentialMultiSliceCount,
    sequentialMultiSliceTsMs,
    childRefs: [...childRefs],
    childTypes,
    childSpawnCtx,
    userPrompts,
    userPromptTsMs,
    userInputRecIdxs,
    turn1Ctx: turns.length ? turns[0].ctx : 0,
    peakCtx: turns.reduce((m, t) => Math.max(m, t.ctx), 0),
    firstTsMs: tsList.length ? Math.min(...tsList) : NaN,
    lastTsMs: tsList.length ? Math.max(...tsList) : NaN,
    readBytesTotal: reads.reduce((s, r) => s + (r.parsed ? r.parsed.prefixedBodyBytes : 0), 0),
    hasHookDenial: reads.some((r) => r.outcome === 'deny_dup' || r.outcome === 'deny_range'),
    hasTokenGovernorSystemNotice,
  };
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Matches "conversationId": "<uuid>" raw or JSON-escaped inside a wrapper.
const CONV_ID_FIELD_RE = /\\?"conversationId\\?"\s*:\s*\\?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\?"/gi;
function uuidsIn(s) {
  if (typeof s !== 'string') return [];
  return [...new Set((s.match(UUID_RE) || []).map((u) => u.toLowerCase()))];
}
function exactUuid(s) {
  const t = String(s).trim();
  return EXACT_UUID_RE.test(t) ? t.toLowerCase() : '';
}
function conversationIdFields(content) {
  if (typeof content !== 'string') return [];
  const text = unwrapOutputJson(stripTimestampHeaders(content));
  const out = new Set();
  for (const m of text.matchAll(CONV_ID_FIELD_RE)) out.add(m[1].toLowerCase());
  return [...out];
}
function isManageSubagentCall(name) {
  return /^manage_subagents?$/i.test(String(name || ''));
}
function isInvokeSubagentCall(name) {
  const n = String(name || '');
  return n === 'Agent' || n === 'Task' || (/subagent/i.test(n) && !isManageSubagentCall(n));
}
function safeTypeName(v) {
  if (typeof v !== 'string') return null;
  const stripped = v.trim().replace(/^[A-Za-z0-9._-]+:/, '');
  return /^[A-Za-z0-9._-]{1,64}$/.test(stripped) ? stripped : null;
}
function isValidIdToken(v) {
  return typeof v === 'string' && CONV_ID_TOKEN_RE.test(v) && v !== '.' && v !== '..';
}
function makeClaudeSubagentConvId(parentConvId, agentId) {
  const rawAgent = typeof agentId === 'string' ? agentId.trim().replace(/^agent-/i, '') : '';
  if (!isValidIdToken(rawAgent)) return '';
  const parent = typeof parentConvId === 'string' ? parentConvId.trim() : '';
  if (isValidIdToken(parent)) {
    const combined = parent + '--agent-' + rawAgent;
    if (combined.length <= 128 && isValidIdToken(combined)) return combined;
  }
  const fallback = 'agent-' + rawAgent;
  return fallback.length <= 128 && isValidIdToken(fallback) ? fallback : '';
}
function extractClaudeAgentId(toolUseResult, text) {
  if (toolUseResult && typeof toolUseResult === 'object') {
    const raw = typeof toolUseResult.agentId === 'string' ? toolUseResult.agentId
      : (typeof toolUseResult.agent_id === 'string' ? toolUseResult.agent_id : '');
    const cleaned = raw.trim();
    if (cleaned && isValidIdToken(cleaned.replace(/^agent-/, ''))) return cleaned;
  }
  if (typeof text === 'string' && text) {
    const m = CLAUDE_AGENT_ID_RE.exec(text);
    if (m && m[1] && isValidIdToken(m[1].replace(/^agent-/, ''))) return m[1];
  }
  return '';
}

// Text-only consecutive turn pairs used to refine bytesPerToken.
function textOnlyTurnPairs(conv) {
  const pairs = [];
  for (let k = 0; k + 1 < conv.turns.length; k++) {
    const t = conv.turns[k];
    const n = conv.turns[k + 1];
    if (t.epoch !== n.epoch || t.results.length === 0) continue;
    if (!t.results.every((r) => r.read && r.read.outcome === 'read' && !IMAGE_EXTS.has(r.read.ext) && !MEDIA_EXTS.has(r.read.ext))) continue;
    const tokens = n.ctx - t.ctx - t.output;
    const bytes = t.results.reduce((s, r) => s + r.bytes, 0);
    if (tokens > 0 && bytes > 0) pairs.push({ bytes, tokens });
  }
  return pairs;
}

function turnsAfter(conv, recIdx, epoch) {
  return conv.turns.filter((t) => t.recIdx > recIdx && t.epoch === epoch);
}

function binaryClamp(ext) {
  if (IMAGE_EXTS.has(ext)) return [64, 2048];
  return [64, 16384];
}

function isReadOutcome(outcome) {
  return outcome === 'read' || outcome === 'read_raw' || outcome === 'deny_dup' || outcome === 'deny_range';
}

function isTelemetryOutcomeCompatible(ev, read) {
  if (!ev || typeof ev !== 'object' || !read || !isReadOutcome(read.outcome)) return false;
  const kind = typeof ev.ev === 'string' ? ev.ev.trim() : '';
  if (!kind) return true;
  if (kind === 'confirm_read') return read.outcome === 'read' || read.outcome === 'read_raw';
  if (kind === 'deny_dup') return read.outcome === 'deny_dup';
  if (kind === 'deny_range') return read.outcome === 'deny_range';
  return false;
}

function normOptLine(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normByteOff(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function checkTelemetryAttrs(ev, r) {
  if (!isTelemetryOutcomeCompatible(ev, r)) return { ok: false, attrCount: 0 };
  const evCid = typeof ev.callId === 'string' ? ev.callId.trim() : '';
  if (evCid && r.callId && evCid !== r.callId) return { ok: false, attrCount: 0 };
  let attrCount = 0;
  if (typeof ev.ext === 'string' && ev.ext.length > 0) {
    attrCount += 1;
    if (r.ext) {
      if (ev.ext.toLowerCase() !== r.ext.toLowerCase()) return { ok: false, attrCount };
    } else if (r.targetPath) {
      return { ok: false, attrCount };
    }
  }
  if (ev.startLine !== undefined) {
    attrCount += 1;
    if (normOptLine(ev.startLine) !== normOptLine(r.X_req)) return { ok: false, attrCount };
  }
  if (ev.endLine !== undefined) {
    attrCount += 1;
    if (normOptLine(ev.endLine) !== normOptLine(r.Y_req)) return { ok: false, attrCount };
  }
  if (ev.bounded !== undefined && ev.bounded !== null && ev.startLine === undefined && ev.endLine === undefined) {
    attrCount += 1;
    const evBounded = ev.bounded === 1 || ev.bounded === true;
    if (evBounded !== Boolean(r.bounded)) return { ok: false, attrCount };
  }
  if (ev.byteOff !== undefined && ev.byteOff !== null) {
    attrCount += 1;
    if (normByteOff(ev.byteOff) !== normByteOff(r.byteOffReq)) return { ok: false, attrCount };
  }
  if (num(ev.lineCount, 0) > 0) {
    attrCount += 1;
    if (r.parsed && num(r.parsed.total, 0) > 0) {
      if (num(ev.lineCount) !== num(r.parsed.total)) return { ok: false, attrCount };
    } else if (r.denial && num(r.denial.totalLines, 0) > 0) {
      if (num(ev.lineCount) !== num(r.denial.totalLines)) return { ok: false, attrCount };
    }
  }
  if (r.outcome === 'deny_range' && r.denial && num(ev.fullBytes, -1) >= 0 && num(r.denial.fullBytes, -1) >= 0) {
    attrCount += 1;
    if (num(ev.fullBytes) !== num(r.denial.fullBytes)) return { ok: false, attrCount };
  }
  if (r.outcome === 'deny_dup' && r.denial && r.denial.sha8 && typeof ev.shaId === 'string' && /^[0-9a-f]{8,12}$/i.test(ev.shaId)) {
    attrCount += 1;
    if (ev.shaId.slice(0, 8).toLowerCase() !== r.denial.sha8.toLowerCase()) return { ok: false, attrCount };
  }
  return { ok: true, attrCount };
}

// One-to-one matcher mapping each transcript read to at most one unconsumed
// hook telemetry event so parallel reads in one PLANNER_RESPONSE never
// overwrite or broadcast a sibling read's fullBytes / bin metadata.
function matchTelemetryToReads(reads, telemetry) {
  const matched = new Map();
  const readList = Array.isArray(reads) ? reads : [];
  for (const r of readList) matched.set(r, null);
  const telList = Array.isArray(telemetry) ? telemetry : [];
  if (!readList.length || !telList.length) return matched;

  const eligibleReads = readList.filter((r) => r && isReadOutcome(r.outcome));
  const usedEv = new Set();

  // Priority 1: non-empty exact callId + compatible outcome.
  for (const r of eligibleReads) {
    if (!r.callId) continue;
    for (let ei = 0; ei < telList.length; ei++) {
      if (usedEv.has(ei)) continue;
      const ev = telList[ei];
      if (!isTelemetryOutcomeCompatible(ev, r)) continue;
      const evCid = typeof ev.callId === 'string' ? ev.callId.trim() : '';
      if (evCid && evCid === r.callId) {
        usedEv.add(ei);
        matched.set(r, ev);
        break;
      }
    }
  }

  // Priority 2: step (stepIndex or plannerStep) + matching call attributes.
  const sameTelPayload = (indices) => {
    if (indices.length <= 1) return true;
    const fb0 = num(telList[indices[0]].fullBytes, -1);
    const bin0 = telList[indices[0]].bin === 1 ? 1 : (telList[indices[0]].bin === 0 ? 0 : -1);
    for (let i = 1; i < indices.length; i++) {
      const ev = telList[indices[i]];
      const fb = num(ev.fullBytes, -1);
      const bin = ev.bin === 1 ? 1 : (ev.bin === 0 ? 0 : -1);
      if (fb !== fb0 || bin !== bin0) return false;
    }
    return true;
  };
  const sameReadFile = (cands) => {
    if (cands.length <= 1) return true;
    const k0 = cands[0].epoch + '|' + cands[0].fileKey;
    for (let i = 1; i < cands.length; i++) {
      if ((cands[i].epoch + '|' + cands[i].fileKey) !== k0) return false;
    }
    return true;
  };

  for (const exactStepOnly of [true, false]) {
    const scorePair = (ev, r) => {
      if (!ev || !Number.isFinite(ev.stepIdx)) return 0;
      if (exactStepOnly) {
        if (ev.stepIdx !== r.stepIndex || r.stepIndex === r.plannerStep) return 0;
      } else if (ev.stepIdx !== r.stepIndex && ev.stepIdx !== r.plannerStep) {
        return 0;
      }
      const c = checkTelemetryAttrs(ev, r);
      return c.ok && c.attrCount > 0 ? c.attrCount : 0;
    };
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const r of eligibleReads) {
        if (matched.get(r) !== null) continue;
        let maxScore = 0;
        let evCands = [];
        for (let ei = 0; ei < telList.length; ei++) {
          if (usedEv.has(ei)) continue;
          const sc = scorePair(telList[ei], r);
          if (sc > maxScore) {
            maxScore = sc;
            evCands = [ei];
          } else if (sc > 0 && sc === maxScore) {
            evCands.push(ei);
          }
        }
        if (!evCands.length || !sameTelPayload(evCands)) continue;
        const chosenEi = evCands[0];
        const readCands = eligibleReads.filter((r2) => matched.get(r2) === null && scorePair(telList[chosenEi], r2) >= maxScore);
        if (sameReadFile(readCands) || evCands.length >= readCands.length) {
          usedEv.add(chosenEi);
          matched.set(r, telList[chosenEi]);
          progressed = true;
        }
      }
      if (!progressed) {
        for (let ei = 0; ei < telList.length; ei++) {
          if (usedEv.has(ei)) continue;
          const readCands = eligibleReads.filter((r2) => matched.get(r2) === null && scorePair(telList[ei], r2) > 0);
          if (readCands.length !== 1) continue;
          const targetRead = readCands[0];
          const exclusiveEvs = [];
          for (let ei2 = 0; ei2 < telList.length; ei2++) {
            if (usedEv.has(ei2) || scorePair(telList[ei2], targetRead) <= 0) continue;
            const rc2 = eligibleReads.filter((r2) => matched.get(r2) === null && scorePair(telList[ei2], r2) > 0);
            if (rc2.length === 1 && rc2[0] === targetRead) exclusiveEvs.push(ei2);
          }
          if (sameTelPayload(exclusiveEvs)) {
            usedEv.add(ei);
            matched.set(targetRead, telList[ei]);
            progressed = true;
            break;
          }
        }
      }
    }
  }

  // Priority 3: unique single-read step fallback for minimal synthetic telemetry
  // fixtures that omitted call attributes (ext / startLine / endLine).
  for (const r of eligibleReads) {
    if (matched.get(r) !== null) continue;
    for (let ei = 0; ei < telList.length; ei++) {
      if (usedEv.has(ei)) continue;
      const ev = telList[ei];
      if (!ev || !Number.isFinite(ev.stepIdx)) continue;
      if (!checkTelemetryAttrs(ev, r).ok) continue;
      const isUniqueDirectStep = ev.stepIdx === r.stepIndex &&
        eligibleReads.filter((r2) => r2.stepIndex === ev.stepIdx && isTelemetryOutcomeCompatible(ev, r2)).length === 1 &&
        (r.stepIndex !== r.plannerStep ||
          eligibleReads.filter((r2) => r2.plannerStep === ev.stepIdx && isTelemetryOutcomeCompatible(ev, r2)).length === 1);
      const isUniquePlannerStep = ev.stepIdx === r.plannerStep &&
        eligibleReads.filter((r2) => r2.plannerStep === ev.stepIdx && isTelemetryOutcomeCompatible(ev, r2)).length === 1;
      if (isUniqueDirectStep || isUniquePlannerStep) {
        usedEv.add(ei);
        matched.set(r, ev);
        break;
      }
    }
  }

  return matched;
}

function resolveReadTelemetry(telemetryLookup, read) {
  if (!telemetryLookup || !read) return null;
  if (telemetryLookup instanceof Map) {
    if (telemetryLookup.has(read)) return telemetryLookup.get(read) || null;
    return telemetryLookup.get(read.stepIndex) || telemetryLookup.get(read.plannerStep) || null;
  }
  return null;
}

function isBinaryReadWithTelemetry(read, telemetryLookup) {
  if (!read) return false;
  const tel = resolveReadTelemetry(telemetryLookup, read);
  if (tel && (tel.bin === 0 || tel.bin === 1)) return tel.bin === 1;
  return IMAGE_EXTS.has(read.ext) || MEDIA_EXTS.has(read.ext);
}

function isHexSha(s) {
  return typeof s === 'string' && /^[0-9a-f]{8,}$/i.test(s);
}

function shaPrefixMatches(a, b) {
  if (!isHexSha(a) || !isHexSha(b)) return false;
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la.slice(0, 8) === lb.slice(0, 8) && (la.startsWith(lb) || lb.startsWith(la));
}

function findLatest(arr, pred) {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i])) return arr[i];
  }
  return null;
}

// Tier 1a for one deny_dup read; returns per-token delta T (before compounding).
function duplicateDeltaTokens(conv, read, bpt, telemetryLookup) {
  const d = read.denial;
  const readTel = resolveReadTelemetry(telemetryLookup, read);
  const readByteOff = (r) => num(r.byteOffReq !== undefined ? r.byteOffReq : r.byteOff, 0);
  const readPages = (r) => (typeof r.pages === 'string' ? r.pages : '');
  // Locate the prior confirmed read.
  let prev = null;
  if (typeof d.citedStep === 'number') {
    prev = conv.reads.find((r) => (r.outcome === 'read' || r.outcome === 'read_raw') &&
      r.recIdx < read.recIdx &&
      r.epoch === read.epoch &&
      (r.stepIndex === d.citedStep || r.plannerStep === d.citedStep) &&
      (!read.fileKey || (
        r.fileKey === read.fileKey &&
        r.X_req === read.X_req &&
        r.Y_req === read.Y_req &&
        readByteOff(r) === readByteOff(read) &&
        readPages(r) === readPages(read)
      )));
  }
  if (!prev) {
    // Only reads of the same page selection (Claude PDF `pages`; '' for
    // everything else) can be the prior copy of the denied content.
    const same = conv.reads.filter((r) => (r.outcome === 'read' || r.outcome === 'read_raw') && r.recIdx < read.recIdx &&
      r.epoch === read.epoch && r.fileKey === read.fileKey && readPages(r) === readPages(read));
    const exactRange = (r) => r.X_req === read.X_req && r.Y_req === read.Y_req && readByteOff(r) === readByteOff(read);
    const equivRange = (r) => exactRange(r) || (
      r.Y_req == null && read.Y_req == null &&
      (r.X_req == null || r.X_req === 1) &&
      (read.X_req == null || read.X_req === 1) &&
      readByteOff(r) === readByteOff(read)
    );
    const targetSha = (readTel && isHexSha(readTel.shaId))
      ? readTel.shaId.toLowerCase()
      : ((d && isHexSha(d.sha8)) ? d.sha8.toLowerCase() : '');
    if (targetSha) {
      const shaMatched = same.filter((r) => {
        const t = resolveReadTelemetry(telemetryLookup, r);
        return Boolean(t && isHexSha(t.shaId) && shaPrefixMatches(t.shaId, targetSha));
      });
      if (shaMatched.length > 0) {
        prev = findLatest(shaMatched, exactRange) || findLatest(shaMatched, equivRange) || shaMatched[shaMatched.length - 1];
      } else {
        const nonConflicting = same.filter((r) => {
          const t = resolveReadTelemetry(telemetryLookup, r);
          return !(t && isHexSha(t.shaId) && !shaPrefixMatches(t.shaId, targetSha));
        });
        if (nonConflicting.length > 0) {
          prev = findLatest(nonConflicting, exactRange) || findLatest(nonConflicting, equivRange) || nonConflicting[nonConflicting.length - 1];
        }
      }
    } else {
      prev = findLatest(same, exactRange) || findLatest(same, equivRange) || same[same.length - 1] || null;
    }
  }
  const isBin = (readTel && (readTel.bin === 0 || readTel.bin === 1))
    ? readTel.bin === 1
    : (isBinaryReadWithTelemetry(read, telemetryLookup) || (prev ? isBinaryReadWithTelemetry(prev, telemetryLookup) : false));
  if (!isBin) {
    if (!prev || !prev.parsed) return { tokens: 0, bin: 0 };
    return { tokens: Math.max(0, Math.round((prev.parsed.prefixedBodyBytes - d.denyMsgBytes) / bpt)), bin: 0 };
  }
  // Binary: observed single-turn context jump of the earlier confirmed step.
  const denyTok = Math.ceil(d.denyMsgBytes / bpt);
  const [lo, hi] = binaryClamp(read.ext);
  let est = BINARY_FALLBACK_TOKENS;
  const prevTurn = prev ? conv.turns[prev.turnIdx] : null;
  const nextTurn = prevTurn ? conv.turns[prevTurn.idx + 1] : null;
  if (prevTurn && nextTurn && nextTurn.epoch === prevTurn.epoch) {
    const jump = nextTurn.ctx - prevTurn.ctx - prevTurn.output;
    const binResults = prevTurn.results.filter((r) => r.read && isBinaryReadWithTelemetry(r.read, telemetryLookup));
    const other = prevTurn.results.filter((r) => !binResults.includes(r)).reduce((s, r) => s + Math.ceil(r.bytes / bpt), 0);
    const share = Math.max(0, jump - other) / Math.max(1, binResults.length);
    if (share > 0) est = Math.min(hi, Math.max(lo, Math.round(share)));
  }
  return { tokens: Math.max(0, est - denyTok), bin: 1 };
}

// Tier 1b telescoping range slicing for a single (conv, epoch, fileKey).
// fileReads: confirmed bounded reads (sorted by recIdx); turns: surviving
// turns of that epoch; info: { fullPrefixedBytes, avgBytesPerLine }.
function telescopeRangeSlicing(fileReads, turns, info, bpt) {
  const out = [];
  let prevA = 0;
  const fullPref = num(info.fullPrefixedBytes, 0);
  if (!(fullPref > 0)) return out;
  let bpl = num(info.avgBytesPerLine, 0);
  if (!(bpl > 0)) {
    const sb = fileReads.reduce((s, r) => s + r.parsed.prefixedBodyBytes, 0);
    const sl = fileReads.reduce((s, r) => s + r.parsed.returnedLines, 0);
    bpl = sl > 0 ? sb / sl : DEFAULT_BYTES_PER_LINE;
  }
  const pageCap = Math.min(PAGE_BYTES, Math.round(PAGE_LINES * bpl));
  const infoTotal = num(info.totalLines, 0);
  for (const t of turns) {
    const prior = fileReads.filter((r) => r.recIdx < t.recIdx);
    let A = 0;
    let lastPUnsat = 0;
    if (prior.length > 0 && fullyCovered(prior, infoTotal)) {
      // Every line already in context: B_cf = sum of read bytes, so A = 0
      // exactly (avoids rounding remainders from missing trailing LFs).
      A = 0;
    } else if (prior.length > 0) {
      const satPages = new Set();
      let satBytes = 0;
      let allBytes = 0;
      const unsat = [];
      for (const r of prior) {
        const p = r.parsed;
        allBytes += p.prefixedBodyBytes;
        if (isSaturated(p)) {
          satBytes += p.prefixedBodyBytes;
          satPages.add(Math.floor((p.X_ret - 1) / PAGE_LINES) + ':' + Math.floor(p.startByte / PAGE_BYTES));
        } else {
          unsat.push(p);
        }
      }
      const unsatPages = new Set();
      for (const p of unsat) {
        const bp = Math.floor(p.startByte / PAGE_BYTES);
        const a = Math.floor((Math.max(1, p.X_ret) - 1) / PAGE_LINES);
        const b = Math.floor((Math.max(1, p.Y_ret) - 1) / PAGE_LINES);
        for (let pg = a; pg <= b; pg++) {
          const key = pg + ':' + bp;
          if (!satPages.has(key)) unsatPages.add(key);
        }
      }
      const pUnsat = Math.min(unsat.length, unsatPages.size);
      lastPUnsat = pUnsat;
      const cf = Math.min(fullPref, satBytes + pUnsat * pageCap);
      A = Math.max(0, Math.round((cf - allBytes) / bpt));
    }
    out.push({ turnIdx: t.idx, tsMs: t.tsMs, A, pUnsat: lastPUnsat, uncached: A - prevA, cached: prevA });
    prevA = A;
  }
  return out;
}

// True when the union of complete (non-byte-truncated, startByte === 0)
// returned [X_ret, Y_ret] spans covers 1..total.
// A read whose total line count is unknown (totalKnown === false) never
// supplies the total, so a partial result cannot claim full coverage.
function knownTotalLines(p) {
  if (!p || p.totalKnown === false) return 0;
  return num(p.total, 0);
}

function fullyCovered(reads, totalHint) {
  let total = num(totalHint, 0);
  const spans = [];
  for (const r of reads) {
    const p = r.parsed;
    if (!p) continue;
    total = Math.max(total, knownTotalLines(p));
    if (p.isByteTruncatedPartial || num(p.startByte, 0) > 0) continue;
    if (p.returnedLines > 0 && Number.isFinite(p.X_ret) && Number.isFinite(p.Y_ret)) spans.push([p.X_ret, p.Y_ret]);
  }
  if (!(total > 0) || spans.length === 0) return false;
  spans.sort((a, b) => a[0] - b[0]);
  let next = 1;
  for (const [x, y] of spans) {
    if (x > next) return false;
    next = Math.max(next, y + 1);
  }
  return next > total;
}

// Full per-conversation Tier 1a/1b/1c analysis.
function analyzeConversation(records, opts = {}) {
  const conv = extractConversation(records, opts);
  const role = conv.role;
  const bpt = num(opts.bytesPerToken, 0) > 0 ? opts.bytesPerToken : estimateBytesPerToken(textOnlyTurnPairs(conv));
  conv.bytesPerToken = bpt;
  const telemetry = Array.isArray(opts.telemetry) ? opts.telemetry : [];
  conv.telemetryEvents = telemetry.length;
  conv.hasTelemetry = Boolean(opts.hasTelemetry) || telemetry.length > 0;
  const telemetryByRead = matchTelemetryToReads(conv.reads, telemetry);
  const events = [];
  const push = (tier, t, uncached, cached, retryOutput = 0, extra = null) => {
    if (!uncached && !cached && !retryOutput) return;
    const ev = {
      convId: conv.convId,
      tier,
      tsMs: t.tsMs,
      turnIdx: t.idx,
      model: typeof t.model === 'string' ? t.model : '',
      ctx: num(t.ctx, 0),
      uncached,
      cached,
      retryOutput,
    };
    if (extra) Object.assign(ev, extra);
    events.push(ev);
  };

  // 1a duplicate-read blocks compounded over surviving turns.
  for (const r of conv.reads) {
    if (r.outcome !== 'deny_dup') continue;
    const { tokens } = duplicateDeltaTokens(conv, r, bpt, telemetryByRead);
    if (tokens <= 0) continue;
    turnsAfter(conv, r.recIdx, r.epoch).forEach((t, k) => {
      if (k === 0) push('1a', t, tokens, 0); else push('1a', t, 0, tokens);
    });
  }

  // 1b telescoping range slicing per (epoch, fileKey).
  const fullBytesByFile = new Map();
  const totalByFile = new Map();
  const firstDenyRangeRecIdx = new Map();
  for (const r of conv.reads) {
    const k = r.epoch + '|' + r.fileKey;
    if (r.outcome === 'deny_range') {
      if (r.fileKey) {
        fullBytesByFile.set(k, r.denial.fullBytes);
        totalByFile.set(k, r.denial.totalLines);
        if (!firstDenyRangeRecIdx.has(k) || r.recIdx < firstDenyRangeRecIdx.get(k)) {
          firstDenyRangeRecIdx.set(k, r.recIdx);
        }
      }
    }
    const matchedTel = telemetryByRead.get(r);
    if (matchedTel && num(matchedTel.fullBytes, -1) >= 0 && r.fileKey) {
      fullBytesByFile.set(k, num(matchedTel.fullBytes));
    }
  }
  const groups = new Map();
  for (const r of conv.reads) {
    if (r.outcome !== 'read' || !r.bounded || !r.fileKey) continue;
    const k = r.epoch + '|' + r.fileKey;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const roleMaxSpan = ROLE_MAX_SPAN[role];
  const roleMaxBytes = ROLE_MAX_BYTES[role];
  for (const [k, fileReads] of groups) {
    const first = fileReads[0];
    const fullBytes = fullBytesByFile.has(k) ? fullBytesByFile.get(k) : undefined;
    const total = fileReads.reduce((m, r) => Math.max(m, knownTotalLines(r.parsed)), totalByFile.get(k) || 0);
    const hadRangeDenial = firstDenyRangeRecIdx.has(k);
    if (!hadRangeDenial && (fullBytes !== undefined ? !(fullBytes > roleMaxBytes) : !(total > roleMaxSpan))) continue;
    let fp = { value: null };
    let avgBpl = 0;
    for (const r of fileReads) {
      const cand = fullPrefixedBytesFor({ ...r.parsed, X_req: r.X_req, Y_req: r.Y_req, fullBytes, roleMaxSpan, total });
      if (cand.value !== null && (fp.value === null || cand.source < fp.source)) fp = cand;
      if (!avgBpl && r.parsed.kind === 'partial' && r.parsed.rangeBytes > 0 && r.X_req !== null && r.Y_req !== null) {
        avgBpl = r.parsed.rangeBytes / Math.max(1, r.Y_req - r.X_req + 1);
      }
    }
    if (fp.value === null) continue;
    if (!avgBpl && total > 0) avgBpl = fp.value / total;
    const turns = conv.turns.filter((t) => t.epoch === first.epoch && t.recIdx > first.recIdx);
    const denyRecIdx = firstDenyRangeRecIdx.has(k) ? firstDenyRangeRecIdx.get(k) : Infinity;
    for (const s of telescopeRangeSlicing(fileReads, turns, { fullPrefixedBytes: fp.value, avgBytesPerLine: avgBpl, totalLines: total }, bpt)) {
      const turn = conv.turns[s.turnIdx];
      const enforced = Number.isFinite(denyRecIdx) &&
        fileReads.some((r) => r.recIdx > denyRecIdx && r.recIdx < turn.recIdx);
      push('1b', turn, s.uncached, s.cached, 0, { enforced });
    }
  }

  // 1c retry tax.
  const userInputs = Array.isArray(conv.userInputRecIdxs) ? conv.userInputRecIdxs : [];
  for (let k = 1; k < conv.turns.length; k++) {
    const prevT = conv.turns[k - 1];
    const t = conv.turns[k];
    if (t.epoch !== prevT.epoch) continue;
    if (userInputs.some((uIdx) => prevT.recIdx < uIdx && uIdx < t.recIdx)) continue;
    const denied = new Set(prevT.results.filter((r) => r.read && r.read.denial).map((r) => r.read.fileKey));
    if (denied.size === 0 || t.calls.length === 0) continue;
    const retryOnly = t.calls.every((c) => READ_TOOLS.has(c.name) &&
      denied.has(normalizeTargetPath(c.args.Path || c.args.AbsolutePath || c.args.file_path || '')));
    if (retryOnly) {
      const rRaw = num(t.rawInput, Math.max(0, t.input - num(t.cacheCreate, 0)));
      const rCw = num(t.cacheCreate, 0);
      push('1c', t, -t.input, -t.cacheRead, -t.output, {
        retryRawInput: rRaw > 0 ? -rRaw : 0,
        retryCacheCreate: rCw > 0 ? -rCw : 0,
      });
    }
  }

  conv.events = events;
  conv.hasHookDenial = Boolean(conv.hasHookDenial) || events.some((e) => e.tier === '1a' || e.tier === '1c');
  return conv;
}

// ---------------------------------------------------------------------------
// Tree-level: root linking, 1d, 1e, Tier 2

// Cycle-safe BFS from parent -> children maps. Returns [{rootId, members}].
function buildTrees(convIds, childMap) {
  const ids = [...new Set(convIds)];
  const hasParent = new Set();
  for (const [p, kids] of childMap) {
    for (const c of kids) if (c !== p && ids.includes(c)) hasParent.add(c);
  }
  const assigned = new Set();
  const trees = [];
  const walk = (rootId) => {
    const members = [];
    const parentOf = {};
    const queue = [rootId];
    const visited = new Set([rootId]);
    while (queue.length) {
      const cur = queue.shift();
      members.push(cur);
      assigned.add(cur);
      for (const c of childMap.get(cur) || []) {
        if (visited.has(c) || assigned.has(c) || !ids.includes(c)) continue;
        visited.add(c);
        parentOf[c] = cur;
        queue.push(c);
      }
    }
    trees.push({ rootId, members, parentOf });
  };
  for (const id of ids) if (!hasParent.has(id) && !assigned.has(id)) walk(id);
  for (const id of ids) if (!assigned.has(id)) walk(id); // pure cycles
  return trees;
}

// 1d header shedding for a lean subagent conversation.
function headerSheddingEvents(child, parentTurn1Ctx, baselines) {
  if (!child || !baselines) return [];
  const st = safeTypeName(child.subType);
  const H = st === 'lean-auditor' ? baselines.research
    : st === 'lean-worker' ? baselines.self : null;
  if (!(num(H, 0) > 0)) return [];
  const bench = parentTurn1Ctx > 0 ? Math.min(parentTurn1Ctx, H) : H;
  const save = Math.max(0, bench - child.turn1Ctx);
  if (save <= 0) return [];
  return child.turns.map((t, k) => ({
    convId: child.convId, tier: '1d', tsMs: t.tsMs, turnIdx: t.idx,
    model: typeof t.model === 'string' ? t.model : '',
    ctx: num(t.ctx, 0),
    uncached: k === 0 ? save : 0, cached: k === 0 ? 0 : save, retryOutput: 0,
  }));
}

// 1e cold-coordinator over-delegation penalty (negative savings).
// INFERRED cost model: inlineCarryCost = sum over subagent turns of
// (coord context before first spawn + cumulative raw read tokens so far);
// handoffTurnCost = ctx of coordinator turns that invoked subagents.
function overDelegationEvents(root, subs, bpt = DEFAULT_BYTES_PER_TOKEN) {
  if (!root || !subs || subs.length === 0) return [];
  if (root.userPrompts !== 1 || !(root.turn1Ctx < COLD_CTX_LIMIT)) return [];
  const rootTurns = Array.isArray(root.turns) ? root.turns : [];
  const confirmedSpawnTurns = rootTurns.filter((t) => Boolean(t && t.hasSubagentSpawn));
  const spawnTurns = confirmedSpawnTurns.length > 0
    ? confirmedSpawnTurns
    : rootTurns.filter((t) => Array.isArray(t && t.calls) && t.calls.some((c) => isInvokeSubagentCall(c && c.name)));
  if (spawnTurns.length > 0 && spawnTurns.every((t) => num(t.ctx, 0) >= COLD_CTX_LIMIT)) return [];
  const childSpawnCtx = root.childSpawnCtx && typeof root.childSpawnCtx === 'object' ? root.childSpawnCtx : null;
  const fallbackSpawnCtx = spawnTurns.length > 0
    ? Math.max(...spawnTurns.map((t) => num(t.ctx, 0)))
    : num(root.turn1Ctx, 0);
  const coldSubs = subs.filter((s) => {
    const known = s && childSpawnCtx && Number.isFinite(childSpawnCtx[s.convId]) ? childSpawnCtx[s.convId] : fallbackSpawnCtx;
    return known < COLD_CTX_LIMIT;
  });
  if (coldSubs.length === 0) return [];
  const all = [root, ...subs];
  const readBytes = all.reduce((s, c) => s + num(c && c.readBytesTotal, 0), 0);
  if (!(readBytes < COLD_READ_BYTES) || !(readBytes / bpt < COLD_READ_TOKENS)) return [];
  const subTurns = [];
  for (const s of coldSubs) for (const t of (s.turns || [])) subTurns.push({ conv: s, t });
  if (subTurns.length === 0) return [];
  const subCumCtx = subTurns.reduce((s, x) => s + x.t.ctx, 0);
  const coldSpawnTurns = spawnTurns.filter((t) => num(t.ctx, 0) < COLD_CTX_LIMIT);
  const handoffTurnCost = coldSpawnTurns.reduce((s, t) => s + t.ctx, 0);
  const baseCtx = coldSpawnTurns.length ? coldSpawnTurns[0].ctx : root.turn1Ctx;
  let inlineCarryCost = 0;
  let carried = 0;
  for (const x of subTurns) {
    const rb = x.t.results.reduce((s, r) => s + (r.read && r.read.parsed ? r.read.parsed.prefixedBodyBytes : 0), 0);
    inlineCarryCost += baseCtx + carried;
    carried += Math.ceil(rb / bpt);
  }
  const excess = subCumCtx + handoffTurnCost - inlineCarryCost;
  if (!(excess > 0)) return [];
  const per = excess / subTurns.length;
  return subTurns.map((x, i) => ({
    convId: x.conv.convId, tier: '1e', tsMs: x.t.tsMs, turnIdx: x.t.idx,
    model: typeof x.t.model === 'string' ? x.t.model : '',
    ctx: num(x.t.ctx, 0),
    uncached: i === 0 ? -Math.round(per) : 0, cached: i === 0 ? 0 : -Math.round(per), retryOutput: 0,
  }));
}

function isLeanSubType(subType) {
  const st = safeTypeName(subType);
  return st === 'lean-worker' || st === 'lean-auditor';
}

function isTier2Eligible(tree) {
  if (!tree || !tree.hasLeanSubagent) return false;
  if (!(num(tree.turnCount, 0) >= TIER2_MIN_TURNS)) return false;
  const rootPeak = num(tree.coordPeakCtx ?? tree.rootPeakCtx, 0);
  const cumCtx = num(tree.actualCtx ?? tree.sumUncachedPlusCached, 0);
  return num(tree.peakCtx, 0) >= COLD_CTX_LIMIT || rootPeak >= COLD_CTX_LIMIT || cumCtx >= TIER2_MIN_CUM_CTX;
}

function inputActualForTurns(turns, tree, mode, cachedWeight = MODE1_WEIGHTS.cached) {
  if (Array.isArray(turns)) {
    let inp = 0;
    let cac = 0;
    for (const u of turns) {
      inp += num(u && u.input, 0);
      cac += num(u && u.cacheRead, 0);
    }
    if (mode === 1) return inp * MODE1_WEIGHTS.uncached + cac * cachedWeight;
    if (mode === 2) return inp;
    if (mode === 3) return inp + cac;
    return 0;
  }
  const inp = num(tree && tree.totalUncachedInput, 0);
  const cac = num(tree && tree.totalCachedInput, 0);
  if (inp > 0 || cac > 0) {
    if (mode === 1) return inp * MODE1_WEIGHTS.uncached + cac * cachedWeight;
    if (mode === 2) return inp;
    if (mode === 3) return inp + cac;
    return 0;
  }
  return mode === 3 ? num(tree && tree.actualCtx, 0) : 0;
}

// Tier 2 calibrated routing estimate. calibration = { savingsRate } in [0,1).
// Strictly gated to governed lean-delegated trees reaching multi-turn delegation scale.
function tier2Estimate(tree, calibration, tier1PositiveTreeSavings, mode = 3, cachedWeight = MODE1_WEIGHTS.cached) {
  if (mode === 4) return 0;
  const rate = calibration ? num(calibration.savingsRate, 0) : 0;
  if (!(rate > 0) || !isTier2Eligible(tree)) return 0;
  const baseInput = (mode === 3 && !Array.isArray(tree.turns) && !(num(tree.totalUncachedInput, 0) + num(tree.totalCachedInput, 0) > 0))
    ? num(tree.actualCtx, 0)
    : inputActualForTurns(tree.turns, tree, mode, cachedWeight);
  const modeled = Math.round(baseInput * rate / Math.max(1e-9, 1 - rate));
  const t1Pos = tier1PositiveTreeSavings === undefined
    ? tier1PositiveSavings(tree.events, mode, cachedWeight)
    : Math.max(0, num(tier1PositiveTreeSavings, 0));
  return Math.max(0, modeled - t1Pos);
}

// Mode-consistent Tier 2 for a Stage-2 filtered item { tree, turns, events }.
function tier2ForFiltered(f, mode = 3, cachedWeight = MODE1_WEIGHTS.cached) {
  if (!f || !f.tree || mode === 4) return 0;
  const t = f.tree;
  if (typeof t.tier2Rate === 'number') {
    if (!(t.tier2Rate > 0) || !isTier2Eligible(t)) return 0;
    const turns = Array.isArray(f.turns) ? f.turns : t.turns;
    const events = Array.isArray(f.events) ? f.events : t.events;
    const baseInput = inputActualForTurns(turns, t, mode, cachedWeight);
    const modeled = Math.round(baseInput * t.tier2Rate / Math.max(1e-9, 1 - t.tier2Rate));
    const t1Pos = tier1PositiveSavings(events, mode, cachedWeight);
    return Math.max(0, modeled - t1Pos);
  }
  return Math.max(0, num(t.tier2, 0));
}

// Calibrate Tier 2 from ab-summary objects. Each summary gives baseline/governed tokens as
// { baselineTokens, governedTokens } when present, otherwise as the run trees that
// scratch/run-ab-benchmark.ps1 writes: tgOff.combinedTotal.cumCtx / tgOn.combinedTotal.cumCtx
// (cumulative input context, coordinator plus subagents). A summary with neither is ignored.
function abSummaryTokens(s, flatKey, legacyKey, treeKey) {
  if (!s || typeof s !== 'object') return NaN;
  const flat = s[flatKey] ?? s[legacyKey];
  if (flat !== undefined && flat !== null) return num(flat, NaN);
  const tree = s[treeKey];
  const total = tree && typeof tree === 'object' ? tree.combinedTotal : null;
  return total && typeof total === 'object' ? num(total.cumCtx ?? NaN, NaN) : NaN;
}

function buildAbScorecard(summaries, rawRate) {
  const paired = [];
  for (const s of Array.isArray(summaries) ? summaries : []) {
    if (s && typeof s === 'object' &&
      s.tgOff && typeof s.tgOff === 'object' && s.tgOff.combinedTotal && typeof s.tgOff.combinedTotal === 'object' &&
      s.tgOn && typeof s.tgOn === 'object' && s.tgOn.combinedTotal && typeof s.tgOn.combinedTotal === 'object') {
      paired.push(s);
    }
  }
  if (paired.length === 0) return null;
  const pctChange = (off, on) => (off > 0 ? ((on - off) / off) * 100 : null);
  const poolMetric = (getter) => {
    let off = 0;
    let on = 0;
    let count = 0;
    for (const s of paired) {
      const ov = getter(s.tgOff, s.tgOff.combinedTotal);
      const nv = getter(s.tgOn, s.tgOn.combinedTotal);
      if (typeof ov === 'number' && Number.isFinite(ov) && typeof nv === 'number' && Number.isFinite(nv)) {
        off += ov;
        on += nv;
        count += 1;
      }
    }
    if (count === 0) return null;
    return {
      off,
      on,
      delta: on - off,
      deltaPct: pctChange(off, on),
    };
  };
  const quotaAcc = new Map();
  for (const s of paired) {
    const offMap = s.tgOff.quota && s.tgOff.quota.deltaUsedPctByBucket;
    const onMap = s.tgOn.quota && s.tgOn.quota.deltaUsedPctByBucket;
    if (!offMap || typeof offMap !== 'object' || !onMap || typeof onMap !== 'object') continue;
    for (const bucketId of Object.keys(offMap)) {
      if (!Object.prototype.hasOwnProperty.call(onMap, bucketId)) continue;
      const ov = offMap[bucketId];
      const nv = onMap[bucketId];
      if (typeof ov !== 'number' || !Number.isFinite(ov) || typeof nv !== 'number' || !Number.isFinite(nv)) continue;
      let acc = quotaAcc.get(bucketId);
      if (!acc) {
        acc = { offPct: 0, onPct: 0, pairCount: 0 };
        quotaAcc.set(bucketId, acc);
      }
      acc.offPct += ov;
      acc.onPct += nv;
      acc.pairCount += 1;
    }
  }
  const quotaBuckets = [...quotaAcc.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([bucketId, acc]) => ({
      bucketId,
      offPct: acc.offPct,
      onPct: acc.onPct,
      deltaPct: acc.onPct - acc.offPct,
      relativeDeltaPct: pctChange(acc.offPct, acc.onPct),
      pairCount: acc.pairCount,
    }));
  return {
    summaryCount: paired.length,
    rawSavingsRatePct: rawRate === null ? null : rawRate * 100,
    cumCtx: poolMetric((_, c) => c.cumCtx),
    cumUncachedIn: poolMetric((_, c) => c.cumUncachedIn),
    cumCacheCreate: poolMetric((_, c) => c.cumCacheCreate),
    cumCacheRead: poolMetric((_, c) => c.cumCacheRead),
    cumOut: poolMetric((_, c) => c.cumOut),
    turns: poolMetric((_, c) => c.turns),
    wallSeconds: poolMetric((t, c) => (typeof t.wallSeconds === 'number' && Number.isFinite(t.wallSeconds)) ? t.wallSeconds : c.wallSeconds),
    totalReads: poolMetric((_, c) => c.totalReads),
    blockedReads: poolMetric((_, c) => c.blockedReads),
    quotaBuckets,
  };
}

// Pooled Tier 2 calibration with its measured inputs, so a clamped 0 can be labeled.
// rawRate is null when no summary carries token data; clamped is true only when the
// measured pooled rate was negative (TG=ON used more context) and savingsRate was set to 0.
function tier2CalibrationStatus(summaries) {
  let base = 0;
  let gov = 0;
  let summaryCount = 0;
  for (const s of Array.isArray(summaries) ? summaries : []) {
    const b = abSummaryTokens(s, 'baselineTokens', 'baseline', 'tgOff');
    const g = abSummaryTokens(s, 'governedTokens', 'governed', 'tgOn');
    if (Number.isFinite(b) && Number.isFinite(g) && b > 0) { base += b; gov += g; summaryCount++; }
  }
  const rawRate = base > 0 ? (base - gov) / base : null;
  return {
    summaryCount,
    baselineTokens: base,
    governedTokens: gov,
    rawRate,
    savingsRate: rawRate === null ? 0 : Math.max(0, rawRate),
    clamped: rawRate !== null && rawRate < 0,
    scorecard: buildAbScorecard(summaries, rawRate),
  };
}

function calibrateTier2(summaries) {
  return { savingsRate: tier2CalibrationStatus(summaries).savingsRate };
}

// Assemble a tree analysis from analyzed conversations.
// convs: Map convId -> analyzed conv; opts: { baselines: {ide,cli}, envOf(convId), childTypeMap, tier2Calibration, includeTier2 }
function analyzeTree(tree, convs, opts = {}) {
  const root = convs.get(tree.rootId);
  const nodes = tree.members.map((id) => convs.get(id)).filter(Boolean);
  const subs = nodes.filter((c) => c.convId !== tree.rootId);
  const memberChildTypes = {};
  for (const c of nodes) {
    if (c && c.childTypes && typeof c.childTypes === 'object') {
      for (const [cid, st] of Object.entries(c.childTypes)) {
        if (st && !memberChildTypes[cid]) memberChildTypes[cid] = st;
      }
    }
  }
  const lookupChildType = (cid, parent) => {
    if (parent && parent.childTypes && parent.childTypes[cid]) return parent.childTypes[cid];
    if (memberChildTypes[cid]) return memberChildTypes[cid];
    if (opts.childTypeMap) {
      return typeof opts.childTypeMap.get === 'function'
        ? (opts.childTypeMap.get(cid) || null)
        : (opts.childTypeMap[cid] || null);
    }
    return null;
  };
  const resolvedSubs = subs.map((s0) => {
    const parent = convs.get(tree.parentOf && tree.parentOf[s0.convId]);
    if (s0.subType) return s0;
    const st = lookupChildType(s0.convId, parent);
    return st ? { ...s0, subType: st } : s0;
  });
  let events = [];
  for (const c of nodes) for (const e of c.events || []) events.push(e);
  for (const s of resolvedSubs) {
    const parent = convs.get(tree.parentOf && tree.parentOf[s.convId]);
    const env = typeof opts.envOf === 'function' ? opts.envOf(s.convId) : 'ide';
    const bl = opts.baselines ? opts.baselines[env] || null : null;
    for (const e of headerSheddingEvents(s, parent ? parent.turn1Ctx : 0, bl)) events.push(e);
  }
  const hasLeanSubagent = resolvedSubs.some((s) => isLeanSubType(s.subType)) ||
    Object.entries(memberChildTypes).some(([cid, st]) => cid !== tree.rootId && isLeanSubType(st));
  const hasTelemetry = nodes.some((c) => Boolean(c.hasTelemetry) || num(c.telemetryEvents, 0) > 0);
  const hasHookDenial = nodes.some((c) => Boolean(c.hasHookDenial) ||
    (Array.isArray(c.reads) && c.reads.some((r) => r && (r.outcome === 'deny_dup' || r.outcome === 'deny_range')))) ||
    events.some((e) => e && (e.tier === '1a' || e.tier === '1c'));
  const hasTokenGovernorSystemNotice = nodes.some((c) => Boolean(c.hasTokenGovernorSystemNotice));
  const isGoverned = Boolean(hasTelemetry || hasLeanSubagent || hasHookDenial || hasTokenGovernorSystemNotice);
  if (isGoverned) {
    for (const e of overDelegationEvents(root, resolvedSubs, root ? root.bytesPerToken : DEFAULT_BYTES_PER_TOKEN)) events.push(e);
  } else {
    events = events.filter((e) => e.tier !== '1b' && e.tier !== '1e');
  }
  const turns = [];
  for (const c of nodes) for (const t of c.turns) {
    turns.push({
      convId: c.convId,
      turnIdx: t.idx,
      tsMs: t.tsMs,
      epoch: num(t.epoch, 0),
      model: typeof t.model === 'string' ? t.model : '',
      rawInput: Number.isFinite(t.rawInput) ? t.rawInput : Math.max(0, num(t.input) - num(t.cacheCreate, 0)),
      cacheCreate: num(t.cacheCreate, 0),
      input: t.input,
      cacheRead: t.cacheRead,
      output: t.output,
      ctx: t.ctx,
      isRoot: c.convId === tree.rootId,
    });
  }
  const compactionTsMs = [];
  let compactionCount = 0;
  let sequentialMultiSliceCount = 0;
  const sequentialMultiSliceTsMs = [];
  for (const c of nodes) {
    if (Array.isArray(c.compactionTsMs)) {
      for (const cts of c.compactionTsMs) {
        if (Number.isFinite(cts)) compactionTsMs.push(cts);
      }
    }
    compactionCount += Number.isFinite(c.compactionCount)
      ? c.compactionCount
      : (Array.isArray(c.compactionTsMs) ? c.compactionTsMs.length : 0);
    sequentialMultiSliceCount += num(c.sequentialMultiSliceCount, 0);
    if (Array.isArray(c.sequentialMultiSliceTsMs)) {
      for (const sts of c.sequentialMultiSliceTsMs) {
        if (Number.isFinite(sts)) sequentialMultiSliceTsMs.push(sts);
      }
    }
  }
  compactionTsMs.sort((a, b) => a - b);
  sequentialMultiSliceTsMs.sort((a, b) => a - b);
  const promptNodes = root ? [root] : nodes;
  const userPromptTsMs = [];
  for (const c of promptNodes) {
    if (Array.isArray(c.userPromptTsMs)) {
      for (const pts of c.userPromptTsMs) {
        if (Number.isFinite(pts)) userPromptTsMs.push(pts);
      }
    }
  }
  userPromptTsMs.sort((a, b) => a - b);
  const userPrompts = root
    ? num(root.userPrompts, 0)
    : nodes.reduce((s, c) => s + num(c.userPrompts, 0), 0);
  const ts = turns.map((t) => t.tsMs).filter(Number.isFinite);
  const turnTsByConvTurn = new Map();
  for (const u of turns) {
    if (Number.isFinite(u.tsMs)) turnTsByConvTurn.set(`${u.convId}#${u.turnIdx}`, u.tsMs);
  }
  const transcriptReadTsMs = [];
  for (const c of nodes) {
    if (!Array.isArray(c.reads)) continue;
    for (const r of c.reads) {
      const rTs = Number.isFinite(r && r.tsMs)
        ? r.tsMs
        : turnTsByConvTurn.get(`${c.convId}#${r && r.turnIdx}`);
      if (Number.isFinite(rTs)) transcriptReadTsMs.push(rTs);
    }
  }
  transcriptReadTsMs.sort((a, b) => a - b);
  const transcriptReadCount = nodes.reduce((s, c) => s + (Array.isArray(c.reads) ? c.reads.length : 0), 0);
  const totalUncachedInput = turns.reduce((s, t) => s + t.input, 0);
  const totalCachedInput = turns.reduce((s, t) => s + t.cacheRead, 0);
  const out = {
    rootId: tree.rootId,
    members: tree.members.slice(),
    project: tree.project || { ...UNASSIGNED },
    turns,
    events,
    turnCount: turns.length,
    rootTurnCount: root ? root.turns.length : 0,
    transcriptReadCount,
    transcriptReadTsMs,
    compactionTsMs,
    compactionCount,
    userPrompts,
    userPromptTsMs,
    sequentialMultiSliceCount,
    sequentialMultiSliceTsMs,
    subagentCount: subs.length,
    startMs: ts.length ? Math.min(...ts) : NaN,
    endMs: ts.length ? Math.max(...ts) : NaN,
    peakCtx: turns.reduce((m, t) => Math.max(m, t.ctx), 0),
    coordPeakCtx: root ? root.peakCtx : 0,
    turn1Ctx: root ? root.turn1Ctx : 0,
    totalUncachedInput,
    totalCachedInput,
    actualCtx: totalUncachedInput + totalCachedInput,
    hasLeanSubagent,
    hasTelemetry,
    hasHookDenial,
    hasTokenGovernorSystemNotice,
    isGoverned,
    cohort: opts.cohortOf ? opts.cohortOf(tree) : (root && root.hasTelemetry ? 'v0.2.0' : 'backfill'),
  };
  out.durationMs = Number.isFinite(out.startMs) ? out.endMs - out.startMs : 0;
  const rawRate = (opts.includeTier2 === false || !opts.tier2Calibration) ? 0 : Math.max(0, num(opts.tier2Calibration.savingsRate, 0));
  out.tier2Rate = isTier2Eligible(out) ? rawRate : 0;
  const tier1Pos = tier1PositiveSavings(events, 3);
  out.tier2 = opts.includeTier2 === false ? 0 : tier2Estimate(out, opts.tier2Calibration, tier1Pos, 3);
  return out;
}

// Sum of positive Tier-1 events (1a, 1b, 1d) evaluated in the requested mode;
// negative 1c/1e penalty events never shrink the Tier-1 credit that Tier 2 subtracts.
function tier1PositiveSavings(events, mode = 3, cachedWeight = MODE1_WEIGHTS.cached) {
  let s = 0;
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.tier === '1c' || e.tier === '1e') continue;
    if (!e.tier && (num(e.uncached) + num(e.cached) <= 0)) continue;
    s += savedValue(e, mode, cachedWeight);
  }
  return Math.max(0, s);
}

// ---------------------------------------------------------------------------
// Two-stage filtering + metric modes

function filterTrees(trees, f = {}) {
  const projects = Array.isArray(f.projects) && f.projects.length ? new Set(f.projects) : null;
  const stage1 = trees.filter((t) => {
    if (projects && !projects.has(t.project.projId)) return false;
    if (f.cohort && f.cohort !== 'all') {
      if (f.cohort === 'governed') {
        if (!t.isGoverned) return false;
      } else if (t.cohort !== f.cohort) {
        return false;
      }
    }
    if (Number.isFinite(f.minDurationMs) && t.durationMs < f.minDurationMs) return false;
    if (Number.isFinite(f.maxDurationMs) && t.durationMs > f.maxDurationMs) return false;
    if (Number.isFinite(f.minTurns) && t.turnCount < f.minTurns) return false;
    if (Number.isFinite(f.maxTurns) && t.turnCount > f.maxTurns) return false;
    return true;
  });
  const ws = Number.isFinite(f.windowStartMs) ? f.windowStartMs : -Infinity;
  const we = Number.isFinite(f.windowEndMs) ? f.windowEndMs : Infinity;
  const inWin = (ms) => Number.isFinite(ms) && ms >= ws && ms <= we;
  const result = [];
  for (const t of stage1) {
    const turns = t.turns.filter((u) => inWin(u.tsMs));
    if (turns.length === 0) continue;
    result.push({ tree: t, turns, events: t.events.filter((e) => inWin(e.tsMs)) });
  }
  return result;
}

function savedValue(e, mode, cachedWeight = MODE1_WEIGHTS.cached) {
  switch (mode) {
    case 1: return e.uncached * MODE1_WEIGHTS.uncached + e.cached * cachedWeight + (e.retryOutput || 0) * MODE1_WEIGHTS.retryOutput;
    case 2: return e.uncached;
    case 3: return e.uncached + e.cached;
    default: return 0;
  }
}

function actualValue(u, mode, cachedWeight = MODE1_WEIGHTS.cached, opts = null) {
  switch (mode) {
    case 1: {
      const outW = (opts && Number.isFinite(opts.outputWeight)) ? opts.outputWeight : MODE1_WEIGHTS.output;
      const cwW = (opts && Number.isFinite(opts.cacheWriteWeight)) ? opts.cacheWriteWeight : 1.0;
      if (cwW === 1.0 && outW === MODE1_WEIGHTS.output) {
        return u.input * MODE1_WEIGHTS.uncached + u.cacheRead * cachedWeight + u.output * MODE1_WEIGHTS.output;
      }
      const rawIn = Number.isFinite(u.rawInput) ? u.rawInput : Math.max(0, num(u.input) - num(u.cacheCreate, 0));
      const cacheCr = Number.isFinite(u.cacheCreate) ? u.cacheCreate : 0;
      return rawIn * MODE1_WEIGHTS.uncached + cacheCr * cwW + u.cacheRead * cachedWeight + u.output * outW;
    }
    case 2: return u.input;
    case 3: return u.ctx;
    default: return 0;
  }
}

function guardedRate(netSaved, actual, minTurn1Floor) {
  return netSaved / Math.max(actual + netSaved, num(minTurn1Floor, 0), 1) * 100;
}

// Active avoided context per (node, turn): sum of positive context deltas.
function activeAvoidedByTurn(events) {
  const m = new Map();
  for (const e of events) {
    if (e.tier === '1c' || e.tier === '1e') continue;
    const k = e.convId + '#' + e.turnIdx;
    m.set(k, (m.get(k) || 0) + e.uncached + e.cached);
  }
  return m;
}

function peakDetailsForTree(turns, events) {
  const A = activeAvoidedByTurn(events);
  let actual = 0;
  let actualTsMs = NaN;
  let cf = 0;
  let cfTsMs = NaN;
  let coordPeak = 0;
  for (const u of turns) {
    const a = Math.max(0, A.get(u.convId + '#' + u.turnIdx) || 0);
    const turnCf = u.ctx + a;
    if (u.ctx > actual) {
      actual = u.ctx;
      if (Number.isFinite(u.tsMs)) actualTsMs = u.tsMs;
    } else if (!Number.isFinite(actualTsMs) && u.ctx === actual && Number.isFinite(u.tsMs)) {
      actualTsMs = u.tsMs;
    }
    if (turnCf > cf) {
      cf = turnCf;
      if (Number.isFinite(u.tsMs)) cfTsMs = u.tsMs;
    } else if (!Number.isFinite(cfTsMs) && turnCf === cf && Number.isFinite(u.tsMs)) {
      cfTsMs = u.tsMs;
    }
    if (u.isRoot) coordPeak = Math.max(coordPeak, u.ctx);
  }
  const deltaPeak = Math.max(0, cf - actual);
  const peakTsMs = Number.isFinite(cfTsMs) ? cfTsMs : (Number.isFinite(actualTsMs) ? actualTsMs : NaN);
  return { deltaPeak, cfPeak: cf, actualPeak: actual, coordPeak, peakTsMs };
}

function peakForTree(turns, events) {
  const d = peakDetailsForTree(turns, events);
  return { deltaPeak: d.deltaPeak, cfPeak: d.cfPeak, actualPeak: d.actualPeak, coordPeak: d.coordPeak };
}

// Aggregate Chart 1 for a filtered set. mode in 1..4.
function aggregate(filtered, mode, opts = {}) {
  const cw = num(opts.cachedWeight, MODE1_WEIGHTS.cached);
  const valOpts = {
    outputWeight: num(opts.outputWeight, MODE1_WEIGHTS.output),
    cacheWriteWeight: num(opts.cacheWriteWeight, 1.0),
  };
  if (mode === 4) {
    let dSum = 0;
    let cfSum = 0;
    let coordPeak = 0;
    for (const f of filtered) {
      const p = peakForTree(f.turns, f.events);
      dSum += p.deltaPeak;
      cfSum += p.cfPeak;
      coordPeak = Math.max(coordPeak, p.coordPeak);
    }
    return { mode, saved: dSum, cfPeak: cfSum, rate: dSum / Math.max(cfSum, 1) * 100, ceilingMargin: PEAK_CEILING - coordPeak };
  }
  let saved = 0;
  let actual = 0;
  let tier2 = 0;
  let floor = Infinity;
  for (const f of filtered) {
    for (const e of f.events) saved += savedValue(e, mode, cw);
    for (const u of f.turns) actual += actualValue(u, mode, cw, valOpts);
    if (opts.includeTier2) tier2 += tier2ForFiltered(f, mode, cw);
    if (mode === 3) {
      if (f.tree.turn1Ctx > 0) floor = Math.min(floor, f.tree.turn1Ctx);
    } else if (mode === 1 || mode === 2) {
      const treeTurns = Array.isArray(f.tree && f.tree.turns) ? f.tree.turns : [];
      let t1 = null;
      for (const u of treeTurns) {
        if (u && u.isRoot && (!t1 || num(u.turnIdx, Infinity) < num(t1.turnIdx, Infinity))) t1 = u;
      }
      if (!t1 && treeTurns.length > 0) t1 = treeTurns[0];
      if (!t1 && Array.isArray(f.turns) && f.turns.length > 0) t1 = f.turns[0];
      if (t1) {
        const t1Floor = actualValue(t1, mode, cw, valOpts);
        if (t1Floor > 0) floor = Math.min(floor, t1Floor);
      } else if (f.tree && f.tree.turn1Ctx > 0 && mode === 1) {
        floor = Math.min(floor, f.tree.turn1Ctx * cw);
      }
    }
  }
  const net = saved + tier2;
  const minFloor = Number.isFinite(opts.minTurn1Floor) ? opts.minTurn1Floor : (Number.isFinite(floor) ? floor : 0);
  return { mode, saved: net, verifiedDirect: saved, estimatedRouting: tier2, actual, rate: guardedRate(net, actual, minFloor) };
}

// ---------------------------------------------------------------------------
// Bucketed timeseries with MAX_BUCKETS auto-coarsening.
// points: [{ tsMs, value }]; reduce: 'sum' | 'max'.
function bucketTimeseries(points, o = {}) {
  const startMs = num(o.startMs, NaN);
  const endMs = num(o.endMs, NaN);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return { bucketMs: 0, coarsened: false, buckets: [] };
  }
  let bucketMs = Math.max(1, Math.floor(num(o.bucketMs, 60000)));
  const maxB = Math.max(1, Math.floor(num(o.maxBuckets, MAX_BUCKETS)));
  const span = endMs - startMs + 1;
  let coarsened = false;
  if (Math.ceil(span / bucketMs) > maxB) {
    bucketMs = Math.ceil(span / maxB / bucketMs) * bucketMs;
    coarsened = true;
  }
  const n = Math.max(1, Math.ceil(span / bucketMs));
  const isMax = o.reduce === 'max';
  const vals = new Array(n).fill(0);
  for (const p of Array.isArray(points) ? points : []) {
    if (!p || !Number.isFinite(p.tsMs) || p.tsMs < startMs || p.tsMs > endMs) continue;
    const i = Math.min(n - 1, Math.floor((p.tsMs - startMs) / bucketMs));
    const v = num(p.value);
    vals[i] = isMax ? Math.max(vals[i], v) : vals[i] + v;
  }
  return { bucketMs, coarsened, buckets: vals.map((v, i) => ({ t: startMs + i * bucketMs, value: v })) };
}

// Chart 2 points for a filtered set (same events as aggregate()).
function chartPoints(filtered, mode, opts = {}) {
  const cw = num(opts.cachedWeight, MODE1_WEIGHTS.cached);
  const pts = [];
  for (const f of filtered) {
    if (mode === 4) {
      const A = activeAvoidedByTurn(f.events);
      for (const u of f.turns) pts.push({ tsMs: u.tsMs, value: Math.max(0, A.get(u.convId + '#' + u.turnIdx) || 0) });
    } else {
      for (const e of f.events) pts.push({ tsMs: e.tsMs, value: savedValue(e, mode, cw) });
      if (opts.includeTier2) {
        const t2 = tier2ForFiltered(f, mode, cw);
        if (t2 > 0 && Array.isArray(f.turns) && f.turns.length > 0) {
          const validTurns = f.turns.filter((u) => Number.isFinite(u.tsMs));
          if (validTurns.length > 0) {
            const totalW = validTurns.reduce((s, u) => s + Math.max(0, num(u.ctx, 0)), 0);
            let assigned = 0;
            for (let i = 0; i < validTurns.length; i++) {
              const u = validTurns[i];
              const share = i === validTurns.length - 1
                ? t2 - assigned
                : t2 * (totalW > 0 ? Math.max(0, num(u.ctx, 0)) / totalW : 1 / validTurns.length);
              if (i < validTurns.length - 1) assigned += share;
              pts.push({ tsMs: u.tsMs, value: share });
            }
          }
        }
      }
    }
  }
  return pts;
}

module.exports = {
  PAGE_LINES,
  PAGE_BYTES,
  MAX_BUCKETS,
  DEFAULT_BYTES_PER_TOKEN,
  DEFAULT_BYTES_PER_LINE,
  ROLE_MAX_SPAN,
  ROLE_MAX_BYTES,
  MODE1_WEIGHTS,
  TIER2_MIN_TURNS,
  TIER2_MIN_CUM_CTX,
  PEAK_CEILING,
  UNASSIGNED,
  parseTsMs,
  stripTimestampHeaders,
  stripSystemReminders,
  totalLinePrefixBytes,
  parseGenericRead,
  parseClaudeRead,
  isSaturated,
  stripErrorWrappers,
  normalizeDenial,
  fullPrefixedBytesFor,
  isEpochBoundary,
  assignEpochs,
  estimateBytesPerToken,
  normalizeTargetPath,
  baseNameOf,
  safeTypeName,
  uuidsIn,
  conversationIdFields,
  makeClaudeSubagentConvId,
  extractClaudeAgentId,
  extractToolResultText,
  hasNonEmptyUserText,
  containsTokenGovernor,
  fullyCovered,
  tier1PositiveSavings,
  extractConversation,
  textOnlyTurnPairs,
  matchTelemetryToReads,
  duplicateDeltaTokens,
  telescopeRangeSlicing,
  analyzeConversation,
  buildTrees,
  headerSheddingEvents,
  overDelegationEvents,
  isTier2Eligible,
  tier2Estimate,
  tier2ForFiltered,
  calibrateTier2,
  tier2CalibrationStatus,
  analyzeTree,
  filterTrees,
  savedValue,
  actualValue,
  guardedRate,
  peakDetailsForTree,
  peakForTree,
  aggregate,
  bucketTimeseries,
  chartPoints,
};
