'use strict';
// Token Governor dashboard: lock-free incremental streaming indexer.
// - Never attaches fs.watch to brain/ roots (Windows ReadDirectoryChangesW
//   locks); only the telemetry directory is watched (50 ms debounce).
// - Active transcripts are lstat-polled every 1,500 ms; brain roots are
//   shallow-swept every 15,000 ms to discover/evict conversations.
// - Symlinks are rejected at every hop; reads are 64 KB chunked with an
//   8 MB per-line carry cap; the cursor advances only through the last LF.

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
const MAX_TELEMETRY_PER_CONV = 5000;
const MAX_DIR_CACHE = 4096;
const MAX_PATH_CHARS = 4096;
const CONV_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const TELEMETRY_FILE_RE = /^events-\d{4}-\d{2}\.jsonl$/;
const TRANSCRIPT_REL = ['.system_generated', 'logs', 'transcript_full.jsonl'];
const WIN_DOS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])$/i;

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

function createIndexer(options = {}) {
  const fs = options.fs || nodeFs;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const roots = normRoots(options.brainRoots);
  const telemetryDir = options.telemetryDir === undefined ? defaultTelemetryDir() : options.telemetryDir;
  const pollMs = options.pollMs || POLL_MS;
  const sweepMs = options.sweepMs || SWEEP_MS;
  const debounceMs = options.debounceMs || DEBOUNCE_MS;
  const activeWindowMs = options.activeWindowMs || ACTIVE_WINDOW_MS;
  const watchTelemetry = options.watchTelemetry !== false;
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const resolveIdentity = typeof options.resolveIdentity === 'function'
    ? options.resolveIdentity
    : (ws) => (tg ? tg.resolveSafeProjectIdentity(ws, { fs }) : { ...engine.UNASSIGNED });
  const inferWorkspace = typeof options.inferWorkspace === 'function' ? options.inferWorkspace : defaultInferWorkspace;
  const analyzeConv = typeof options.analyzeConversation === 'function'
    ? options.analyzeConversation
    : (records, opts) => engine.analyzeConversation(records, opts);
  const optBytesPerToken = (typeof options.bytesPerToken === 'number' && Number.isFinite(options.bytesPerToken) && options.bytesPerToken > 0)
    ? options.bytesPerToken
    : null;

  const convs = new Map(); // convId -> entry
  const activeConvSet = new Set();
  const telemetry = new Map(); // convId -> events[]
  const telemetryCursors = new Map(); // file -> { cursor, skipping }
  const telemetryLatestTs = new Map(); // convId -> max finite telemetry tsMs
  const telemetryVersions = new Map(); // convId -> integer version
  const analyzedCache = new Map(); // convId -> { key, value }
  const dirWorkspaceCache = new Map(); // normalized dir -> git root or ''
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
        if (summaries.length > 0) {
          const cal = engine.calibrateTier2(summaries);
          if (cal && cal.savingsRate > 0) return cal;
        }
      }
    }
    return null;
  }

  const effectiveTier2Calibration = options.tier2Calibration !== undefined
    ? options.tier2Calibration
    : loadDefaultTier2Calibration();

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

  // Chunked delta reader shared by transcripts and telemetry files.
  function readLines(file, state, size, onLine) {
    if (size < state.cursor) { state.cursor = 0; state.skipping = false; state.reset = true; }
    if (size <= state.cursor) return 0;
    let fd = null;
    let count = 0;
    try {
      fd = fs.openSync(file, 'r');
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

  function discover(root, convId) {
    if (convs.has(convId)) return convs.get(convId);
    const t = safeTranscript(root.path, convId);
    if (!t) return null;
    const entry = {
      convId,
      root: root.path,
      env: root.env,
      file: t.file,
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

  function ingestConv(entry) {
    const t = safeTranscript(entry.root, entry.convId);
    if (!t) return 0;
    entry.mtimeMs = Number(t.st.mtimeMs) || entry.mtimeMs;
    const size = Number(t.st.size) || 0;
    let truncated = false;
    if (size < entry.state.cursor) {
      entry.records = [];
      entry.state.cursor = 0;
      entry.state.skipping = false;
      truncated = true;
    }
    let n = readLines(t.file, entry.state, size, (line) => {
      const rec = parseJsonLine(line);
      if (rec) entry.records.push(rec);
    });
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
          if (e && e.root === root.path) {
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
    for (const id of [...convs.keys()]) {
      if (!seen.has(id)) {
        convs.delete(id);
        activeConvSet.delete(id);
        analyzedCache.delete(id);
        version++;
        changedSet.add(id);
      }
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
    if (changed.length) notify(changed);
    return changed;
  }

  function isWithinActiveWindow(t, e, id) {
    if (e && (t - e.mtimeMs <= activeWindowMs)) return true;
    if (e && Number.isFinite(e.reactivatedAtMs) && (t - e.reactivatedAtMs <= activeWindowMs)) return true;
    const telTs = telemetryLatestTs.get(id);
    if (Number.isFinite(telTs) && (t - telTs <= activeWindowMs)) return true;
    return false;
  }

  function refreshActiveChildren() {
    const t = now();
    for (const id of [...activeConvSet]) {
      const e = convs.get(id);
      if (!e) { activeConvSet.delete(id); continue; }
      if (!isWithinActiveWindow(t, e, id)) activeConvSet.delete(id);
    }
    // Discovered child subagents of active conversations stay active.
    for (const id of [...activeConvSet]) {
      const e = convs.get(id);
      if (!e) continue;
      for (const c of quickChildRefs(e)) if (convs.has(c)) activeConvSet.add(c);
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
    const prevActive = new Set(activeConvSet);
    const prevVersion = version;
    const changedSet = new Set();
    const tNow = now();
    for (const id of [...activeConvSet]) {
      const e = convs.get(id);
      if (!e) continue;
      const st = lstatSafe(e.file);
      if (!st || st.isSymbolicLink()) continue;
      if (Number(st.size) === e.state.cursor && Number(st.mtimeMs) === e.mtimeMs) continue;
      if (ingestConv(e) > 0) {
        e.reactivatedAtMs = tNow;
        changedSet.add(id);
        for (const c of quickChildRefs(e)) if (convs.has(c)) activeConvSet.add(c);
      }
    }
    if (!sameSet(prevActive, activeConvSet)) {
      for (const id of diffSetIds(prevActive, activeConvSet)) changedSet.add(id);
      if (version === prevVersion) version++;
    }
    const changed = [...changedSet];
    if (changed.length) notify(changed);
    return changed;
  }

  function ingestTelemetryOnce(opts = {}) {
    const silent = Boolean(opts && opts.silent);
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
        for (const root of roots) { if (discover(root, id)) break; }
      }
      const e = convs.get(id);
      if (e) {
        ingestConv(e);
        if (isWithinActiveWindow(tNow, e, id)) {
          activeConvSet.add(id);
          for (const c of quickChildRefs(e)) if (convs.has(c)) activeConvSet.add(c);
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
    if (onChange) { try { onChange(ids); } catch { /* ignore */ } }
  }

  async function backfill() {
    let i = 0;
    for (const root of roots) {
      const rs = lstatSafe(root.path);
      if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) continue;
      let dirents = [];
      try { dirents = fs.readdirSync(root.path, { withFileTypes: true }); } catch { continue; }
      for (const d of dirents) {
        if (stopped) return;
        if (!d.isDirectory() || d.isSymbolicLink() || !isValidConvId(d.name)) continue;
        const e = discover(root, d.name);
        if (e) ingestConv(e);
        if (++i % BACKFILL_YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
      }
    }
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    ingestTelemetryOnce({ silent: true });
    await backfill();
    if (stopped) return;
    startWatcher({ silent: true });
    refreshActiveChildren();
    pollTimer = setInterval(() => { if (!stopped) pollOnce(); }, pollMs);
    sweepTimer = setInterval(() => { if (!stopped) sweepOnce(); }, sweepMs);
    if (pollTimer.unref) pollTimer.unref();
    if (sweepTimer.unref) sweepTimer.unref();
    notify([...convs.keys()]);
  }

  function stop() {
    stopped = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
    convs.clear();
    activeConvSet.clear();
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
      const gitPath = path.join(dir, '.git');
      const g = isSafeLocalPath(gitPath) ? lstatSafe(gitPath) : null;
      if (g && !g.isSymbolicLink()) {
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
      const ws = findGitRootForDir(path.dirname(resolved));
      if (ws) counts.set(ws, (counts.get(ws) || 0) + 1);
    }
    let best = '';
    let bestN = 0;
    for (const [d, n] of counts) if (n > bestN) { best = d; bestN = n; }
    return best;
  }

  function projectFor(convId) {
    const evs = telemetry.get(convId) || [];
    for (let i = evs.length - 1; i >= 0; i--) {
      const ev = evs[i];
      if (typeof ev.projId === 'string' && ev.projId && ev.projId !== 'unassigned' && typeof ev.projName === 'string') {
        return { projId: ev.projId, projName: ev.projName, source: 'telemetry' };
      }
    }
    const e = convs.get(convId);
    if (!e) return null;
    if (e.inferredProjVersion === e.version) return e.inferredProj;
    const paths = [];
    for (const r of e.records) {
      if (r && r.type === 'PLANNER_RESPONSE' && Array.isArray(r.tool_calls)) {
        for (const c of r.tool_calls) {
          const a = c && c.args;
          if (a && (typeof a.Path === 'string' || typeof a.AbsolutePath === 'string')) paths.push(a.Path || a.AbsolutePath);
        }
      }
    }
    let inferred = null;
    if (paths.length > 0) {
      const ws = inferWorkspace(paths);
      if (ws && isSafeLocalPath(ws)) {
        const id = resolveIdentity(ws);
        if (id && id.projId && id.projId !== 'unassigned') {
          inferred = { projId: id.projId, projName: id.projName, source: 'inferred' };
        }
      }
    }
    e.inferredProj = inferred;
    e.inferredProjVersion = e.version;
    return inferred;
  }

  function analyzeAll() {
    if (cache.version === version && cache.trees) return cache;
    const ids = [...convs.keys()];
    const childMap = new Map();
    for (const id of ids) childMap.set(id, quickChildRefs(convs.get(id)).filter((c) => convs.has(c)));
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
      const st = childTypeMap.get(id);
      if (st && !a.subType) analyzed.set(id, { ...a, subType: st });
    }
    let effectiveBaselines;
    if (options.baselines !== undefined) {
      effectiveBaselines = options.baselines;
    } else {
      const buckets = {
        ide: { research: [], self: [] },
        cli: { research: [], self: [] },
      };
      for (const id of ids) {
        const e = convs.get(id);
        const a = analyzed.get(id);
        if (!e || !a || !(a.turn1Ctx > 0)) continue;
        const st = childTypeMap.get(id) || a.subType || null;
        if (st !== 'research' && st !== 'self') continue;
        const envKey = e.env === 'cli' ? 'cli' : 'ide';
        buckets[envKey][st].push(a.turn1Ctx);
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
      };
    }
    const out = [];
    for (const tree of trees) {
      let project = projectFor(tree.rootId);
      if (!project) {
        for (const id of tree.members) { project = projectFor(id); if (project) break; }
      }
      tree.project = project ? { projId: project.projId, projName: project.projName } : { ...engine.UNASSIGNED };
      out.push(engine.analyzeTree(tree, analyzed, {
        baselines: effectiveBaselines,
        childTypeMap,
        envOf: (id) => (convs.get(id) || {}).env || 'ide',
        tier2Calibration: effectiveTier2Calibration,
      }));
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
      for (const item of telList) {
        if (isReadTelemetryEvent(item)) readTelemetryEvents += 1;
      }
      return {
        convId: e.convId,
        env: e.env,
        records: e.records.length,
        bytes: e.state.cursor,
        active: activeConvSet.has(e.convId),
        telemetryEvents: telList.length,
        readTelemetryEvents,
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
  createIndexer,
  defaultBrainRoots,
  defaultTelemetryDir,
};
