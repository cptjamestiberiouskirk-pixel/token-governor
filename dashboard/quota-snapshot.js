'use strict';
// Token Governor dashboard: fail-open quota snapshot collector & CLI.
// Zero npm dependencies, Node 22+ CommonJS, pure ASCII.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const QUOTA_SNAPSHOTS_FILE = 'quota-snapshots.jsonl';
const MAX_LINE_BYTES = 2048;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_STDIN_BYTES = 256 * 1024;
const CLAUDE_DEBOUNCE_MS = 5 * 60 * 1000;
const DEDUPE_TAIL_BYTES = 16 * 1024;
const MAX_PATH_CHARS = 4096;

const BUCKET_ID_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const CLAUDE_FAMILY_RE = /^[a-z0-9._-]{1,32}$/i;
const BANNED_BUCKET_IDS = new Set(['__proto__', 'constructor', 'prototype']);
function isValidBucketId(id) {
  return typeof id === 'string' && BUCKET_ID_RE.test(id) && !BANNED_BUCKET_IDS.has(id);
}
function isValidClaudeFamily(family) {
  if (typeof family !== 'string' || !CLAUDE_FAMILY_RE.test(family)) return false;
  const fam = family.toLowerCase();
  if (!/[a-z0-9]/.test(fam)) return false;
  if (BANNED_BUCKET_IDS.has(fam)) return false;
  const sepTokens = fam.split(/[-./\s]+/).filter(Boolean);
  for (const tok of sepTokens) {
    if (BANNED_BUCKET_IDS.has(tok)) return false;
  }
  const tokens = fam.split(/[-_./\s]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  for (const tok of tokens) {
    if (BANNED_BUCKET_IDS.has(tok)) return false;
  }
  return true;
}
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const WIN_DOS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])$/i;

