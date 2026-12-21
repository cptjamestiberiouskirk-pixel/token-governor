'use strict';
// Token Governor dashboard: lock-free incremental streaming indexer.
// - Never attaches fs.watch to brain/ roots (Windows ReadDirectoryChangesW
//   locks); only the telemetry directory is watched (50 ms debounce).
// - Active transcripts are lstat-polled every 1,500 ms; brain roots are
//   shallow-swept every 15,000 ms to discover/evict conversations.
// - Symlinks are rejected at every hop; reads are 64 KB chunked with an
//   8 MB per-line carry cap; the cursor advances only through the last LF.

const crypto = require('crypto');
const nodeFs = require('fs');
const os = require('os');
const path = require('path');
const engine = require('./savings-engine');

let tg = null;
try {
  tg = require('../plugins/token-governor/scripts/token-governor.js');
} catch { tg = null; }

const CHUNK_BYTES = 64 * 1024;
const MAX_CARRY_BYTES = 8 * 1024 * 1024;
const POLL_MS = 1500;
const SWEEP_MS = 15000;
const DEBOUNCE_MS = 50;
const ACTIVE_WINDOW_MS = 2 * 60 * 60 * 1000;
const BACKFILL_YIELD_EVERY = 25;
const INITIAL_BACKFILL_BYTES = 64 * 1024 * 1024;
const BG_BATCH_BYTES = 8 * 1024 * 1024;
const BG_BATCH_FILES = 10;
const BG_YIELD_MS = 15;
const BG_NOTIFY_MS = 1500;
const BG_NOTIFY_FILES = 40;
const MAX_PENDING_CLAUDE_CALLS = 1024;
const MAX_TELEMETRY_PER_CONV = 5000;
const MAX_DIR_CACHE = 4096;
const MAX_PATH_CHARS = 4096;
const CONV_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const TELEMETRY_FILE_RE = /^events-\d{4}-\d{2}\.jsonl$/;
const TRANSCRIPT_REL = ['.system_generated', 'logs', 'transcript_full.jsonl'];
const WIN_DOS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])$/i;
const CLAUDE_WORKTREE_RE = /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+(?:[\\/].*)?$/i;
const MAX_DENIAL_TEXT_CHARS = 2048;

const BUF_TYPE_ASSISTANT_1 = Buffer.from('"type":"assistant"');
const BUF_TYPE_ASSISTANT_2 = Buffer.from('"type": "assistant"');
const BUF_TYPE_USER_1 = Buffer.from('"type":"user"');
const BUF_TYPE_USER_2 = Buffer.from('"type": "user"');
const BUF_COMPACT_BOUNDARY = Buffer.from('"compact_boundary"');
const BUF_TG_NOTICE = Buffer.from('[token-governor]');
const BUF_SKIP_API_BLOB = Buffer.from('"type":"api-request');
const BUF_SKIP_DATA_FLOW = Buffer.from('"type":"data-flow');
const BUF_SKIP_FILE_HIST = Buffer.from('"type":"file-history');
const BUF_SKIP_PROGRESS = Buffer.from('"type":"progress"');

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

function localIsSafeLocalPath(raw, platform = process.platform) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length >= MAX_PATH_CHARS) return false;
  if (/[\x00-\x1f]/.test(raw)) return false;
  if (/^[\\/]{2}/.test(raw) || /^[\\/]\?\?[\\/]/.test(raw)) return false;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(raw)) return false;
    return checkWin32BodySegments(raw.slice(3));
  }
  return raw.startsWith('/');
}

function isSafeLocalPath(raw, platform = process.platform) {
  if (tg && typeof tg.isSafeLocalPath === 'function') {
    return tg.isSafeLocalPath(raw, platform);
  }
  return localIsSafeLocalPath(raw, platform);
}

function defaultBrainRoots() {
  const home = os.homedir();
  return [
    { path: path.join(home, '.gemini', 'antigravity', 'brain'), env: 'ide' },
    { path: path.join(home, '.gemini', 'antigravity-cli', 'brain'), env: 'cli' },
  ];
}

function defaultClaudeProjectsRoots() {
  return [path.join(os.homedir(), '.claude', 'projects')];
}

function normClaudeRoots(roots) {
  if (!Array.isArray(roots)) return [];
  const out = [];
  for (const r of roots) {
    if (typeof r === 'string' && r.trim()) {
      out.push({ path: r, env: 'claude' });
    } else if (r && typeof r === 'object' && typeof r.path === 'string' && r.path.trim()) {
      out.push({ path: String(r.path), env: 'claude' });
    }
  }
  return out;
}

function findGitRootForDirStandalone(startDir, fsImpl = nodeFs, platform = process.platform) {
  if (!isSafeLocalPath(startDir, platform)) return '';
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  let dir = startDir;
  for (let i = 0; i < 12; i++) {
    if (!isSafeLocalPath(dir, platform)) return '';
    // Stop the walk at any existing hop that is a symlink/junction or not a
    // directory. A missing hop (ENOENT) cannot hold a real .git either, but the
    // walk continues upward so synthetic/mock trees keep resolving.
    let ds = null;
    try { ds = fsImpl.lstatSync(dir); } catch { ds = null; }
    if (ds && (ds.isSymbolicLink() || !ds.isDirectory())) return '';
    const gitPath = pMod.join(dir, '.git');
    if (isSafeLocalPath(gitPath, platform)) {
      let g = null;
      try { g = fsImpl.lstatSync(gitPath); } catch { g = null; }
      if (isGitMarkerStat(g)) return dir;
    }
    const up = pMod.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return '';
}

function isGitMarkerStat(g) {
  if (!g || typeof g.isSymbolicLink !== 'function' || g.isSymbolicLink()) return false;
  const isDir = typeof g.isDirectory === 'function' && g.isDirectory();
  const isFile = typeof g.isFile === 'function' && g.isFile();
  return Boolean(isDir || isFile);
}

function isRootLike(p, pMod) {
  if (!p) return true;
  if (pMod.dirname(p) === p) return true;
  const root = pMod.parse(p).root;
  return p.replace(/[\\/]+$/, '').toLowerCase() === root.replace(/[\\/]+$/, '').toLowerCase();
}

function normalizeClaudeWorkspace(rawPath, opts = {}) {
  const platform = opts.platform || process.platform;
  const fsImpl = opts.fs || nodeFs;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, '');
  if (!trimmed || !isSafeLocalPath(trimmed, platform)) return '';
  // Resolve '..' / '.' segments BEFORE stripping the worktree suffix so a
  // traversal such as <repo>/.claude/worktrees/x/../../.. cannot be mis-stripped
  // (parity with the Claude hook script).
  let resolved = pMod.resolve(trimmed);
  if (!isSafeLocalPath(resolved, platform)) return '';
  const stripped = resolved.replace(CLAUDE_WORKTREE_RE, '');
  if (stripped && stripped !== resolved && isSafeLocalPath(stripped, platform)) {
    const resolvedStripped = pMod.resolve(stripped);
    if (isSafeLocalPath(resolvedStripped, platform) && !isRootLike(resolvedStripped, pMod)) {
      resolved = resolvedStripped;
    }
  }
  const gitRoot = typeof opts.findGitRoot === 'function'
    ? opts.findGitRoot(resolved)
    : findGitRootForDirStandalone(resolved, fsImpl, platform);
  if (gitRoot && isSafeLocalPath(gitRoot, platform)) return gitRoot;
  return resolved;
}

function claudeLineMightBeRelevant(buf) {
  if (!buf || buf.length < 10) return false;
  const head = buf.length > 512 ? buf.subarray(0, 512) : buf;
  if (
    head.includes(BUF_SKIP_API_BLOB) ||
    head.includes(BUF_SKIP_DATA_FLOW) ||
    head.includes(BUF_SKIP_FILE_HIST) ||
    head.includes(BUF_SKIP_PROGRESS)
  ) {
    return false;
  }
  return (
    buf.includes(BUF_TYPE_ASSISTANT_1) ||
    buf.includes(BUF_TYPE_USER_1) ||
    buf.includes(BUF_COMPACT_BOUNDARY) ||
    buf.includes(BUF_TG_NOTICE) ||
    buf.includes(BUF_TYPE_ASSISTANT_2) ||
    buf.includes(BUF_TYPE_USER_2)
  );
}

// Dashboard is read-only: honor TOKEN_GOVERNOR_TELEMETRY_DIR directly if
// non-empty, regardless of TOKEN_GOVERNOR_TELEMETRY=0.
function defaultTelemetryDir(env = process.env) {
  const envDir = env && typeof env.TOKEN_GOVERNOR_TELEMETRY_DIR === 'string'
    ? env.TOKEN_GOVERNOR_TELEMETRY_DIR.trim()
    : '';
  if (envDir) return envDir;
  return path.join(os.homedir(), '.gemini', 'token-governor-telemetry');
}

function normRoots(roots) {
  const list = Array.isArray(roots) ? roots : defaultBrainRoots();
  return list.map((r) => (typeof r === 'string'
    ? { path: r, env: /antigravity-cli/i.test(r) ? 'cli' : 'ide' }
    : { path: String(r.path), env: r.env === 'cli' ? 'cli' : 'ide' }));
}

const GENERIC_PARENT_HINTS = new Set([
  'users', 'home', 'tmp', 'temp', 'appdata', 'local', 'roaming',
  'windows', 'program files', 'program files (x86)',
  'var', 'opt', 'etc', 'usr', 'private', 'volumes', 'mnt', 'media',
]);

function safeParentHintForWorkspace(wsPath) {
  if (typeof wsPath !== 'string' || !wsPath) return null;
  const parent = path.basename(path.dirname(wsPath)).trim();
  if (!parent || parent.startsWith('.') || /^[A-Za-z]:/.test(parent)) return null;
  if (!/^[A-Za-z0-9._ -]{1,24}$/.test(parent)) return null;
  const lower = parent.toLowerCase();
  if (GENERIC_PARENT_HINTS.has(lower)) return null;
  try {
    const uname = os.userInfo().username;
    if (typeof uname === 'string' && uname && lower === uname.toLowerCase()) return null;
  } catch { /* ignore */ }
  return parent;
}

function isValidConvId(id) {
  return typeof id === 'string' && CONV_ID_RE.test(id) && id !== '.' && id !== '..';
}

