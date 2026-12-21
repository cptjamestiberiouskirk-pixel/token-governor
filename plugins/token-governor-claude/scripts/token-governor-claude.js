#!/usr/bin/env node
'use strict';

process.env.NoDefaultCurrentDirectoryInExePath = '1';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MAX_PATH_CHARS = 4096;
const MAX_HASH_BYTES = 5 * 1024 * 1024;
const NUL_SNIFF_BYTES = 8192;
const PENDING_TTL_MS = 15000;
const MAX_LEDGER_ENTRIES = 512;
const STATE_MAX_BYTES = 98304;
const MAX_PENDING_TM = 32;
const TELEMETRY_MAX_FILE_BYTES = 64 * 1024 * 1024;
const TELEMETRY_MAX_LINE_BYTES = 1024;
const UNASSIGNED_PROJECT = Object.freeze({ projId: 'unassigned', projName: 'General / No Workspace' });
const SYSTEM_DIR_MARKERS = ['/.gemini/', '/.claude/', '/appdata/', '/library/application support/', '/.config/'];

const COORD_MAX_BYTES = 32000;
const COORD_MAX_LINES = 600;
const COORD_WARN_BYTES = 16000;
const COORD_WARN_LINES = 300;
const COORD_PRE_FIREWALL_TOKENS = 115000;
const COORD_PRE_FIREWALL_BYTES = 8000;
const COORD_PRE_FIREWALL_LINES = 150;
const SUBAGENT_MAX_BYTES = 36000;
const SUBAGENT_MAX_LINES = 800;
const SAFE_TAIL_MAX_BYTES = 16000;

const COORD_SOFT_TOKENS = 80000;
const COORD_HARD_TOKENS = 135000;
const SUBAGENT_HARD_TOKENS = 135000;
const BUCKET_RESET_TOKENS = 65000;

function resolveReadLimits(isSubagent, ctxTokens) {
  if (isSubagent) {
    return {
      maxBytes: SUBAGENT_MAX_BYTES,
      maxLines: SUBAGENT_MAX_LINES,
      safeTailMaxBytes: SAFE_TAIL_MAX_BYTES,
      adaptiveBand: '',
    };
  }
  const tokens = typeof ctxTokens === 'number' && Number.isFinite(ctxTokens) ? ctxTokens : 0;
  if (tokens >= COORD_PRE_FIREWALL_TOKENS) {
    return {
      maxBytes: COORD_PRE_FIREWALL_BYTES,
      maxLines: COORD_PRE_FIREWALL_LINES,
      safeTailMaxBytes: COORD_PRE_FIREWALL_BYTES,
      adaptiveBand: '115k',
    };
  }
  if (tokens >= COORD_SOFT_TOKENS) {
    return {
      maxBytes: COORD_WARN_BYTES,
      maxLines: COORD_WARN_LINES,
      safeTailMaxBytes: COORD_WARN_BYTES,
      adaptiveBand: '80k',
    };
  }
  return {
    maxBytes: COORD_MAX_BYTES,
    maxLines: COORD_MAX_LINES,
    safeTailMaxBytes: SAFE_TAIL_MAX_BYTES,
    adaptiveBand: '',
  };
}

const TAIL_SIZES = [256 * 1024, 1024 * 1024];
const MAX_BAD_LINES = 1000;
const SCAN_BUDGET_MS = 750;

const O_READ =
  fs.constants.O_RDONLY |
  (fs.constants.O_NONBLOCK || 0) |
  (fs.constants.O_NOFOLLOW || 0);

// Note: .svg is XML text and intentionally excluded so large SVGs remain range-gated.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico',
  '.pdf',
  '.zip', '.gz', '.tar', '.7z',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.webm', '.mov',
  '.wasm', '.exe', '.dll', '.so', '.dylib',
]);

const TOKEN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const WIN_DOS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])$/i;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const SESSION_START_CONTEXT = [
  '# Token Governor Routing & Context Discipline',
  '',
  '1. **Cold-Coordinator Inline Gate (`< 60K` context, `<= 5` turns, `< 45K` tokens / `~160 KB` output):**',
  '   - Execute inline without spawning a subagent.',
  '   - Batch independent `Read` calls in parallel with explicit `offset` and `limit <= 600` lines on text files `> 32 KB` or of unknown size (or locate exact lines first with `Grep` / `Glob`). Never re-read unchanged file ranges.',
  '2. **Single-Owner Delegation (`>= 60K` context, `>= 45K` tokens, or multi-stage `edit + test + review` / `>= 6` turns):**',
  '   - Delegate implementation, multi-file edits, and test runs to `token-governor:lean-worker` and read-only audits or diff reviews to `token-governor:lean-auditor` (`<= 2` concurrent heavy workers, `model: inherit`).',
  '   - Have each subagent return a compact `<= 650`-token `file:line` evidence digest. Do not re-read those audited or edited files in full (at most 1 bounded `Read` spot-check if a concrete ambiguity exists). Start a fresh subagent once a worker reaches `120K-135K` tokens.',
  '3. **Log Hygiene:**',
  '   - Redirect verbose shell, build, or test output (`> 8 KB`) to a temporary log file and print only concise summary and failure lines.',
].join('\n');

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

function cleanToolUseId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 ? v : '';
}

function cleanTelemetryCallId(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[^\x20-\x7E]/g, '').slice(0, 64);
}

function resolveNowMs(opts) {
  if (isObj(opts)) {
    if (typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs)) return opts.nowMs;
    if (typeof opts.now === 'function') {
      const v = opts.now();
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    if (typeof opts.now === 'number' && Number.isFinite(opts.now)) return opts.now;
  }
  return Date.now();
}