function round6(n) {
  const v = Math.round(n * 1e6) / 1e6;
  return Object.is(v, -0) ? 0 : v;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function safeNowMs(nowMs) {
  return (typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs >= 0)
    ? Math.floor(nowMs)
    : Date.now();
}

function isPureAsciiText(s) {
  return typeof s === 'string' && !/[^\x01-\x7F]/.test(s);
}

function isFiniteStrictNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function toFiniteNumber(v) {
  if (v === null || v === undefined || typeof v === 'boolean' || v === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function sanitizeIsoTs(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 64 || !isPureAsciiText(s) || !ISO_TS_RE.test(s)) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? s : null;
}

function parseJsonInput(raw) {
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    try {
      const obj = JSON.parse(s);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
    } catch {
      return null;
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function resolveQuotaSnapshotsPath(opts = {}) {
  const explicit = typeof opts.snapshotsPath === 'string' ? opts.snapshotsPath.trim() : '';
  if (explicit) return explicit;
  const optDir = typeof opts.telemetryDir === 'string' ? opts.telemetryDir.trim() : '';
  const envDir = typeof process.env.TOKEN_GOVERNOR_TELEMETRY_DIR === 'string'
    ? process.env.TOKEN_GOVERNOR_TELEMETRY_DIR.trim()
    : '';
  const dir = optDir || envDir || path.join(os.homedir(), '.gemini', 'token-governor-telemetry');
  return path.join(dir, QUOTA_SNAPSHOTS_FILE);
}

function parseAgyUsageJson(raw, nowMs = Date.now()) {
  const obj = parseJsonInput(raw);
  if (!obj) return null;
  if (typeof obj.status === 'string' && obj.status !== 'SUCCESS') return null;
  const data = obj.command && typeof obj.command === 'object' ? obj.command.data : null;
  const groups = data && Array.isArray(data.groups) ? data.groups : null;
  if (!groups || groups.length === 0) return null;

  const buckets = Object.create(null);
  let count = 0;
  for (const grp of groups) {
    if (!grp || typeof grp !== 'object' || !Array.isArray(grp.buckets)) continue;
    for (const b of grp.buckets) {
      if (!b || typeof b !== 'object') continue;
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      if (!isValidBucketId(id)) continue;
      const frac = toFiniteNumber(b.remaining_fraction);
      if (!Number.isFinite(frac)) continue;
      const remainingPct = round6(clamp(frac * 100, 0, 100));
      const usedPct = round6(clamp(100 - remainingPct, 0, 100));
      const resetAt = typeof b.reset_time === 'string' ? sanitizeIsoTs(b.reset_time) : null;
      buckets[id] = {
        usedPct,
        remainingPct,
        resetAt,
        disabled: Boolean(b.disabled),
      };
      count += 1;
    }
  }
  if (count === 0) return null;
  return {
    v: 1,
    ts: safeNowMs(nowMs),
    source: 'antigravity',
    buckets,
  };
}

function parseClaudeResetsAt(rawVal) {
  if (typeof rawVal === 'string') {
    const iso = sanitizeIsoTs(rawVal);
    if (iso) return iso;
  }
  const n = toFiniteNumber(rawVal);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e12 ? n * 1000 : n;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function parseClaudeStatusLineJson(raw, nowMs = Date.now()) {
  const obj = parseJsonInput(raw);
  if (!obj) return null;
  const rateLimits = obj.rate_limits && typeof obj.rate_limits === 'object' && !Array.isArray(obj.rate_limits)
    ? obj.rate_limits
    : null;
  if (!rateLimits) return null;

  const staticMap = Object.create(null);
  staticMap.five_hour = 'claude-5h';
  staticMap.seven_day = 'claude-7d';
  staticMap.seven_day_fable = 'claude-7d-fable';
  staticMap.seven_day_opus = 'claude-7d-opus';
  staticMap.seven_day_sonnet = 'claude-7d-sonnet';
  staticMap.spend_limit = 'claude-spend';

  const buckets = Object.create(null);
  for (const srcKey of Object.keys(rateLimits)) {
    let bucketId = staticMap[srcKey] || '';
    if (!bucketId) {
      const m = /^seven_day_([a-z0-9._-]{1,32})$/i.exec(srcKey);
      if (m) {
        const family = m[1].toLowerCase();
        if (isValidClaudeFamily(family)) {
          bucketId = 'claude-7d-' + family;
        }
      }
    }
    if (!bucketId || !isValidBucketId(bucketId)) continue;
    const entry = rateLimits[srcKey];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rawPct = toFiniteNumber(entry.used_percentage);
    if (!Number.isFinite(rawPct)) continue;
    const usedPct = round6(clamp(rawPct, 0, 100));
    const remainingPct = round6(clamp(100 - usedPct, 0, 100));
    buckets[bucketId] = {
      usedPct,
      remainingPct,
      resetAt: parseClaudeResetsAt(entry.resets_at),
      disabled: false,
    };
  }
  if (Object.keys(buckets).length === 0) return null;
  return {
    v: 1,
    ts: safeNowMs(nowMs),
    source: 'claude',
    buckets,
  };
}

function formatClaudeStatusLine(record) {
  if (!record || typeof record !== 'object' || !record.buckets || typeof record.buckets !== 'object') {
    return '';
  }
  const parts = [];
  const defs = [
    ['claude-5h', '5h'],
    ['claude-7d', '7d'],
  ];
  const seen = new Set();
  for (const [key, label] of defs) {
    seen.add(key);
    if (!Object.prototype.hasOwnProperty.call(record.buckets, key)) continue;
    const b = record.buckets[key];
    if (b && isFiniteStrictNumber(b.usedPct)) {
      parts.push(label + ': ' + Math.round(clamp(b.usedPct, 0, 100)) + '%');
    }
  }
  const extraKeys = Object.keys(record.buckets).filter((k) => !seen.has(k)).sort();
  for (const key of extraKeys) {
    const b = record.buckets[key];
    if (!b || !isFiniteStrictNumber(b.usedPct)) continue;
    let label = '';
    if (key === 'claude-spend') {
      label = 'spend';
    } else if (key.startsWith('claude-7d-') && key.length > 'claude-7d-'.length) {
      label = '7d-' + key.slice('claude-7d-'.length);
    } else {
      continue;
    }
    parts.push(label + ': ' + Math.round(clamp(b.usedPct, 0, 100)) + '%');
  }
  return parts.join(' | ');
}

function checkWin32BodySegments(body) {
  if (typeof body !== 'string' || body.includes(':') || /["*?<>|]/.test(body)) return false;
  for (const seg of body.split(/[\\/]+/)) {
    if (!seg) continue;
    if (seg !== '.' && seg !== '..' && (seg.endsWith('.') || seg.endsWith(' '))) return false;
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

function hasNoReparseDirChain(dirPath, requireAllExist, fsImpl = fs, platform = process.platform) {
  if (!isSafeLocalPath(dirPath, platform)) return false;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pMod.resolve(dirPath);
  const parsed = pMod.parse(resolved);
  let cur = parsed.root;
  try {
    const rootStat = fsImpl.lstatSync(cur, { bigint: true });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  } catch {
    return false;
  }
  const rel = resolved.slice(parsed.root.length);
  for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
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
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

function realpathNative(p, fsImpl = fs) {
  if (fsImpl.realpathSync && typeof fsImpl.realpathSync.native === 'function') {
    return fsImpl.realpathSync.native(p);
  }
  return fsImpl.realpathSync(p);
}

function isRealPathInside(baseRealDir, targetRealPath, platform = process.platform) {
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const base = platform === 'win32' ? baseRealDir.toLowerCase() : baseRealDir;
  const target = platform === 'win32' ? targetRealPath.toLowerCase() : targetRealPath;
  const rel = pMod.relative(base, target);
  return Boolean(rel) && !rel.startsWith('..') && !pMod.isAbsolute(rel);
}

function isSingleLink(st) {
  if (!st || st.nlink === undefined || st.nlink === null) return true;
  return typeof st.nlink === 'bigint' ? st.nlink === 1n : Number(st.nlink) === 1;
}

function lstatSafe(fsImpl, target, opts) {
  try {
    return fsImpl.lstatSync(target, opts);
  } catch {
    return null;
  }
}

function statMatches(a, b) {
  if (!a || !b) return true;
  if (a.dev !== undefined && b.dev !== undefined && String(a.dev) !== String(b.dev)) return false;
  if (a.ino !== undefined && b.ino !== undefined) {
    const ai = BigInt(a.ino);
    const bi = BigInt(b.ino);
    if (ai > 0n && bi > 0n && ai !== bi) return false;
  }
  return true;
}

function normalizeSnapshotRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (record.v !== 1) return null;
  if (record.source !== 'antigravity' && record.source !== 'claude') return null;
  if (!isFiniteStrictNumber(record.ts) || record.ts < 0) return null;
  if (!record.buckets || typeof record.buckets !== 'object' || Array.isArray(record.buckets)) return null;

  const cleanBuckets = Object.create(null);
  const keys = Object.keys(record.buckets).sort();
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (!isValidBucketId(key)) return null;
    const b = record.buckets[key];
    if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
    if (!isFiniteStrictNumber(b.usedPct) || b.usedPct < 0 || b.usedPct > 100) return null;
    if (!isFiniteStrictNumber(b.remainingPct) || b.remainingPct < 0 || b.remainingPct > 100) return null;
    if (typeof b.disabled !== 'boolean') return null;
    let resetAt = null;
    if (b.resetAt !== null && b.resetAt !== undefined) {
      resetAt = sanitizeIsoTs(b.resetAt);
      if (resetAt === null) return null;
    }
    cleanBuckets[key] = {
      usedPct: round6(b.usedPct),
      remainingPct: round6(b.remainingPct),
      resetAt,
      disabled: b.disabled,
    };
  }
  return {
    v: 1,
    ts: Math.floor(record.ts),
    source: record.source,
    buckets: cleanBuckets,
  };
}

function bucketsCanonEqual(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (k !== kb[i]) return false;
    const ba = a[k];
    const bb = b[k];
    if (!ba || !bb) return false;
    if (ba.usedPct !== bb.usedPct) return false;
    if ((ba.resetAt || null) !== (bb.resetAt || null)) return false;
    if (Boolean(ba.disabled) !== Boolean(bb.disabled)) return false;
  }
  return true;
}

function findLastSourceRecordInTail(filePath, preLstat, source, fsImpl) {
  const size = Number(preLstat && preLstat.size);
  if (!Number.isFinite(size) || size <= 0) return null;
  const c = fsImpl.constants || fs.constants || {};
  const flags = typeof c.O_RDONLY === 'number' ? (c.O_RDONLY | (c.O_NOFOLLOW || 0)) : 'r';
  let fd = null;
  try {
    fd = fsImpl.openSync(filePath, flags);
    if (typeof fsImpl.fstatSync === 'function') {
      const fstat = fsImpl.fstatSync(fd, { bigint: true });
      if (!fstat || !fstat.isFile() || !isSingleLink(fstat) || !statMatches(preLstat, fstat)) {
        return null;
      }
    }
    const start = Math.max(0, size - DEDUPE_TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const n = fsImpl.readSync(fd, buf, 0, len, start);
    if (n <= 0) return null;
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/);
    const firstIdx = start > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= firstIdx; i--) {
      const s = lines[i].trim();
      if (!s) continue;
      let parsed;
      try {
        parsed = JSON.parse(s);
      } catch {
        continue;
      }
      const norm = normalizeSnapshotRecord(parsed);
      if (norm && norm.source === source) return norm;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return null;
}

function appendQuotaSnapshot(filePath, record, opts = {}) {
  try {
    const fsImpl = opts.fs || fs;
    const platform = opts.platform || process.platform;
    const pMod = platform === 'win32' ? path.win32 : path.posix;

    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { ok: false, written: false, reason: 'invalid_path' };
    }
    const trimmedPath = filePath.trim();
    if (!pMod.isAbsolute(trimmedPath) || !isSafeLocalPath(trimmedPath, platform)) {
      return { ok: false, written: false, reason: 'unsafe_path' };
    }

    const cleanRecord = normalizeSnapshotRecord(record);
    if (!cleanRecord) {
      return { ok: false, written: false, reason: 'invalid_record' };
    }

    const line = JSON.stringify(cleanRecord) + '\n';
    if (!isPureAsciiText(line)) {
      return { ok: false, written: false, reason: 'non_ascii' };
    }
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > MAX_LINE_BYTES) {
      return { ok: false, written: false, reason: 'line_too_large' };
    }

    const resolvedFile = pMod.resolve(trimmedPath);
    const dir = pMod.dirname(resolvedFile);
    if (!hasNoReparseDirChain(dir, true, fsImpl, platform)) {
      if (!hasNoReparseDirChain(dir, false, fsImpl, platform)) {
        return { ok: false, written: false, reason: 'reparse_ancestor' };
      }
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!hasNoReparseDirChain(dir, true, fsImpl, platform)) {
        return { ok: false, written: false, reason: 'reparse_dir' };
      }
    }
    const realDir = realpathNative(dir, fsImpl);
    if (!isSafeLocalPath(realDir, platform)) {
      return { ok: false, written: false, reason: 'unsafe_realdir' };
    }

    let preLstat = null;
    try {
      preLstat = fsImpl.lstatSync(resolvedFile, { bigint: true });
    } catch (e) {
      if (!e || e.code !== 'ENOENT') {
        return { ok: false, written: false, reason: 'lstat_failed' };
      }
    }
    if (preLstat) {
      if (preLstat.isSymbolicLink() || !preLstat.isFile()) {
        return { ok: false, written: false, reason: 'not_regular_file' };
      }
      if (!isSingleLink(preLstat)) {
        return { ok: false, written: false, reason: 'multi_link' };
      }
      if (Number(preLstat.size) + lineBytes > MAX_FILE_BYTES) {
        return { ok: false, written: false, reason: 'file_too_large' };
      }
    }

    const dedupeMs = (typeof opts.dedupeMs === 'number' && Number.isFinite(opts.dedupeMs) && opts.dedupeMs > 0)
      ? opts.dedupeMs
      : 0;
    if (dedupeMs > 0 && preLstat && Number(preLstat.size) > 0) {
      const prev = findLastSourceRecordInTail(resolvedFile, preLstat, cleanRecord.source, fsImpl);
      if (prev && bucketsCanonEqual(prev.buckets, cleanRecord.buckets)) {
        const dt = cleanRecord.ts - prev.ts;
        if (dt >= 0 && dt < dedupeMs) {
          return { ok: true, written: false, skipped: 'debounced' };
        }
      }
    }

    const c = fsImpl.constants || fs.constants || {};
    const flags = (typeof c.O_WRONLY === 'number' && typeof c.O_APPEND === 'number' && typeof c.O_CREAT === 'number')
      ? (c.O_WRONLY | c.O_APPEND | c.O_CREAT | (c.O_NOFOLLOW || 0))
      : 'a';
    const fd = fsImpl.openSync(resolvedFile, flags, 0o600);
    try {
      const fstat = fsImpl.fstatSync(fd, { bigint: true });
      if (!fstat || !fstat.isFile()) {
        return { ok: false, written: false, reason: 'not_regular_fd' };
      }
      if (!isSingleLink(fstat)) {
        return { ok: false, written: false, reason: 'multi_link_fd' };
      }
      if (Number(fstat.size) + lineBytes > MAX_FILE_BYTES) {
        return { ok: false, written: false, reason: 'file_too_large_fd' };
      }
      if (preLstat && !statMatches(preLstat, fstat)) {
        return { ok: false, written: false, reason: 'inode_mismatch' };
      }
      const linkLstat = lstatSafe(fsImpl, resolvedFile, { bigint: true });
      if (!linkLstat ||
        linkLstat.isSymbolicLink() ||
        !linkLstat.isFile() ||
        !isSingleLink(linkLstat) ||
        !statMatches(fstat, linkLstat)) {
        return { ok: false, written: false, reason: 'realpath_mismatch' };
      }
      const realFile = realpathNative(resolvedFile, fsImpl);
      const expectedRealFile = pMod.join(realDir, pMod.basename(resolvedFile));
      const sameRealFile = typeof realFile === 'string' && (
        platform === 'win32'
          ? realFile.toLowerCase() === expectedRealFile.toLowerCase()
          : realFile === expectedRealFile
      );
      if (!sameRealFile || !isRealPathInside(realDir, realFile, platform)) {
        return { ok: false, written: false, reason: 'realpath_mismatch' };
      }
      fsImpl.writeSync(fd, line);
      return { ok: true, written: true };
    } finally {
      try { fsImpl.closeSync(fd); } catch { /* ignore */ }
    }
  } catch {
    return { ok: false, written: false, reason: 'error' };
  }
}

function readStdinBounded(maxBytes = MAX_STDIN_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let overLimit = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve({
        ok: !overLimit,
        overLimit,
        text: overLimit ? '' : Buffer.concat(chunks).toString('utf8'),
      });
    };
    process.stdin.on('data', (chunk) => {
      if (overLimit || done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        overLimit = true;
        chunks.length = 0;
        finish();
        try { process.stdin.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(buf);
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', () => {
      overLimit = true;
      finish();
    });
  });
}

const STRICT_PCT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function parseStrictPct(raw, label) {
  let n = NaN;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s || !STRICT_PCT_RE.test(s)) {
      return { ok: false, error: 'Invalid percentage for ' + label + ': expected a finite number between 0 and 100.' };
    }
    n = Number(s);
  } else {
    return { ok: false, error: 'Invalid percentage for ' + label + ': expected a finite number between 0 and 100.' };
  }
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    return { ok: false, error: 'Out-of-range percentage for ' + label + ': must be between 0 and 100.' };
  }
  return { ok: true, value: n };
}

function buildManualClaudeRecord(opts, nowMs = Date.now()) {
  if (!opts || typeof opts !== 'object') {
    return { ok: false, error: 'Invalid manual Claude snapshot options.' };
  }
  if (Array.isArray(opts.unknownClaudeFlags) && opts.unknownClaudeFlags.length > 0) {
    return { ok: false, error: 'Unknown Claude flag(s): ' + opts.unknownClaudeFlags.join(', ') };
  }
  if (Array.isArray(opts.unknownFlags) && opts.unknownFlags.length > 0) {
    return { ok: false, error: 'Unknown flag(s): ' + opts.unknownFlags.join(', ') };
  }
  if (Array.isArray(opts.cliErrors) && opts.cliErrors.length > 0) {
    return { ok: false, error: opts.cliErrors.join(' ') };
  }

  let weeklyResetAt = null;
  if (opts.claudeResetAt !== undefined && opts.claudeResetAt !== null) {
    weeklyResetAt = sanitizeIsoTs(opts.claudeResetAt);
    if (weeklyResetAt === null) {
      return { ok: false, error: 'Invalid --claude-reset-at timestamp: expected ISO-8601 (e.g. 2026-12-26T22:00:00Z).' };
    }
  }
  let fiveHourResetAt = null;
  if (opts.claude5hResetAt !== undefined && opts.claude5hResetAt !== null) {
    fiveHourResetAt = sanitizeIsoTs(opts.claude5hResetAt);
    if (fiveHourResetAt === null) {
      return { ok: false, error: 'Invalid --claude-5h-reset-at timestamp: expected ISO-8601 (e.g. 2026-12-26T22:00:00Z).' };
    }
  }

  const buckets = Object.create(null);
  const putBucket = (bucketId, pctVal, resetAt) => {
    if (Object.prototype.hasOwnProperty.call(buckets, bucketId)) {
      return { ok: false, error: 'Duplicate or colliding Claude quota bucket: ' + bucketId };
    }
    const usedPct = round6(clamp(pctVal, 0, 100));
    const remainingPct = round6(clamp(100 - usedPct, 0, 100));
    buckets[bucketId] = {
      usedPct,
      remainingPct,
      resetAt,
      disabled: false,
    };
    return { ok: true };
  };

  if (opts.claude7d !== undefined) {
    const p = parseStrictPct(opts.claude7d, '--claude-7d');
    if (!p.ok) return p;
    const put = putBucket('claude-7d', p.value, weeklyResetAt);
    if (!put.ok) return put;
  }
  if (opts.claude7dFable !== undefined) {
    const p = parseStrictPct(opts.claude7dFable, '--claude-7d-fable');
    if (!p.ok) return p;
    const put = putBucket('claude-7d-fable', p.value, weeklyResetAt);
    if (!put.ok) return put;
  }
  if (opts.claude5h !== undefined) {
    const p = parseStrictPct(opts.claude5h, '--claude-5h');
    if (!p.ok) return p;
    const put = putBucket('claude-5h', p.value, fiveHourResetAt);
    if (!put.ok) return put;
  }

  const extraBuckets = Array.isArray(opts.claudeBuckets) ? opts.claudeBuckets : [];
  for (const entry of extraBuckets) {
    if (typeof entry !== 'string') {
      return { ok: false, error: 'Invalid --claude-bucket entry: expected <name>=<pct>.' };
    }
    const eq = entry.indexOf('=');
    if (eq < 0) {
      return { ok: false, error: 'Invalid --claude-bucket entry: expected <name>=<pct>.' };
    }
    const rawName = entry.slice(0, eq).trim().toLowerCase();
    const rawPct = entry.slice(eq + 1);
    if (!rawName || rawName === 'claude-' || BANNED_BUCKET_IDS.has(rawName)) {
      return { ok: false, error: 'Invalid --claude-bucket name.' };
    }
    const bucketId = rawName.startsWith('claude-') ? rawName : 'claude-7d-' + rawName;
    if (!isValidBucketId(bucketId)) {
      return { ok: false, error: 'Invalid --claude-bucket id: ' + bucketId };
    }
    if (bucketId.startsWith('claude-7d-') && !isValidClaudeFamily(bucketId.slice('claude-7d-'.length))) {
      return { ok: false, error: 'Invalid --claude-bucket family: ' + bucketId };
    }
    const p = parseStrictPct(rawPct, '--claude-bucket ' + rawName);
    if (!p.ok) return p;
    const isWeekly = bucketId === 'claude-7d' || bucketId.startsWith('claude-7d-');
    const resetAt = isWeekly ? weeklyResetAt : (bucketId === 'claude-5h' ? fiveHourResetAt : null);
    const put = putBucket(bucketId, p.value, resetAt);
    if (!put.ok) return put;
  }

  if (Object.keys(buckets).length === 0) {
    return { ok: false, error: 'At least one Claude quota percentage is required (e.g. --claude-7d 62).' };
  }
  return {
    ok: true,
    record: {
      v: 1,
      ts: safeNowMs(nowMs),
      source: 'claude',
      buckets,
    },
  };
}

function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let mode = '';
  const modesSeen = new Set();
  let telemetryDir = '';
  let snapshotsPath = '';
  let agyBin = '';
  let claude7d = undefined;
  let claude7dFable = undefined;
  let claude5h = undefined;
  const claudeBuckets = [];
  let claudeResetAt = undefined;
  let claude5hResetAt = undefined;
  const unknownClaudeFlags = [];
  const unknownFlags = [];
  const cliErrors = [];
  const seenScalarFlags = new Set();
  let hasClaudeOpt = false;

  const takeValue = (idx, inlineVal, flag) => {
    if (inlineVal !== null) return { val: inlineVal, nextIdx: idx, missing: false };
    if (idx + 1 < args.length && !String(args[idx + 1]).startsWith('--')) {
      return { val: args[idx + 1], nextIdx: idx + 1, missing: false };
    }
    cliErrors.push('Missing value for flag ' + flag + '.');
    return { val: '', nextIdx: idx, missing: true };
  };

  const markScalar = (flag) => {
    if (seenScalarFlags.has(flag)) {
      cliErrors.push('Duplicate flag: ' + flag + '.');
      return false;
    }
    seenScalarFlags.add(flag);
    return true;
  };

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === '--antigravity') { modesSeen.add('antigravity'); if (!mode) mode = 'antigravity'; continue; }
    if (raw === '--stdin-json') { modesSeen.add('stdin-json'); if (!mode) mode = 'stdin-json'; continue; }
    if (raw === '--claude-statusline') { modesSeen.add('claude-statusline'); if (!mode) mode = 'claude-statusline'; continue; }
    if (raw === '--claude') { modesSeen.add('claude'); if (!mode) mode = 'claude'; continue; }
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineVal = eq >= 0 ? raw.slice(eq + 1) : null;
    if (flag === '--telemetry-dir') {
      const r = takeValue(i, inlineVal, flag);
      if (!r.missing) telemetryDir = r.val;
      i = r.nextIdx;
    } else if (flag === '--snapshots-path') {
      const r = takeValue(i, inlineVal, flag);
      if (!r.missing) snapshotsPath = r.val;
      i = r.nextIdx;
    } else if (flag === '--agy-bin') {
      const r = takeValue(i, inlineVal, flag);
      if (!r.missing) agyBin = r.val;
      i = r.nextIdx;
    } else if (flag === '--claude-7d') {
      const r = takeValue(i, inlineVal, flag);
      hasClaudeOpt = true;
      if (markScalar(flag) && !r.missing) claude7d = r.val;
      i = r.nextIdx;
    } else if (flag === '--claude-7d-fable') {
      const r = takeValue(i, inlineVal, flag);
      hasClaudeOpt = true;
      if (markScalar(flag) && !r.missing) claude7dFable = r.val;
      i = r.nextIdx;
    } else if (flag === '--claude-5h') {
      const r = takeValue(i, inlineVal, flag);
      hasClaudeOpt = true;
      if (markScalar(flag) && !r.missing) claude5h = r.val;
      i = r.nextIdx;
    } else if (flag === '--claude-bucket') {
      const r = takeValue(i, inlineVal, flag);
      hasClaudeOpt = true;
      if (!r.missing) claudeBuckets.push(r.val);
      i = r.nextIdx;
    } else if (flag === '--claude-reset-at') {
      const r = takeValue(i, inlineVal, flag);
      hasClaudeOpt = true;
      if (markScalar(flag) && !r.missing) claudeResetAt = r.val;
      i = r.nextIdx;
    } else if (flag === '--claude-5h-reset-at') {
      const r = takeValue(i, inlineVal, flag);
      hasClaudeOpt = true;
      if (markScalar(flag) && !r.missing) claude5hResetAt = r.val;
      i = r.nextIdx;
    } else if (flag.startsWith('--claude-')) {
      unknownClaudeFlags.push(flag);
    } else if (flag.startsWith('--')) {
      unknownFlags.push(flag);
    }
  }
  if (modesSeen.size > 1) {
    cliErrors.push('Conflicting mode flags: ' + [...modesSeen].map((m) => '--' + m).join(', ') + '.');
  }
  if (modesSeen.size >= 1 && !modesSeen.has('claude') && hasClaudeOpt) {
    cliErrors.push('Claude quota flags cannot be combined with --' + [...modesSeen][0] + '.');
  }
  if (!mode) mode = hasClaudeOpt ? 'claude' : 'antigravity';
  return {
    mode,
    telemetryDir,
    snapshotsPath,
    agyBin,
    claude7d,
    claude7dFable,
    claude5h,
    claudeBuckets,
    claudeResetAt,
    claude5hResetAt,
    unknownClaudeFlags,
    unknownFlags,
    cliErrors,
  };
}

