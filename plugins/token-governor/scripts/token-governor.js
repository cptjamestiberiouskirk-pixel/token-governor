#!/usr/bin/env node
'use strict';

process.env.NoDefaultCurrentDirectoryInExePath = '1';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MAX_PATH_CHARS = 4096;
const MAX_HASH_BYTES = 5 * 1024 * 1024;
const HEAD_CHUNK_BYTES = 65536;
const HEAD_MAX_BYTES = 512 * 1024;
const NUL_SNIFF_BYTES = 8192;
const PENDING_TTL_MS = 15000;
const MAX_LEDGER_READS = 512;
const MIN_SETTLED_PLANNER_CALLS = 3;

const COORD_MAX_BYTES = 32000;
const COORD_MAX_SPAN = 600;
const COORD_WARN_BYTES = 16000;
const COORD_WARN_SPAN = 300;
const COORD_PRE_FIREWALL_TOKENS = 115000;
const COORD_PRE_FIREWALL_BYTES = 8000;
const COORD_PRE_FIREWALL_SPAN = 150;
const SUBAGENT_MAX_BYTES = 36000;
const SUBAGENT_MAX_SPAN = 800;
const SAFE_TAIL_MAX_BYTES = 16000;

const COORD_SOFT_TOKENS = 80000;
const COORD_HARD_TOKENS = 135000;
const SUBAGENT_HARD_TOKENS = 135000;
const BUCKET_RESET_TOKENS = 65000;

function resolveReadLimits(isSubagent, ctxTokens) {
  if (isSubagent) {
    return {
      maxBytes: SUBAGENT_MAX_BYTES,
      maxSpan: SUBAGENT_MAX_SPAN,
      safeTailMaxBytes: SAFE_TAIL_MAX_BYTES,
      adaptiveBand: '',
    };
  }
  const tokens = typeof ctxTokens === 'number' && Number.isFinite(ctxTokens) ? ctxTokens : 0;
  if (tokens >= COORD_PRE_FIREWALL_TOKENS) {
    return {
      maxBytes: COORD_PRE_FIREWALL_BYTES,
      maxSpan: COORD_PRE_FIREWALL_SPAN,
      safeTailMaxBytes: COORD_PRE_FIREWALL_BYTES,
      adaptiveBand: '115k',
    };
  }
  if (tokens >= COORD_SOFT_TOKENS) {
    return {
      maxBytes: COORD_WARN_BYTES,
      maxSpan: COORD_WARN_SPAN,
      safeTailMaxBytes: COORD_WARN_BYTES,
      adaptiveBand: '80k',
    };
  }
  return {
    maxBytes: COORD_MAX_BYTES,
    maxSpan: COORD_MAX_SPAN,
    safeTailMaxBytes: SAFE_TAIL_MAX_BYTES,
    adaptiveBand: '',
  };
}

const TAIL_SIZES = [256 * 1024, 1024 * 1024];
const MAX_EXTRA_TOKENS = 25000;
const MAX_BAD_LINES = 1000;
const SCAN_BUDGET_MS = 750;
const COMPACT_PREFIX = '# Resuming from a compaction';

const STATE_MAX_BYTES = 65536;
const MAX_UNHASHED = 16;
const MAX_PENDING_TM = 32;
const TELEMETRY_MAX_FILE_BYTES = 64 * 1024 * 1024;
const TELEMETRY_MAX_LINE_BYTES = 1024;
const UNASSIGNED_PROJECT = Object.freeze({ projId: 'unassigned', projName: 'General / No Workspace' });
const SYSTEM_DIR_MARKERS = ['/.gemini/', '/appdata/', '/library/application support/', '/.config/'];

const O_READ =
  fs.constants.O_RDONLY |
  (fs.constants.O_NONBLOCK || 0) |
  (fs.constants.O_NOFOLLOW || 0);

// Note: .svg is XML text and intentionally excluded so large SVGs remain range-gated.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico',
  '.pdf',
  '.mp3', '.wav', '.ogg', '.flac',
  '.mp4', '.webm', '.mov',
  '.zip', '.gz', '.7z',
  '.woff', '.woff2', '.ttf', '.otf',
  '.exe', '.dll',
]);

const TOKEN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const WIN_DOS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])$/i;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = performance.now() + ms;
    while (performance.now() < end) { /* bounded spin fallback */ }
  }
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanTokenId(v) {
  return typeof v === 'string' && TOKEN_ID_RE.test(v) ? v : '';
}

function cleanCallId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 ? v : '';
}

function cleanStepIdx(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e9) return v;
  if (typeof v === 'string' && /^\d{1,9}$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isInteger(n) && n >= 0 && n < 1e9) return n;
  }
  return null;
}

function parseOptInt(v) {
  if (v === undefined || v === null) return { present: false, valid: true, value: null };
  if (typeof v === 'number') {
    if (Number.isSafeInteger(v)) return { present: true, valid: true, value: v };
    return { present: true, valid: false, value: null };
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '') return { present: false, valid: true, value: null };
    if (/^-?\d{1,15}$/.test(s)) {
      const n = Number(s);
      if (Number.isSafeInteger(n)) return { present: true, valid: true, value: n };
    }
    return { present: true, valid: false, value: null };
  }
  return { present: true, valid: false, value: null };
}

function stripOuterQuotes(raw) {
  if (typeof raw !== 'string') return '';
  if (raw.length >= 2 && raw[0] === '"' && raw[raw.length - 1] === '"') {
    return raw.slice(1, -1);
  }
  return raw;
}

function checkWin32BodySegments(body) {
  if (typeof body !== 'string') return false;
  if (body.includes(':')) return false;
  if (/["*?<>|]/.test(body)) return false;
  const segments = body.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg) continue;
    if (seg !== '.' && seg !== '..') {
      if (seg.endsWith('.') || seg.endsWith(' ')) return false;
    }
    const stem = seg.split('.')[0].replace(/ +$/, '');
    if (WIN_DOS_DEVICE_RE.test(stem)) return false;
  }
  return true;
}

function isSafeLocalPath(raw, platform = process.platform) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length >= MAX_PATH_CHARS) return false;
  if (/[\x00-\x1f]/.test(raw)) return false;
  if (/^[\\/]{2}/.test(raw) || /^[\\/]\?\?[\\/]/.test(raw)) return false;

  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(raw)) return false;
    return checkWin32BodySegments(raw.slice(3));
  }
  return raw.startsWith('/');
}

function resolveTargetPath(args, workspacePaths, platform = process.platform) {
  if (!isObj(args)) return { ok: false };
  const rawArg =
    typeof args.Path === 'string' && args.Path.length > 0
      ? args.Path
      : typeof args.AbsolutePath === 'string' && args.AbsolutePath.length > 0
        ? args.AbsolutePath
        : '';
  const cleaned = stripOuterQuotes(rawArg);
  if (!cleaned || cleaned.length >= MAX_PATH_CHARS) return { ok: false };
  if (/[\x00-\x1f]/.test(cleaned)) return { ok: false };
  if (/^[\\/]{2}/.test(cleaned) || /^[\\/]\?\?[\\/]/.test(cleaned)) return { ok: false };

  const pMod = platform === 'win32' ? path.win32 : path.posix;

  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
      if (!isSafeLocalPath(cleaned, platform)) return { ok: false };
      const absPath = pMod.resolve(cleaned);
      if (!isSafeLocalPath(absPath, platform)) return { ok: false };
      return {
        ok: true,
        absPath,
        walkBase: pMod.parse(cleaned).root,
        walkSegments: cleaned.slice(3).split(/[\\/]+/).filter(Boolean),
      };
    }
    if (/^[A-Za-z]:/.test(cleaned) || /^[\\/]/.test(cleaned)) {
      return { ok: false };
    }
    if (!checkWin32BodySegments(cleaned)) return { ok: false };
    const ws0 = Array.isArray(workspacePaths) && workspacePaths.length > 0 ? stripOuterQuotes(workspacePaths[0]) : '';
    if (!isSafeLocalPath(ws0, platform)) return { ok: false };
    const resolvedWs0 = pMod.resolve(ws0);
    const absPath = pMod.resolve(resolvedWs0, cleaned);
    if (!isSafeLocalPath(absPath, platform)) return { ok: false };
    return {
      ok: true,
      absPath,
      walkBase: resolvedWs0,
      walkSegments: cleaned.split(/[\\/]+/).filter(Boolean),
    };
  }

  if (cleaned.startsWith('/')) {
    if (!isSafeLocalPath(cleaned, platform)) return { ok: false };
    const absPath = pMod.resolve(cleaned);
    if (!isSafeLocalPath(absPath, platform)) return { ok: false };
    return {
      ok: true,
      absPath,
      walkBase: '/',
      walkSegments: cleaned.slice(1).split('/').filter(Boolean),
    };
  }

  const ws0 = Array.isArray(workspacePaths) && workspacePaths.length > 0 ? stripOuterQuotes(workspacePaths[0]) : '';
  if (!isSafeLocalPath(ws0, platform)) return { ok: false };
  const resolvedWs0 = pMod.resolve(ws0);
  const absPath = pMod.resolve(resolvedWs0, cleaned);
  if (!isSafeLocalPath(absPath, platform)) return { ok: false };
  return {
    ok: true,
    absPath,
    walkBase: resolvedWs0,
    walkSegments: cleaned.split('/').filter(Boolean),
  };
}