function medianTokens(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

const DEFAULT_PRICING_PATH = path.join(__dirname, 'pricing.local.json');
const MAX_PRICING_BYTES = 1024 * 1024;
const DEFAULT_QUOTA_SNAPSHOTS_FILE = 'quota-snapshots.jsonl';
const MAX_QUOTA_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const MAX_QUOTA_SNAPSHOTS = 10000;
const QUOTA_BUCKET_ID_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const BANNED_QUOTA_BUCKET_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function isFiniteNonNeg(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function pricingConfigKey(cfg) {
  const safe = cfg && typeof cfg === 'object' ? cfg : {};
  const rawModels = safe.models && typeof safe.models === 'object' ? safe.models : {};
  const sortedModels = {};
  for (const k of Object.keys(rawModels).sort()) {
    sortedModels[k] = rawModels[k];
  }
  return JSON.stringify({ loaded: Boolean(safe.loaded), models: sortedModels });
}

function loadPricingConfig(pricingPath = DEFAULT_PRICING_PATH, fsImpl = nodeFs) {
  const empty = () => ({ loaded: false, models: {} });
  if (typeof pricingPath !== 'string' || !pricingPath.trim()) return empty();
  const targetPath = pricingPath.trim();
  try {
    if (typeof fsImpl.lstatSync === 'function') {
      const st = fsImpl.lstatSync(targetPath);
      if (!st ||
        (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) ||
        (typeof st.isFile === 'function' && !st.isFile()) ||
        !(Number(st.size) > 0 && Number(st.size) <= MAX_PRICING_BYTES)) {
        return empty();
      }
    }
    const raw = fsImpl.readFileSync(targetPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty();
    if (!parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) return empty();
    const models = {};
    for (const [rawKey, entry] of Object.entries(parsed.models)) {
      if (typeof rawKey !== 'string') continue;
      const key = rawKey.trim().slice(0, 120);
      if (!key || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (!isFiniteNonNeg(entry.inputPer1M) || !isFiniteNonNeg(entry.outputPer1M)) continue;
      if (entry.cacheWritePer1M !== undefined && entry.cacheWritePer1M !== null && !isFiniteNonNeg(entry.cacheWritePer1M)) continue;
      if (entry.cacheReadPer1M !== undefined && entry.cacheReadPer1M !== null && !isFiniteNonNeg(entry.cacheReadPer1M)) continue;
      const longCtxThreshold = (typeof entry.longCtxThreshold === 'number' && Number.isFinite(entry.longCtxThreshold) && entry.longCtxThreshold > 0)
        ? entry.longCtxThreshold
        : null;
      const longCtxMultiplier = (typeof entry.longCtxMultiplier === 'number' && Number.isFinite(entry.longCtxMultiplier) && entry.longCtxMultiplier >= 1)
        ? entry.longCtxMultiplier
        : 1;
      models[key] = {
        inputPer1M: entry.inputPer1M,
        cacheWritePer1M: isFiniteNonNeg(entry.cacheWritePer1M) ? entry.cacheWritePer1M : 0,
        cacheReadPer1M: isFiniteNonNeg(entry.cacheReadPer1M) ? entry.cacheReadPer1M : 0,
        outputPer1M: entry.outputPer1M,
        longCtxThreshold,
        longCtxMultiplier,
      };
    }
    return { loaded: Object.keys(models).length > 0, models };
  } catch {
    return empty();
  }
}

function quotaSnapshotsKey(list) {
  if (!Array.isArray(list) || list.length === 0) return '';
  return crypto.createHash('sha256').update(JSON.stringify(list), 'utf8').digest('hex');
}

function loadQuotaSnapshots(snapshotsPath, fsImpl = nodeFs) {
  if (typeof snapshotsPath !== 'string' || !snapshotsPath.trim()) return [];
  const targetPath = snapshotsPath.trim();
  try {
    if (typeof fsImpl.lstatSync === 'function') {
      const st = fsImpl.lstatSync(targetPath);
      if (!st ||
        (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) ||
        (typeof st.isFile === 'function' && !st.isFile()) ||
        !(Number(st.size) > 0 && Number(st.size) <= MAX_QUOTA_SNAPSHOT_BYTES)) {
        return [];
      }
    }
    let raw = '';
    if (typeof fsImpl.openSync === 'function' &&
      typeof fsImpl.readSync === 'function' &&
      typeof fsImpl.fstatSync === 'function') {
      const c = fsImpl.constants || nodeFs.constants || {};
      const flags = typeof c.O_RDONLY === 'number'
        ? (c.O_RDONLY | (c.O_NOFOLLOW || 0))
        : (nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW || 0));
      let fd = null;
      try {
        fd = fsImpl.openSync(targetPath, flags);
        const fst = fsImpl.fstatSync(fd);
        if (!fst ||
          (typeof fst.isFile === 'function' && !fst.isFile()) ||
          !(Number(fst.size) > 0 && Number(fst.size) <= MAX_QUOTA_SNAPSHOT_BYTES)) {
          return [];
        }
        const chunkSize = 64 * 1024;
        const buf = Buffer.allocUnsafe(chunkSize);
        const chunks = [];
        let total = 0;
        while (true) {
          const toRead = Math.min(chunkSize, MAX_QUOTA_SNAPSHOT_BYTES - total + 1);
          const n = fsImpl.readSync(fd, buf, 0, toRead, null);
          if (!(n > 0)) break;
          total += n;
          if (total > MAX_QUOTA_SNAPSHOT_BYTES) return [];
          chunks.push(Buffer.from(buf.subarray(0, n)));
        }
        raw = Buffer.concat(chunks, total).toString('utf8');
      } finally {
        if (fd !== null && typeof fsImpl.closeSync === 'function') {
          try { fsImpl.closeSync(fd); } catch { /* ignore */ }
        }
      }
    } else {
      raw = fsImpl.readFileSync(targetPath, 'utf8');
    }
    if (typeof raw !== 'string' || !raw) return [];
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      let obj;
      try {
        obj = JSON.parse(s);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      if (obj.v !== 1) continue;
      if (typeof obj.ts !== 'number' || !Number.isFinite(obj.ts)) continue;
      if (obj.source !== 'antigravity' && obj.source !== 'claude') continue;
      if (!obj.buckets || typeof obj.buckets !== 'object' || Array.isArray(obj.buckets)) continue;
      const buckets = Object.create(null);
      let validCount = 0;
      for (const [rawId, b] of Object.entries(obj.buckets)) {
        if (typeof rawId !== 'string' || !QUOTA_BUCKET_ID_RE.test(rawId) || BANNED_QUOTA_BUCKET_IDS.has(rawId)) continue;
        if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
        if (typeof b.usedPct !== 'number' || !Number.isFinite(b.usedPct) || b.usedPct < 0 || b.usedPct > 100) continue;
        if (typeof b.remainingPct !== 'number' || !Number.isFinite(b.remainingPct) || b.remainingPct < 0 || b.remainingPct > 100) continue;
        if (typeof b.disabled !== 'boolean') continue;
        let resetAt = null;
        if (b.resetAt !== null && b.resetAt !== undefined) {
          if (typeof b.resetAt !== 'string' || !Number.isFinite(Date.parse(b.resetAt))) continue;
          resetAt = b.resetAt;
        }
        buckets[rawId] = {
          usedPct: b.usedPct,
          remainingPct: b.remainingPct,
          resetAt,
          disabled: b.disabled,
        };
        validCount += 1;
      }
      if (validCount === 0) continue;
      out.push({ v: 1, ts: obj.ts, source: obj.source, buckets });
    }
    out.sort((a, b) => a.ts - b.ts);
    if (out.length > MAX_QUOTA_SNAPSHOTS) {
      return out.slice(out.length - MAX_QUOTA_SNAPSHOTS);
    }
    return out;
  } catch {
    return [];
  }
}

function createIndexer(options = {}) {
  const fs = options.fs || nodeFs;
  const pricingPath = options.pricingPath === undefined ? DEFAULT_PRICING_PATH : options.pricingPath;
  let pricingConfig = loadPricingConfig(pricingPath, fs);
  let pricingKey = pricingConfigKey(pricingConfig);
  function reloadPricingConfig() {
    const nextCfg = loadPricingConfig(pricingPath, fs);
    const nextKey = pricingConfigKey(nextCfg);
    if (nextKey === pricingKey) return false;
    pricingConfig = nextCfg;
    pricingKey = nextKey;
    return true;
  }
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const roots = normRoots(options.brainRoots);
  const claudeRoots = options.claudeProjectsRoots !== undefined
    ? normClaudeRoots(options.claudeProjectsRoots)
    : (options.brainRoots !== undefined ? [] : normClaudeRoots(defaultClaudeProjectsRoots()));
  const telemetryDir = options.telemetryDir === undefined ? defaultTelemetryDir() : options.telemetryDir;
  const quotaSnapshotsPath = options.quotaSnapshotsPath !== undefined
    ? options.quotaSnapshotsPath
    : (telemetryDir ? path.join(telemetryDir, DEFAULT_QUOTA_SNAPSHOTS_FILE) : '');
  let quotaSnapshots = loadQuotaSnapshots(quotaSnapshotsPath, fs);
  let quotaKey = quotaSnapshotsKey(quotaSnapshots);
  function reloadQuotaSnapshots() {
    const next = loadQuotaSnapshots(quotaSnapshotsPath, fs);
    const nextKey = quotaSnapshotsKey(next);
    if (nextKey === quotaKey) return false;
    quotaSnapshots = next;
    quotaKey = nextKey;
    return true;
  }
  const pollMs = options.pollMs || POLL_MS;
  const sweepMs = options.sweepMs || SWEEP_MS;
  const debounceMs = options.debounceMs || DEBOUNCE_MS;
  const activeWindowMs = options.activeWindowMs || ACTIVE_WINDOW_MS;
  const watchTelemetry = options.watchTelemetry !== false;
  const backgroundBackfill = options.backgroundBackfill === true;
  const initialBackfillBytes = (typeof options.initialBackfillBytes === 'number' && Number.isFinite(options.initialBackfillBytes) && options.initialBackfillBytes > 0)
    ? options.initialBackfillBytes
    : INITIAL_BACKFILL_BYTES;
  const bgYieldMs = (typeof options.bgYieldMs === 'number' && Number.isFinite(options.bgYieldMs) && options.bgYieldMs >= 0)
    ? Math.floor(options.bgYieldMs)
    : BG_YIELD_MS;
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const customResolveIdentity = typeof options.resolveIdentity === 'function' ? options.resolveIdentity : null;
  const resolveIdentity = (ws) => {
    if (customResolveIdentity) return customResolveIdentity(ws);
    if (typeof ws === 'string') {
      const slashed = (ws.replace(/\\/g, '/') + '/').toLowerCase();
      if (slashed.includes('/.claude/')) return { ...engine.UNASSIGNED };
      // Also check the real (symlink/junction-resolved) path; tolerate mock fs
      // objects without realpathSync.native.
      try {
        const rp = fs.realpathSync && typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(ws)
          : '';
        if (typeof rp === 'string' && rp) {
          const realSlashed = (rp.replace(/\\/g, '/') + '/').toLowerCase();
          if (realSlashed.includes('/.claude/')) return { ...engine.UNASSIGNED };
        }
      } catch { /* missing path or mock fs: keep lexical check only */ }
    }
    return tg ? tg.resolveSafeProjectIdentity(ws, { fs }) : { ...engine.UNASSIGNED };
  };
  const inferWorkspace = typeof options.inferWorkspace === 'function' ? options.inferWorkspace : defaultInferWorkspace;
  const analyzeConv = typeof options.analyzeConversation === 'function'
    ? options.analyzeConversation
    : (records, opts) => engine.analyzeConversation(records, opts);
  const optBytesPerToken = (typeof options.bytesPerToken === 'number' && Number.isFinite(options.bytesPerToken) && options.bytesPerToken > 0)
    ? options.bytesPerToken
    : null;

  const convs = new Map(); // convId -> entry
  const activeConvSet = new Set();
  const fsChildrenByParent = new Map(); // parentConvId -> Set<childConvId>
  const telemetry = new Map(); // convId -> events[]
  const telemetryCursors = new Map(); // file -> { cursor, skipping }
  const telemetryLatestTs = new Map(); // convId -> max finite telemetry tsMs
  const telemetryVersions = new Map(); // convId -> integer version
  const analyzedCache = new Map(); // convId -> { key, value }
  const dirWorkspaceCache = new Map(); // normalized dir -> git root or ''
  let bgQueue = [];
  const bgQueuedIds = new Set();
  const virtualChanged = new Set(); // virtual shared-agent convIds changed since last notify
  let bgTimer = null;
  let version = 0;
  let cache = { version: -1, trees: null, analyzed: null };
  let pollTimer = null;
  let sweepTimer = null;
  let debounceTimer = null;
  let watcher = null;
  let stopped = true;

  function lstatSafe(p) {
    try { return fs.lstatSync(p); } catch { return null; }
  }

  // Open read-only without following a final symlink where supported, and skip
  // anything that is not a regular file. Stays compatible with mock fs objects
  // that lack fs.constants or fstatSync.
  function openReadNoFollow(file) {
    const c = fs.constants;
    const flags = (c && typeof c.O_RDONLY === 'number')
      ? (c.O_RDONLY | (c.O_NOFOLLOW || 0))
      : 'r';
    const fd = fs.openSync(file, flags);
    if (typeof fs.fstatSync === 'function') {
      let st = null;
      try { st = fs.fstatSync(fd); } catch { st = null; }
      if (!st || typeof st.isFile !== 'function' || !st.isFile()) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        return null;
      }
    }
    return fd;
  }

  function loadDefaultTier2Calibration() {
    const abDir = options.abResultsDir !== undefined
      ? options.abResultsDir
      : path.join(path.resolve(__dirname, '..'), 'scratch', 'ab-results');
    if (typeof abDir === 'string' && abDir) {
      const ds = lstatSafe(abDir);
      if (ds && !ds.isSymbolicLink() && ds.isDirectory()) {
        const summaries = [];
        const readSummaryFile = (file) => {
          const st = lstatSafe(file);
          if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 1048576) return;
          try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (Array.isArray(parsed)) {
              for (const item of parsed) if (item && typeof item === 'object') summaries.push(item);
            } else if (parsed && typeof parsed === 'object') {
              summaries.push(parsed);
            }
          } catch { /* ignore malformed summary */ }
        };
        let dirents = [];
        try { dirents = fs.readdirSync(abDir, { withFileTypes: true }); } catch { dirents = []; }
        dirents.sort((a, b) => String(a.name).localeCompare(String(b.name)));
        for (const d of dirents) {
          if (d.isSymbolicLink()) continue;
          if (d.isDirectory()) {
            readSummaryFile(path.join(abDir, d.name, 'ab-summary.json'));
          } else if (d.isFile() && d.name === 'ab-summary.json') {
            readSummaryFile(path.join(abDir, d.name));
          }
        }
        // Keep the measured pooled inputs so a clamped 0 can be labeled in the dashboard.
        tier2CalibrationStatus = { source: 'ab-results', ...engine.tier2CalibrationStatus(summaries) };
        if (summaries.length > 0) {
          const cal = engine.calibrateTier2(summaries);
          if (cal && cal.savingsRate > 0) return cal;
        }
      }
    }
    return null;
  }

  // source: 'option' (caller-supplied calibration), 'ab-results' (read from abResultsDir), 'none' (no directory).
  let tier2CalibrationStatus = { source: 'none', summaryCount: 0, rawRate: null, clamped: false, scorecard: null };
  const effectiveTier2Calibration = options.tier2Calibration !== undefined
    ? options.tier2Calibration
    : loadDefaultTier2Calibration();
  if (options.tier2Calibration !== undefined) {
    tier2CalibrationStatus = { source: 'option', summaryCount: 0, rawRate: null, clamped: false, scorecard: null };
  }

  // lstat every hop; reject symlinks; return the transcript path + stat or null.
  function safeTranscript(rootPath, convId) {
    if (!isValidConvId(convId)) return null;
    const rs = lstatSafe(rootPath);
    if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) return null;
    let cur = path.join(rootPath, convId);
    const cs = lstatSafe(cur);
    if (!cs || cs.isSymbolicLink() || !cs.isDirectory()) return null;
    for (let i = 0; i < TRANSCRIPT_REL.length; i++) {
      cur = path.join(cur, TRANSCRIPT_REL[i]);
      const st = lstatSafe(cur);
      if (!st || st.isSymbolicLink()) return null;
      const last = i === TRANSCRIPT_REL.length - 1;
      if (last ? !st.isFile() : !st.isDirectory()) return null;
      if (last) return { file: cur, st };
    }
    return null;
  }

  function safeClaudeTranscript(claudeRoot, projDirName, relParts) {
    const rs = lstatSafe(claudeRoot);
    if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) return null;
    if (!projDirName || projDirName === '.' || projDirName === '..') return null;
    let cur = path.join(claudeRoot, projDirName);
    const ps = lstatSafe(cur);
    if (!ps || ps.isSymbolicLink() || !ps.isDirectory()) return null;
    for (let i = 0; i < relParts.length; i++) {
      const seg = relParts[i];
      if (!seg || seg === '.' || seg === '..') return null;
      cur = path.join(cur, seg);
      const st = lstatSafe(cur);
      if (!st || st.isSymbolicLink()) return null;
      const last = i === relParts.length - 1;
      if (last ? !st.isFile() : !st.isDirectory()) return null;
      if (last) return { file: cur, st };
    }
    return null;
  }

  function readLineBuffers(file, state, size, onLineBuf) {
    if (size < state.cursor) { state.cursor = 0; state.skipping = false; state.reset = true; }
    if (size <= state.cursor) return 0;
    let fd = null;
    let count = 0;
    try {
      fd = openReadNoFollow(file);
      if (fd === null) return 0;
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      let pos = state.cursor;
      let committed = state.cursor;
      let carry = [];
      let carryLen = 0;
      let skipping = !!state.skipping;
      while (pos < size) {
        const want = Math.min(CHUNK_BYTES, size - pos);
        const n = fs.readSync(fd, buf, 0, want, pos);
        if (n <= 0) break;
        const chunk = buf.subarray(0, n);
        const chunkStart = pos;
        pos += n;
        let start = 0;
        for (;;) {
          const idx = chunk.indexOf(0x0a, start);
          if (idx < 0) break;
          if (skipping) {
            skipping = false;
          } else if (carryLen + (idx - start) > MAX_CARRY_BYTES) {
            /* pathological line: drop it */
          } else {
            const slice = chunk.subarray(start, idx);
            const lineBuf = carry.length === 0 ? slice : Buffer.concat([...carry, slice]);
            onLineBuf(lineBuf);
            count++;
          }
          carry = [];
          carryLen = 0;
          start = idx + 1;
          committed = chunkStart + idx + 1;
        }
        if (start < n && !skipping) {
          carry.push(Buffer.from(chunk.subarray(start, n)));
          carryLen += n - start;
          if (carryLen > MAX_CARRY_BYTES) {
            skipping = true;
            carry = [];
            carryLen = 0;
          }
        }
        if (skipping) committed = pos;
      }
      state.cursor = committed;
      state.skipping = skipping;
    } catch {
      /* transient read error: retry next poll */
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
    return count;
  }

  // Chunked delta reader shared by transcripts and telemetry files.
  function readLines(file, state, size, onLine) {
    if (size < state.cursor) { state.cursor = 0; state.skipping = false; state.reset = true; }
    if (size <= state.cursor) return 0;
    let fd = null;
    let count = 0;
    try {
      fd = openReadNoFollow(file);
      if (fd === null) return 0;
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      let pos = state.cursor;
      let committed = state.cursor;
      let carry = [];
      let carryLen = 0;
      let skipping = !!state.skipping;
      while (pos < size) {
        const want = Math.min(CHUNK_BYTES, size - pos);
        const n = fs.readSync(fd, buf, 0, want, pos);
        if (n <= 0) break;
        const chunk = buf.subarray(0, n);
        const chunkStart = pos;
        pos += n;
        let start = 0;
        for (;;) {
          const idx = chunk.indexOf(0x0a, start);
          if (idx < 0) break;
          if (skipping) {
            skipping = false;
          } else if (carryLen + (idx - start) > MAX_CARRY_BYTES) {
            /* pathological line: drop it */
          } else {
            carry.push(chunk.subarray(start, idx));
            const line = Buffer.concat(carry).toString('utf8');
            onLine(line);
            count++;
          }
          carry = [];
          carryLen = 0;
          start = idx + 1;
          committed = chunkStart + idx + 1;
        }
        if (start < n && !skipping) {
          carry.push(Buffer.from(chunk.subarray(start, n)));
          carryLen += n - start;
          if (carryLen > MAX_CARRY_BYTES) {
            skipping = true;
            carry = [];
            carryLen = 0;
          }
        }
        if (skipping) committed = pos;
      }
      state.cursor = committed;
      state.skipping = skipping;
    } catch {
      /* transient read error: retry next poll */
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
    return count;
  }

  function parseJsonLine(line) {
    const s = line.trim();
    if (!s) return null;
    try {
      const o = JSON.parse(s);
      return o && typeof o === 'object' ? o : null;
    } catch { return null; }
  }

  function trackClaudeCwd(entry, rec) {
    if (!entry || !rec || typeof rec.cwd !== 'string') return;
    const rawCwd = rec.cwd.trim();
    if (!rawCwd) return;
    if (!entry.cwdCounts) entry.cwdCounts = new Map();
    entry.cwdCounts.set(rawCwd, (entry.cwdCounts.get(rawCwd) || 0) + 1);
  }

  function recordPendingClaudeCall(entry, callId, info) {
    if (!callId || !entry.claudePendingCalls) return;
    if (entry.claudePendingCalls.size >= MAX_PENDING_CLAUDE_CALLS && !entry.claudePendingCalls.has(callId)) {
      const oldest = entry.claudePendingCalls.keys().next().value;
      if (oldest !== undefined) entry.claudePendingCalls.delete(oldest);
    }
    entry.claudePendingCalls.set(callId, info);
  }

  function compactClaudeRecord(rec, entry) {
    if (!rec || typeof rec !== 'object') return null;
    const type = rec.type;
    if (type === 'assistant') {
      trackClaudeCwd(entry, rec);
      const msg = rec.message && typeof rec.message === 'object' ? rec.message : null;
      const u = (msg && msg.usage && typeof msg.usage === 'object')
        ? msg.usage
        : (rec.usage && typeof rec.usage === 'object' ? rec.usage : null);
      const usage = u ? {
        input_tokens: Number(u.input_tokens) || 0,
        cache_creation_input_tokens: Number(u.cache_creation_input_tokens) || 0,
        cache_read_input_tokens: Number(u.cache_read_input_tokens) || 0,
        output_tokens: Number(u.output_tokens) || 0,
      } : null;
      const toolUses = [];
      const content = msg && Array.isArray(msg.content) ? msg.content : [];
      for (const b of content) {
        if (!b || b.type !== 'tool_use') continue;
        const id = typeof b.id === 'string' ? b.id.trim() : '';
        const name = typeof b.name === 'string' ? b.name : '';
        const inp = b.input && typeof b.input === 'object' ? b.input : {};
        if (name === 'Read') {
          const args = {};
          if (typeof inp.file_path === 'string') args.file_path = inp.file_path;
          if (inp.offset !== undefined && inp.offset !== null) args.offset = inp.offset;
          if (inp.limit !== undefined && inp.limit !== null) args.limit = inp.limit;
          if (inp.pages !== undefined && inp.pages !== null) args.pages = inp.pages;
          toolUses.push({ id, name, args });
          const hasOffset = args.offset !== undefined;
          const hasLimit = args.limit !== undefined && Number(args.limit) > 0;
          const startLine = hasLimit
            ? (hasOffset ? Math.max(1, Number(args.offset) || 1) : 1)
            : (hasOffset ? Math.max(1, Number(args.offset) || 1) : null);
          const endLine = hasLimit ? (startLine + Number(args.limit) - 1) : null;
          recordPendingClaudeCall(entry, id, { name, req: { startLine, endLine } });
        } else if (name === 'Agent' || name === 'Task') {
          const args = {};
          if (typeof inp.subagent_type === 'string') args.subagent_type = inp.subagent_type;
          toolUses.push({ id, name, args });
          recordPendingClaudeCall(entry, id, { name, req: {} });
        } else {
          toolUses.push({ id, name });
          recordPendingClaudeCall(entry, id, { name, req: {} });
        }
      }
      const rawModel = (msg && typeof msg.model === 'string' && msg.model.trim())
        ? msg.model
        : (typeof rec.model === 'string' ? rec.model : '');
      return {
        type: 'assistant',
        timestamp: rec.timestamp || rec.created_at || null,
        requestId: typeof rec.requestId === 'string' ? rec.requestId : '',
        msgId: (msg && typeof msg.id === 'string') ? msg.id : (typeof rec.msgId === 'string' ? rec.msgId : ''),
        model: rawModel.trim().slice(0, 120),
        usage,
        toolUses,
      };
    }
    if (type === 'user') {
      trackClaudeCwd(entry, rec);
      const tgNotice = rec._tgNotice === true || engine.containsTokenGovernor(rec.hookText);
      if (rec.isCompactSummary === true) {
        const out = { type: 'user', timestamp: rec.timestamp || rec.created_at || null, isCompactSummary: true };
        if (tgNotice) out._tgNotice = true;
        return out;
      }
      const msg = rec.message && typeof rec.message === 'object' ? rec.message : null;
      const trBlocks = msg && Array.isArray(msg.content)
        ? msg.content.filter((b) => b && b.type === 'tool_result')
        : [];
      if (trBlocks.length > 0) {
        const resolvedInfos = trBlocks.map((b) => {
          const tid = typeof b.tool_use_id === 'string' ? b.tool_use_id.trim() : '';
          const info = (tid && entry.claudePendingCalls && entry.claudePendingCalls.has(tid))
            ? entry.claudePendingCalls.get(tid)
            : null;
          if (info && entry.claudePendingCalls) entry.claudePendingCalls.delete(tid);
          return { b, tid, info };
        });
        const readBlockCount = resolvedInfos.filter((x) => !x.info || x.info.name === 'Read').length;
        const agentBlockCount = resolvedInfos.filter((x) => !x.info || x.info.name === 'Agent' || x.info.name === 'Task').length;
        const toolResults = [];
        for (const { b, tid, info } of resolvedInfos) {
          const isError = b.is_error === true;
          const text = engine.extractToolResultText(b.content);
          const resBytes = Buffer.byteLength(text, 'utf8');
          const item = { _compact: true, tool_use_id: tid, is_error: isError, resBytes };
          let trResult = null;
          if (b.toolUseResult && typeof b.toolUseResult === 'object') {
            trResult = b.toolUseResult;
          } else if (rec.toolUseResult && typeof rec.toolUseResult === 'object') {
            if (trBlocks.length === 1) trResult = rec.toolUseResult;
            else if ((!info || info.name === 'Read') && readBlockCount === 1 && rec.toolUseResult.file) trResult = rec.toolUseResult;
            else if ((!info || info.name === 'Agent' || info.name === 'Task') && agentBlockCount === 1 && (rec.toolUseResult.agentId || rec.toolUseResult.agent_id)) trResult = rec.toolUseResult;
          }
          if (!info || info.name === 'Read') {
            const denial = (text && isError)
              ? engine.normalizeDenial({ content: text })
              : null;
            if (denial) {
              // Bounded: hook denial messages are short; never retain file bodies.
              item.denialText = text.length > MAX_DENIAL_TEXT_CHARS ? text.slice(0, MAX_DENIAL_TEXT_CHARS) : text;
            } else if (!isError) {
              const parsed = engine.parseClaudeRead(text, trResult, info ? info.req : {});
              if (parsed && parsed.ok) item.readParsed = parsed;
            }
          }
          if (!info || info.name === 'Agent' || info.name === 'Task') {
            if (!isError) {
              const agentId = engine.extractClaudeAgentId(trResult, text);
              if (agentId) item.agentId = agentId;
            }
          }
          toolResults.push(item);
        }
        const out = { type: 'user', timestamp: rec.timestamp || rec.created_at || null, toolResults };
        if (tgNotice) out._tgNotice = true;
        return out;
      }
      const isUserPrompt = !rec.isMeta && !rec.isCompactSummary && !rec.isVisibleInTranscriptOnly && engine.hasNonEmptyUserText(msg);
      if (isUserPrompt || tgNotice) {
        const out = { type: 'user', timestamp: rec.timestamp || rec.created_at || null, isUserPrompt };
        if (tgNotice) out._tgNotice = true;
        return out;
      }
      return null;
    }
    if (type === 'system') {
      trackClaudeCwd(entry, rec);
      const isBoundary = rec.subtype === 'compact_boundary';
      const tgNotice = rec._tgNotice === true || engine.containsTokenGovernor(rec.content) || engine.containsTokenGovernor(rec.hookAdditionalContext);
      if (!isBoundary && !tgNotice) return null;
      const out = { type: 'system', subtype: isBoundary ? 'compact_boundary' : '', timestamp: rec.timestamp || rec.created_at || null };
      if (tgNotice) out._tgNotice = true;
      return out;
    }
    if (type === 'attachment') {
      if (rec.attachment && rec.attachment.type === 'hook_additional_context' && engine.containsTokenGovernor(rec.attachment.content)) {
        return { type: 'tg_notice', timestamp: rec.timestamp || rec.created_at || null, _tgNotice: true };
      }
      return null;
    }
    return null;
  }

  function registerFsChild(parentConvId, childConvId) {
    if (!parentConvId || !childConvId || parentConvId === childConvId) return;
    let set = fsChildrenByParent.get(parentConvId);
    if (!set) { set = new Set(); fsChildrenByParent.set(parentConvId, set); }
    set.add(childConvId);
  }

  function unregisterFsChild(entry) {
    if (!entry || !entry.parentConvId) return;
    const set = fsChildrenByParent.get(entry.parentConvId);
    if (!set) return;
    set.delete(entry.convId);
    if (set.size === 0) fsChildrenByParent.delete(entry.parentConvId);
  }

  function discover(root, convId) {
    if (convs.has(convId)) return convs.get(convId);
    const t = safeTranscript(root.path, convId);
    if (!t) return null;
    const entry = {
      convId,
      kind: 'antigravity',
      root: root.path,
      env: root.env,
      file: t.file,
      parentConvId: null,
      state: { cursor: 0, skipping: false },
      records: [],
      mtimeMs: Number(t.st.mtimeMs) || 0,
      size: 0,
      version: 0,
    };
    convs.set(convId, entry);
    if (now() - entry.mtimeMs <= activeWindowMs) activeConvSet.add(convId);
    return entry;
  }

  function removeConvEntry(id) {
    const e = convs.get(id);
    if (!e) return;
    unregisterFsChild(e);
    convs.delete(id);
    activeConvSet.delete(id);
    analyzedCache.delete(id);
    version++;
    virtualChanged.add(id);
  }

  // Shared subagent layout: Claude can write subagent rows into the MAIN
  // session transcript with isSidechain === true and an agentId (the hook's
  // shared_subagent mode). Such rows never count as coordinator turns. Rows
  // with a valid agentId are routed to a per-agent state on the host entry and
  // surfaced as a virtual child conversation (convId from
  // makeClaudeSubagentConvId, same as a dedicated file would get). Sidechain
  // rows WITHOUT a valid agentId cannot be attributed to any agent, so they are
  // dropped (kept out of the coordinator and not counted anywhere).
  // Returns true when the row was consumed here (routed or dropped).
  function routeSharedSidechain(entry, rec) {
    if (!entry.sharedAgents || entry.parentConvId || rec.isSidechain !== true) return false;
    const rawAgent = typeof rec.agentId === 'string' ? rec.agentId.trim() : '';
    const vid = rawAgent ? engine.makeClaudeSubagentConvId(entry.convId, rawAgent) : '';
    if (!vid || !isValidConvId(vid) || !vid.startsWith(entry.convId + '--agent-')) return true;
    let st = entry.sharedAgents.get(vid);
    if (!st) {
      st = { records: [], cwdCounts: new Map(), claudePendingCalls: new Map(), dirty: true };
      entry.sharedAgents.set(vid, st);
    }
    const compact = compactClaudeRecord(rec, st);
    if (compact) {
      compact.isSidechain = true;
      compact.agentId = vid.slice(entry.convId.length + 8);
      st.records.push(compact);
      st.dirty = true;
    }
    return true;
  }

  // Materialize/refresh/remove the virtual child conversations of a host main
  // transcript. A real (file-backed) entry with the same convId always wins.
  function syncSharedAgents(host) {
    if (!host || host.virtual || !host.sharedAgents) return;
    const kids = fsChildrenByParent.get(host.convId);
    if (kids) {
      for (const cid of [...kids]) {
        const c = convs.get(cid);
        if (c && c.virtual && c.hostConvId === host.convId && !host.sharedAgents.has(cid)) removeConvEntry(cid);
      }
    }
    for (const [vid, st] of host.sharedAgents) {
      const existing = convs.get(vid);
      if (existing && !existing.virtual) { st.dirty = false; continue; }
      if (!existing) {
        const v = {
          convId: vid,
          kind: 'claude',
          virtual: true,
          hostConvId: host.convId,
          root: host.root,
          claudeRoot: host.claudeRoot,
          env: 'claude',
          file: host.file,
          parentConvId: host.convId,
          cwdCounts: st.cwdCounts,
          state: { cursor: 0, skipping: false },
          records: st.records,
          mtimeMs: host.mtimeMs,
          size: 0,
          version: 1,
        };
        convs.set(vid, v);
        registerFsChild(host.convId, vid);
        if (now() - v.mtimeMs <= activeWindowMs || activeConvSet.has(host.convId)) activeConvSet.add(vid);
        st.dirty = false;
        version++;
        virtualChanged.add(vid);
        continue;
      }
      existing.mtimeMs = host.mtimeMs;
      existing.file = host.file;
      if (existing.records !== st.records || existing.cwdCounts !== st.cwdCounts || st.dirty) {
        existing.records = st.records;
        existing.cwdCounts = st.cwdCounts;
        existing.version++;
        st.dirty = false;
        version++;
        virtualChanged.add(vid);
      }
    }
  }

  function readClaudeSubagentMetaType(entry) {
    if (!entry || entry.kind !== 'claude' || entry.virtual || !entry.parentConvId) return null;
    if (!Array.isArray(entry.relParts) || entry.relParts.length !== 3) return null;
    const jsonlName = entry.relParts[2];
    if (typeof jsonlName !== 'string' || !jsonlName.startsWith('agent-') || !jsonlName.endsWith('.jsonl')) return null;
    const metaRel = [entry.relParts[0], entry.relParts[1], jsonlName.slice(0, -6) + '.meta.json'];
    const m = safeClaudeTranscript(entry.claudeRoot, entry.projDirName, metaRel);
    if (!m || !(Number(m.st.size) > 0 && Number(m.st.size) <= 4096)) return null;
    let fd = null;
    try {
      fd = openReadNoFollow(m.file);
      if (fd === null) return null;
      const size = Math.min(4096, Number(m.st.size) || 0);
      const buf = Buffer.allocUnsafe(size);
      const n = fs.readSync(fd, buf, 0, size, 0);
      if (n <= 0) return null;
      const parsed = JSON.parse(buf.subarray(0, n).toString('utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.agentType === 'string') {
        return engine.safeTypeName(parsed.agentType);
      }
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    return null;
  }

  function baselineBucketFor(envKey, st) {
    if (typeof st !== 'string' || !st) return null;
    if (envKey === 'claude') {
      const low = st.toLowerCase();
      if (low === 'explore' || low === 'plan' || st === 'research') return 'research';
      if (low === 'general-purpose' || st === 'self') return 'self';
      return null;
    }
    if (st === 'research') return 'research';
    if (st === 'self') return 'self';
    return null;
  }

  function discoverClaude(desc) {
    if (!desc || !isValidConvId(desc.convId)) return null;
    if (convs.has(desc.convId) && !convs.get(desc.convId).virtual) return convs.get(desc.convId);
    const t = safeClaudeTranscript(desc.claudeRoot, desc.projDirName, desc.relParts);
    if (!t) return null;
    const entry = {
      convId: desc.convId,
      kind: 'claude',
      root: desc.claudeRoot,
      claudeRoot: desc.claudeRoot,
      projDirName: desc.projDirName,
      relParts: desc.relParts.slice(),
      env: 'claude',
      file: t.file,
      parentConvId: desc.parentConvId || null,
      metaSubType: null,
      cwdCounts: new Map(),
      claudePendingCalls: new Map(),
      // Main session transcripts only: shared subagent rows (isSidechain with
      // an agentId) keyed by their virtual child convId. See routeSharedSidechain.
      sharedAgents: desc.parentConvId ? null : new Map(),
      state: { cursor: 0, skipping: false },
      records: [],
      mtimeMs: Number(t.st.mtimeMs) || 0,
      size: 0,
      version: 0,
    };
    if (entry.parentConvId) entry.metaSubType = readClaudeSubagentMetaType(entry);
    // A dedicated subagents/agent-<id>.jsonl file is authoritative over shared
    // sidechain rows for the same agent: drop the virtual conversation built
    // from the parent's shared rows so the agent's turns are counted once.
    const prior = convs.get(desc.convId);
    if (prior && prior.virtual) removeConvEntry(desc.convId);
    convs.set(desc.convId, entry);
    if (entry.parentConvId) registerFsChild(entry.parentConvId, entry.convId);
    if (now() - entry.mtimeMs <= activeWindowMs) activeConvSet.add(desc.convId);
    return entry;
  }

  function scanClaudeEntries() {
    const out = [];
    const seenIds = new Set();
    for (const croot of claudeRoots) {
      const rs = lstatSafe(croot.path);
      if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) continue;
      let projDirs = [];
      try { projDirs = fs.readdirSync(croot.path, { withFileTypes: true }); } catch { continue; }
      for (const pd of projDirs) {
        if (!pd.isDirectory() || pd.isSymbolicLink() || pd.name === '.' || pd.name === '..') continue;
        const projPath = path.join(croot.path, pd.name);
        const ps = lstatSafe(projPath);
        if (!ps || ps.isSymbolicLink() || !ps.isDirectory()) continue;
        let items = [];
        try { items = fs.readdirSync(projPath, { withFileTypes: true }); } catch { continue; }
        for (const it of items) {
          if (it.isSymbolicLink()) continue;
          if (it.isFile() && it.name.endsWith('.jsonl')) {
            const stem = it.name.slice(0, -6);
            if (!isValidConvId(stem) || stem.startsWith('agent-') || seenIds.has(stem)) continue;
            const relParts = [it.name];
            const t = safeClaudeTranscript(croot.path, pd.name, relParts);
            if (!t) continue;
            seenIds.add(stem);
            out.push({
              convId: stem,
              claudeRoot: croot.path,
              projDirName: pd.name,
              relParts,
              file: t.file,
              st: t.st,
              mtimeMs: Number(t.st.mtimeMs) || 0,
              size: Number(t.st.size) || 0,
              parentConvId: null,
            });
          } else if (it.isDirectory() && isValidConvId(it.name)) {
            const sessionId = it.name;
            const sessPath = path.join(projPath, sessionId);
            const ss = lstatSafe(sessPath);
            if (!ss || ss.isSymbolicLink() || !ss.isDirectory()) continue;
            const subDir = path.join(sessPath, 'subagents');
            const subStat = lstatSafe(subDir);
            if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
            let subItems = [];
            try { subItems = fs.readdirSync(subDir, { withFileTypes: true }); } catch { continue; }
            for (const sf of subItems) {
              if (!sf.isFile() || sf.isSymbolicLink()) continue;
              if (!sf.name.startsWith('agent-') || !sf.name.endsWith('.jsonl')) continue;
              const agentId = sf.name.slice(6, -6);
              if (!isValidConvId(agentId)) continue;
              const convId = engine.makeClaudeSubagentConvId(sessionId, agentId);
              if (!isValidConvId(convId) || seenIds.has(convId)) continue;
              const relParts = [sessionId, 'subagents', sf.name];
              const t = safeClaudeTranscript(croot.path, pd.name, relParts);
              if (!t) continue;
              seenIds.add(convId);
              out.push({
                convId,
                claudeRoot: croot.path,
                projDirName: pd.name,
                relParts,
                file: t.file,
                st: t.st,
                mtimeMs: Number(t.st.mtimeMs) || 0,
                size: Number(t.st.size) || 0,
                parentConvId: sessionId,
              });
            }
          }
        }
      }
    }
    return out;
  }

  function findAndDiscoverClaudeById(convId) {
    if (!claudeRoots.length || !isValidConvId(convId)) return null;
    const subSep = convId.indexOf('--agent-');
    let relParts = null;
    let parentConvId = null;
    if (subSep > 0) {
      const sessionId = convId.slice(0, subSep);
      const agentId = convId.slice(subSep + 8);
      if (!isValidConvId(sessionId) || !isValidConvId(agentId)) return null;
      relParts = [sessionId, 'subagents', 'agent-' + agentId + '.jsonl'];
      parentConvId = sessionId;
    } else if (!convId.startsWith('agent-')) {
      relParts = [convId + '.jsonl'];
    } else {
      return null;
    }
    for (const croot of claudeRoots) {
      const rs = lstatSafe(croot.path);
      if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) continue;
      let projDirs = [];
      try { projDirs = fs.readdirSync(croot.path, { withFileTypes: true }); } catch { continue; }
      for (const pd of projDirs) {
        if (!pd.isDirectory() || pd.isSymbolicLink() || pd.name === '.' || pd.name === '..') continue;
        const t = safeClaudeTranscript(croot.path, pd.name, relParts);
        if (!t) continue;
        bgQueuedIds.delete(convId);
        return discoverClaude({
          convId,
          claudeRoot: croot.path,
          projDirName: pd.name,
          relParts,
          parentConvId,
        });
      }
    }
    return null;
  }

  function ingestConv(entry) {
    if (entry && entry.virtual) {
      // Virtual shared-agent conversations have no file of their own; their
      // records come from the host main transcript.
      const host = convs.get(entry.hostConvId);
      return host && !host.virtual ? ingestConv(host) : 0;
    }
    const t = entry.kind === 'claude'
      ? safeClaudeTranscript(entry.claudeRoot, entry.projDirName, entry.relParts)
      : safeTranscript(entry.root, entry.convId);
    if (!t) return 0;
    entry.mtimeMs = Number(t.st.mtimeMs) || entry.mtimeMs;
    const size = Number(t.st.size) || 0;
    let truncated = false;
    if (size < entry.state.cursor) {
      entry.records = [];
      entry.state.cursor = 0;
      entry.state.skipping = false;
      if (entry.cwdCounts) entry.cwdCounts.clear();
      if (entry.claudePendingCalls) entry.claudePendingCalls.clear();
      if (entry.sharedAgents) entry.sharedAgents.clear();
      truncated = true;
    }
    let n = 0;
    if (entry.kind === 'claude') {
      let kept = 0;
      const linesRead = readLineBuffers(t.file, entry.state, size, (lineBuf) => {
        if (!claudeLineMightBeRelevant(lineBuf)) return;
        const rec = parseJsonLine(lineBuf.toString('utf8'));
        if (!rec) return;
        if (routeSharedSidechain(entry, rec)) { kept++; return; }
        const compact = compactClaudeRecord(rec, entry);
        if (compact) {
          entry.records.push(compact);
          kept++;
        }
      });
      n = kept > 0 ? kept : (linesRead > 0 && entry.version === 0 ? 1 : 0);
      if (entry.parentConvId) {
        const nextMetaType = readClaudeSubagentMetaType(entry);
        if (nextMetaType && nextMetaType !== entry.metaSubType) {
          entry.metaSubType = nextMetaType;
          if (n === 0) n = 1;
        }
      }
      if (entry.sharedAgents && (kept > 0 || truncated)) syncSharedAgents(entry);
    } else {
      n = readLines(t.file, entry.state, size, (line) => {
        const rec = parseJsonLine(line);
        if (rec) entry.records.push(rec);
      });
    }
    entry.state.reset = false;
    entry.size = size;
    if (truncated) n = Math.max(1, n);
    if (n > 0) { entry.version++; version++; }
    return n;
  }

  function sameSet(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }

  function diffSetIds(prevSet, nextSet) {
    const out = [];
    for (const id of prevSet) if (!nextSet.has(id)) out.push(id);
    for (const id of nextSet) if (!prevSet.has(id)) out.push(id);
    return out;
  }

  function sweepOnce() {
    const pricingChanged = reloadPricingConfig();
    const quotaChanged = reloadQuotaSnapshots();
    const prevActive = new Set(activeConvSet);
    const prevVersion = version;
    const changedSet = new Set();
    const seen = new Set();
    const tNow = now();
    for (const root of roots) {
      const rs = lstatSafe(root.path);
      if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) continue;
      let dirents = [];
      try { dirents = fs.readdirSync(root.path, { withFileTypes: true }); } catch { continue; }
      for (const d of dirents) {
        if (!d.isDirectory() || d.isSymbolicLink() || !isValidConvId(d.name)) continue;
        seen.add(d.name);
        if (!convs.has(d.name)) {
          const e = discover(root, d.name);
          if (e && ingestConv(e) > 0) changedSet.add(e.convId);
        } else if (!activeConvSet.has(d.name)) {
          const e = convs.get(d.name);
          if (e && e.kind !== 'claude' && e.root === root.path) {
            const t = safeTranscript(e.root, e.convId);
            if (t) {
              const stSize = Number(t.st.size) || 0;
              const stMtime = Number(t.st.mtimeMs) || 0;
              const prevCursor = e.state.cursor;
              const withinWin = (tNow - stMtime <= activeWindowMs);
              if (stSize !== prevCursor || stMtime > e.mtimeMs || withinWin) {
                const n = ingestConv(e);
                e.mtimeMs = Math.max(e.mtimeMs, stMtime);
                if (stSize !== prevCursor || n > 0) e.reactivatedAtMs = tNow;
                if (withinWin || stSize !== prevCursor || n > 0) activeConvSet.add(e.convId);
                if (n > 0) changedSet.add(e.convId);
              }
            }
          }
        }
      }
    }
    for (const desc of scanClaudeEntries()) {
      seen.add(desc.convId);
      const withinWin = (tNow - desc.mtimeMs <= activeWindowMs);
      const known = convs.get(desc.convId);
      if (!known || known.virtual) {
        if (bgQueuedIds.has(desc.convId) && !withinWin) continue;
        bgQueuedIds.delete(desc.convId);
        const e = discoverClaude(desc);
        if (e && ingestConv(e) > 0) changedSet.add(e.convId);
      } else {
        if (known.kind === 'claude' && known.file === desc.file && known.parentConvId && !known.metaSubType) {
          const nextMetaType = readClaudeSubagentMetaType(known);
          if (nextMetaType) {
            known.metaSubType = nextMetaType;
            known.version++;
            version++;
            changedSet.add(known.convId);
          }
        }
        if (!activeConvSet.has(desc.convId)) {
          const e = known;
          if (e && e.kind === 'claude' && e.file === desc.file) {
            const stSize = desc.size;
            const stMtime = desc.mtimeMs;
            const prevCursor = e.state.cursor;
            if (stSize !== prevCursor || stMtime > e.mtimeMs || withinWin) {
              const n = ingestConv(e);
              e.mtimeMs = Math.max(e.mtimeMs, stMtime);
              if (stSize !== prevCursor || n > 0) e.reactivatedAtMs = tNow;
              if (withinWin || stSize !== prevCursor || n > 0) activeConvSet.add(e.convId);
              if (n > 0) changedSet.add(e.convId);
            }
          }
        }
      }
    }
    for (const qid of bgQueuedIds) seen.add(qid);
    // Virtual shared-agent conversations live as long as their host main
    // transcript is still present (and no dedicated file replaced them).
    for (const id of [...seen]) {
      const h = convs.get(id);
      if (!h || h.virtual || !h.sharedAgents) continue;
      for (const vid of h.sharedAgents.keys()) {
        const v = convs.get(vid);
        if (v && v.virtual && v.hostConvId === id) seen.add(vid);
      }
    }
    for (const id of [...convs.keys()]) {
      if (!seen.has(id)) {
        removeConvEntry(id);
        changedSet.add(id);
      }
    }
    // A dedicated subagent file that disappeared falls back to the shared rows
    // still present in its host transcript.
    for (const h of [...convs.values()]) {
      if (!h.virtual && h.sharedAgents && h.sharedAgents.size > 0) syncSharedAgents(h);
    }
    if (!watcher && !stopped) {
      for (const id of startWatcher({ silent: true })) changedSet.add(id);
    }
    if (telemetryDir) {
      for (const id of ingestTelemetryOnce({ silent: true })) changedSet.add(id);
    }
    refreshActiveChildren();
    if (!sameSet(prevActive, activeConvSet)) {
      for (const id of diffSetIds(prevActive, activeConvSet)) changedSet.add(id);
      if (version === prevVersion) version++;
    }
    const changed = [...changedSet];
    if ((pricingChanged || quotaChanged) && version === prevVersion) version++;
    if (changed.length || pricingChanged || quotaChanged) notify(changed);
    return changed;
  }

  function isWithinActiveWindow(t, e, id) {
    if (e && (t - e.mtimeMs <= activeWindowMs)) return true;
    if (e && Number.isFinite(e.reactivatedAtMs) && (t - e.reactivatedAtMs <= activeWindowMs)) return true;
    const telTs = telemetryLatestTs.get(id);
    if (Number.isFinite(telTs) && (t - telTs <= activeWindowMs)) return true;
    return false;
  }

  function activateChildrenOf(parentId) {
    const e = convs.get(parentId);
    if (e) {
      for (const c of quickChildRefs(e)) if (convs.has(c)) activeConvSet.add(c);
    }
    const fsKids = fsChildrenByParent.get(parentId);
    if (fsKids) {
      for (const c of fsKids) if (convs.has(c)) activeConvSet.add(c);
    }
  }

  function refreshActiveChildren() {
    const t = now();
    for (const id of [...activeConvSet]) {
      const e = convs.get(id);
      if (!e) { activeConvSet.delete(id); continue; }
      if (!isWithinActiveWindow(t, e, id)) activeConvSet.delete(id);
    }
    // Discovered child subagents of active conversations stay active.
    const queue = [...activeConvSet];
    const visited = new Set(queue);
    while (queue.length) {
      const id = queue.shift();
      const e = convs.get(id);
      if (!e) continue;
      for (const c of quickChildRefs(e)) {
        if (convs.has(c) && !visited.has(c)) {
          visited.add(c);
          activeConvSet.add(c);
          queue.push(c);
        }
      }
      const fsKids = fsChildrenByParent.get(id);
      if (fsKids) {
        for (const c of fsKids) {
          if (convs.has(c) && !visited.has(c)) {
            visited.add(c);
            activeConvSet.add(c);
            queue.push(c);
          }
        }
      }
    }
  }

  function quickChildRefs(e) {
    if (e.childVersion === e.version && e.childRefs) return e.childRefs;
    const ex = engine.extractConversation(e.records, { convId: e.convId });
    e.childRefs = ex.childRefs.filter((c) => c !== e.convId);
    e.childTypes = ex.childTypes || {};
    e.childVersion = e.version;
    return e.childRefs;
  }

  function pollOnce() {
    const pricingChanged = reloadPricingConfig();
    const quotaChanged = reloadQuotaSnapshots();
    const prevActive = new Set(activeConvSet);
    const prevVersion = version;
    const changedSet = new Set();
    const tNow = now();
    const polled = new Set();
    for (const id of [...activeConvSet]) {
      let e = convs.get(id);
      if (!e) continue;
      if (e.virtual) {
        // Poll the host transcript that carries this virtual conversation.
        e = convs.get(e.hostConvId);
        if (!e || e.virtual) continue;
      }
      if (polled.has(e.convId)) continue;
      polled.add(e.convId);
      const st = lstatSafe(e.file);
      if (!st || st.isSymbolicLink()) continue;
      if (e.env === 'claude' && e.parentConvId && !e.metaSubType) {
        const nextMetaType = readClaudeSubagentMetaType(e);
        if (nextMetaType) {
          e.metaSubType = nextMetaType;
          e.version++;
          version++;
          e.reactivatedAtMs = tNow;
          changedSet.add(e.convId);
        }
      }
      if (Number(st.size) === e.state.cursor && Number(st.mtimeMs) === e.mtimeMs) continue;
      if (ingestConv(e) > 0) {
        e.reactivatedAtMs = tNow;
        changedSet.add(e.convId);
        activateChildrenOf(e.convId);
      }
    }
    if (!sameSet(prevActive, activeConvSet)) {
      for (const id of diffSetIds(prevActive, activeConvSet)) changedSet.add(id);
      if (version === prevVersion) version++;
    }
    const changed = [...changedSet];
    if ((pricingChanged || quotaChanged) && version === prevVersion) version++;
    if (changed.length || pricingChanged || quotaChanged) notify(changed);
    return changed;
  }

  function ingestTelemetryOnce(opts = {}) {
    const silent = Boolean(opts && opts.silent);
    // deferColdClaude: only set by start() with backgroundBackfill, so cold
    // telemetry-referenced Claude transcripts are left to backfill()'s
    // hot/budget/background-queue split instead of being parsed here.
    const deferColdClaude = Boolean(opts && opts.deferColdClaude);
    if (!telemetryDir) return [];
    const ds = lstatSafe(telemetryDir);
    if (!ds || ds.isSymbolicLink() || !ds.isDirectory()) return [];
    let names = [];
    try { names = fs.readdirSync(telemetryDir).filter((n) => TELEMETRY_FILE_RE.test(n)).sort(); } catch { return []; }
    const prevActive = new Set(activeConvSet);
    const prevVersion = version;
    const touched = new Set();
    for (const name of names) {
      const file = path.join(telemetryDir, name);
      const st = lstatSafe(file);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      if (!telemetryCursors.has(file)) telemetryCursors.set(file, { cursor: 0, skipping: false });
      const state = telemetryCursors.get(file);
      readLines(file, state, Number(st.size) || 0, (line) => {
        const ev = parseJsonLine(line);
        if (!ev || !isValidConvId(ev.convId)) return;
        if (!telemetry.has(ev.convId)) telemetry.set(ev.convId, []);
        const arr = telemetry.get(ev.convId);
        arr.push(ev);
        if (arr.length > MAX_TELEMETRY_PER_CONV) arr.splice(0, arr.length - MAX_TELEMETRY_PER_CONV);
        const evTs = engine.parseTsMs(ev.ts);
        if (Number.isFinite(evTs)) {
          const prevTs = telemetryLatestTs.get(ev.convId);
          if (!Number.isFinite(prevTs) || evTs > prevTs) telemetryLatestTs.set(ev.convId, evTs);
        }
        telemetryVersions.set(ev.convId, (telemetryVersions.get(ev.convId) || 0) + 1);
        touched.add(ev.convId);
      });
      state.reset = false;
    }
    const tNow = now();
    for (const id of touched) {
      if (!convs.has(id)) {
        let found = false;
        for (const root of roots) { if (discover(root, id)) { found = true; break; } }
        if (!found) {
          if (deferColdClaude && !isWithinActiveWindow(tNow, null, id)) continue;
          findAndDiscoverClaudeById(id);
        }
      }
      const e = convs.get(id);
      if (e) {
        ingestConv(e);
        if (isWithinActiveWindow(tNow, e, id)) {
          activeConvSet.add(id);
          activateChildrenOf(id);
        }
      } else if (isWithinActiveWindow(tNow, null, id)) {
        activeConvSet.add(id);
      }
    }
    if (touched.size) version++;
    const changedSet = new Set(touched);
    if (!sameSet(prevActive, activeConvSet)) {
      for (const id of diffSetIds(prevActive, activeConvSet)) changedSet.add(id);
      if (version === prevVersion) version++;
    }
    const changed = [...changedSet];
    if (!silent && changed.length) notify(changed);
    return changed;
  }

  function startWatcher(opts = {}) {
    if (!watchTelemetry || !telemetryDir || watcher) return [];
    const ds = lstatSafe(telemetryDir);
    if (!ds || ds.isSymbolicLink() || !ds.isDirectory()) return [];
    try {
      watcher = fs.watch(telemetryDir, { persistent: false }, () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (!stopped) ingestTelemetryOnce();
        }, debounceMs);
        if (debounceTimer.unref) debounceTimer.unref();
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch { /* ignore */ }
        watcher = null;
      });
      return ingestTelemetryOnce({ silent: Boolean(opts && opts.silent) });
    } catch {
      watcher = null;
      return [];
    }
  }

  function notify(ids) {
    let out = ids;
    if (virtualChanged.size > 0) {
      out = [...new Set([...ids, ...virtualChanged])];
      virtualChanged.clear();
    }
    if (onChange) { try { onChange(out); } catch { /* ignore */ } }
  }

  function scheduleBackgroundDrain() {
    if (stopped || bgTimer || bgQueue.length === 0) return;
    let pendingNotify = [];
    let lastNotifyMs = now();
    const step = () => {
      bgTimer = null;
      if (stopped) return;
      let batchBytes = 0;
      let batchFiles = 0;
      while (bgQueue.length > 0 && (batchFiles === 0 || (batchFiles < BG_BATCH_FILES && batchBytes < BG_BATCH_BYTES))) {
        const desc = bgQueue.shift();
        bgQueuedIds.delete(desc.convId);
        const known = convs.get(desc.convId);
        if (known && !known.virtual) continue;
        const e = discoverClaude(desc);
        if (e) {
          const n = ingestConv(e);
          batchBytes += e.size;
          batchFiles += 1;
          if (n > 0) pendingNotify.push(e.convId);
        }
      }
      const tNow = now();
      if (pendingNotify.length > 0 && (bgQueue.length === 0 || pendingNotify.length >= BG_NOTIFY_FILES || (tNow - lastNotifyMs) >= BG_NOTIFY_MS)) {
        const toSend = pendingNotify;
        pendingNotify = [];
        lastNotifyMs = tNow;
        refreshActiveChildren();
        notify(toSend);
      }
      if (!stopped && bgQueue.length > 0) {
        bgTimer = setTimeout(step, bgYieldMs);
        if (bgTimer.unref) bgTimer.unref();
      }
    };
    bgTimer = setTimeout(step, bgYieldMs);
    if (bgTimer.unref) bgTimer.unref();
  }

  function safeProgress(info) {
    if (!onProgress) return;
    try { onProgress(info); } catch { /* ignore */ }
  }

  async function backfill() {
    let i = 0;
    const agItems = [];
    for (const root of roots) {
      const rs = lstatSafe(root.path);
      if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) continue;
      let dirents = [];
      try { dirents = fs.readdirSync(root.path, { withFileTypes: true }); } catch { continue; }
      for (const d of dirents) {
        if (!d.isDirectory() || d.isSymbolicLink() || !isValidConvId(d.name)) continue;
        const t = safeTranscript(root.path, d.name);
        if (!t) continue;
        agItems.push({ root, convId: d.name, mtimeMs: Number(t.st.mtimeMs) || 0 });
      }
    }
    agItems.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const claudeItems = scanClaudeEntries();
    claudeItems.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const total = agItems.length + claudeItems.length;
    let done = 0;
    if (total > 0) safeProgress({ phase: 'indexing', done: 0, total });
    for (const item of agItems) {
      if (stopped) return;
      const e = discover(item.root, item.convId);
      if (e) ingestConv(e);
      done += 1;
      if (done % BACKFILL_YIELD_EVERY === 0) safeProgress({ phase: 'indexing', done, total });
      if (++i % BACKFILL_YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
    }

    if (!backgroundBackfill) {
      for (const desc of claudeItems) {
        if (stopped) return;
        const e = discoverClaude(desc);
        if (e) ingestConv(e);
        done += 1;
        if (done % BACKFILL_YIELD_EVERY === 0) safeProgress({ phase: 'indexing', done, total });
        if (++i % BACKFILL_YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
      }
      if (stopped) return;
      if (onProgress) {
        const trees = getTrees();
        safeProgress({ phase: 'done', done: total, total, trees: trees.length });
      }
      return;
    }

    const tNow = now();
    const activeParentIds = new Set();
    for (const desc of claudeItems) {
      if (!desc.parentConvId && (tNow - desc.mtimeMs <= activeWindowMs)) {
        activeParentIds.add(desc.convId);
      }
    }
    let syncedBytes = 0;
    for (const desc of claudeItems) {
      if (stopped) return;
      const isHot = (tNow - desc.mtimeMs <= activeWindowMs) ||
        (desc.parentConvId && activeParentIds.has(desc.parentConvId));
      if (isHot || syncedBytes < initialBackfillBytes) {
        const e = discoverClaude(desc);
        if (e) {
          ingestConv(e);
          syncedBytes += e.size;
        }
        done += 1;
        if (done % BACKFILL_YIELD_EVERY === 0) safeProgress({ phase: 'indexing', done, total });
        if (++i % BACKFILL_YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
      } else {
        bgQueue.push(desc);
        bgQueuedIds.add(desc.convId);
        done += 1;
        if (done % BACKFILL_YIELD_EVERY === 0) safeProgress({ phase: 'indexing', done, total });
      }
    }
    if (stopped) return;
    if (onProgress) {
      const trees = getTrees();
      safeProgress({ phase: 'done', done: total, total, trees: trees.length });
    }
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    pricingConfig = loadPricingConfig(pricingPath, fs);
    pricingKey = pricingConfigKey(pricingConfig);
    quotaSnapshots = loadQuotaSnapshots(quotaSnapshotsPath, fs);
    quotaKey = quotaSnapshotsKey(quotaSnapshots);
    ingestTelemetryOnce({ silent: true, deferColdClaude: backgroundBackfill });
    await backfill();
    if (stopped) return;
    startWatcher({ silent: true });
    refreshActiveChildren();
    pollTimer = setInterval(() => { if (!stopped) pollOnce(); }, pollMs);
    sweepTimer = setInterval(() => { if (!stopped) sweepOnce(); }, sweepMs);
    if (pollTimer.unref) pollTimer.unref();
    if (sweepTimer.unref) sweepTimer.unref();
    notify([...convs.keys()]);
    if (bgQueue.length > 0) scheduleBackgroundDrain();
  }

  function stop() {
    stopped = true;
    if (bgTimer) { clearTimeout(bgTimer); bgTimer = null; }
    bgQueue = [];
    bgQueuedIds.clear();
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
    convs.clear();
    activeConvSet.clear();
    virtualChanged.clear();
    fsChildrenByParent.clear();
    telemetry.clear();
    telemetryCursors.clear();
    telemetryLatestTs.clear();
    telemetryVersions.clear();
    analyzedCache.clear();
    dirWorkspaceCache.clear();
    cache = { version: -1, trees: null, analyzed: null };
  }

  // ---- analysis ----------------------------------------------------------

  function dirCacheKey(dir) {
    return process.platform === 'win32' ? dir.toLowerCase() : dir;
  }

  function setDirCache(key, val) {
    if (dirWorkspaceCache.size >= MAX_DIR_CACHE && !dirWorkspaceCache.has(key)) {
      dirWorkspaceCache.clear();
    }
    dirWorkspaceCache.set(key, val);
  }

  function findGitRootForDir(startDir) {
    if (!isSafeLocalPath(startDir)) return '';
    const startKey = dirCacheKey(startDir);
    if (dirWorkspaceCache.has(startKey)) return dirWorkspaceCache.get(startKey);
    const visited = [];
    let dir = startDir;
    let found = '';
    let exhausted = true;
    for (let i = 0; i < 12; i++) {
      if (!isSafeLocalPath(dir)) { exhausted = false; break; }
      const key = dirCacheKey(dir);
      if (dirWorkspaceCache.has(key)) {
        found = dirWorkspaceCache.get(key);
        exhausted = false;
        break;
      }
      visited.push(key);
      const ds = lstatSafe(dir);
      if (ds && (ds.isSymbolicLink() || !ds.isDirectory())) { exhausted = false; break; }
      const gitPath = path.join(dir, '.git');
      const g = isSafeLocalPath(gitPath) ? lstatSafe(gitPath) : null;
      if (isGitMarkerStat(g)) {
        found = dir;
        exhausted = false;
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) { exhausted = false; break; }
      dir = up;
    }
    if (exhausted) {
      if (visited.length > 0) setDirCache(visited[0], '');
    } else {
      for (const k of visited) setDirCache(k, found);
    }
    return found;
  }

  function defaultInferWorkspace(paths) {
    const counts = new Map();
    for (const p of paths) {
      if (!isSafeLocalPath(p)) continue;
      const resolved = path.resolve(p);
      if (!isSafeLocalPath(resolved)) continue;
      let dir = path.dirname(resolved);
      const stripped = dir.replace(CLAUDE_WORKTREE_RE, '');
      if (stripped !== dir && isSafeLocalPath(stripped)) dir = stripped;
      const ws = findGitRootForDir(dir);
      if (ws) counts.set(ws, (counts.get(ws) || 0) + 1);
    }
    let best = '';
    let bestN = 0;
    for (const [d, n] of counts) if (n > bestN) { best = d; bestN = n; }
    return best;
  }

  function inferredProjectFor(convId) {
    const e = convs.get(convId);
    if (!e) return null;
    if (e.inferredProjVersion === e.version) return e.inferredProj;
    let inferred = null;
    if (e.cwdCounts && e.cwdCounts.size > 0) {
      const ranked = [...e.cwdCounts.entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
      for (const [rawCwd] of ranked) {
        const ws = normalizeClaudeWorkspace(rawCwd, { fs, findGitRoot: findGitRootForDir });
        if (ws && isSafeLocalPath(ws)) {
          const id = resolveIdentity(ws);
          if (id && id.projId && id.projId !== 'unassigned') {
            inferred = { projId: id.projId, projName: id.projName, source: 'cwd', parentHint: safeParentHintForWorkspace(ws) };
            break;
          }
        }
      }
    }
    if (!inferred) {
      const paths = [];
      for (const r of e.records) {
        if (r && r.type === 'PLANNER_RESPONSE' && Array.isArray(r.tool_calls)) {
          for (const c of r.tool_calls) {
            const a = c && c.args;
            if (a && (typeof a.Path === 'string' || typeof a.AbsolutePath === 'string')) paths.push(a.Path || a.AbsolutePath);
          }
        } else if (r && r.type === 'assistant') {
          if (Array.isArray(r.toolUses)) {
            for (const tu of r.toolUses) {
              if (tu && tu.args && typeof tu.args.file_path === 'string') paths.push(tu.args.file_path);
            }
          } else if (r.message && Array.isArray(r.message.content)) {
            for (const b of r.message.content) {
              if (b && b.type === 'tool_use' && b.input && typeof b.input.file_path === 'string') paths.push(b.input.file_path);
            }
          }
        }
      }
      if (paths.length > 0) {
        const ws = inferWorkspace(paths);
        if (ws && isSafeLocalPath(ws)) {
          const id = resolveIdentity(ws);
          if (id && id.projId && id.projId !== 'unassigned') {
            inferred = { projId: id.projId, projName: id.projName, source: 'inferred', parentHint: safeParentHintForWorkspace(ws) };
          }
        }
      }
    }
    e.inferredProj = inferred;
    e.inferredProjVersion = e.version;
    return inferred;
  }

  function projectFor(convId) {
    const evs = telemetry.get(convId) || [];
    for (let i = evs.length - 1; i >= 0; i--) {
      const ev = evs[i];
      if (typeof ev.projId === 'string' && ev.projId && ev.projId !== 'unassigned' && typeof ev.projName === 'string') {
        const inf = inferredProjectFor(convId);
        const parentHint = (inf && inf.projId === ev.projId) ? inf.parentHint : null;
        return { projId: ev.projId, projName: ev.projName, source: 'telemetry', parentHint };
      }
    }
    return inferredProjectFor(convId);
  }

  function analyzeAll() {
    if (cache.version === version && cache.trees) return cache;
    const ids = [...convs.keys()];
    const childMap = new Map();
    for (const id of ids) {
      const kids = new Set(quickChildRefs(convs.get(id)).filter((c) => convs.has(c)));
      const fsKids = fsChildrenByParent.get(id);
      if (fsKids) {
        for (const c of fsKids) if (c !== id && convs.has(c)) kids.add(c);
      }
      childMap.set(id, [...kids]);
    }
    for (const id of ids) {
      const e = convs.get(id);
      if (e && e.parentConvId && e.parentConvId !== id && convs.has(e.parentConvId)) {
        const list = childMap.get(e.parentConvId);
        if (list && !list.includes(id)) list.push(id);
      }
    }
    const trees = engine.buildTrees(ids, childMap);
    const analyzed = new Map();
    const bptKey = optBytesPerToken !== null ? String(optBytesPerToken) : 'auto';
    for (const tree of trees) {
      for (const id of tree.members) {
        const e = convs.get(id);
        const role = id === tree.rootId ? 'coord' : 'sub';
        const telVer = telemetryVersions.get(id) || 0;
        const cacheKey = `${id}|${e.version}|${telVer}|${role}|${bptKey}`;
        const hit = analyzedCache.get(id);
        let a;
        if (hit && hit.key === cacheKey) {
          a = hit.value;
        } else {
          const telArr = telemetry.get(id) || [];
          const opts = { convId: id, role, telemetry: telArr };
          if (optBytesPerToken !== null) opts.bytesPerToken = optBytesPerToken;
          a = analyzeConv(e.records, opts);
          a.telemetryEvents = telArr.length;
          a.hasTelemetry = telArr.length > 0;
          analyzedCache.set(id, { key: cacheKey, value: a });
        }
        analyzed.set(id, a);
      }
    }
    const childTypeMap = new Map();
    for (const id of ids) {
      const a = analyzed.get(id);
      const e = convs.get(id);
      const ct = (a && a.childTypes) || (e && e.childTypes) || null;
      if (ct && typeof ct === 'object') {
        for (const [cid, st] of Object.entries(ct)) {
          if (st && !childTypeMap.has(cid)) childTypeMap.set(cid, st);
        }
      }
    }
    for (const [id, a] of analyzed) {
      const e = convs.get(id);
      const st = childTypeMap.get(id) || (e && e.metaSubType) || null;
      if (st && !a.subType) analyzed.set(id, { ...a, subType: st });
    }
    let effectiveBaselines;
    if (options.baselines !== undefined) {
      effectiveBaselines = options.baselines;
    } else {
      const buckets = {
        ide: { research: [], self: [] },
        cli: { research: [], self: [] },
        claude: { research: [], self: [] },
      };
      for (const id of ids) {
        const e = convs.get(id);
        const a = analyzed.get(id);
        if (!e || !a || !(a.turn1Ctx > 0)) continue;
        const st = childTypeMap.get(id) || a.subType || (e && e.metaSubType) || null;
        const envKey = e.env === 'cli' ? 'cli' : (e.env === 'claude' ? 'claude' : 'ide');
        const bucketKey = baselineBucketFor(envKey, st);
        if (!bucketKey) continue;
        buckets[envKey][bucketKey].push(a.turn1Ctx);
      }
      effectiveBaselines = {
        ide: {
          research: medianTokens(buckets.ide.research),
          self: medianTokens(buckets.ide.self),
        },
        cli: {
          research: medianTokens(buckets.cli.research),
          self: medianTokens(buckets.cli.self),
        },
        claude: {
          research: medianTokens(buckets.claude.research),
          self: medianTokens(buckets.claude.self),
        },
      };
    }
    const out = [];
    for (const tree of trees) {
      let project = projectFor(tree.rootId);
      if (!project) {
        for (const id of tree.members) { project = projectFor(id); if (project) break; }
      }
      tree.project = project ? { projId: project.projId, projName: project.projName } : { ...engine.UNASSIGNED };
      let rawEnv = (convs.get(tree.rootId) || {}).env;
      if (!rawEnv) {
        for (const id of tree.members) {
          const mEnv = (convs.get(id) || {}).env;
          if (mEnv) { rawEnv = mEnv; break; }
        }
      }
      const rootEnv = rawEnv === 'claude' ? 'claude' : 'antigravity';
      let parentHint = (project && project.parentHint) || null;
      if (!parentHint && tree.project.projId !== engine.UNASSIGNED.projId) {
        for (const id of tree.members) {
          const mp = projectFor(id);
          if (mp && mp.projId === tree.project.projId && mp.parentHint) {
            parentHint = mp.parentHint;
            break;
          }
        }
      }
      const analyzedTree = engine.analyzeTree(tree, analyzed, {
        baselines: effectiveBaselines,
        childTypeMap,
        envOf: (id) => (convs.get(id) || {}).env || 'ide',
        tier2Calibration: effectiveTier2Calibration,
      });
      analyzedTree.source = rootEnv;
      analyzedTree.projParentHint = parentHint;
      out.push(analyzedTree);
    }
    cache = { version, trees: out, analyzed };
    return cache;
  }

  function getTrees() { return analyzeAll().trees; }

  function query(filters = {}, mode = 3, opts = {}) {
    const filtered = engine.filterTrees(getTrees(), filters);
    return { ...engine.aggregate(filtered, mode, opts), trees: filtered.length };
  }

  function timeseries(filters = {}, mode = 3, o = {}) {
    const filtered = engine.filterTrees(getTrees(), filters);
    const pts = engine.chartPoints(filtered, mode, o);
    const startMs = Number.isFinite(o.startMs) ? o.startMs : filters.windowStartMs;
    const endMs = Number.isFinite(o.endMs) ? o.endMs : filters.windowEndMs;
    return engine.bucketTimeseries(pts, { startMs, endMs, bucketMs: o.bucketMs, reduce: mode === 4 ? 'max' : 'sum' });
  }

  function isReadTelemetryEvent(ev) {
    const kind = ev && ev.ev;
    return kind === 'confirm_read' || kind === 'deny_dup' || kind === 'deny_range';
  }

  function listConversations() {
    return [...convs.values()].map((e) => {
      const telList = telemetry.get(e.convId) || [];
      let readTelemetryEvents = 0;
      const readTelemetryTsMs = [];
      for (const item of telList) {
        if (!isReadTelemetryEvent(item)) continue;
        readTelemetryEvents += 1;
        const ts = engine.parseTsMs(item && item.ts);
        const finiteTs = Number.isFinite(ts) ? ts : engine.parseTsMs(item && item.tsMs);
        if (Number.isFinite(finiteTs)) readTelemetryTsMs.push(finiteTs);
      }
      readTelemetryTsMs.sort((a, b) => a - b);
      return {
        convId: e.convId,
        env: e.env,
        records: e.records.length,
        bytes: e.state.cursor,
        active: activeConvSet.has(e.convId),
        telemetryEvents: telList.length,
        readTelemetryEvents,
        readTelemetryTsMs,
      };
    });
  }

  function snapshot() {
    const trees = getTrees();
    const projects = new Map();
    for (const t of trees) projects.set(t.project.projId, t.project.projName);
    return {
      generatedAtMs: now(),
      version,
      conversations: convs.size,
      active: activeConvSet.size,
      trees: trees.length,
      projects: [...projects].map(([projId, projName]) => ({ projId, projName })),
    };
  }

  function getPricingConfig() {
    const copy = {};
    for (const [k, v] of Object.entries(pricingConfig.models)) {
      copy[k] = { ...v };
    }
    return { loaded: pricingConfig.loaded, models: copy };
  }

  return {
    start,
    stop,
    pollOnce,
    sweepOnce,
    ingestTelemetryOnce,
    getTrees,
    query,
    timeseries,
    listConversations,
    snapshot,
    isRunning: () => !stopped,
    getVersion: () => version,
    getActiveConvIds: () => [...activeConvSet],
    getTier2CalibrationStatus: () => ({ ...tier2CalibrationStatus }),
    getPricingConfig,
    getQuotaSnapshots: () => quotaSnapshots,
    hasWatcher: () => !!watcher,
    _readLines: readLines,
  };
}

module.exports = {
  CHUNK_BYTES,
  MAX_CARRY_BYTES,
  POLL_MS,
  SWEEP_MS,
  DEBOUNCE_MS,
  ACTIVE_WINDOW_MS,
  isSafeLocalPath,
  localIsSafeLocalPath,
  DEFAULT_QUOTA_SNAPSHOTS_FILE,
  MAX_QUOTA_SNAPSHOT_BYTES,
  MAX_QUOTA_SNAPSHOTS,
  normalizeClaudeWorkspace,
  loadPricingConfig,
  loadQuotaSnapshots,
  createIndexer,
  defaultBrainRoots,
  defaultClaudeProjectsRoots,
  defaultTelemetryDir,
};