function formatRecordSummary(record) {
  const parts = [];
  for (const [k, b] of Object.entries(record.buckets)) {
    parts.push(k + '=' + (b.disabled ? 'disabled' : b.usedPct.toFixed(1) + '%used'));
  }
  return '[OK] ' + record.source + ' quota snapshot: ' + parts.join(', ');
}

function resolveAgyCommand(explicitBin) {
  if (explicitBin) return explicitBin;
  return 'agy';
}

function invokeAgyUsage(explicitBin) {
  const cmd = resolveAgyCommand(explicitBin);
  const opts = { shell: false, encoding: 'utf8', timeout: 15000, maxBuffer: MAX_STDIN_BYTES };
  let res = spawnSync(cmd, ['usage', '--json'], opts);
  if (res.error && res.error.code === 'ENOENT' && !explicitBin && process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const fallback = path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    res = spawnSync(fallback, ['usage', '--json'], opts);
  }
  return res;
}

async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.mode !== 'claude-statusline') {
    if (opts.unknownClaudeFlags && opts.unknownClaudeFlags.length > 0) {
      process.stderr.write('[ERR] Unknown Claude flag(s): ' + opts.unknownClaudeFlags.join(', ') + '\n');
      return 1;
    }
    if (opts.unknownFlags && opts.unknownFlags.length > 0) {
      process.stderr.write('[ERR] Unknown flag(s): ' + opts.unknownFlags.join(', ') + '\n');
      return 1;
    }
    if (opts.cliErrors && opts.cliErrors.length > 0) {
      process.stderr.write('[ERR] ' + opts.cliErrors.join(' ') + '\n');
      return 1;
    }
  }
  const snapshotsPath = resolveQuotaSnapshotsPath({
    telemetryDir: opts.telemetryDir,
    snapshotsPath: opts.snapshotsPath,
  });

  if (opts.mode === 'claude') {
    const res = buildManualClaudeRecord(opts);
    if (!res.ok) {
      process.stderr.write('[ERR] ' + res.error + '\n');
      return 1;
    }
    const writeRes = appendQuotaSnapshot(snapshotsPath, res.record);
    if (!writeRes.ok) {
      process.stderr.write('[ERR] failed to append quota snapshot: ' + (writeRes.reason || 'unknown') + '\n');
      return 1;
    }
    process.stdout.write(formatRecordSummary(res.record) + '\n');
    return 0;
  }

  if (opts.mode === 'claude-statusline') {
    const stdinRes = await readStdinBounded(MAX_STDIN_BYTES);
    const record = stdinRes.ok ? parseClaudeStatusLineJson(stdinRes.text) : null;
    if (record) {
      appendQuotaSnapshot(snapshotsPath, record, { dedupeMs: CLAUDE_DEBOUNCE_MS });
      const text = formatClaudeStatusLine(record);
      if (text) process.stdout.write(text + '\n');
    }
    return 0;
  }

  if (opts.mode === 'stdin-json') {
    const stdinRes = await readStdinBounded(MAX_STDIN_BYTES);
    if (!stdinRes.ok) {
      process.stderr.write('[ERR] stdin exceeded byte cap or failed to read.\n');
      return 1;
    }
    const record = parseAgyUsageJson(stdinRes.text) || parseClaudeStatusLineJson(stdinRes.text);
    if (!record) {
      process.stderr.write('[ERR] invalid quota JSON on stdin.\n');
      return 1;
    }
    const writeRes = appendQuotaSnapshot(snapshotsPath, record);
    if (!writeRes.ok) {
      process.stderr.write('[ERR] failed to append quota snapshot: ' + (writeRes.reason || 'unknown') + '\n');
      return 1;
    }
    process.stdout.write(formatRecordSummary(record) + '\n');
    return 0;
  }

  const agyRes = invokeAgyUsage(opts.agyBin);
  if (agyRes.error || agyRes.status !== 0) {
    process.stderr.write('[ERR] agy usage --json failed.\n');
    return 1;
  }
  const record = parseAgyUsageJson(agyRes.stdout);
  if (!record) {
    process.stderr.write('[ERR] failed to parse agy usage --json output.\n');
    return 1;
  }
  const writeRes = appendQuotaSnapshot(snapshotsPath, record);
  if (!writeRes.ok) {
    process.stderr.write('[ERR] failed to append quota snapshot: ' + (writeRes.reason || 'unknown') + '\n');
    return 1;
  }
  process.stdout.write(formatRecordSummary(record) + '\n');
  return 0;
}

if (require.main === module) {
  runCli().then((code) => {
    process.exitCode = code;
  }, () => {
    process.exitCode = 1;
  });
}

module.exports = {
  QUOTA_SNAPSHOTS_FILE,
  MAX_LINE_BYTES,
  MAX_FILE_BYTES,
  MAX_STDIN_BYTES,
  CLAUDE_DEBOUNCE_MS,
  parseAgyUsageJson,
  parseClaudeStatusLineJson,
  formatClaudeStatusLine,
  buildManualClaudeRecord,
  parseCliArgs,
  appendQuotaSnapshot,
  resolveQuotaSnapshotsPath,
};