function hasNoReparseDirChain(dirPath, requireAllExist, fsImpl = fs, platform = process.platform) {
  if (!isSafeLocalPath(dirPath, platform)) return false;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pMod.resolve(dirPath);
  const parsed = pMod.parse(resolved);
  let cur = parsed.root;
  try {
    const rootStat = fsImpl.lstatSync(cur, { bigint: true });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  } catch {
    return false;
  }

  const rel = resolved.slice(parsed.root.length);
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  for (const part of parts) {
    cur = pMod.join(cur, part);
    let st;
    try {
      st = fsImpl.lstatSync(cur, { bigint: true });
    } catch (e) {
      if (!requireAllExist && e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
        return e.code === 'ENOENT';
      }
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

function hasNoReparseAncestors(targetInfo, fsImpl = fs, platform = process.platform) {
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const parentDir = pMod.dirname(targetInfo.absPath);
  if (!hasNoReparseDirChain(parentDir, true, fsImpl, platform)) return false;

  if (targetInfo.walkBase && Array.isArray(targetInfo.walkSegments) && targetInfo.walkSegments.includes('..')) {
    if (!hasNoReparseDirChain(targetInfo.walkBase, true, fsImpl, platform)) return false;
    let cur = targetInfo.walkBase;
    for (let i = 0; i < targetInfo.walkSegments.length - 1; i++) {
      const seg = targetInfo.walkSegments[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        cur = pMod.dirname(cur);
        continue;
      }
      cur = pMod.join(cur, seg);
      try {
        const st = fsImpl.lstatSync(cur, { bigint: true });
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

function realpathNative(p, fsImpl = fs) {
  if (fsImpl.realpathSync && typeof fsImpl.realpathSync.native === 'function') {
    return fsImpl.realpathSync.native(p);
  }
  return fsImpl.realpathSync(p);
}

function openRegularSingleLink(targetInfo, fsImpl = fs, platform = process.platform) {
  if (!targetInfo || !targetInfo.ok) return { ok: false, reason: 'invalid_path' };
  if (!hasNoReparseAncestors(targetInfo, fsImpl, platform)) {
    return { ok: false, reason: 'reparse_ancestor' };
  }

  let lstat;
  try {
    lstat = fsImpl.lstatSync(targetInfo.absPath, { bigint: true });
  } catch {
    return { ok: false, reason: 'lstat_failed' };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, reason: 'not_regular_file' };
  }

  let fd;
  try {
    fd = fsImpl.openSync(targetInfo.absPath, O_READ);
  } catch {
    return { ok: false, reason: 'open_failed' };
  }

  try {
    const fstat = fsImpl.fstatSync(fd, { bigint: true });
    if (!fstat.isFile()) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
      return { ok: false, reason: 'not_regular_fd' };
    }
    if (fstat.dev !== lstat.dev || (lstat.ino > 0n && fstat.ino !== lstat.ino)) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
      return { ok: false, reason: 'inode_mismatch' };
    }

    const realTarget = realpathNative(targetInfo.absPath, fsImpl);
    if (!isSafeLocalPath(realTarget, platform)) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
      return { ok: false, reason: 'unsafe_realpath' };
    }
    const realStat = fsImpl.lstatSync(realTarget, { bigint: true });
    if (
      realStat.isSymbolicLink() ||
      !realStat.isFile() ||
      realStat.dev !== fstat.dev ||
      (fstat.ino > 0n && realStat.ino !== fstat.ino)
    ) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
      return { ok: false, reason: 'realpath_mismatch' };
    }

    const singleLink = typeof fstat.nlink === 'bigint' ? fstat.nlink <= 1n : Number(fstat.nlink) <= 1;
    const size = Number(fstat.size);
    if (!Number.isFinite(size) || size < 0) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
      return { ok: false, reason: 'bad_size' };
    }

    return { ok: true, fd, size, singleLink, realTarget };
  } catch {
    try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    return { ok: false, reason: 'stat_failed' };
  }
}

function normalizeComparePath(p, platform = process.platform) {
  if (platform === 'win32') {
    const s = path.win32.resolve(p).replace(/\//g, '\\').toLowerCase();
    const root = path.win32.parse(s).root;
    return s === root ? root : s.replace(/\\+$/, '');
  }
  const s = path.posix.resolve(p);
  return s === '/' ? '/' : s.replace(/\/+$/, '');
}

function isRealPathInside(realDir, realFile, platform = process.platform) {
  const dirNorm = normalizeComparePath(realDir, platform);
  const fileNorm = normalizeComparePath(realFile, platform);
  if (fileNorm === dirNorm) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = dirNorm.endsWith(sep) ? dirNorm : dirNorm + sep;
  return fileNorm.startsWith(prefix);
}

function isStrictlyInsideWorkspace(realTarget, workspacePaths, fsImpl = fs, platform = process.platform) {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) return false;
  for (const rawWs of workspacePaths) {
    const ws = stripOuterQuotes(rawWs);
    if (!isSafeLocalPath(ws, platform)) continue;
    if (!hasNoReparseDirChain(ws, true, fsImpl, platform)) continue;
    try {
      const realWs = realpathNative(ws, fsImpl);
      if (!isSafeLocalPath(realWs, platform)) continue;
      if (isRealPathInside(realWs, realTarget, platform)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

// Reads a top-level string property from a potentially truncated JSON object line
// without matching escaped quotes or nested objects/arrays inside "content".
function topLevelStringField(line, wantedKey) {
  const n = line.length;
  let i = 0;
  const skipWs = () => {
    while (i < n) {
      const c = line.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) i++;
      else break;
    }
  };
  const readJsonString = () => {
    const start = i;
    i++;
    while (i < n) {
      const q = line.indexOf('"', i);
      if (q < 0) return null;
      let backslashes = 0;
      for (let k = q - 1; k > start && line.charCodeAt(k) === 92; k--) backslashes++;
      i = q + 1;
      if ((backslashes & 1) === 0) return line.slice(start, i);
    }
    return null;
  };

  skipWs();
  if (i >= n || line[i] !== '{') return undefined;
  i++;
  let depth = 1;
  let expectKey = true;
  const wantedRaw = JSON.stringify(wantedKey);

  while (i < n && depth > 0) {
    skipWs();
    if (i >= n) break;
    const ch = line[i];
    if (ch === '"') {
      const rawStr = readJsonString();
      if (rawStr === null) return undefined;
      if (depth === 1 && expectKey) {
        skipWs();
        if (i >= n || line[i] !== ':') return undefined;
        i++;
        skipWs();
        if (rawStr === wantedRaw) {
          if (i >= n || line[i] !== '"') return undefined;
          const valRaw = readJsonString();
          if (valRaw === null) return undefined;
          try { return JSON.parse(valRaw); } catch { return undefined; }
        }
        expectKey = false;
      }
      continue;
    }
    if (ch === '{' || ch === '[') { depth++; i++; continue; }
    if (ch === '}' || ch === ']') { depth--; i++; continue; }
    if (ch === ',') {
      if (depth === 1) expectKey = true;
      i++;
      continue;
    }
    i++;
  }
  return undefined;
}

function inspectRoleLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return { saw: false, verdict: null };
  let parsed;
  try { parsed = JSON.parse(line); } catch { parsed = null; }
  if (isObj(parsed)) {
    if (parsed.source === 'USER_EXPLICIT') return { saw: true, verdict: false };
    if (parsed.type === 'PLANNER_RESPONSE') return { saw: true, verdict: true };
    return { saw: true, verdict: null };
  }
  const src = topLevelStringField(line, 'source');
  const typ = topLevelStringField(line, 'type');
  const saw = src !== undefined || typ !== undefined;
  if (src === 'USER_EXPLICIT') return { saw: true, verdict: false };
  if (typ === 'PLANNER_RESPONSE') return { saw: true, verdict: true };
  return { saw, verdict: null };
}

function detectIsSubagent(transcriptPath, fsImpl = fs, platform = process.platform) {
  const cleaned = stripOuterQuotes(transcriptPath);
  if (!isSafeLocalPath(cleaned, platform)) return false;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const absPath = pMod.resolve(cleaned);
  const opened = openRegularSingleLink({ ok: true, absPath }, fsImpl, platform);
  if (!opened.ok) return false;

  try {
    if (opened.size === 0) return false;
    const maxScan = Math.min(HEAD_MAX_BYTES, opened.size);
    const chunkLen = Math.min(HEAD_CHUNK_BYTES, maxScan);
    const buf = Buffer.allocUnsafe(chunkLen);
    let pos = 0;
    let carry = '';
    let firstPass = true;
    let sawRecord = false;

    while (pos < maxScan) {
      const toRead = Math.min(chunkLen, maxScan - pos);
      const got = fsImpl.readSync(opened.fd, buf, 0, toRead, pos);
      if (got <= 0) break;
      pos += got;
      let chunkStr = buf.subarray(0, got).toString('utf8');
      if (firstPass) {
        chunkStr = chunkStr.replace(/^\uFEFF/, '');
        firstPass = false;
      }
      const combined = carry + chunkStr;
      const lines = combined.split('\n');
      carry = pos < opened.size ? lines.pop() : '';

      for (const rawLine of lines) {
        const res = inspectRoleLine(rawLine);
        if (res.saw) sawRecord = true;
        if (res.verdict !== null) return res.verdict;
      }
      if (carry.length >= HEAD_CHUNK_BYTES) {
        const res = inspectRoleLine(carry);
        if (res.saw) sawRecord = true;
        if (res.verdict !== null) return res.verdict;
      }
    }

    if (carry) {
      const res = inspectRoleLine(carry);
      if (res.saw) sawRecord = true;
      if (res.verdict !== null) return res.verdict;
    }
    // If we reached actual EOF of a non-empty transcript without USER_EXPLICIT, it is a Subagent;
    // if we hit the 512 KB scan ceiling before reaching USER_EXPLICIT or PLANNER_RESPONSE, default conservatively to Coordinator.
    return pos >= opened.size ? sawRecord : false;
  } catch {
    return false;
  } finally {
    try { fsImpl.closeSync(opened.fd); } catch { /* ignore */ }
  }
}

function safeTokenCount(v) {
  if (!Number.isFinite(v) || v < 0) return NaN;
  const r = Math.round(v);
  return r < 1e9 ? r : NaN;
}

function rowTokens(o) {
  const input = safeTokenCount(o.input_tokens);
  const cache = o.cache_read_tokens !== undefined ? safeTokenCount(o.cache_read_tokens) : 0;
  const out = o.output_tokens !== undefined ? safeTokenCount(o.output_tokens) : 0;
  if (!Number.isFinite(input) || !Number.isFinite(cache) || !Number.isFinite(out)) return null;
  const total = input + cache + out;
  return total >= 0 && total < 1e9 ? { total, out } : null;
}

function scanLinesNewestFirst(lines, lim) {
  let lastCall = null;
  let plannerCalls = 0;
  let newestCompactionStepIdx = -1;
  let compactBaseTokens = 0;
  let freshAfterCompaction = false;
  let extraTokens = 0;

  for (let i = lines.length - 1; i >= 0; i--) {
    if ((i & 511) === 0 && performance.now() > lim.until) return { cut: true };
    const line = lines[i];
    if (!line) continue;

    const maybePlanner = line.includes('"type":"PLANNER_RESPONSE"');
    const maybeCompact =
      newestCompactionStepIdx < 0 &&
      line.includes('"type":"CHECKPOINT"') &&
      line.includes('Resuming from a compaction');

    if (lastCall && !maybePlanner && !maybeCompact) {
      if (newestCompactionStepIdx >= 0) {
        return {
          lastCall,
          newestCompactionStepIdx,
          compactBaseTokens,
          freshAfterCompaction,
          extraTokens,
          done: true,
        };
      }
      continue;
    }

    if (!lastCall && newestCompactionStepIdx >= 0 && !maybePlanner) {
      continue;
    }

    let o;
    try {
      o = JSON.parse(line);
    } catch {
      if (++lim.bad > lim.maxBad) return { cut: true };
      continue;
    }
    if (!isObj(o)) continue;

    if (o.type === 'PLANNER_RESPONSE') {
      const t = rowTokens(o);
      if (!t) continue;
      if (newestCompactionStepIdx >= 0) {
        // Older than the newest compaction; do not carry pre-compaction context size forward.
        return {
          lastCall,
          newestCompactionStepIdx,
          compactBaseTokens,
          freshAfterCompaction,
          extraTokens,
          done: true,
        };
      }
      plannerCalls++;
      if (!lastCall) {
        lastCall = t;
      }
      if (plannerCalls >= MIN_SETTLED_PLANNER_CALLS) {
        return {
          lastCall,
          newestCompactionStepIdx,
          compactBaseTokens,
          freshAfterCompaction,
          extraTokens,
          done: true,
        };
      }
      continue;
    }

    if (
      o.type === 'CHECKPOINT' &&
      o.source === 'SYSTEM' &&
      typeof o.content === 'string' &&
      o.content.startsWith(COMPACT_PREFIX)
    ) {
      if (newestCompactionStepIdx < 0) {
        const step = cleanStepIdx(o.step_index);
        if (step !== null) {
          newestCompactionStepIdx = step;
          const ct = rowTokens(o);
          compactBaseTokens = ct ? Math.max(0, ct.total - ct.out) : 0;
          if (!lastCall) freshAfterCompaction = true;
          if (lastCall) {
            return {
              lastCall,
              newestCompactionStepIdx,
              compactBaseTokens,
              freshAfterCompaction,
              extraTokens,
              done: true,
            };
          }
        }
      }
      continue;
    }

    if (!lastCall && newestCompactionStepIdx < 0) {
      const text = typeof o.content === 'string' ? o.content : '';
      if (text.length > 0) {
        extraTokens += Math.min(MAX_EXTRA_TOKENS, Math.ceil(text.length / 4));
      }
    }
  }

  return {
    lastCall,
    newestCompactionStepIdx,
    compactBaseTokens,
    freshAfterCompaction,
    extraTokens,
    done: Boolean(
      (lastCall && newestCompactionStepIdx >= 0) || plannerCalls >= MIN_SETTLED_PLANNER_CALLS
    ),
  };
}

function scanTranscriptTail(transcriptPath, fsImpl = fs, platform = process.platform) {
  const cleaned = stripOuterQuotes(transcriptPath);
  if (!isSafeLocalPath(cleaned, platform)) return null;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const absPath = pMod.resolve(cleaned);
  const opened = openRegularSingleLink({ ok: true, absPath }, fsImpl, platform);
  if (!opened.ok) return null;

  const lim = {
    bad: 0,
    maxBad: MAX_BAD_LINES,
    until: performance.now() + SCAN_BUDGET_MS,
  };

  let scanOut = null;
  try {
    if (opened.size === 0) {
      return { tokens: 0, hasPlannerCall: false, newestCompactionStepIdx: -1 };
    }
    for (const want of TAIL_SIZES) {
      const len = Math.min(want, opened.size);
      const buf = Buffer.allocUnsafe(len);
      const got = fsImpl.readSync(opened.fd, buf, 0, len, opened.size - len);
      const lines = buf.subarray(0, got).toString('utf8').split('\n');
      if (len < opened.size) lines.shift();
      lim.bad = 0;
      scanOut = scanLinesNewestFirst(lines, lim);
      if (scanOut.cut) return null;
      if (scanOut.done || len >= opened.size) break;
    }
  } catch {
    return null;
  } finally {
    try { fsImpl.closeSync(opened.fd); } catch { /* ignore */ }
  }

  if (!scanOut) return null;
  const base = scanOut.freshAfterCompaction
    ? scanOut.compactBaseTokens
    : scanOut.lastCall
      ? scanOut.lastCall.total
      : 0;
  const hasPlannerCall = Boolean(scanOut.lastCall) || scanOut.freshAfterCompaction;
  const tokens = hasPlannerCall ? base + scanOut.extraTokens : 0;
  if (!(tokens < 1e9)) return null;

  return {
    tokens,
    hasPlannerCall,
    newestCompactionStepIdx: scanOut.newestCompactionStepIdx,
  };
}

function resolveStateInfo(payload, fsImpl = fs, platform = process.platform) {
  if (!isObj(payload)) return null;
  const convId = cleanTokenId(payload.conversationId);
  if (!convId) return null;
  const rawArt = stripOuterQuotes(payload.artifactDirectoryPath);
  if (!isSafeLocalPath(rawArt, platform)) return null;
  if (!hasNoReparseDirChain(rawArt, false, fsImpl, platform)) return null;

  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const artDir = pMod.resolve(rawArt);
  const scratchDir = pMod.join(artDir, 'scratch');
  try {
    const st = fsImpl.lstatSync(scratchDir, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') return null;
  }

  const statePath = pMod.join(scratchDir, `.token-governor-${convId}.json`);
  const lockPath = pMod.join(scratchDir, `.token-governor-${convId}.lock`);
  if (!isSafeLocalPath(statePath, platform) || !isSafeLocalPath(lockPath, platform)) return null;

  return { convId, artDir, scratchDir, statePath, lockPath };
}

function defaultState() {
  return {
    version: 1,
    lastCompactionStepIdx: -1,
    buckets: {},
    reads: [],
    unhashed: [],
  };
}

function cleanTmInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= -1 && v < 1e15 ? v : -1;
}

function cleanTmExt(v) {
  if (typeof v !== 'string') return '';
  return v.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 16);
}

// Compact telemetry metadata stashed on pending reads so --post-read can emit
// confirm_read without touching the target file again.
function sanitizeTm(tm) {
  if (!isObj(tm)) return null;
  const fb = cleanTmInt(tm.fb);
  if (fb < 0) return null;
  const sh = typeof tm.sh === 'string' && /^(?:[0-9a-f]{12}|unhashed)$/.test(tm.sh) ? tm.sh : '';
  const out = {
    fb,
    bin: tm.bin === 1 ? 1 : 0,
    ext: cleanTmExt(tm.ext),
    bd: tm.bd === 1 ? 1 : 0,
    sl: cleanTmInt(tm.sl),
    el: cleanTmInt(tm.el),
    bo: cleanTmInt(tm.bo),
    sh,
  };
  if (tm.sub === 0 || tm.sub === 1) out.sub = tm.sub;
  return out;
}

function capPendingTm(reads) {
  let kept = 0;
  for (let i = reads.length - 1; i >= 0; i--) {
    const r = reads[i];
    if (!r.tm) continue;
    if (r.status !== 'pending' || kept >= MAX_PENDING_TM) {
      delete r.tm;
      continue;
    }
    kept++;
  }
  return reads;
}

function pruneUnhashed(list, nowMs) {
  if (!Array.isArray(list)) return [];
  const kept = list.filter(u => isObj(u) && nowMs - u.tsMs < PENDING_TTL_MS);
  return kept.length > MAX_UNHASHED ? kept.slice(-MAX_UNHASHED) : kept;
}

function sanitizeState(raw) {
  if (!isObj(raw)) return defaultState();
  const lastCompactionStepIdx =
    typeof raw.lastCompactionStepIdx === 'number' &&
    Number.isInteger(raw.lastCompactionStepIdx) &&
    raw.lastCompactionStepIdx >= -1 &&
    raw.lastCompactionStepIdx < 1e9
      ? raw.lastCompactionStepIdx
      : -1;

  const buckets = {};
  if (isObj(raw.buckets)) {
    for (const k of ['coord_80k', 'coord_115k', 'coord_135k', 'worker_135k']) {
      if (raw.buckets[k] === true) buckets[k] = true;
    }
  }

  const reads = [];
  if (Array.isArray(raw.reads)) {
    for (const item of raw.reads) {
      if (!isObj(item)) continue;
      if (typeof item.key !== 'string' || item.key.length === 0 || item.key.length > 128) continue;
      if (item.status !== 'pending' && item.status !== 'confirmed') continue;
      const tsMs = typeof item.tsMs === 'number' && Number.isFinite(item.tsMs) ? item.tsMs : 0;
      const callId = typeof item.callId === 'string' && item.callId.length <= 256 ? item.callId : '';
      const stepIdx = cleanStepIdx(item.stepIdx);
      const entry = { key: item.key, callId, status: item.status, stepIdx, tsMs };
      if (item.status === 'pending') {
        const tm = sanitizeTm(item.tm);
        if (tm) entry.tm = tm;
      }
      reads.push(entry);
    }
  }

  const unhashed = [];
  if (Array.isArray(raw.unhashed)) {
    for (const item of raw.unhashed) {
      if (!isObj(item)) continue;
      const callId = typeof item.callId === 'string' && item.callId.length > 0 && item.callId.length <= 256 ? item.callId : '';
      if (!callId) continue;
      const tsMs = typeof item.tsMs === 'number' && Number.isFinite(item.tsMs) ? item.tsMs : 0;
      const tm = sanitizeTm(item.tm);
      if (!tm) continue;
      unhashed.push({ callId, stepIdx: cleanStepIdx(item.stepIdx), tsMs, tm });
    }
  }

  const cappedReads = reads.length > MAX_LEDGER_READS ? reads.slice(-MAX_LEDGER_READS) : reads;
  return {
    version: 1,
    lastCompactionStepIdx,
    buckets,
    reads: capPendingTm(cappedReads),
    unhashed: unhashed.length > MAX_UNHASHED ? unhashed.slice(-MAX_UNHASHED) : unhashed,
  };
}

function loadStateUnlocked(stateInfo, fsImpl = fs) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const st = fsImpl.lstatSync(stateInfo.statePath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return defaultState();
      const raw = fsImpl.readFileSync(stateInfo.statePath, 'utf8');
      return sanitizeState(JSON.parse(raw));
    } catch (e) {
      if (e && e.code === 'ENOENT') return defaultState();
      if (e && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') && attempt < 3) {
        sleepMs(5 + attempt * 5);
        continue;
      }
      return defaultState();
    }
  }
  return defaultState();
}