function isSubagentPayload(payload) {
  if (!isObj(payload)) return false;
  if (typeof payload.agent_id === 'string') {
    return payload.agent_id.trim().length > 0;
  }
  return Boolean(payload.agent_id);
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

function resolveTargetPath(toolInput, cwd, platform = process.platform) {
  if (!isObj(toolInput)) return { ok: false };
  const rawArg =
    typeof toolInput.file_path === 'string' && toolInput.file_path.length > 0
      ? toolInput.file_path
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
    const cleanCwd = stripOuterQuotes(cwd);
    if (!isSafeLocalPath(cleanCwd, platform)) return { ok: false };
    const resolvedCwd = pMod.resolve(cleanCwd);
    const absPath = pMod.resolve(resolvedCwd, cleaned);
    if (!isSafeLocalPath(absPath, platform)) return { ok: false };
    return {
      ok: true,
      absPath,
      walkBase: resolvedCwd,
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

  const cleanCwd = stripOuterQuotes(cwd);
  if (!isSafeLocalPath(cleanCwd, platform)) return { ok: false };
  const resolvedCwd = pMod.resolve(cleanCwd);
  const absPath = pMod.resolve(resolvedCwd, cleaned);
  if (!isSafeLocalPath(absPath, platform)) return { ok: false };
  return {
    ok: true,
    absPath,
    walkBase: resolvedCwd,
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

function hasNoExistingReparseAncestor(dirPath, fsImpl = fs, platform = process.platform) {
  if (!isSafeLocalPath(dirPath, platform)) return false;
  // Fast path: the strict chain check (shared with the hook's read guard).
  if (hasNoReparseDirChain(dirPath, false, fsImpl, platform)) return true;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pMod.resolve(dirPath);
  const parsed = pMod.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let cur = parsed.root;
  const chain = [cur];
  for (const part of parts) {
    cur = pMod.join(cur, part);
    chain.push(cur);
  }
  for (const p of chain) {
    let st = null;
    try {
      st = fsImpl.lstatSync(p, { bigint: true });
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue;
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

function openVerifiedRegularFile(targetInfo, fsImpl = fs, platform = process.platform) {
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

    const size = Number(fstat.size);
    if (!Number.isFinite(size) || size < 0) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
      return { ok: false, reason: 'bad_size' };
    }

    return { ok: true, fd, size, realTarget };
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

function parsePagesOption(rawPages) {
  if (rawPages === undefined || rawPages === null) {
    return { present: false, valid: true, value: '' };
  }
  if (typeof rawPages !== 'string') {
    return { present: true, valid: false, value: '' };
  }
  const s = rawPages.trim();
  if (s === '') {
    return { present: false, valid: true, value: '' };
  }
  const m = /^(\d{1,6})(?:\s*-\s*(\d{1,6}))?$/.exec(s);
  if (!m) {
    return { present: true, valid: false, value: s.slice(0, 64) };
  }
  const p1 = Number(m[1]);
  const p2 = m[2] !== undefined ? Number(m[2]) : p1;
  if (!(p1 >= 1 && p2 >= p1)) {
    return { present: true, valid: false, value: s.slice(0, 64) };
  }
  return { present: true, valid: true, value: `${p1}-${p2}` };
}

function buildReadDescriptor(realTarget, offsetInfo, limitInfo, pagesInfo, sha256, platform = process.platform) {
  const normReal = normalizeComparePath(realTarget, platform);
  const normOffset = offsetInfo.present
    ? offsetInfo.valid
      ? offsetInfo.value === 0
        ? 1
        : offsetInfo.value
      : 'invalid_off'
    : 1;
  const normLimit = limitInfo.present
    ? limitInfo.valid
      ? limitInfo.value
      : 'invalid_lim'
    : 'ALL';
  const normPages = pagesInfo.present
    ? pagesInfo.valid
      ? pagesInfo.value
      : `invalid_pages:${pagesInfo.value}`
    : '';

  let rangeLabel;
  if (normPages) {
    rangeLabel = `pages ${normPages}`;
  } else if (normLimit === 'ALL') {
    rangeLabel = `offset: ${normOffset}, limit: ALL`;
  } else if (typeof normOffset === 'number' && typeof normLimit === 'number') {
    rangeLabel = `lines ${normOffset}-${normOffset + normLimit - 1} (offset: ${normOffset}, limit: ${normLimit})`;
  } else {
    rangeLabel = `offset: ${String(normOffset)}, limit: ${String(normLimit)}`;
  }

  const fileId = crypto.createHash('sha256').update(normReal).digest('hex').slice(0, 12);
  const shaPrefix = sha256.slice(0, 12);
  const tupleId = crypto
    .createHash('sha256')
    .update(`${normReal}\0${normOffset}\0${normLimit}\0${normPages}\0${sha256}`)
    .digest('hex')
    .slice(0, 16);

  return {
    key: `${fileId}${shaPrefix}${tupleId}`,
    fileId,
    shaPrefix,
    shaShort: sha256.slice(0, 8),
    normOffset,
    normLimit,
    rangeLabel,
  };
}

function resolveStateAnchor(payload) {
  const isSubagent = isSubagentPayload(payload);
  const rawMain =
    isObj(payload) && typeof payload.transcript_path === 'string'
      ? stripOuterQuotes(payload.transcript_path.trim())
      : '';
  const rawAgent =
    isSubagent && typeof payload.agent_transcript_path === 'string'
      ? stripOuterQuotes(payload.agent_transcript_path.trim())
      : '';
  const agentId = isSubagent ? String(payload.agent_id).trim() : '';
  return {
    isSubagent,
    rawMain,
    rawAgent,
    agentId,
    stateAnchorPath: isSubagent && rawAgent.length > 0 ? rawAgent : rawMain,
  };
}

function deriveSubagentTranscriptPath(rawMain, payload, agentId, fsImpl = fs, platform = process.platform) {
  const cleanAgent = cleanTokenId(agentId);
  if (!rawMain || !cleanAgent) return '';
  if (cleanAgent === '.' || cleanAgent === '..' || /[\\/]/.test(cleanAgent)) return '';
  if (!isSafeLocalPath(rawMain, platform)) return '';

  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const resolvedMain = pMod.resolve(rawMain);
  const mainDir = pMod.dirname(resolvedMain);
  const mainBase = pMod.basename(resolvedMain);

  let sessionStem = '';
  if (/\.jsonl$/i.test(mainBase)) {
    sessionStem = mainBase.slice(0, -'.jsonl'.length);
  } else {
    const cleanSid = cleanTokenId(
      isObj(payload) && typeof payload.session_id === 'string' ? payload.session_id.trim() : ''
    );
    if (cleanSid && cleanSid !== '.' && cleanSid !== '..' && !/[\\/]/.test(cleanSid)) {
      sessionStem = cleanSid;
    }
  }

  if (!sessionStem || sessionStem === '.' || sessionStem === '..' || /[\\/]/.test(sessionStem)) {
    return '';
  }

  const candidateNames = [`agent-${cleanAgent}.jsonl`];
  if (cleanAgent.startsWith('agent-')) {
    candidateNames.push(`${cleanAgent}.jsonl`);
  }

  for (const fileName of candidateNames) {
    const candidate = pMod.join(mainDir, sessionStem, 'subagents', fileName);
    if (!isSafeLocalPath(candidate, platform)) continue;
    if (!hasNoReparseDirChain(pMod.dirname(candidate), true, fsImpl, platform)) return '';

    try {
      const st = fsImpl.lstatSync(candidate, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return '';
      return candidate;
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      return '';
    }
  }

  return '';
}

function resolveTranscriptSelection(payload, platform = process.platform, fsImpl = fs) {
  const { isSubagent, rawMain, rawAgent, agentId, stateAnchorPath } = resolveStateAnchor(payload);

  if (isSubagent && rawAgent.length > 0) {
    let isDedicated = true;
    if (rawMain.length > 0) {
      const normAgent = isSafeLocalPath(rawAgent, platform)
        ? normalizeComparePath(rawAgent, platform)
        : rawAgent;
      const normMain = isSafeLocalPath(rawMain, platform)
        ? normalizeComparePath(rawMain, platform)
        : rawMain;
      isDedicated = normAgent !== normMain;
    }
    return {
      isSubagent: true,
      transcriptPath: rawAgent,
      stateAnchorPath,
      hasDedicatedAgentTranscript: isDedicated,
      sidechainMode: isDedicated ? 'dedicated_subagent' : 'shared_subagent',
      agentId,
    };
  }

  if (isSubagent && rawMain.length > 0) {
    const derived = deriveSubagentTranscriptPath(rawMain, payload, agentId, fsImpl, platform);
    if (derived) {
      return {
        isSubagent: true,
        transcriptPath: derived,
        stateAnchorPath,
        hasDedicatedAgentTranscript: true,
        sidechainMode: 'dedicated_subagent',
        agentId,
      };
    }
  }

  return {
    isSubagent,
    transcriptPath: rawMain,
    stateAnchorPath,
    hasDedicatedAgentTranscript: false,
    sidechainMode: isSubagent ? 'shared_subagent' : 'coordinator',
    agentId,
  };
}

function resolveSessionKey(payload, hasExplicitStateDir, platform = process.platform) {
  const anchor = resolveStateAnchor(payload);
  let baseId = cleanTokenId(payload.session_id);
  if (!baseId) {
    if (typeof payload.session_id === 'string' && payload.session_id.trim().length > 0 && payload.session_id.length <= 512) {
      baseId = 'sid-' + crypto.createHash('sha256').update(payload.session_id.trim()).digest('hex').slice(0, 24);
    } else if (anchor.stateAnchorPath.length > 0) {
      const cleanedTr = anchor.stateAnchorPath;
      const normTr = isSafeLocalPath(cleanedTr, platform)
        ? normalizeComparePath(cleanedTr, platform)
        : cleanedTr;
      baseId = 'tr-' + crypto.createHash('sha256').update(normTr).digest('hex').slice(0, 24);
    } else if (hasExplicitStateDir) {
      baseId = 'default';
    } else {
      return '';
    }
  }

  if (!anchor.isSubagent) {
    return baseId;
  }

  const rawAgent = anchor.agentId;
  const cleanAgent = cleanTokenId(rawAgent);
  const agentSuffix =
    cleanAgent && baseId.length + cleanAgent.length <= 80
      ? cleanAgent
      : crypto.createHash('sha256').update(rawAgent).digest('hex').slice(0, 16);
  const combined = `${baseId}--sub--${agentSuffix}`;
  if (combined.length <= 96 && TOKEN_ID_RE.test(combined)) {
    return combined;
  }
  return 'sub-' + crypto.createHash('sha256').update(`${baseId}\0${rawAgent}`).digest('hex').slice(0, 32);
}

function resolveStateInfo(payload, opts = {}) {
  if (!isObj(payload)) return null;
  const fsImpl = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const pMod = platform === 'win32' ? path.win32 : path.posix;

  const explicitDir = typeof opts.stateDir === 'string' && opts.stateDir.length > 0
    ? stripOuterQuotes(opts.stateDir)
    : '';
  const sessionKey = resolveSessionKey(payload, Boolean(explicitDir), platform);
  if (!sessionKey) return null;

  let stateDir = '';
  if (explicitDir) {
    if (!isSafeLocalPath(explicitDir, platform)) return null;
    if (!hasNoReparseDirChain(explicitDir, false, fsImpl, platform)) return null;
    stateDir = pMod.resolve(explicitDir);
  } else {
    const anchor = resolveStateAnchor(payload);
    const rawTr = anchor.stateAnchorPath;
    if (!isSafeLocalPath(rawTr, platform)) return null;
    const resolvedTr = pMod.resolve(rawTr);
    const parentDir = pMod.dirname(resolvedTr);
    if (!hasNoReparseDirChain(parentDir, true, fsImpl, platform)) return null;
    stateDir = pMod.join(parentDir, '.token-governor-state');
  }

  try {
    const st = fsImpl.lstatSync(stateDir, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') return null;
  }

  const statePath = pMod.join(stateDir, `.token-governor-${sessionKey}.json`);
  const lockPath = pMod.join(stateDir, `.token-governor-${sessionKey}.lock`);
  if (!isSafeLocalPath(statePath, platform) || !isSafeLocalPath(lockPath, platform)) return null;

  return { sessionKey, stateDir, statePath, lockPath };
}

function defaultState() {
  return {
    version: 1,
    compactionCount: 0,
    lastCompactMarker: '',
    pendingPreCompact: false,
    buckets: {},
    entries: {},
    pendingTm: {},
  };
}

function cleanTmInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= -1 && v < 1e15 ? v : -1;
}

function cleanTmExt(v) {
  if (typeof v !== 'string') return '';
  return v.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 16);
}

function sanitizeTm(tm) {
  if (!isObj(tm)) return null;
  const fb = cleanTmInt(tm.fb);
  if (fb < 0) return null;
  const sh =
    typeof tm.sh === 'string' && /^(?:[0-9a-f]{8,12}|unhashed)$/.test(tm.sh) ? tm.sh : '';
  const tsMs = typeof tm.tsMs === 'number' && Number.isFinite(tm.tsMs) ? tm.tsMs : 0;
  return {
    fb,
    bin: tm.bin === 1 ? 1 : 0,
    ext: cleanTmExt(tm.ext),
    bd: tm.bd === 1 ? 1 : 0,
    sl: cleanTmInt(tm.sl),
    el: cleanTmInt(tm.el),
    bo: cleanTmInt(tm.bo),
    sh,
    sub: tm.sub === 1 ? 1 : 0,
    tsMs,
  };
}

function trimPendingTmInPlace(pendingTmObj, maxCount = MAX_PENDING_TM) {
  if (!isObj(pendingTmObj)) return false;
  const keys = Object.keys(pendingTmObj);
  if (keys.length <= maxCount) return false;
  const toDelete = keys.length - maxCount;
  for (let i = 0; i < toDelete; i++) {
    delete pendingTmObj[keys[i]];
  }
  return true;
}

function pruneExpiredPendingTmInPlace(pendingTmObj, nowMs) {
  if (!isObj(pendingTmObj)) return false;
  let changed = false;
  for (const [k, item] of Object.entries(pendingTmObj)) {
    if (!isObj(item) || nowMs - item.tsMs >= PENDING_TTL_MS) {
      delete pendingTmObj[k];
      changed = true;
    }
  }
  if (trimPendingTmInPlace(pendingTmObj, MAX_PENDING_TM)) {
    changed = true;
  }
  return changed;
}

function sanitizeState(raw) {
  if (!isObj(raw)) return defaultState();
  const compactionCount =
    typeof raw.compactionCount === 'number' &&
    Number.isInteger(raw.compactionCount) &&
    raw.compactionCount >= 0 &&
    raw.compactionCount < 1e9
      ? raw.compactionCount
      : 0;

  const lastCompactMarker =
    typeof raw.lastCompactMarker === 'string' && raw.lastCompactMarker.length <= 256
      ? raw.lastCompactMarker
      : '';

  const pendingPreCompact = raw.pendingPreCompact === true;

  const buckets = {};
  if (isObj(raw.buckets)) {
    for (const k of ['coord_80k', 'coord_115k', 'coord_135k', 'sub_135k']) {
      if (raw.buckets[k] === true) buckets[k] = true;
    }
  }

  const entries = {};
  if (isObj(raw.entries)) {
    const keys = Object.keys(raw.entries);
    const sliceKeys = keys.length > MAX_LEDGER_ENTRIES ? keys.slice(-MAX_LEDGER_ENTRIES) : keys;
    for (const key of sliceKeys) {
      if (key.length === 0 || key.length > 128) continue;
      const item = raw.entries[key];
      if (!isObj(item)) continue;
      if (item.status !== 'pending' && item.status !== 'confirmed') continue;
      const tsMs = typeof item.tsMs === 'number' && Number.isFinite(item.tsMs) ? item.tsMs : 0;
      const toolUseId =
        typeof item.toolUseId === 'string' && item.toolUseId.length <= 256 ? item.toolUseId : '';
      const rangeLabel =
        typeof item.rangeLabel === 'string' && item.rangeLabel.length <= 128 ? item.rangeLabel : '';
      entries[key] = { status: item.status, toolUseId, rangeLabel, tsMs };
    }
  }

  const pendingTm = {};
  if (isObj(raw.pendingTm)) {
    const pKeys = Object.keys(raw.pendingTm);
    const slicePKeys = pKeys.length > MAX_PENDING_TM ? pKeys.slice(-MAX_PENDING_TM) : pKeys;
    for (const pk of slicePKeys) {
      if (pk.length === 0 || pk.length > 256) continue;
      const tm = sanitizeTm(raw.pendingTm[pk]);
      if (tm) pendingTm[pk] = tm;
    }
  }

  return {
    version: 1,
    compactionCount,
    lastCompactMarker,
    pendingPreCompact,
    buckets,
    entries,
    pendingTm,
  };
}

function applyCompactionMarkerInPlace(state, newestMarker) {
  if (!newestMarker || newestMarker === state.lastCompactMarker) {
    return false;
  }
  if (state.pendingPreCompact === true) {
    state.lastCompactMarker = newestMarker;
    state.pendingPreCompact = false;
    return true;
  }
  state.lastCompactMarker = newestMarker;
  state.compactionCount = (state.compactionCount || 0) + 1;
  state.entries = {};
  state.buckets = {};
  state.pendingTm = {};
  return true;
}

function trimEntriesInPlace(entriesObj, maxCount = MAX_LEDGER_ENTRIES) {
  const keys = Object.keys(entriesObj);
  if (keys.length <= maxCount) return false;
  const toDelete = keys.length - maxCount;
  for (let i = 0; i < toDelete; i++) {
    delete entriesObj[keys[i]];
  }
  return true;
}

function pruneExpiredPendingInPlace(entriesObj, nowMs) {
  let changed = false;
  for (const [k, entry] of Object.entries(entriesObj)) {
    if (entry.status === 'pending' && nowMs - entry.tsMs >= PENDING_TTL_MS) {
      delete entriesObj[k];
      changed = true;
    }
  }
  if (trimEntriesInPlace(entriesObj, MAX_LEDGER_ENTRIES)) {
    changed = true;
  }
  return changed;
}

function evictSupersededGenerationsInPlace(entriesObj, activeKey) {
  if (typeof activeKey !== 'string' || activeKey.length !== 40) return false;
  const fileId = activeKey.slice(0, 12);
  const shaPrefix = activeKey.slice(12, 24);
  let changed = false;
  for (const k of Object.keys(entriesObj)) {
    if (k.length === 40 && k.slice(0, 12) === fileId && k.slice(12, 24) !== shaPrefix) {
      delete entriesObj[k];
      changed = true;
    }
  }
  return changed;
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
    fsImpl.mkdirSync(stateInfo.stateDir, { recursive: true });
    const dirStat = fsImpl.lstatSync(stateInfo.stateDir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  } catch {
    return false;
  }

  trimEntriesInPlace(state.entries, MAX_LEDGER_ENTRIES);
  if (!isObj(state.pendingTm)) state.pendingTm = {};
  trimPendingTmInPlace(state.pendingTm, MAX_PENDING_TM);

  let serialized = JSON.stringify(state);
  let byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen >= STATE_MAX_BYTES && Object.keys(state.pendingTm).length > 0) {
    state.pendingTm = {};
    serialized = JSON.stringify(state);
    byteLen = Buffer.byteLength(serialized, 'utf8');
  }
  while (byteLen >= STATE_MAX_BYTES) {
    const keys = Object.keys(state.entries);
    if (keys.length <= 1) break;
    const drop = Math.max(1, Math.ceil((byteLen - 90000) / 160));
    for (let i = 0; i < Math.min(drop, keys.length - 1); i++) {
      delete state.entries[keys[i]];
    }
    serialized = JSON.stringify(state);
    byteLen = Buffer.byteLength(serialized, 'utf8');
  }

  const randHex = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${stateInfo.statePath}.tmp-${process.pid}-${randHex}`;

  let tmpFd = null;
  try {
    tmpFd = fsImpl.openSync(tmpPath, 'wx', 0o600);
    fsImpl.writeFileSync(tmpFd, serialized, 'utf8');
    fsImpl.closeSync(tmpFd);
    tmpFd = null;
  } catch {
    if (tmpFd !== null) {
      try { fsImpl.closeSync(tmpFd); } catch { /* ignore */ }
    }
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
    fsImpl.mkdirSync(stateInfo.stateDir, { recursive: true });
    const dirStat = fsImpl.lstatSync(stateInfo.stateDir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { saved: false, output: null };
    }
  } catch {
    return { saved: false, output: null };
  }

  let lockFd = null;
  const deadline = performance.now() + 750;
  while (performance.now() < deadline) {
    try {
      lockFd = fsImpl.openSync(stateInfo.lockPath, 'wx', 0o600);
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
    const cands = [payload.cwd, payload.transcript_path, payload.agent_transcript_path];
    if (isObj(payload.tool_input) && typeof payload.tool_input.file_path === 'string') {
      const fp = cleanCandidatePath(payload.tool_input.file_path);
      const cleanCwd = cleanCandidatePath(payload.cwd);
      if (fp) {
        if (
          cleanCwd &&
          isSafeLocalPath(cleanCwd, platform) &&
          !path.isAbsolute(fp) &&
          !/^[\\/]{2}|^[\\/]\?\?[\\/]/.test(fp) &&
          !/^[A-Za-z]:/.test(fp)
        ) {
          cands.push(path.resolve(cleanCwd, fp));
        } else {
          cands.push(fp);
        }
      }
    }
    for (const raw of cands) {
      const c = cleanCandidatePath(raw);
      if (!c) continue;
      if (/^[\\/]{2}/.test(c) || /^[\\/]\?\?[\\/]/.test(c)) continue;
      const resolved = path.resolve(c);
      if (!isSafeLocalPath(resolved, platform)) continue;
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
  if (isObj(deps) && typeof deps.telemetryDir === 'string' && deps.telemetryDir.length > 0) {
    return deps.telemetryDir;
  }
  const envDir = process.env.TOKEN_GOVERNOR_TELEMETRY_DIR;
  if (typeof envDir === 'string' && envDir.trim().length > 0) return envDir.trim();
  if (isTmpTestPayload(payload)) return '';
  const home = os.homedir();
  if (!home) return '';
  return path.join(home, '.gemini', 'token-governor-telemetry');
}

function normalizeClaudeWorkspace(cwd, opts = {}) {
  try {
    const platform = opts.platform || process.platform;
    const fsImpl = opts.fs || fs;
    const pMod = platform === 'win32' ? path.win32 : path.posix;
    const cleaned = cleanCandidatePath(cwd);
    if (!cleaned || !isSafeLocalPath(cleaned, platform)) return '';

    let base = pMod.resolve(cleaned);
    if (!isSafeLocalPath(base, platform)) return '';

    const stripped = base.replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+(?:[\\/].*)?$/i, '');
    if (stripped && isSafeLocalPath(stripped, platform)) {
      const resolvedStripped = pMod.resolve(stripped);
      if (
        isSafeLocalPath(resolvedStripped, platform) &&
        pMod.dirname(resolvedStripped) !== resolvedStripped &&
        normalizeComparePath(resolvedStripped, platform) !==
          normalizeComparePath(pMod.parse(resolvedStripped).root, platform)
      ) {
        base = resolvedStripped;
      }
    }

    let dir = base;
    // Reject the git-root walk if any EXISTING ancestor of base (or base itself)
    // is a symlink/junction or not a directory. Missing components are tolerated
    // (they cannot hide a reparse point), which keeps synthetic trees working.
    if (!hasNoExistingReparseAncestor(base, fsImpl, platform)) return base;
    for (let i = 0; i <= 12; i++) {
      if (!isSafeLocalPath(dir, platform)) break;
      if (pMod.dirname(dir) === dir) break;

      let dirStat = null;
      try {
        dirStat = fsImpl.lstatSync(dir, { bigint: true });
      } catch (e) {
        if (!e || e.code !== 'ENOENT') break;
      }
      if (dirStat) {
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) break;
        const gitPath = pMod.join(dir, '.git');
        if (isSafeLocalPath(gitPath, platform)) {
          try {
            const gitStat = fsImpl.lstatSync(gitPath, { bigint: true });
            if (!gitStat.isSymbolicLink() && (gitStat.isDirectory() || gitStat.isFile())) {
              return dir;
            }
          } catch { /* no .git at this hop */ }
        }
      }

      const up = pMod.dirname(dir);
      if (up === dir) break;
      dir = up;
    }

    return base;
  } catch {
    return '';
  }
}

// Shared parity with token-governor.js and dashboard/indexer.js: never derives
// a project name from a home, drive-root, app-data, config, or temp directory.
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

function makeClaudeConvId(payload) {
  if (!isObj(payload)) return '';
  const sessionId = cleanTokenId(payload.session_id);
  if (!sessionId || sessionId === '.' || sessionId === '..') return '';
  if (!isSubagentPayload(payload)) return sessionId;

  const rawAgent = typeof payload.agent_id === 'string' ? payload.agent_id.trim().replace(/^agent-/i, '') : '';
  const agentId = cleanTokenId(rawAgent);
  if (agentId && agentId !== '.' && agentId !== '..') {
    const combined = `${sessionId}--agent-${agentId}`;
    if (combined.length <= 128 && TOKEN_ID_RE.test(combined)) {
      return combined;
    }
    const agentOnly = `agent-${agentId}`;
    if (agentOnly.length <= 128 && TOKEN_ID_RE.test(agentOnly)) {
      return agentOnly;
    }
  }
  return sessionId;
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

function appendTelemetryEvent(telemetryDir, event, deps = {}) {
  try {
    const fsImpl = (isObj(deps) && deps.fs) || fs;
    const platform = (isObj(deps) && deps.platform) || process.platform;
    const pMod = platform === 'win32' ? path.win32 : path.posix;
    if (!isObj(event) || !isSafeLocalPath(telemetryDir, platform)) return false;
    const dir = pMod.resolve(telemetryDir);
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

function emitTelemetry(telemetryDir, ev, payload, opts, nowMs, fields, callIdOverride) {
  if (!telemetryDir) return false;
  try {
    const convId = makeClaudeConvId(payload);
    if (!convId) return false;
    const platform = (isObj(opts) && opts.platform) || process.platform;
    const fsImpl = (isObj(opts) && opts.fs) || fs;
    const ws = normalizeClaudeWorkspace(payload.cwd, { platform, fs: fsImpl });
    const identOpts = { platform, fs: fsImpl };
    if (isObj(opts) && opts.homedir !== undefined) identOpts.homedir = opts.homedir;
    if (isObj(opts) && opts.tmpdir !== undefined) identOpts.tmpdir = opts.tmpdir;
    const ident = resolveSafeProjectIdentity(ws, identOpts);
    const rawCallId = callIdOverride !== undefined ? callIdOverride : payload.tool_use_id;
    const event = {
      v: 1,
      ts: nowMs,
      ev,
      convId,
      callId: cleanTelemetryCallId(rawCallId),
      stepIdx: null,
      projId: ident.projId,
      projName: ident.projName,
      ...fields,
    };
    return appendTelemetryEvent(telemetryDir, event, opts);
  } catch {
    return false;
  }
}

function computeReadRangeTelemetry(offsetInfo, limitInfo) {
  const hasPosLimit = limitInfo.present && limitInfo.valid && limitInfo.value >= 1;
  const hasPosOffset = offsetInfo.present && offsetInfo.valid && offsetInfo.value >= 1;
  const bounded = hasPosLimit ? 1 : 0;
  const startLine = cleanTmInt(
    bounded ? (hasPosOffset ? offsetInfo.value : 1) : (hasPosOffset ? offsetInfo.value : -1)
  );
  const endLine = bounded && startLine >= 1 ? cleanTmInt(startLine + limitInfo.value - 1) : -1;
  return { bounded, startLine, endLine };
}

function computeDenyRangeTelemetry(offsetInfo, limitInfo) {
  const hasPosOffset = offsetInfo.present && offsetInfo.valid && offsetInfo.value >= 1;
  const hasPosLimit = limitInfo.present && limitInfo.valid && limitInfo.value >= 1;
  const startLine = hasPosOffset ? cleanTmInt(offsetInfo.value) : -1;
  const endLine = hasPosLimit
    ? cleanTmInt((hasPosOffset ? offsetInfo.value : 1) + limitInfo.value - 1)
    : -1;
  return { startLine, endLine };
}

function tmToConfirmFields(tm) {
  if (!tm) return null;
  const f = {
    fullBytes: tm.fb,
    bin: tm.bin,
    ext: tm.ext,
    bounded: tm.bd,
    startLine: tm.sl,
    endLine: tm.el,
    byteOff: -1,
    sub: tm.sub === 1 ? 1 : 0,
  };
  if (tm.sh) f.shaId = tm.sh;
  return f;
}

function safeTokenCount(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return NaN;
  const r = Math.round(v);
  return r < 1e9 ? r : NaN;
}

function extractAssistantUsage(row, sidechainMode = 'coordinator', agentId = '') {
  if (!isObj(row) || row.type !== 'assistant') return null;
  if (sidechainMode === 'coordinator') {
    if (row.isSidechain) return null;
  } else if (sidechainMode === 'shared_subagent') {
    if (row.isSidechain !== true || !agentId || typeof row.agentId !== 'string' || row.agentId !== agentId) {
      return null;
    }
  } else if (sidechainMode !== 'dedicated_subagent') {
    if (row.isSidechain) return null;
  }
  const msg = row.message;
  if (!isObj(msg) || !isObj(msg.usage)) return null;
  const u = msg.usage;
  if (
    (u.input_tokens === undefined || u.input_tokens === null) &&
    (u.cache_creation_input_tokens === undefined || u.cache_creation_input_tokens === null) &&
    (u.cache_read_input_tokens === undefined || u.cache_read_input_tokens === null) &&
    (u.output_tokens === undefined || u.output_tokens === null)
  ) {
    return null;
  }
  const input = u.input_tokens !== undefined && u.input_tokens !== null ? safeTokenCount(u.input_tokens) : 0;
  const cacheCreate =
    u.cache_creation_input_tokens !== undefined && u.cache_creation_input_tokens !== null
      ? safeTokenCount(u.cache_creation_input_tokens)
      : 0;
  const cacheRead =
    u.cache_read_input_tokens !== undefined && u.cache_read_input_tokens !== null
      ? safeTokenCount(u.cache_read_input_tokens)
      : 0;
  const output = u.output_tokens !== undefined && u.output_tokens !== null ? safeTokenCount(u.output_tokens) : 0;
  if (
    !Number.isFinite(input) ||
    !Number.isFinite(cacheCreate) ||
    !Number.isFinite(cacheRead) ||
    !Number.isFinite(output)
  ) {
    return null;
  }
  const total = input + cacheCreate + cacheRead + output;
  if (!(total >= 0 && total < 1e9)) return null;
  const msgId = typeof msg.id === 'string' ? msg.id : '';
  return { input, cacheCreate, cacheRead, output, total, msgId };
}

function isCompactionBoundaryRow(row) {
  if (!isObj(row)) return null;
  if (row.type === 'system' && row.subtype === 'compact_boundary') {
    return 'compact_boundary';
  }
  if (row.isCompactSummary === true) {
    return 'compact_summary';
  }
  return null;
}

function extractTailLineRecords(buf, got, baseOffset) {
  const slice = buf.subarray(0, got);
  let pos = 0;
  if (baseOffset > 0) {
    const firstNl = slice.indexOf(0x0a, 0);
    if (firstNl < 0) return [];
    pos = firstNl + 1;
  }

  const records = [];
  while (pos < got) {
    const nl = slice.indexOf(0x0a, pos);
    const end = nl >= 0 ? nl : got;
    let trimEnd = end;
    if (trimEnd > pos && slice[trimEnd - 1] === 0x0d) {
      trimEnd--;
    }
    if (trimEnd > pos) {
      records.push({
        byteOffset: baseOffset + pos,
        text: slice.subarray(pos, trimEnd).toString('utf8'),
      });
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return records;
}

function formatCompactMarker(row, byteOffset, compactKind) {
  if (isObj(row) && typeof row.uuid === 'string') {
    const u = row.uuid.trim();
    if (u.length > 0) {
      return `uuid:${u.slice(0, 128)}`;
    }
  }
  const rowTag =
    isObj(row) && typeof row.timestamp === 'string' && row.timestamp.length > 0
      ? row.timestamp.slice(0, 64)
      : compactKind;
  return `${byteOffset}:${rowTag}`;
}

function scanRecordsNewestFirst(records, lim, baseOffset, sidechainMode, agentId) {
  let latestUsage = null;
  let compactMarker = '';
  let sawCompactBoundary = false;
  let incompleteCompactPair = false;

  for (let i = records.length - 1; i >= 0; i--) {
    if ((i & 511) === 0 && performance.now() > lim.until) return { cut: true };
    const rec = records[i];
    const line = rec.text;
    if (!line) continue;

    const maybeCompact =
      line.includes('compact_boundary') || line.includes('isCompactSummary');
    const maybeAssistant =
      !sawCompactBoundary &&
      (latestUsage === null
        ? line.includes('"assistant"')
        : latestUsage.msgId.length > 0 &&
          line.includes(latestUsage.msgId) &&
          line.includes('"assistant"'));

    if (!maybeCompact && !maybeAssistant) {
      continue;
    }

    let row;
    try {
      row = JSON.parse(line);
    } catch {
      if (++lim.bad > lim.maxBad) return { cut: true };
      continue;
    }
    if (!isObj(row)) continue;

    const compactKind = isCompactionBoundaryRow(row);
    if (compactKind) {
      if (!sawCompactBoundary) {
        sawCompactBoundary = true;
        compactMarker = formatCompactMarker(row, rec.byteOffset, compactKind);
        // If this row is isCompactSummary, check if the immediately preceding row is its paired compact_boundary
        // so both rows of a single compaction share the exact same canonical marker.
        if (compactKind === 'compact_summary') {
          if (i === 0 && baseOffset > 0) {
            incompleteCompactPair = true;
          } else if (i > 0) {
            const prevRec = records[i - 1];
            if (prevRec && prevRec.text.includes('compact_boundary')) {
              try {
                const prevRow = JSON.parse(prevRec.text);
                if (isCompactionBoundaryRow(prevRow) === 'compact_boundary') {
                  compactMarker = formatCompactMarker(prevRow, prevRec.byteOffset, 'compact_boundary');
                }
              } catch { /* ignore malformed previous line */ }
            }
          }
        }
        return {
          latestUsage,
          compactMarker,
          sawCompactBoundary: true,
          incompleteCompactPair,
        };
      }
      continue;
    }

    if (!sawCompactBoundary) {
      if (latestUsage === null) {
        const u = extractAssistantUsage(row, sidechainMode, agentId);
        if (u) {
          latestUsage = { ...u };
        }
      } else if (latestUsage.msgId.length > 0) {
        const u = extractAssistantUsage(row, sidechainMode, agentId);
        if (u && u.msgId === latestUsage.msgId) {
          latestUsage.input = Math.max(latestUsage.input, u.input);
          latestUsage.cacheCreate = Math.max(latestUsage.cacheCreate, u.cacheCreate);
          latestUsage.cacheRead = Math.max(latestUsage.cacheRead, u.cacheRead);
          latestUsage.output = Math.max(latestUsage.output, u.output);
          const mergedTotal =
            latestUsage.input +
            latestUsage.cacheCreate +
            latestUsage.cacheRead +
            latestUsage.output;
          if (!(mergedTotal >= 0 && mergedTotal < 1e9)) return { cut: true };
          latestUsage.total = mergedTotal;
        }
      }
    }
  }

  return {
    latestUsage,
    compactMarker,
    sawCompactBoundary,
    incompleteCompactPair,
  };
}

function scanTranscriptTail(transcriptPath, opts = {}) {
  const fsImpl = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const sidechainMode =
    typeof opts.sidechainMode === 'string'
      ? opts.sidechainMode
      : opts.isSubagent
        ? opts.hasDedicatedAgentTranscript
          ? 'dedicated_subagent'
          : 'shared_subagent'
        : 'coordinator';
  const agentId = typeof opts.agentId === 'string' ? opts.agentId : '';

  const cleaned = stripOuterQuotes(transcriptPath);
  if (!isSafeLocalPath(cleaned, platform)) return null;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const absPath = pMod.resolve(cleaned);
  const opened = openVerifiedRegularFile({ ok: true, absPath }, fsImpl, platform);
  if (!opened.ok) return null;

  const lim = {
    bad: 0,
    maxBad: MAX_BAD_LINES,
    until: performance.now() + SCAN_BUDGET_MS,
  };

  let scanOut = null;
  try {
    if (opened.size === 0) {
      return {
        tokens: 0,
        hasAssistantUsage: false,
        latestMessageId: '',
        compactMarker: '',
      };
    }
    for (const want of TAIL_SIZES) {
      const len = Math.min(want, opened.size);
      const baseOffset = opened.size - len;
      const buf = Buffer.allocUnsafe(len);
      const got = fsImpl.readSync(opened.fd, buf, 0, len, baseOffset);
      const records = extractTailLineRecords(buf, got, baseOffset);
      lim.bad = 0;
      scanOut = scanRecordsNewestFirst(records, lim, baseOffset, sidechainMode, agentId);
      if (scanOut.cut) return null;
      if ((scanOut.sawCompactBoundary && !scanOut.incompleteCompactPair) || len >= opened.size) break;
    }
  } catch {
    return null;
  } finally {
    try { fsImpl.closeSync(opened.fd); } catch { /* ignore */ }
  }

  if (!scanOut) return null;
  const hasAssistantUsage = Boolean(scanOut.latestUsage);
  const tokens = hasAssistantUsage ? scanOut.latestUsage.total : 0;
  if (!(tokens >= 0 && tokens < 1e9)) return null;

  return {
    tokens,
    hasAssistantUsage,
    latestMessageId: hasAssistantUsage ? scanOut.latestUsage.msgId : '',
    compactMarker: scanOut.compactMarker,
  };
}

function denyPreRead(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function handleSessionStart(payload) {
  if (isSubagentPayload(payload)) {
    return {};
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: SESSION_START_CONTEXT,
    },
  };
}

function handlePreRead(payload, opts = {}) {
  const fsImpl = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const nowMs = resolveNowMs(opts);
  const pMod = platform === 'win32' ? path.win32 : path.posix;

  const toolInput = isObj(payload.tool_input) ? payload.tool_input : null;
  const target = resolveTargetPath(toolInput, payload.cwd, platform);
  if (!target.ok) {
    return {};
  }

  const opened = openVerifiedRegularFile(target, fsImpl, platform);
  if (!opened.ok) {
    return {};
  }

  try {
    const isSubagent = isSubagentPayload(payload);
    const stateInfo = resolveStateInfo(payload, opts);
    const trSel = resolveTranscriptSelection(payload, platform, fsImpl);
    const tail =
      trSel.transcriptPath.length > 0
        ? scanTranscriptTail(trSel.transcriptPath, {
            fs: fsImpl,
            platform,
            sidechainMode: trSel.sidechainMode,
            agentId: trSel.agentId,
          })
        : null;
    const newestMarker = tail ? tail.compactMarker : '';
    const ctxTokens = tail && tail.hasAssistantUsage ? tail.tokens : 0;
    const { maxBytes, maxLines, safeTailMaxBytes, adaptiveBand } = resolveReadLimits(isSubagent, ctxTokens);

    const isBinary =
      isBinaryExtension(target.absPath, platform) ||
      hasNulByteInHead(opened.fd, opened.size, fsImpl);

    const offsetInfo = parseOptInt(toolInput.offset);
    const limitInfo = parseOptInt(toolInput.limit);
    const pagesInfo = parsePagesOption(toolInput.pages);
    const baseName = pMod.basename(target.absPath);
    const extName = cleanTmExt(pMod.extname(target.absPath));
    const telemetryDir = resolveTelemetryDir(payload, opts);
    const convId = telemetryDir ? makeClaudeConvId(payload) : '';
    const rangeTm = computeReadRangeTelemetry(offsetInfo, limitInfo);
    const denyRangeTm = computeDenyRangeTelemetry(offsetInfo, limitInfo);

    let rangeDeniedReason = '';
    let deniedLineCount = -1;
    let isTextRangeDeny = false;
    if (!isBinary && opened.size > maxBytes) {
      const validOffset = !offsetInfo.present || (offsetInfo.valid && offsetInfo.value >= 0);
      const validLimit =
        limitInfo.present &&
        limitInfo.valid &&
        limitInfo.value >= 1 &&
        limitInfo.value <= maxLines;
      const noPagesOnText = !pagesInfo.present;

      if (!validOffset || !validLimit || !noPagesOnText) {
        const stats = inspectLinesAndTail(
          opened.fd,
          opened.size,
          offsetInfo.present && offsetInfo.valid ? offsetInfo.value : 0,
          fsImpl
        );
        const safeSmallTail =
          noPagesOnText &&
          offsetInfo.present &&
          offsetInfo.valid &&
          offsetInfo.value > 1 &&
          !limitInfo.present &&
          stats.exact &&
          stats.tailLines <= maxLines &&
          stats.tailBytes <= safeTailMaxBytes;
        if (!safeSmallTail) {
          deniedLineCount = stats.lineCount;
          isTextRangeDeny = true;
          const adaptiveGuidance = adaptiveBand
            ? `or narrow target lines with Grep first (main-session context is >= ${adaptiveBand === '115k' ? '115K' : '80K'}; tightened to ${Math.round(maxBytes / 1000)} KB / ${maxLines} lines to avoid crossing the 135K firewall; run /compact or delegate to token-governor:lean-auditor / token-governor:lean-worker).`
            : `or narrow target lines with Grep first.`;
          rangeDeniedReason =
            `[token-governor] ${baseName} is ${opened.size} bytes (${stats.lineCount} lines). ` +
            `Pass explicit offset and limit (max ${maxLines}-line span, e.g. offset: 1, limit: ${maxLines}) ` +
            adaptiveGuidance;
        }
      }
    } else if (pagesInfo.present && !pagesInfo.valid) {
      rangeDeniedReason =
        `[token-governor] Invalid pages parameter for ${baseName}. Pass a positive page range such as "1-5".`;
    }

    const canHash = Boolean(stateInfo) && opened.size <= MAX_HASH_BYTES;
    const sha256 = canHash ? hashFdSha256(opened.fd, opened.size, fsImpl) : '';
    const desc = canHash
      ? buildReadDescriptor(opened.realTarget, offsetInfo, limitInfo, pagesInfo, sha256, platform)
      : null;
    const toolUseId = cleanToolUseId(payload.tool_use_id);

    if (!stateInfo) {
      if (rangeDeniedReason) {
        if (telemetryDir && convId && isTextRangeDeny) {
          emitTelemetry(telemetryDir, 'deny_range', payload, opts, nowMs, {
            fullBytes: opened.size,
            bin: 0,
            ext: extName,
            lineCount: deniedLineCount,
            maxSpan: maxLines,
            startLine: denyRangeTm.startLine,
            endLine: denyRangeTm.endLine,
            sub: isSubagent ? 1 : 0,
          });
        }
        return denyPreRead(rangeDeniedReason);
      }
      return {};
    }

    const pendingTmKey = toolUseId || (desc ? `key:${desc.key}` : '');
    const pendingTmEntry =
      telemetryDir && convId && pendingTmKey
        ? sanitizeTm({
            fb: opened.size,
            bin: isBinary ? 1 : 0,
            ext: extName,
            bd: rangeTm.bounded,
            sl: rangeTm.startLine,
            el: rangeTm.endLine,
            bo: -1,
            sh: desc ? desc.shaShort : 'unhashed',
            sub: isSubagent ? 1 : 0,
            tsMs: nowMs,
          })
        : null;

    let deniedKind = '';
    const lockRes = mutateStateAtomic(
      stateInfo,
      state => {
        let shouldSave = false;

        if (applyCompactionMarkerInPlace(state, newestMarker)) {
          shouldSave = true;
        }

        if (pruneExpiredPendingInPlace(state.entries, nowMs)) {
          shouldSave = true;
        }
        if (pruneExpiredPendingTmInPlace(state.pendingTm, nowMs)) {
          shouldSave = true;
        }

        if (desc) {
          if (evictSupersededGenerationsInPlace(state.entries, desc.key)) {
            shouldSave = true;
          }

          const existing = state.entries[desc.key];
          if (existing) {
            if (existing.status === 'confirmed') {
              deniedKind = 'dup';
              return {
                shouldSave,
                output: denyPreRead(
                  `[token-governor] Identical content for ${baseName} (${desc.rangeLabel}, ` +
                    `SHA-256 ${desc.shaShort}, unchanged on disk) is already in active context. ` +
                    `Reuse it directly instead of re-reading.`
                ),
              };
            }
            if (existing.status === 'pending' && nowMs - existing.tsMs < PENDING_TTL_MS) {
              if (!toolUseId || !existing.toolUseId || existing.toolUseId !== toolUseId) {
                deniedKind = 'dup';
                return {
                  shouldSave,
                  output: denyPreRead(
                    `[token-governor] Identical content for ${baseName} (${desc.rangeLabel}, ` +
                      `SHA-256 ${desc.shaShort}, unchanged on disk) is already in flight or active context. ` +
                      `Reuse it directly instead of re-reading.`
                  ),
                };
              }
            }
          }
        }

        if (rangeDeniedReason) {
          deniedKind = isTextRangeDeny ? 'range' : 'other';
          return {
            shouldSave,
            output: denyPreRead(rangeDeniedReason),
          };
        }

        if (desc) {
          delete state.entries[desc.key];
          state.entries[desc.key] = {
            status: 'pending',
            toolUseId,
            rangeLabel: desc.rangeLabel,
            tsMs: nowMs,
          };
          trimEntriesInPlace(state.entries, MAX_LEDGER_ENTRIES);
          shouldSave = true;
        }

        if (pendingTmEntry && pendingTmKey) {
          delete state.pendingTm[pendingTmKey];
          state.pendingTm[pendingTmKey] = pendingTmEntry;
          trimPendingTmInPlace(state.pendingTm, MAX_PENDING_TM);
          shouldSave = true;
        }

        return {
          shouldSave,
          output: {},
        };
      },
      fsImpl
    );

    const finalOut = lockRes.output
      ? lockRes.output
      : rangeDeniedReason
        ? denyPreRead(rangeDeniedReason)
        : {};

    if (
      telemetryDir &&
      convId &&
      isObj(finalOut.hookSpecificOutput) &&
      finalOut.hookSpecificOutput.permissionDecision === 'deny'
    ) {
      if (deniedKind === 'dup' && desc) {
        emitTelemetry(telemetryDir, 'deny_dup', payload, opts, nowMs, {
          shaId: desc.shaShort,
          fullBytes: opened.size,
          bin: isBinary ? 1 : 0,
          ext: extName,
          matchedStepIdx: null,
          bounded: rangeTm.bounded,
          startLine: rangeTm.startLine,
          endLine: rangeTm.endLine,
          byteOff: -1,
          sub: isSubagent ? 1 : 0,
        });
      } else if (isTextRangeDeny && rangeDeniedReason) {
        emitTelemetry(telemetryDir, 'deny_range', payload, opts, nowMs, {
          fullBytes: opened.size,
          bin: 0,
          ext: extName,
          lineCount: deniedLineCount,
          maxSpan: maxLines,
          startLine: denyRangeTm.startLine,
          endLine: denyRangeTm.endLine,
          sub: isSubagent ? 1 : 0,
        });
      }
    }

    return finalOut;
  } finally {
    try { fsImpl.closeSync(opened.fd); } catch { /* ignore */ }
  }
}

function inspectFallbackRead(payload, fsImpl, platform, withTm = false, nowMs = Date.now()) {
  const toolInput = isObj(payload.tool_input) ? payload.tool_input : null;
  const target = resolveTargetPath(toolInput, payload.cwd, platform);
  if (!target.ok) return { desc: null, tm: null };
  const opened = openVerifiedRegularFile(target, fsImpl, platform);
  if (!opened.ok) return { desc: null, tm: null };
  try {
    const offsetInfo = parseOptInt(toolInput.offset);
    const limitInfo = parseOptInt(toolInput.limit);
    const pagesInfo = parsePagesOption(toolInput.pages);
    let desc = null;
    if (opened.size <= MAX_HASH_BYTES) {
      const sha256 = hashFdSha256(opened.fd, opened.size, fsImpl);
      desc = buildReadDescriptor(opened.realTarget, offsetInfo, limitInfo, pagesInfo, sha256, platform);
    }
    let tm = null;
    if (withTm) {
      const pMod = platform === 'win32' ? path.win32 : path.posix;
      const isBinary =
        isBinaryExtension(target.absPath, platform) ||
        hasNulByteInHead(opened.fd, opened.size, fsImpl);
      const rangeTm = computeReadRangeTelemetry(offsetInfo, limitInfo);
      tm = sanitizeTm({
        fb: opened.size,
        bin: isBinary ? 1 : 0,
        ext: cleanTmExt(pMod.extname(target.absPath)),
        bd: rangeTm.bounded,
        sl: rangeTm.startLine,
        el: rangeTm.endLine,
        bo: -1,
        sh: desc ? desc.shaShort : 'unhashed',
        sub: isSubagentPayload(payload) ? 1 : 0,
        tsMs: nowMs,
      });
    }
    return { desc, tm };
  } finally {
    try { fsImpl.closeSync(opened.fd); } catch { /* ignore */ }
  }
}

function computeFallbackDescriptor(payload, fsImpl, platform) {
  return inspectFallbackRead(payload, fsImpl, platform, false).desc;
}

function isToolResponseError(payload) {
  const tr = payload.tool_response;
  if (isObj(tr)) {
    if (tr.is_error === true) return true;
    if (typeof tr.error === 'string' && tr.error.length > 0) return true;
  }
  if (payload.is_error === true) return true;
  if (typeof payload.error === 'string' && payload.error.length > 0) return true;
  return false;
}

function rollbackPendingRead(payload, opts = {}) {
  const fsImpl = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const nowMs = resolveNowMs(opts);

  const stateInfo = resolveStateInfo(payload, opts);
  if (!stateInfo) return {};

  const toolUseId = cleanToolUseId(payload.tool_use_id);
  let cachedDesc;
  const getFallbackDesc = () => {
    if (cachedDesc === undefined) {
      cachedDesc = computeFallbackDescriptor(payload, fsImpl, platform);
    }
    return cachedDesc;
  };

  mutateStateAtomic(
    stateInfo,
    state => {
      let changed = pruneExpiredPendingInPlace(state.entries, nowMs);
      if (pruneExpiredPendingTmInPlace(state.pendingTm, nowMs)) {
        changed = true;
      }
      let removedById = false;

      if (toolUseId) {
        for (const [k, entry] of Object.entries(state.entries)) {
          if (entry.status === 'pending' && entry.toolUseId === toolUseId) {
            delete state.entries[k];
            changed = true;
            removedById = true;
          }
        }
        if (isObj(state.pendingTm) && Object.prototype.hasOwnProperty.call(state.pendingTm, toolUseId)) {
          delete state.pendingTm[toolUseId];
          changed = true;
        }
      }

      if (!removedById) {
        const desc = getFallbackDesc();
        if (desc && state.entries[desc.key] && state.entries[desc.key].status === 'pending') {
          delete state.entries[desc.key];
          changed = true;
        }
        if (!toolUseId && desc && isObj(state.pendingTm) && Object.prototype.hasOwnProperty.call(state.pendingTm, `key:${desc.key}`)) {
          delete state.pendingTm[`key:${desc.key}`];
          changed = true;
        }
      }

      return { shouldSave: changed, output: {} };
    },
    fsImpl
  );

  return {};
}

function handlePostRead(payload, opts = {}) {
  const fsImpl = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const nowMs = resolveNowMs(opts);
  const isErr = isToolResponseError(payload);
  const telemetryDir = resolveTelemetryDir(payload, opts);
  const convId = telemetryDir ? makeClaudeConvId(payload) : '';
  const wantTm = Boolean(telemetryDir && convId && !isErr);

  let cachedInspection;
  const getFallbackInspection = needTm => {
    if (cachedInspection === undefined || (needTm && !cachedInspection.withTm)) {
      const res = inspectFallbackRead(payload, fsImpl, platform, wantTm || needTm, nowMs);
      cachedInspection = { ...res, withTm: wantTm || needTm };
    }
    return cachedInspection;
  };
  const getFallbackDesc = () => getFallbackInspection(wantTm).desc;

  const stateInfo = resolveStateInfo(payload, opts);
  if (!stateInfo) {
    if (wantTm) {
      const fb = getFallbackInspection(true);
      const confirmFields = tmToConfirmFields(fb ? fb.tm : null);
      if (confirmFields) {
        emitTelemetry(telemetryDir, 'confirm_read', payload, opts, nowMs, confirmFields);
      }
    }
    return {};
  }

  const trSel = resolveTranscriptSelection(payload, platform, fsImpl);

  const tail =
    trSel.isSubagent && trSel.transcriptPath.length > 0
      ? scanTranscriptTail(trSel.transcriptPath, {
          fs: fsImpl,
          platform,
          sidechainMode: trSel.sidechainMode,
          agentId: trSel.agentId,
        })
      : null;
  const newestMarker = tail ? tail.compactMarker : '';

  const toolUseId = cleanToolUseId(payload.tool_use_id);
  let stashedTm = null;
  let firedWorker135k = false;
  let workerTokens = 0;

  const lockRes = mutateStateAtomic(
    stateInfo,
    state => {
      let shouldSave = false;

      if (applyCompactionMarkerInPlace(state, newestMarker)) {
        shouldSave = true;
      }

      if (isErr) {
        let removedById = false;
        if (toolUseId) {
          for (const [k, entry] of Object.entries(state.entries)) {
            if (entry.status === 'pending' && entry.toolUseId === toolUseId) {
              delete state.entries[k];
              shouldSave = true;
              removedById = true;
            }
          }
          if (isObj(state.pendingTm) && Object.prototype.hasOwnProperty.call(state.pendingTm, toolUseId)) {
            delete state.pendingTm[toolUseId];
            shouldSave = true;
          }
        }
        if (!removedById) {
          const desc = getFallbackDesc();
          if (desc && state.entries[desc.key] && state.entries[desc.key].status === 'pending') {
            delete state.entries[desc.key];
            shouldSave = true;
          }
          if (!toolUseId && desc && isObj(state.pendingTm) && Object.prototype.hasOwnProperty.call(state.pendingTm, `key:${desc.key}`)) {
            delete state.pendingTm[`key:${desc.key}`];
            shouldSave = true;
          }
        }
      } else {
        let promotedKey = '';
        let matchedPendingById = false;
        let matchedPendingMismatch = false;
        if (toolUseId) {
          const matchingPendingKeys = [];
          const keys = Object.keys(state.entries);
          for (let i = keys.length - 1; i >= 0; i--) {
            const k = keys[i];
            const entry = state.entries[k];
            if (entry.status === 'pending' && entry.toolUseId === toolUseId) {
              matchingPendingKeys.push(k);
            }
          }
          if (matchingPendingKeys.length > 0) {
            matchedPendingById = true;
            const desc = getFallbackDesc();
            const matchKey = desc ? matchingPendingKeys.find(k => k === desc.key) : '';
            if (matchKey) {
              const entry = state.entries[matchKey];
              entry.status = 'confirmed';
              entry.tsMs = nowMs;
              promotedKey = matchKey;
              shouldSave = true;
              for (const k of matchingPendingKeys) {
                if (k !== matchKey) {
                  delete state.entries[k];
                }
              }
            } else {
              matchedPendingMismatch = true;
              for (const k of matchingPendingKeys) {
                delete state.entries[k];
                shouldSave = true;
              }
              if (desc && evictSupersededGenerationsInPlace(state.entries, desc.key)) {
                shouldSave = true;
              }
            }
          }
        } else {
          const desc = getFallbackDesc();
          if (desc) {
            const mismatchedPendingKeys = [];
            for (const [k, entry] of Object.entries(state.entries)) {
              if (
                entry.status === 'pending' &&
                entry.toolUseId === '' &&
                k.length === 40 &&
                k.slice(0, 12) === desc.fileId &&
                k.slice(12, 24) !== desc.shaPrefix
              ) {
                mismatchedPendingKeys.push(k);
              }
            }
            if (mismatchedPendingKeys.length > 0) {
              matchedPendingMismatch = true;
              for (const k of mismatchedPendingKeys) {
                delete state.entries[k];
                shouldSave = true;
              }
              if (evictSupersededGenerationsInPlace(state.entries, desc.key)) {
                shouldSave = true;
              }
            }
          }
        }

        if (!promotedKey && !matchedPendingById && !matchedPendingMismatch) {
          const desc = getFallbackDesc();
          if (desc) {
            delete state.entries[desc.key];
            state.entries[desc.key] = {
              status: 'confirmed',
              toolUseId,
              rangeLabel: desc.rangeLabel,
              tsMs: nowMs,
            };
            promotedKey = desc.key;
            shouldSave = true;
          }
        }

        if (promotedKey) {
          evictSupersededGenerationsInPlace(state.entries, promotedKey);
          trimEntriesInPlace(state.entries, MAX_LEDGER_ENTRIES);
        }

        if (isObj(state.pendingTm)) {
          if (toolUseId && Object.prototype.hasOwnProperty.call(state.pendingTm, toolUseId)) {
            const rawStashed = state.pendingTm[toolUseId];
            delete state.pendingTm[toolUseId];
            shouldSave = true;
            if (!matchedPendingMismatch) {
              stashedTm = rawStashed;
            }
          } else if (!toolUseId && promotedKey && Object.prototype.hasOwnProperty.call(state.pendingTm, `key:${promotedKey}`)) {
            const rawStashed = state.pendingTm[`key:${promotedKey}`];
            delete state.pendingTm[`key:${promotedKey}`];
            shouldSave = true;
            if (!matchedPendingMismatch) {
              stashedTm = rawStashed;
            }
          }
        }
      }

      if (pruneExpiredPendingInPlace(state.entries, nowMs)) {
        shouldSave = true;
      }
      if (pruneExpiredPendingTmInPlace(state.pendingTm, nowMs)) {
        shouldSave = true;
      }

      let message = '';
      if (trSel.isSubagent && tail && tail.hasAssistantUsage) {
        const tokens = tail.tokens;
        if (tokens < BUCKET_RESET_TOKENS && Object.keys(state.buckets).length > 0) {
          state.buckets = {};
          shouldSave = true;
        }
        if (tokens >= SUBAGENT_HARD_TOKENS && !state.buckets.sub_135k) {
          state.buckets.sub_135k = true;
          shouldSave = true;
          firedWorker135k = true;
          workerTokens = tokens;
          message =
            `[token-governor] Subagent context is at ~${Math.round(tokens / 1000)}K tokens ` +
            `(stage-split threshold: 135K). Complete your current check without reading additional ` +
            `full files and return a compact, evidence-backed file:line report (<= 650 tokens) ` +
            `so follow-up work can use a fresh worker.`;
        }
      }

      return { shouldSave, output: message };
    },
    fsImpl
  );

  if (wantTm) {
    let tm = stashedTm;
    if (!tm) {
      const fb = getFallbackInspection(true);
      tm = fb ? fb.tm : null;
    }
    const confirmFields = tmToConfirmFields(tm);
    if (confirmFields) {
      emitTelemetry(telemetryDir, 'confirm_read', payload, opts, nowMs, confirmFields);
    }
  }

  // Strict Write-Before-Inject safety: only emit PostToolUse notice for subagents after state persists.
  if (!trSel.isSubagent || !lockRes.saved || !lockRes.output) {
    return {};
  }

  if (firedWorker135k && telemetryDir && convId) {
    emitTelemetry(
      telemetryDir,
      'worker_135k',
      payload,
      opts,
      nowMs,
      { ctxTokens: workerTokens, sub: 1 },
      ''
    );
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: lockRes.output,
    },
  };
}

function handlePostReadFailure(payload, opts = {}) {
  return rollbackPendingRead(payload, opts);
}

function handlePreCompact(payload, opts = {}) {
  const fsImpl = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const stateInfo = resolveStateInfo(payload, opts);
  if (!stateInfo) return {};

  const trSel = resolveTranscriptSelection(payload, platform, fsImpl);
  const tail =
    trSel.transcriptPath.length > 0
      ? scanTranscriptTail(trSel.transcriptPath, {
          fs: fsImpl,
          platform,
          sidechainMode: trSel.sidechainMode,
          agentId: trSel.agentId,
        })
      : null;

  mutateStateAtomic(
    stateInfo,
    state => {
      state.entries = {};
      state.buckets = {};
      state.pendingTm = {};
      state.compactionCount = (state.compactionCount || 0) + 1;
      state.pendingPreCompact = true;
      if (tail && tail.compactMarker) {
        state.lastCompactMarker = tail.compactMarker;
      }
      return { shouldSave: true, output: {} };
    },
    fsImpl
  );

  return {};
}

function handleUserPromptSubmit(payload, opts = {}) {
  if (isSubagentPayload(payload)) {
    return {};
  }

  const fsImpl = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const nowMs = resolveNowMs(opts);

  const stateInfo = resolveStateInfo(payload, opts);
  if (!stateInfo) return {};

  const trSel = resolveTranscriptSelection(payload, platform, fsImpl);
  if (trSel.transcriptPath.length === 0) return {};

  const tail = scanTranscriptTail(trSel.transcriptPath, {
    fs: fsImpl,
    platform,
    sidechainMode: 'coordinator',
    agentId: '',
  });
  if (!tail) return {};

  const tokens = tail.tokens;
  const newestMarker = tail.compactMarker;
  let firedEv = '';

  const lockRes = mutateStateAtomic(
    stateInfo,
    state => {
      let shouldSave = false;

      if (applyCompactionMarkerInPlace(state, newestMarker)) {
        shouldSave = true;
      }

      if (tail.hasAssistantUsage && tokens < BUCKET_RESET_TOKENS && Object.keys(state.buckets).length > 0) {
        state.buckets = {};
        shouldSave = true;
      }

      let message = '';
      if (tail.hasAssistantUsage) {
        if (tokens >= COORD_HARD_TOKENS) {
          if (!state.buckets.coord_135k) {
            state.buckets.coord_80k = true;
            state.buckets.coord_115k = true;
            state.buckets.coord_135k = true;
            shouldSave = true;
            firedEv = 'firewall_135k';
            message =
              `[token-governor] Context is at ~${Math.round(tokens / 1000)}K tokens ` +
              `(hard orchestrator threshold: 135K). Act strictly as an orchestrator: ` +
              `delegate remaining multi-file reads, large code or doc edits, test runs, and review passes ` +
              `to fresh token-governor:lean-worker or token-governor:lean-auditor subagents ` +
              `(max 2 concurrent heavy workers), and do not re-read files once a subagent returns ` +
              `tool-verified file:line evidence.`;
          }
        } else if (tokens >= COORD_PRE_FIREWALL_TOKENS) {
          if (!state.buckets.coord_115k) {
            state.buckets.coord_80k = true;
            state.buckets.coord_115k = true;
            shouldSave = true;
            firedEv = 'firewall_115k';
            message =
              `[token-governor] Context is at ~${Math.round(tokens / 1000)}K tokens ` +
              `(pre-firewall threshold: 115K). Main-session reads are now tightened to 8 KB / 150 lines ` +
              `to delay crossing 135K; run /compact, start a fresh session, or delegate multi-file work ` +
              `to token-governor:lean-worker / token-governor:lean-auditor.`;
          }
        } else if (tokens >= COORD_SOFT_TOKENS) {
          if (!state.buckets.coord_80k) {
            state.buckets.coord_80k = true;
            shouldSave = true;
            firedEv = 'firewall_80k';
            message =
              `[token-governor] Context is at ~${Math.round(tokens / 1000)}K tokens ` +
              `(delegation threshold: 80K). Main-session reads are now tightened to 16 KB / 300 lines ` +
              `(further tightening to 8 KB / 150 lines at 115K): keep only targeted spot-checks inline ` +
              `via bounded Read calls (offset + limit <= 300 lines) or Grep, delegate multi-file, >= 45K-token, ` +
              `or multi-stage work to token-governor:lean-worker or token-governor:lean-auditor ` +
              `(max 2 concurrent heavy workers), and do not re-read files once a subagent returns ` +
              `tool-verified file:line evidence.`;
          }
        }
      }

      return { shouldSave, output: message };
    },
    fsImpl
  );

  // Strict Write-Before-Inject safety: never inject if state persistence failed.
  if (!lockRes.saved || !lockRes.output) {
    return {};
  }

  if (firedEv) {
    const telemetryDir = resolveTelemetryDir(payload, opts);
    if (telemetryDir) {
      emitTelemetry(
        telemetryDir,
        firedEv,
        payload,
        opts,
        nowMs,
        { ctxTokens: tokens, sub: 0 },
        ''
      );
    }
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: lockRes.output,
    },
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

function runHook(argv, payload, opts = {}) {
  if (!isObj(payload)) return {};
  const args = Array.isArray(argv) ? argv : typeof argv === 'string' ? [argv] : [];
  if (args.includes('--session-start')) return handleSessionStart(payload, opts);
  if (args.includes('--pre-read')) return handlePreRead(payload, opts);
  if (args.includes('--post-read')) return handlePostRead(payload, opts);
  if (args.includes('--post-read-failure')) return handlePostReadFailure(payload, opts);
  if (args.includes('--pre-compact')) return handlePreCompact(payload, opts);
  if (args.includes('--user-prompt')) return handleUserPromptSubmit(payload, opts);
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
  SESSION_START_CONTEXT,
  runHook,
  handleSessionStart,
  handlePreRead,
  handlePostRead,
  handlePostReadFailure,
  handlePreCompact,
  handleUserPromptSubmit,
  isSafeLocalPath,
  resolveTargetPath,
  resolveStateInfo,
  scanTranscriptTail,
  resolveSafeProjectIdentity,
  normalizeClaudeWorkspace,
  resolveTelemetryDir,
  isTmpTestPayload,
  makeClaudeConvId,
  isTelemetryDisabled,
  appendTelemetryEvent,
  serializeTelemetryLine,
  normalizeComparePath,
  isRealPathInside,
};