function saveStateUnlocked(stateInfo, state, fsImpl = fs) {
  try {
    fsImpl.mkdirSync(stateInfo.scratchDir, { recursive: true });
    const dirStat = fsImpl.lstatSync(stateInfo.scratchDir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  } catch {
    return false;
  }

  if (state.reads.length > MAX_LEDGER_READS) {
    state.reads = state.reads.slice(-MAX_LEDGER_READS);
  }

  if (!Array.isArray(state.unhashed)) state.unhashed = [];
  let serialized = JSON.stringify(state);
  let byteLen = Buffer.byteLength(serialized, 'utf8');

  // Priority stripping: optional telemetry stash first, confirmed ledger keys last.
  if (byteLen >= STATE_MAX_BYTES && state.unhashed.length > 0) {
    state.unhashed = [];
    serialized = JSON.stringify(state);
    byteLen = Buffer.byteLength(serialized, 'utf8');
  }
  let tmIdx = 0;
  while (byteLen >= STATE_MAX_BYTES && tmIdx < state.reads.length) {
    let excess = byteLen - (STATE_MAX_BYTES - 2048);
    while (excess > 0 && tmIdx < state.reads.length) {
      const r = state.reads[tmIdx++];
      if (r && r.tm) {
        excess -= JSON.stringify(r.tm).length + 6;
        delete r.tm;
      }
    }
    serialized = JSON.stringify(state);
    byteLen = Buffer.byteLength(serialized, 'utf8');
  }
  while (byteLen >= STATE_MAX_BYTES && state.reads.length > 1) {
    const drop = Math.max(1, Math.ceil((byteLen - 62000) / 120));
    state.reads = state.reads.slice(drop);
    serialized = JSON.stringify(state);
    byteLen = Buffer.byteLength(serialized, 'utf8');
  }

  const randHex = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${stateInfo.statePath}.${process.pid}.${randHex}.tmp`;

  try {
    fsImpl.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
  } catch {
    try { fsImpl.unlinkSync(tmpPath); } catch { /* ignore */ }
    return false;
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fsImpl.renameSync(tmpPath, stateInfo.statePath);
      return true;
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY') && attempt < 4) {
        sleepMs(5 + Math.floor(Math.random() * 12));
        continue;
      }
      break;
    }
  }

  try { fsImpl.unlinkSync(tmpPath); } catch { /* ignore */ }
  return false;
}

function mutateStateAtomic(stateInfo, mutatorFn, fsImpl = fs) {
  if (!stateInfo) return { saved: false, output: null };

  try {
    fsImpl.mkdirSync(stateInfo.scratchDir, { recursive: true });
    const dirStat = fsImpl.lstatSync(stateInfo.scratchDir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { saved: false, output: null };
    }
  } catch {
    return { saved: false, output: null };
  }

  let lockFd = null;
  const deadline = performance.now() + 600;
  while (performance.now() < deadline) {
    try {
      lockFd = fsImpl.openSync(stateInfo.lockPath, 'wx');
      break;
    } catch (e) {
      if (e && (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY')) {
        if (e.code === 'EEXIST') {
          try {
            const lst = fsImpl.lstatSync(stateInfo.lockPath);
            if (Date.now() - lst.mtimeMs > 2500) {
              fsImpl.unlinkSync(stateInfo.lockPath);
              continue;
            }
          } catch { /* lock already released */ }
        }
        sleepMs(4 + Math.floor(Math.random() * 8));
        continue;
      }
      break;
    }
  }

  try {
    const state = loadStateUnlocked(stateInfo, fsImpl);
    const decision = mutatorFn(state);
    if (!decision || !decision.shouldSave) {
      return { saved: lockFd !== null, output: decision ? decision.output : null };
    }
    if (lockFd === null) {
      return { saved: false, output: decision.output };
    }
    const saved = saveStateUnlocked(stateInfo, state, fsImpl);
    return { saved, output: decision.output };
  } finally {
    if (lockFd !== null) {
      try { fsImpl.closeSync(lockFd); } catch { /* ignore */ }
      try { fsImpl.unlinkSync(stateInfo.lockPath); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Local telemetry (opt-out via TOKEN_GOVERNOR_TELEMETRY=0|false|off).
// Every helper below is fail-silent and runs outside mutateStateAtomic.
// ---------------------------------------------------------------------------

function isTelemetryDisabled() {
  const v = process.env.TOKEN_GOVERNOR_TELEMETRY;
  if (typeof v !== 'string') return false;
  const s = v.trim().toLowerCase();
  return s === '0' || s === 'false' || s === 'off';
}

function cleanCandidatePath(raw) {
  const s = stripOuterQuotes(raw);
  if (!s || s.length >= MAX_PATH_CHARS || /[\x00-\x1f]/.test(s)) return '';
  return s;
}

function deepestExistingRealpath(p, fsImpl = fs) {
  let cur = path.resolve(p);
  for (let i = 0; i < 512; i++) {
    try {
      return realpathNative(cur, fsImpl);
    } catch { /* walk up */ }
    const parent = path.dirname(cur);
    if (parent === cur) return '';
    cur = parent;
  }
  return '';
}

function pathVariants(p, fsImpl = fs) {
  const out = [];
  if (typeof p !== 'string' || !p) return out;
  out.push(p);
  try {
    const r = realpathNative(p, fsImpl);
    if (r && r !== p) out.push(r);
  } catch { /* ignore */ }
  return out;
}

// True when any payload path lives under the host os.tmpdir() (test runs).
function isTmpTestPayload(payload) {
  try {
    if (!isObj(payload)) return false;
    const platform = process.platform;
    const roots = pathVariants(os.tmpdir(), fs);
    if (roots.length === 0) return false;
    const cands = [payload.artifactDirectoryPath, payload.transcriptPath];
    if (Array.isArray(payload.workspacePaths)) cands.push(...payload.workspacePaths);
    for (const raw of cands) {
      const c = cleanCandidatePath(raw);
      if (!c) continue;
      const resolved = path.resolve(c);
      const real = deepestExistingRealpath(resolved, fs);
      for (const root of roots) {
        if (isRealPathInside(root, resolved, platform)) return true;
        if (real && isRealPathInside(root, real, platform)) return true;
      }
    }
  } catch { /* fall through */ }
  return false;
}

function resolveTelemetryDir(payload, deps = {}) {
  if (isTelemetryDisabled()) return '';
  if (typeof deps.telemetryDir === 'string' && deps.telemetryDir.length > 0) return deps.telemetryDir;
  const envDir = process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
  if (typeof envDir === 'string' && envDir.trim().length > 0) return envDir.trim();
  if (isTmpTestPayload(payload)) return '';
  const home = os.homedir();
  if (!home) return '';
  return path.join(home, '.gemini', 'token-governor-telemetry');
}

// Shared with dashboard/indexer.js: never derives a project name from a home,
// drive-root, app-data, config, or temp directory, so usernames never leak.
function resolveSafeProjectIdentity(workspacePaths, opts = {}) {
  try {
    const platform = opts.platform || process.platform;
    const fsImpl = opts.fs || fs;
    const pMod = platform === 'win32' ? path.win32 : path.posix;
    const rawWs = Array.isArray(workspacePaths)
      ? (workspacePaths.length > 0 ? workspacePaths[0] : '')
      : workspacePaths;
    const ws0 = cleanCandidatePath(rawWs);
    if (!ws0 || !isSafeLocalPath(ws0, platform)) return { ...UNASSIGNED_PROJECT };
    let realWs = pMod.resolve(ws0);
    try {
      const r = realpathNative(realWs, fsImpl);
      if (r && isSafeLocalPath(r, platform)) realWs = pMod.resolve(r);
    } catch { /* keep lexical path */ }

    const norm = normalizeComparePath(realWs, platform);
    if (pMod.dirname(realWs) === realWs || norm === normalizeComparePath(pMod.parse(realWs).root, platform)) {
      return { ...UNASSIGNED_PROJECT };
    }
    const slashed = (norm.replace(/\\/g, '/') + '/').toLowerCase();
    for (const marker of SYSTEM_DIR_MARKERS) {
      if (slashed.includes(marker)) return { ...UNASSIGNED_PROJECT };
    }
    const homeRaw = opts.homedir !== undefined ? opts.homedir : os.homedir();
    for (const h of pathVariants(homeRaw, fsImpl)) {
      if (!isSafeLocalPath(h, platform)) continue;
      // Workspace equal to home, or an ancestor of home (e.g. the Users folder).
      if (isRealPathInside(norm, h, platform)) return { ...UNASSIGNED_PROJECT };
    }
    const tmpRaw = opts.tmpdir !== undefined ? opts.tmpdir : os.tmpdir();
    for (const t of pathVariants(tmpRaw, fsImpl)) {
      if (!isSafeLocalPath(t, platform)) continue;
      if (isRealPathInside(t, norm, platform)) return { ...UNASSIGNED_PROJECT };
    }

    const projId = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
    const projName =
      pMod.basename(realWs).replace(/[^\x20-\x7E]/g, '').trim().slice(0, 64) ||
      'workspace-' + projId.slice(0, 6);
    return { projId, projName };
  } catch {
    return { ...UNASSIGNED_PROJECT };
  }
}

function serializeTelemetryLine(event) {
  if (!isObj(event)) return null;
  const copy = { ...event };
  if (typeof copy.callId === 'string') {
    copy.callId = copy.callId.replace(/[^\x20-\x7E]/g, '').slice(0, 64);
  }
  const line = JSON.stringify(copy).replace(/[^\x00-\x7E]/g, '') + '\n';
  const buf = Buffer.from(line, 'utf8');
  return buf.length < TELEMETRY_MAX_LINE_BYTES ? buf : null;
}

function telemetryMonth(nowMs) {
  const d = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Append one JSONL event to <telemetryDir>/events-YYYY-MM.jsonl with
// pre-open lstat, O_NOFOLLOW open, fstat, and post-open realpath verification.
function appendTelemetryEvent(telemetryDir, event, deps = {}) {
  try {
    const fsImpl = deps.fs || fs;
    const platform = process.platform;
    const pMod = platform === 'win32' ? path.win32 : path.posix;
    if (!isObj(event) || !isSafeLocalPath(telemetryDir, platform)) return false;
    const dir = pMod.resolve(telemetryDir);
    // Steady state: one full-chain check proves every component exists and is a
    // non-reparse directory, so mkdir and the pre-create check are skipped.
    if (!hasNoReparseDirChain(dir, true, fsImpl, platform)) {
      if (!hasNoReparseDirChain(dir, false, fsImpl, platform)) return false;
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!hasNoReparseDirChain(dir, true, fsImpl, platform)) return false;
    }
    const realTelemetryDir = realpathNative(dir, fsImpl);
    if (!isSafeLocalPath(realTelemetryDir, platform)) return false;

    const buf = serializeTelemetryLine(event);
    if (!buf) return false;

    const eventFilePath = pMod.join(dir, `events-${telemetryMonth(event.ts)}.jsonl`);
    let preLstat = null;
    try {
      preLstat = fsImpl.lstatSync(eventFilePath, { bigint: true });
    } catch (e) {
      if (!e || e.code !== 'ENOENT') return false;
    }
    if (preLstat && (preLstat.isSymbolicLink() || !preLstat.isFile())) return false;

    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
    const fd = fsImpl.openSync(eventFilePath, flags, 0o600);
    try {
      const fstat = fsImpl.fstatSync(fd, { bigint: true });
      if (!fstat.isFile()) return false;
      const multiLink = typeof fstat.nlink === 'bigint' ? fstat.nlink > 1n : Number(fstat.nlink) > 1;
      if (multiLink) return false;
      if (Number(fstat.size) >= TELEMETRY_MAX_FILE_BYTES) return false;
      if (preLstat && (fstat.dev !== preLstat.dev || (preLstat.ino > 0n && fstat.ino !== preLstat.ino))) {
        return false;
      }
      const realEventFile = realpathNative(eventFilePath, fsImpl);
      const postLstat = fsImpl.lstatSync(realEventFile, { bigint: true });
      if (
        postLstat.isSymbolicLink() ||
        !postLstat.isFile() ||
        (typeof postLstat.nlink === 'bigint' ? postLstat.nlink > 1n : Number(postLstat.nlink) > 1) ||
        postLstat.dev !== fstat.dev ||
        !(fstat.ino <= 0n || postLstat.ino === fstat.ino) ||
        !isRealPathInside(realTelemetryDir, realEventFile, platform)
      ) {
        return false;
      }
      fsImpl.writeSync(fd, buf);
      return true;
    } finally {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    }
  } catch {
    return false;
  }
}

function emitTelemetry(telemetryDir, ev, payload, deps, nowMs, fields) {
  if (!telemetryDir) return false;
  try {
    const ident = resolveSafeProjectIdentity(payload.workspacePaths, {
      platform: deps.platform || process.platform,
      fs: deps.fs || fs,
    });
    const toolCall = isObj(payload.toolCall) ? payload.toolCall : {};
    const event = {
      v: 1,
      ts: nowMs,
      ev,
      convId: cleanTokenId(payload.conversationId) || '',
      callId: cleanCallId(toolCall.id),
      stepIdx: cleanStepIdx(payload.stepIdx),
      projId: ident.projId,
      projName: ident.projName,
      ...fields,
    };
    return appendTelemetryEvent(telemetryDir, event, deps);
  } catch {
    return false;
  }
}

function tmToFields(tm) {
  if (!tm) return {};
  const f = {
    fullBytes: tm.fb,
    bin: tm.bin,
    ext: tm.ext,
    bounded: tm.bd,
    startLine: tm.sl,
    endLine: tm.el,
    byteOff: tm.bo,
  };
  if (tm.sub === 0 || tm.sub === 1) f.sub = tm.sub;
  return f;
}

function buildTm(size, isBinary, ext, start, end, byteOff, shaId, isSubagent) {
  const tm = {
    fb: size,
    bin: isBinary ? 1 : 0,
    ext: cleanTmExt(ext),
    bd: start.present && end.present && start.valid && end.valid ? 1 : 0,
    sl: start.present && start.valid ? start.value : -1,
    el: end.present && end.valid ? end.value : -1,
    bo: byteOff.present && byteOff.valid ? byteOff.value : -1,
    sh: shaId,
  };
  if (isSubagent === true || isSubagent === false) tm.sub = isSubagent ? 1 : 0;
  return sanitizeTm(tm);
}

function isBinaryExtension(filePath, platform = process.platform) {
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const ext = pMod.extname(filePath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

function hasNulByteInHead(fd, fileSize, fsImpl = fs) {
  if (fileSize <= 0) return false;
  const len = Math.min(NUL_SNIFF_BYTES, fileSize);
  const buf = Buffer.allocUnsafe(len);
  const got = fsImpl.readSync(fd, buf, 0, len, 0);
  return buf.subarray(0, got).includes(0x00);
}

function hashFdSha256(fd, fileSize, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  if (fileSize === 0) return hash.digest('hex');
  const chunkSize = Math.min(65536, fileSize);
  const buf = Buffer.allocUnsafe(chunkSize);
  let pos = 0;
  while (pos < fileSize) {
    const toRead = Math.min(chunkSize, fileSize - pos);
    const got = fsImpl.readSync(fd, buf, 0, toRead, pos);
    if (got <= 0) break;
    hash.update(buf.subarray(0, got));
    pos += got;
  }
  return hash.digest('hex');
}

function inspectLinesAndTail(fd, fileSize, startLine = 0, fsImpl = fs) {
  if (fileSize <= 0) return { lineCount: 0, tailLines: 0, tailBytes: 0, exact: true };
  const maxScan = Math.min(fileSize, 32 * 1024 * 1024);
  const chunkSize = Math.min(65536, maxScan);
  const buf = Buffer.allocUnsafe(chunkSize);
  let pos = 0;
  let newlines = 0;
  let lastByte = 0x0a;
  let tailStartByte = startLine <= 1 ? 0 : fileSize;
  let tailStartSet = startLine <= 1;

  while (pos < maxScan) {
    const toRead = Math.min(chunkSize, maxScan - pos);
    const got = fsImpl.readSync(fd, buf, 0, toRead, pos);
    if (got <= 0) break;
    const slice = buf.subarray(0, got);
    let idx = 0;
    while (idx < got) {
      const found = slice.indexOf(0x0a, idx);
      if (found < 0) break;
      newlines++;
      if (!tailStartSet && newlines === startLine - 1) {
        tailStartByte = pos + found + 1;
        tailStartSet = true;
      }
      idx = found + 1;
    }
    lastByte = slice[got - 1];
    pos += got;
  }

  let lineCount = lastByte === 0x0a ? newlines : newlines + 1;
  if (fileSize > maxScan && pos > 0) {
    lineCount = Math.max(lineCount, Math.round((lineCount / pos) * fileSize));
  }
  const exact = fileSize <= maxScan && pos === fileSize;
  const tailBytes = Math.max(0, fileSize - tailStartByte);
  const tailLines = startLine <= 1 ? lineCount : Math.max(0, lineCount - startLine + 1);
  return { lineCount, tailLines, tailBytes, exact };
}

function countLinesFast(fd, fileSize, fsImpl = fs) {
  return inspectLinesAndTail(fd, fileSize, 0, fsImpl).lineCount;
}

// Composite 40-hex read key: <fileId:12><shaId:12><tupleId:16> (160 bits total).
// Encoding fileId and shaId prefixes directly inside `key` allows evicting superseded
// generations when a file changes on disk (fixing A -> B -> A revert false-denies)
// without adding extra JSON fields or exceeding the 64 KB ledger cap at 512 entries.
function buildReadKey(realTarget, start, end, byteOff, sha256, platform = process.platform) {
  const normReal = normalizeComparePath(realTarget, platform);
  const sKey = start.present ? (start.valid ? String(start.value) : 'invalid') : '';
  const eKey = end.present ? (end.valid ? String(end.value) : 'invalid') : '';
  const bKey = byteOff.present ? (byteOff.valid ? String(byteOff.value) : 'invalid') : '0';
  const fileId = crypto.createHash('sha256').update(normReal).digest('hex').slice(0, 12);
  const shaId = sha256.slice(0, 12);
  const tupleId = crypto
    .createHash('sha256')
    .update(`${normReal}\0${sKey}\0${eKey}\0${bKey}\0${sha256}`)
    .digest('hex')
    .slice(0, 16);
  return `${fileId}${shaId}${tupleId}`;
}

function evictSupersededGenerations(reads, activeKey) {
  if (typeof activeKey !== 'string' || activeKey.length !== 40) return reads;
  const fileId = activeKey.slice(0, 12);
  const shaId = activeKey.slice(12, 24);
  return reads.filter(
    r => !(typeof r.key === 'string' && r.key.length === 40 && r.key.slice(0, 12) === fileId && r.key.slice(12, 24) !== shaId)
  );
}

function pruneReads(reads, nowMs) {
  const kept = [];
  for (const r of reads) {
    if (r.status === 'pending' && nowMs - r.tsMs >= PENDING_TTL_MS) continue;
    kept.push(r);
  }
  return kept.length > MAX_LEDGER_READS ? kept.slice(-MAX_LEDGER_READS) : kept;
}

function handlePreRead(payload, deps = {}) {
  const fsImpl = deps.fs || fs;
  const platform = deps.platform || process.platform;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const pMod = platform === 'win32' ? path.win32 : path.posix;

  const toolCall = isObj(payload.toolCall) ? payload.toolCall : {};
  const args = isObj(toolCall.args) ? toolCall.args : null;
  const target = resolveTargetPath(args, payload.workspacePaths, platform);
  if (!target.ok) {
    return { decision: 'ask' };
  }

  const opened = openRegularSingleLink(target, fsImpl, platform);
  if (!opened.ok) {
    return { decision: 'ask' };
  }

  try {
    const inWorkspace = isStrictlyInsideWorkspace(
      opened.realTarget,
      payload.workspacePaths,
      fsImpl,
      platform
    );
    const passDecision = opened.singleLink && inWorkspace ? 'allow' : 'ask';

    const start = parseOptInt(args.StartLine);
    const end = parseOptInt(args.EndLine);
    const byteOff = parseOptInt(args.ByteOffset);

    const isSubagent = detectIsSubagent(payload.transcriptPath, fsImpl, platform);
    const stateInfo = resolveStateInfo(payload, fsImpl, platform);
    const tail = payload.transcriptPath ? scanTranscriptTail(payload.transcriptPath, fsImpl, platform) : null;
    const newestCompact = tail ? tail.newestCompactionStepIdx : -1;
    const ctxTokens = tail && tail.hasPlannerCall ? tail.tokens : 0;
    const { maxBytes, maxSpan, safeTailMaxBytes, adaptiveBand } = resolveReadLimits(isSubagent, ctxTokens);

    const isBinary =
      isBinaryExtension(target.absPath, platform) ||
      hasNulByteInHead(opened.fd, opened.size, fsImpl);

    const canHash = Boolean(stateInfo) && opened.size <= MAX_HASH_BYTES;
    const sha256 = canHash ? hashFdSha256(opened.fd, opened.size, fsImpl) : '';
    const readKey = canHash
      ? buildReadKey(opened.realTarget, start, end, byteOff, sha256, platform)
      : '';
    const callId = cleanCallId(toolCall.id);
    const stepIdx = cleanStepIdx(payload.stepIdx);
    const baseName = pMod.basename(target.absPath);
    const telemetryDir = stateInfo ? resolveTelemetryDir(payload, deps) : '';
    const tm = telemetryDir
      ? buildTm(
        opened.size,
        isBinary,
        pMod.extname(target.absPath),
        start,
        end,
        byteOff,
        canHash ? sha256.slice(0, 12) : 'unhashed',
        isSubagent
      )
      : null;
    let denyInfo = null;
    let deniedLineCount = -1;

    // Check range gate readiness before taking lock so line counting never holds the state lock.
    let rangeDeniedReason = '';
    if (!isBinary && opened.size > maxBytes) {
      const byteOffValid = !byteOff.present || (byteOff.valid && byteOff.value >= 0);
      const validBounds =
        start.present &&
        end.present &&
        start.valid &&
        end.valid &&
        start.value >= 1 &&
        end.value >= start.value &&
        end.value - start.value + 1 <= maxSpan &&
        byteOffValid;

      if (!validBounds) {
        const stats = inspectLinesAndTail(
          opened.fd,
          opened.size,
          start.present && start.valid ? start.value : 0,
          fsImpl
        );
        const safeSmallTail =
          start.present &&
          start.valid &&
          start.value > 1 &&
          !end.present &&
          byteOffValid &&
          stats.exact &&
          stats.tailLines <= maxSpan &&
          stats.tailBytes <= safeTailMaxBytes;
        if (!safeSmallTail) {
          deniedLineCount = stats.lineCount;
          const adaptiveGuidance = adaptiveBand
            ? `for targeted sections (main-session context is >= ${adaptiveBand === '115k' ? '115K' : '80K'}; tightened to ${Math.round(maxBytes / 1000)} KB / ${maxSpan} lines to avoid crossing the 135K firewall; run /compact or delegate to lean-auditor / lean-worker).`
            : `for targeted sections, run a scratch search script, or delegate full-file analysis to lean-auditor / lean-worker.`;
          rangeDeniedReason =
            `${baseName} is ${opened.size} bytes (${stats.lineCount} lines). ` +
            `Pass both StartLine and EndLine (max ${maxSpan}-line span, e.g. StartLine: 1, EndLine: ${maxSpan}) ` +
            adaptiveGuidance;
        }
      }
    }

    if (!stateInfo) {
      if (rangeDeniedReason) return { decision: 'deny', reason: rangeDeniedReason };
      return { decision: passDecision };
    }

    const lockRes = mutateStateAtomic(
      stateInfo,
      state => {
        let shouldSave = false;
        if (newestCompact > state.lastCompactionStepIdx) {
          state.lastCompactionStepIdx = newestCompact;
          state.reads = [];
          state.unhashed = [];
          state.buckets = {};
          shouldSave = true;
        }

        const beforeLen = state.reads.length;
        state.reads = pruneReads(state.reads, nowMs);
        if (state.reads.length !== beforeLen) shouldSave = true;
        const beforeUnhashed = state.unhashed.length;
        state.unhashed = pruneUnhashed(state.unhashed, nowMs);
        if (state.unhashed.length !== beforeUnhashed) shouldSave = true;

        if (canHash) {
          const beforeGenLen = state.reads.length;
          state.reads = evictSupersededGenerations(state.reads, readKey);
          if (state.reads.length !== beforeGenLen) shouldSave = true;

          for (let i = state.reads.length - 1; i >= 0; i--) {
            const entry = state.reads[i];
            if (entry.key !== readKey) continue;
            if (entry.status === 'confirmed') {
              const stepLabel = entry.stepIdx !== null ? entry.stepIdx : 'earlier';
              denyInfo = { matchedStepIdx: entry.stepIdx };
              return {
                shouldSave,
                output: {
                  decision: 'deny',
                  reason:
                    `Identical content (${baseName}, SHA-256 ${sha256.slice(0, 8)}, unchanged on disk) ` +
                    `is already in active context from step ${stepLabel}. Reuse it directly instead of re-reading.`,
                },
              };
            }
            if (entry.status === 'pending' && nowMs - entry.tsMs < PENDING_TTL_MS) {
              if (!callId || !entry.callId || entry.callId !== callId) {
                const stepLabel = entry.stepIdx !== null ? entry.stepIdx : 'in-flight';
                denyInfo = { matchedStepIdx: entry.stepIdx };
                return {
                  shouldSave,
                  output: {
                    decision: 'deny',
                    reason:
                      `Identical content (${baseName}, SHA-256 ${sha256.slice(0, 8)}, unchanged on disk) ` +
                      `is already in active context from step ${stepLabel}. Reuse it directly instead of re-reading.`,
                  },
                };
              }
            }
          }
        }

        if (rangeDeniedReason) {
          return {
            shouldSave,
            output: { decision: 'deny', reason: rangeDeniedReason },
          };
        }

        if (canHash) {
          const pendingEntry = {
            key: readKey,
            callId,
            status: 'pending',
            stepIdx,
            tsMs: nowMs,
          };
          if (tm) pendingEntry.tm = tm;
          state.reads.push(pendingEntry);
          if (state.reads.length > MAX_LEDGER_READS) {
            state.reads = state.reads.slice(-MAX_LEDGER_READS);
          }
          if (tm) capPendingTm(state.reads);
          shouldSave = true;
        } else if (tm && callId) {
          // > 5 MB file: stash telemetry metadata so --post-read never reopens the target.
          state.unhashed.push({ callId, stepIdx, tsMs: nowMs, tm });
          if (state.unhashed.length > MAX_UNHASHED) {
            state.unhashed = state.unhashed.slice(-MAX_UNHASHED);
          }
          shouldSave = true;
        }

        return {
          shouldSave,
          output: { decision: passDecision },
        };
      },
      fsImpl
    );

    const finalOut = lockRes.output
      ? lockRes.output
      : rangeDeniedReason
        ? { decision: 'deny', reason: rangeDeniedReason }
        : { decision: passDecision };

    if (telemetryDir && finalOut.decision === 'deny') {
      const extName = cleanTmExt(pMod.extname(target.absPath));
      const startLine = start.present && start.valid ? start.value : -1;
      const endLine = end.present && end.valid ? end.value : -1;
      const sub = isSubagent ? 1 : 0;
      if (denyInfo) {
        emitTelemetry(telemetryDir, 'deny_dup', payload, deps, nowMs, {
          shaId: sha256.slice(0, 12),
          fullBytes: opened.size,
          bin: isBinary ? 1 : 0,
          ext: extName,
          matchedStepIdx: denyInfo.matchedStepIdx,
          bounded: tm ? tm.bd : 0,
          startLine,
          endLine,
          byteOff: byteOff.present && byteOff.valid ? byteOff.value : -1,
          sub,
        });
      } else if (rangeDeniedReason) {
        emitTelemetry(telemetryDir, 'deny_range', payload, deps, nowMs, {
          fullBytes: opened.size,
          bin: isBinary ? 1 : 0,
          ext: extName,
          lineCount: deniedLineCount,
          maxSpan,
          startLine,
          endLine,
          sub,
        });
      }
    }
    return finalOut;
  } finally {
    try { fsImpl.closeSync(opened.fd); } catch { /* ignore */ }
  }
}

function handlePostRead(payload, deps = {}) {
  const fsImpl = deps.fs || fs;
  const platform = deps.platform || process.platform;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();

  const stateInfo = resolveStateInfo(payload, fsImpl, platform);
  if (!stateInfo) return {};

  const toolCall = isObj(payload.toolCall) ? payload.toolCall : {};
  const args = isObj(toolCall.args) ? toolCall.args : null;
  const callId = cleanCallId(toolCall.id);
  const stepIdx = cleanStepIdx(payload.stepIdx);
  const hasError =
    typeof payload.error === 'string' ? payload.error.length > 0 : Boolean(payload.error);
  const telemetryDir = hasError ? '' : resolveTelemetryDir(payload, deps);

  let fallbackReadKey = '';
  let fallbackTm = null;
  const computeFallbackKey = () => {
    if (fallbackReadKey) return fallbackReadKey;
    const target = resolveTargetPath(args, payload.workspacePaths, platform);
    if (!target.ok) return '';
    const opened = openRegularSingleLink(target, fsImpl, platform);
    if (!opened.ok) return '';
    try {
      if (opened.size > MAX_HASH_BYTES) return '';
      const sha256 = hashFdSha256(opened.fd, opened.size, fsImpl);
      const start = parseOptInt(args.StartLine);
      const end = parseOptInt(args.EndLine);
      const byteOff = parseOptInt(args.ByteOffset);
      fallbackReadKey = buildReadKey(opened.realTarget, start, end, byteOff, sha256, platform);
      if (telemetryDir) {
        // Synthesize tm from the already-open FD (no extra target opens).
        const isBinary =
          isBinaryExtension(target.absPath, platform) || hasNulByteInHead(opened.fd, opened.size, fsImpl);
        const pMod = platform === 'win32' ? path.win32 : path.posix;
        fallbackTm = buildTm(
          opened.size,
          isBinary,
          pMod.extname(target.absPath),
          start,
          end,
          byteOff,
          sha256.slice(0, 12),
          null
        );
      }
      return fallbackReadKey;
    } finally {
      try { fsImpl.closeSync(opened.fd); } catch { /* ignore */ }
    }
  };

  let confirmEvent = null;
  mutateStateAtomic(
    stateInfo,
    state => {
      state.reads = pruneReads(state.reads, nowMs);
      state.unhashed = pruneUnhashed(state.unhashed, nowMs);

      if (hasError) {
        const before = state.reads.length;
        const beforeUnhashed = state.unhashed.length;
        if (callId) {
          state.reads = state.reads.filter(
            r => !(r.status === 'pending' && r.callId === callId)
          );
          state.unhashed = state.unhashed.filter(u => u.callId !== callId);
        } else {
          const key = computeFallbackKey();
          if (key) {
            state.reads = state.reads.filter(
              r => !(r.status === 'pending' && r.key === key)
            );
          }
        }
        return {
          shouldSave: state.reads.length !== before || state.unhashed.length !== beforeUnhashed,
          output: {},
        };
      }

      let promotedKey = '';
      let matchedUnhashed = false;
      let tm = null;

      // Branch 1: pending callId match (0 target-file syscalls).
      if (callId) {
        for (let i = state.reads.length - 1; i >= 0; i--) {
          const entry = state.reads[i];
          if (entry.status === 'pending' && entry.callId === callId) {
            tm = entry.tm || null;
            delete entry.tm;
            entry.status = 'confirmed';
            entry.tsMs = nowMs;
            if (entry.stepIdx === null && stepIdx !== null) entry.stepIdx = stepIdx;
            promotedKey = entry.key;
            break;
          }
        }
      }

      // Branch 2: > 5 MB unhashed callId match (never calls computeFallbackKey()).
      if (!promotedKey && callId) {
        for (let i = state.unhashed.length - 1; i >= 0; i--) {
          if (state.unhashed[i].callId === callId) {
            tm = state.unhashed[i].tm;
            state.unhashed.splice(i, 1);
            matchedUnhashed = true;
            break;
          }
        }
        if (matchedUnhashed) {
          confirmEvent = { ...tmToFields(tm), shaId: 'unhashed' };
          return { shouldSave: true, output: {} };
        }
      }

      // Branch 3: fallback key (missing callId or TTL-expired truthy callId).
      if (!promotedKey && !matchedUnhashed) {
        const key = computeFallbackKey();
        if (!key) return { shouldSave: false, output: {} };
        let reusedTm = null;
        state.reads = state.reads.filter(r => {
          if (r.status === 'pending' && r.key === key) {
            if (!reusedTm && r.tm) reusedTm = r.tm;
            return false;
          }
          return true;
        });
        state.reads.push({
          key,
          callId,
          status: 'confirmed',
          stepIdx,
          tsMs: nowMs,
        });
        promotedKey = key;
        tm = reusedTm || fallbackTm;
      }

      // Evict stale confirmed/pending generations of this file and deduplicate identical confirmed keys.
      state.reads = evictSupersededGenerations(state.reads, promotedKey);
      let seenConfirmed = false;
      const deduped = [];
      for (let i = state.reads.length - 1; i >= 0; i--) {
        const r = state.reads[i];
        if (r.status === 'confirmed' && r.key === promotedKey) {
          if (seenConfirmed) continue;
          seenConfirmed = true;
        }
        deduped.push(r);
      }
      state.reads = deduped.reverse();
      if (state.reads.length > MAX_LEDGER_READS) {
        state.reads = state.reads.slice(-MAX_LEDGER_READS);
      }

      confirmEvent = { ...tmToFields(tm), shaId: promotedKey.slice(12, 24) };
      return { shouldSave: true, output: {} };
    },
    fsImpl
  );

  if (telemetryDir && confirmEvent) {
    emitTelemetry(telemetryDir, 'confirm_read', payload, deps, nowMs, confirmEvent);
  }
  return {};
}

function handlePreInvocation(payload, deps = {}) {
  const fsImpl = deps.fs || fs;
  const platform = deps.platform || process.platform;

  const stateInfo = resolveStateInfo(payload, fsImpl, platform);
  if (!stateInfo) return {};

  const tail = scanTranscriptTail(payload.transcriptPath, fsImpl, platform);
  if (!tail) return {};

  const isSubagent = detectIsSubagent(payload.transcriptPath, fsImpl, platform);
  const tokens = tail.tokens;
  const newestCompact = tail.newestCompactionStepIdx;
  let firedBucket = '';

  const lockRes = mutateStateAtomic(
    stateInfo,
    state => {
      let shouldSave = false;

      if (newestCompact > state.lastCompactionStepIdx) {
        state.lastCompactionStepIdx = newestCompact;
        state.reads = [];
        state.unhashed = [];
        state.buckets = {};
        shouldSave = true;
      }

      if (tail.hasPlannerCall && tokens < BUCKET_RESET_TOKENS && Object.keys(state.buckets).length > 0) {
        state.buckets = {};
        shouldSave = true;
      }

      let outPayload = null;
      if (!isSubagent) {
        if (tokens >= COORD_HARD_TOKENS) {
          if (!state.buckets.coord_135k) {
            state.buckets.coord_80k = true;
            state.buckets.coord_115k = true;
            state.buckets.coord_135k = true;
            shouldSave = true;
            firedBucket = 'firewall_135k';
            outPayload = {
              kind: 'system_message',
              text:
                `[token-governor] Context is at ~${Math.round(tokens / 1000)}K tokens ` +
                `(hard orchestrator threshold: 135K). Act strictly as an orchestrator: ` +
                `delegate all remaining multi-file reads, large code or doc edits, and review passes ` +
                `to fresh lean-worker or lean-auditor subagents (max 2 concurrent heavy workers), ` +
                `do not re-read files once a subagent returns tool-verified file:line evidence, ` +
                `and save a Trailmark checkpoint at milestone completion if Trailmark is set up for this repo.`,
            };
          }
        } else if (tokens >= COORD_PRE_FIREWALL_TOKENS) {
          if (!state.buckets.coord_115k) {
            state.buckets.coord_80k = true;
            state.buckets.coord_115k = true;
            shouldSave = true;
            firedBucket = 'firewall_115k';
            outPayload = {
              kind: 'user_markdown',
              text:
                '**[token-governor]** Context is at ~' + Math.round(tokens / 1000) +
                'K tokens (approaching the 135K firewall ceiling). Run `/compact` or start a fresh chat tab to avoid high context-replay cost; main-session reads are now tightened to 8 KB / 150 lines.',
            };
          }
        } else if (tokens >= COORD_SOFT_TOKENS) {
          if (!state.buckets.coord_80k) {
            state.buckets.coord_80k = true;
            shouldSave = true;
            firedBucket = 'firewall_80k';
            outPayload = {
              kind: 'system_message',
              text:
                `[token-governor] Context is at ~${Math.round(tokens / 1000)}K tokens ` +
                `(delegation threshold: 80K). Main-session reads are now tightened to 16 KB / 300 lines ` +
                `(further tightening to 8 KB / 150 lines at 115K): keep only targeted spot-checks inline ` +
                `via bounded StartLine/EndLine reads (<= 300 lines) or consolidated scratch/ scripts, ` +
                `delegate multi-file, >= 45K-token, or multi-stage work to lean-worker, lean-auditor, ` +
                `or run_workflow (max 2 concurrent heavy workers), and do not re-read files once a subagent ` +
                `returns tool-verified file:line evidence.`,
            };
          }
        }
      } else if (tokens >= SUBAGENT_HARD_TOKENS) {
        if (!state.buckets.worker_135k) {
          state.buckets.worker_135k = true;
          shouldSave = true;
          firedBucket = 'worker_135k';
          outPayload = {
            kind: 'system_message',
            text:
              `[token-governor] Subagent context is at ~${Math.round(tokens / 1000)}K tokens ` +
              `(stage-split threshold: 135K). Complete your current check without reading additional ` +
              `full files and return a compact, evidence-backed report (<= 650 tokens) via send_message ` +
              `so follow-up work can use a fresh worker.`,
          };
        }
      }

      return { shouldSave, output: outPayload };
    },
    fsImpl
  );

  // Strict Write-Before-Inject safety: never inject if state persistence failed.
  if (!lockRes.saved || !lockRes.output || !lockRes.output.text) {
    return {};
  }

  if (firedBucket) {
    const telemetryDir = resolveTelemetryDir(payload, deps);
    if (telemetryDir) {
      const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
      emitTelemetry(telemetryDir, firedBucket, payload, deps, nowMs, {
        ctxTokens: tokens,
        sub: isSubagent ? 1 : 0,
      });
    }
  }

  if (lockRes.output.kind === 'user_markdown') {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: lockRes.output.text,
            },
          },
        },
      ],
      terminationBehavior: '',
    };
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: lockRes.output.text,
        },
      },
    ],
    terminationBehavior: '',
  };
}

function readStdinJson() {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(65536);

  while (true) {
    let got = 0;
    try {
      got = fs.readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if (e && e.code === 'EAGAIN') {
        sleepMs(2);
        continue;
      }
      if (e && e.code === 'EOF') break;
      return null;
    }
    if (got <= 0) break;
    total += got;
    if (total > MAX_STDIN_BYTES) return null;
    chunks.push(Buffer.from(buf.subarray(0, got)));
  }

  if (total === 0) return null;
  const text = Buffer.concat(chunks, total).toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function runHook(argv, payload, deps = {}) {
  if (!isObj(payload)) return {};
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--pre-read')) return handlePreRead(payload, deps);
  if (args.includes('--post-read')) return handlePostRead(payload, deps);
  if (args.includes('--pre-invocation')) return handlePreInvocation(payload, deps);
  return {};
}

function main() {
  const payload = readStdinJson();
  const result = runHook(process.argv.slice(2), payload);
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (require.main === module) {
  try {
    main();
  } catch {
    process.stdout.write('{}\n');
  }
  process.exit(0);
}

module.exports = {
  runHook,
  handlePreRead,
  handlePostRead,
  handlePreInvocation,
  isSafeLocalPath,
  resolveTargetPath,
  detectIsSubagent,
  scanTranscriptTail,
  resolveSafeProjectIdentity,
  resolveTelemetryDir,
  isTelemetryDisabled,
  isTmpTestPayload,
  appendTelemetryEvent,
  serializeTelemetryLine,
  sanitizeState,
  defaultState,
  saveStateUnlocked,
  loadStateUnlocked,
  normalizeComparePath,
  isRealPathInside,
};
