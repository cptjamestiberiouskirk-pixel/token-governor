'use strict';
// Token Governor dashboard: hardened 127.0.0.1 HTTP + SSE server.
// Zero npm dependencies, Node 22+ CommonJS, pure ASCII.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const engine = require('./savings-engine');
const { createIndexer } = require('./indexer');

const DEFAULT_PORT = 47821;
const DEFAULT_MAX_SSE_CLIENTS = 16;
const DEFAULT_PING_MS = 15000;
const DEFAULT_VERSION_POLL_MS = 100;
const MAX_BUCKETS = engine.MAX_BUCKETS;
const ONE_HOUR_MS = 3600000;
const ONE_DAY_MS = 86400000;
const MAX_GATE_HEALTH = 50;
const GATE_HEALTH_TAG_ORDER = Object.freeze(['FIREWALL', 'DELEGATE', 'OVER_DELEGATE', 'RETRY_TAX', 'DENY_DUP']);

const FIREWALL_COLD_MAX = 60000;
const FIREWALL_DELEGATE_MIN = 80000;
const FIREWALL_CEILING = engine.PEAK_CEILING;

const WINDOW_PRESETS = Object.freeze({
  '15m': 15 * 60000,
  '1h': ONE_HOUR_MS,
  '6h': 6 * ONE_HOUR_MS,
  '24h': ONE_DAY_MS,
  '7d': 7 * ONE_DAY_MS,
  '30d': 30 * ONE_DAY_MS,
});

const BUCKET_PRESETS = Object.freeze({
  '1m': 60000,
  '5m': 5 * 60000,
  '15m': 15 * 60000,
  '1h': ONE_HOUR_MS,
  '6h': 6 * ONE_HOUR_MS,
  '1d': ONE_DAY_MS,
  '7d': 7 * ONE_DAY_MS,
});

const BUCKET_STEPS = Object.freeze([
  60000,
  5 * 60000,
  15 * 60000,
  ONE_HOUR_MS,
  6 * ONE_HOUR_MS,
  ONE_DAY_MS,
  7 * ONE_DAY_MS,
]);

const STATIC_ASSETS = Object.freeze({
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/stage-webgl.js': { file: 'stage-webgl.js', type: 'application/javascript; charset=utf-8' },
});

const CSP_HEADER =
  "default-src 'none'; script-src 'self'; style-src-elem 'self'; style-src-attr 'unsafe-inline'; " +
  "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': CSP_HEADER,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
});

const COHORT_ALLOW = new Set(['governed', 'has_reads', 'all', 'cold', 'deep', 'v0.2.0', 'backfill']);
const DURATION_ALLOW = new Set(['all', 'lt1m', '1to5m', '5to20m', 'gt20m']);

function safeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const da = crypto.createHash('sha256').update(a, 'utf8').digest();
  const db = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

function parseCookies(cookieHeader) {
  const out = [];
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    out.push({ name, value });
  }
  return out;
}

function hasValidSessionCookie(cookieHeader, cookieName, cookieSecret) {
  for (const entry of parseCookies(cookieHeader)) {
    if (entry.name === cookieName && safeEquals(entry.value, cookieSecret)) return true;
  }
  return false;
}

function hasValidBearer(authHeader, launchToken) {
  if (typeof authHeader !== 'string') return false;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!m) return false;
  return safeEquals(m[1].trim(), launchToken);
}

function isBlockedFetchSite(req) {
  const raw = req && req.headers ? req.headers['sec-fetch-site'] : '';
  const sfs = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return sfs === 'cross-site' || sfs === 'same-site';
}

function hasSuspiciousRawPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) return true;
  const q = rawUrl.indexOf('?');
  const h = rawUrl.indexOf('#');
  let end = rawUrl.length;
  if (q >= 0 && q < end) end = q;
  if (h >= 0 && h < end) end = h;
  const rawPath = rawUrl.slice(0, end);
  if (/\\|\0|%00|%2e|%2f|%5c/i.test(rawPath)) return true;
  if (rawPath.includes('..')) return true;
  return false;
}

function cleanZero(n) {
  if (!Number.isFinite(n)) return 0;
  return Object.is(n, -0) || Math.abs(n) < 1e-12 ? 0 : n;
}

function safeProjId(id) {
  if (typeof id !== 'string') return engine.UNASSIGNED.projId;
  const s = id.trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(s) ? s : engine.UNASSIGNED.projId;
}

function safeProjName(name) {
  if (typeof name !== 'string') return engine.UNASSIGNED.projName;
  const s = name.trim();
  if (!s) return engine.UNASSIGNED.projName;
  if (s === engine.UNASSIGNED.projName) return s;
  if (/[\\:]|^\s*\/|\/[^\s]|^\.\.|\.\.\/|[\x00-\x1f]/.test(s)) {
    return engine.UNASSIGNED.projName;
  }
  return s.slice(0, 80);
}

function firewallZoneFor(tokens) {
  const n = Number.isFinite(tokens) ? tokens : 0;
  if (n >= FIREWALL_CEILING) return 'FIREWALL';
  if (n >= FIREWALL_DELEGATE_MIN) return 'DELEGATE';
  if (n >= FIREWALL_COLD_MAX) return 'WARM';
  return 'COLD';
}

function snapBucketStep(ms) {
  const target = Math.max(60000, Math.ceil(Number.isFinite(ms) ? ms : 60000));
  for (const step of BUCKET_STEPS) {
    if (step >= target) return step;
  }
  const week = BUCKET_STEPS[BUCKET_STEPS.length - 1];
  return Math.ceil(target / week) * week;
}

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return 0;
  if (n === 1) return sortedAsc[0];
  const idx = (n - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
}

function isReadTierEvent(e) {
  const tier = e && e.tier;
  return tier === '1a' || tier === '1b' || tier === '1c';
}

function estimateTreeReadCount(tree, convById) {
  if (Number.isFinite(tree && tree.readCount)) {
    return Math.max(0, Math.floor(tree.readCount));
  }
  const txReads = Number.isFinite(tree && tree.transcriptReadCount)
    ? Math.max(0, Math.floor(tree.transcriptReadCount))
    : 0;
  let telCount = 0;
  for (const id of Array.isArray(tree && tree.members) ? tree.members : []) {
    const c = convById && convById.get(id);
    if (!c) continue;
    const rawTel = Number.isFinite(c.readTelemetryEvents)
      ? Math.max(0, Math.floor(c.readTelemetryEvents))
      : (Number.isFinite(c.telemetryEvents) ? Math.max(0, Math.floor(c.telemetryEvents)) : 0);
    telCount += rawTel;
  }
  let readEvCount = 0;
  let anyReadTier = false;
  for (const e of Array.isArray(tree && tree.events) ? tree.events : []) {
    if (isReadTierEvent(e)) {
      anyReadTier = true;
      if (e.tier === '1c' || e.uncached > 0) readEvCount += 1;
    }
  }
  if (anyReadTier && readEvCount === 0) readEvCount = 1;
  return Math.max(txReads, telCount, readEvCount);
}

function treeHasReads(tree, convById) {
  if (Number.isFinite(tree && tree.readCount)) return Math.floor(tree.readCount) >= 1;
  const est = estimateTreeReadCount(tree, convById);
  if (est >= 1) return true;
  return Array.isArray(tree && tree.events) && tree.events.some(isReadTierEvent);
}

function isGuidedEvent(e) {
  return Boolean(e && e.tier === '1b' && !e.enforced);
}

function applyTierToFiltered(filtered, tier) {
  if (tier !== 'causal') return filtered;
  return filtered.map((f) => ({
    tree: f.tree,
    turns: f.turns,
    events: Array.isArray(f.events) ? f.events.filter((e) => !isGuidedEvent(e)) : [],
  }));
}

function resolveTreeSource(tree, convById) {
  if (tree && (tree.source === 'claude' || tree.source === 'antigravity')) {
    return tree.source;
  }
  if (convById && tree) {
    const rootConv = tree.rootId ? convById.get(tree.rootId) : null;
    if (rootConv && typeof rootConv.env === 'string' && rootConv.env) {
      return rootConv.env === 'claude' ? 'claude' : 'antigravity';
    }
    for (const id of Array.isArray(tree.members) ? tree.members : []) {
      const mc = convById.get(id);
      if (mc && typeof mc.env === 'string' && mc.env) {
        return mc.env === 'claude' ? 'claude' : 'antigravity';
      }
    }
  }
  return 'antigravity';
}

function scopeTreesByProjectsAndSource(allTrees, convById, params) {
  const projSet = params && Array.isArray(params.projects) && params.projects.length
    ? new Set(params.projects)
    : null;
  const wantSource = params && (params.source === 'antigravity' || params.source === 'claude')
    ? params.source
    : 'all';
  if (!projSet && wantSource === 'all') return allTrees;
  return allTrees.filter((t) => {
    if (projSet) {
      const pid = safeProjId(t && t.project && t.project.projId);
      if (!projSet.has(pid)) return false;
    }
    if (wantSource !== 'all') {
      if (resolveTreeSource(t, convById) !== wantSource) return false;
    }
    return true;
  });
}

function formatProjLabel(projName, suffix) {
  if (!suffix) return safeProjName(projName);
  const maxBase = Math.max(1, 80 - suffix.length);
  const base = projName.length > maxBase ? projName.slice(0, maxBase).trimEnd() : projName;
  const candidate = (base + suffix).slice(0, 80);
  const safe = safeProjName(candidate);
  return safe === engine.UNASSIGNED.projName && projName !== engine.UNASSIGNED.projName
    ? safeProjName(projName)
    : safe;
}

function buildProjectMetaMap(allTrees, convById) {
  const raw = new Map();
  for (const t of Array.isArray(allTrees) ? allTrees : []) {
    const projId = safeProjId(t && t.project && t.project.projId);
    const projName = safeProjName(t && t.project && t.project.projName);
    const src = resolveTreeSource(t, convById);
    const rawHint = (t && typeof t.projParentHint === 'string') ? t.projParentHint.trim() : '';
    const cleanHint = (rawHint && rawHint !== '.' && rawHint !== '..' && !/[\\:/]|[\x00-\x1f]/.test(rawHint))
      ? rawHint.slice(0, 24)
      : '';
    let entry = raw.get(projId);
    if (!entry) {
      entry = { projId, projName, parentHint: cleanHint, sourcesSet: new Set([src]) };
      raw.set(projId, entry);
    } else {
      entry.sourcesSet.add(src);
      if (!entry.parentHint && cleanHint) entry.parentHint = cleanHint;
    }
  }

  const byName = new Map();
  for (const entry of raw.values()) {
    entry.sources = ['antigravity', 'claude'].filter((s) => entry.sourcesSet.has(s));
    if (entry.sources.length === 0) entry.sources.push('antigravity');
    if (entry.projId === engine.UNASSIGNED.projId || entry.projName === engine.UNASSIGNED.projName) {
      entry.projLabel = entry.projName;
      continue;
    }
    if (!byName.has(entry.projName)) byName.set(entry.projName, []);
    byName.get(entry.projName).push(entry);
  }

  for (const group of byName.values()) {
    if (group.length <= 1) {
      if (group[0]) group[0].projLabel = group[0].projName;
      continue;
    }
    const hintCounts = new Map();
    for (const e of group) {
      if (e.parentHint) hintCounts.set(e.parentHint, (hintCounts.get(e.parentHint) || 0) + 1);
    }
    for (const e of group) {
      if (e.parentHint && hintCounts.get(e.parentHint) === 1) {
        e.projLabel = formatProjLabel(e.projName, ' (' + e.parentHint + ')');
        continue;
      }
      if (e.sources.length === 1) {
        const sole = e.sources[0];
        const disjoint = group.every((other) => other === e || !other.sources.includes(sole));
        if (disjoint) {
          const hostLabel = sole === 'claude' ? 'Claude' : 'Antigravity';
          e.projLabel = formatProjLabel(e.projName, ' (' + hostLabel + ')');
          continue;
        }
      }
      if (e.parentHint) {
        e.projLabel = formatProjLabel(e.projName, ' (' + e.parentHint + ' #' + e.projId.slice(0, 4) + ')');
      } else {
        e.projLabel = formatProjLabel(e.projName, ' (#' + e.projId.slice(0, 6) + ')');
      }
    }
    const labelCounts = new Map();
    for (const e of group) labelCounts.set(e.projLabel, (labelCounts.get(e.projLabel) || 0) + 1);
    for (const e of group) {
      if (labelCounts.get(e.projLabel) > 1) {
        e.projLabel = formatProjLabel(e.projName, ' (#' + e.projId.slice(0, 6) + ')');
      }
    }
  }

  const out = new Map();
  for (const [pid, entry] of raw.entries()) {
    out.set(pid, {
      projId: entry.projId,
      projName: entry.projName,
      projLabel: entry.projLabel || entry.projName,
      sources: entry.sources,
    });
  }
  return out;
}

const indexerMetaCache = new WeakMap();

function getIndexerDerived(indexer) {
  const allTrees = indexer.getTrees();
  const ver = typeof indexer.getVersion === 'function' ? indexer.getVersion() : null;
  const canCache = Boolean(indexer && (typeof indexer === 'object' || typeof indexer === 'function'));
  if (canCache) {
    const cached = indexerMetaCache.get(indexer);
    if (cached && cached.version === ver && cached.allTrees === allTrees) {
      return cached;
    }
  }
  const convList = typeof indexer.listConversations === 'function' ? indexer.listConversations() : [];
  const convById = new Map();
  for (const c of convList) convById.set(c.convId, c);
  const projMetaMap = buildProjectMetaMap(allTrees, convById);
  const globalGovernedTrees = allTrees.reduce((s, t) => s + (t && t.isGoverned ? 1 : 0), 0);
  const entry = {
    version: ver,
    allTrees,
    convList,
    convById,
    projMetaMap,
    globalGovernedTrees,
  };
  if (canCache) indexerMetaCache.set(indexer, entry);
  return entry;
}

const peakCacheByIndexer = new WeakMap();

function getPeakCacheBucket(indexer) {
  if (!indexer || (typeof indexer !== 'object' && typeof indexer !== 'function')) {
    return null;
  }
  const ver = typeof indexer.getVersion === 'function' ? indexer.getVersion() : null;
  let bucket = peakCacheByIndexer.get(indexer);
  if (!bucket || bucket.version !== ver || bucket.map.size > 16384 || bucket.splitMap.size > 16384) {
    bucket = { version: ver, map: new Map(), splitMap: new Map() };
    peakCacheByIndexer.set(indexer, bucket);
  }
  return bucket;
}

function buildPeakBaseKey(f, turns, events, startMs, endMs, isBoundedWindow) {
  const tree = f && f.tree;
  const rootId = tree && tree.rootId ? tree.rootId : '';
  const treeTurns = Array.isArray(tree && tree.turns) ? tree.turns : null;
  const fullTurns = !!(treeTurns && turns.length === treeTurns.length);
  const treeEvents = Array.isArray(tree && tree.events) ? tree.events : null;
  const fullEvents = !!(treeEvents && events.length === treeEvents.length);
  const whollyInWindow = fullTurns && fullEvents && (
    !isBoundedWindow ||
    (Number.isFinite(tree.startMs) && Number.isFinite(tree.endMs) && tree.startMs >= startMs && tree.endMs <= endMs)
  );
  if (whollyInWindow) return 'full|' + rootId;
  return 'clip|' + rootId + '|' + startMs + '|' + endMs + '|' + turns.length + '|' + events.length;
}

function getPeakDetails(indexer, f, startMs, endMs, excludeGuided, isBoundedWindow, bucketArg, baseKeyArg) {
  const turns = Array.isArray(f && f.turns) ? f.turns : [];
  const events = Array.isArray(f && f.events) ? f.events : [];
  const compute = () => {
    const evs = (excludeGuided && events.some(isGuidedEvent))
      ? events.filter((e) => !isGuidedEvent(e))
      : events;
    return engine.peakDetailsForTree(turns, evs);
  };
  const bucket = bucketArg !== undefined ? bucketArg : getPeakCacheBucket(indexer);
  if (!bucket) return compute();
  const baseKey = baseKeyArg || buildPeakBaseKey(f, turns, events, startMs, endMs, isBoundedWindow);
  const key = baseKey + '|' + (excludeGuided ? 'c' : 'v');
  if (bucket.map.has(key)) return bucket.map.get(key);
  const val = compute();
  bucket.map.set(key, val);
  return val;
}

function getMode4SplitForTree(indexer, f, startMs, endMs, tier, isBoundedWindow) {
  const excludeGuided = tier === 'causal';
  const turns = Array.isArray(f && f.turns) ? f.turns : [];
  const events = Array.isArray(f && f.events) ? f.events : [];
  const bucket = getPeakCacheBucket(indexer);
  let baseKey = '';
  let splitKey = '';
  if (bucket) {
    baseKey = buildPeakBaseKey(f, turns, events, startMs, endMs, isBoundedWindow);
    splitKey = 's|' + (excludeGuided ? 'c' : 'v') + '|' + baseKey;
    if (bucket.splitMap.has(splitKey)) return bucket.splitMap.get(splitKey);
  }
  const full = getPeakDetails(indexer, f, startMs, endMs, excludeGuided, isBoundedWindow, bucket, baseKey);
  let result;
  if (excludeGuided || !events.some(isGuidedEvent)) {
    result = { full, enforcedDelta: full.deltaPeak, guidedDelta: 0 };
  } else {
    const enf = getPeakDetails(indexer, f, startMs, endMs, true, isBoundedWindow, bucket, baseKey);
    const enforcedDelta = Math.min(full.deltaPeak, enf.deltaPeak);
    const guidedDelta = Math.max(0, full.deltaPeak - enforcedDelta);
    result = { full, enforcedDelta, guidedDelta };
  }
  if (bucket) bucket.splitMap.set(splitKey, result);
  return result;
}

function estimateFilteredReadCount(f, convById, startMs, endMs, isBoundedWindow) {
  const tree = f && f.tree;
  if (!isBoundedWindow) return estimateTreeReadCount(tree, convById);
  if (Number.isFinite(tree && tree.readCount)) {
    return Math.max(0, Math.floor(tree.readCount));
  }
  const allTurnsMatched = Array.isArray(f && f.turns) &&
    Array.isArray(tree && tree.turns) &&
    f.turns.length === tree.turns.length;

  const hasTxTs = Array.isArray(tree && tree.transcriptReadTsMs);
  let txInWin = 0;
  if (hasTxTs) {
    for (const ts of tree.transcriptReadTsMs) {
      if (Number.isFinite(ts) && ts >= startMs && ts <= endMs) txInWin += 1;
    }
  } else if (allTurnsMatched && Number.isFinite(tree && tree.transcriptReadCount)) {
    txInWin = Math.max(0, Math.floor(tree.transcriptReadCount));
  }

  let hasTelTs = false;
  let telInWin = 0;
  for (const id of Array.isArray(tree && tree.members) ? tree.members : []) {
    const c = convById && convById.get(id);
    if (!c) continue;
    if (Array.isArray(c.readTelemetryTsMs)) {
      hasTelTs = true;
      for (const ts of c.readTelemetryTsMs) {
        if (Number.isFinite(ts) && ts >= startMs && ts <= endMs) telInWin += 1;
      }
    } else if (allTurnsMatched) {
      const rawTel = Number.isFinite(c.readTelemetryEvents)
        ? Math.max(0, Math.floor(c.readTelemetryEvents))
        : (Number.isFinite(c.telemetryEvents) ? Math.max(0, Math.floor(c.telemetryEvents)) : 0);
      telInWin += rawTel;
    }
  }

  if (hasTxTs || hasTelTs) {
    return Math.max(txInWin, telInWin);
  }

  let evInWin = 0;
  for (const e of Array.isArray(f && f.events) ? f.events : []) {
    if (isReadTierEvent(e) && (e.tier === '1c' || e.uncached > 0)) {
      evInWin += 1;
    }
  }
  return Math.max(txInWin, telInWin, evInWin);
}

function inWindowDurationMs(turns) {
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const u of Array.isArray(turns) ? turns : []) {
    if (Number.isFinite(u && u.tsMs)) {
      if (u.tsMs < minTs) minTs = u.tsMs;
      if (u.tsMs > maxTs) maxTs = u.tsMs;
    }
  }
  return Number.isFinite(minTs) && Number.isFinite(maxTs) ? Math.max(0, maxTs - minTs) : 0;
}

function parseQueryParams(searchParams) {
  const sp = searchParams || new URLSearchParams();
  const rawMode = Number(sp.get('mode'));
  const mode = (Number.isInteger(rawMode) && rawMode >= 1 && rawMode <= 4) ? rawMode : 1;

  const rawTier = (sp.get('tier') || '').trim().toLowerCase();
  const tier = (rawTier === 'all' || rawTier === 'causal') ? rawTier : 'verified';

  const rawSource = (sp.get('source') || '').trim().toLowerCase();
  const source = (rawSource === 'antigravity' || rawSource === 'claude') ? rawSource : 'all';

  const rawCw = (sp.get('cachedWeight') || '').trim();
  const cachedWeight = rawCw === '0.25' ? 0.25 : 0.1;

  const rawCohort = (sp.get('cohort') || '').trim().toLowerCase();
  const cohort = COHORT_ALLOW.has(rawCohort) ? rawCohort : 'has_reads';

  const rawDuration = (sp.get('duration') || '').trim().toLowerCase();
  const duration = DURATION_ALLOW.has(rawDuration) ? rawDuration : 'all';

  const rawDepth = (sp.get('depth') || '').trim().toLowerCase();
  let depth = 'all';
  if (rawDepth === 'cold' || rawDepth === '1-5') depth = 'cold';
  else if (rawDepth === 'deep' || rawDepth === '6+') depth = 'deep';

  const rawProjects = (sp.get('projects') || '').trim();
  const projects = (!rawProjects || rawProjects.toLowerCase() === 'all')
    ? []
    : rawProjects.split(',').map((s) => s.trim()).filter(Boolean);

  const rawWindow = (sp.get('window') || '').trim().toLowerCase();
  const windowName = (rawWindow === 'all' || Object.prototype.hasOwnProperty.call(WINDOW_PRESETS, rawWindow))
    ? rawWindow
    : 'all';

  const rawStartMs = sp.has('startMs') && (sp.get('startMs') || '').trim() !== '' ? sp.get('startMs').trim() : null;
  const rawEndMs = sp.has('endMs') && (sp.get('endMs') || '').trim() !== '' ? sp.get('endMs').trim() : null;
  const rawBucket = (sp.get('bucket') || '').trim().toLowerCase();
  const rawBucketMs = sp.has('bucketMs') && (sp.get('bucketMs') || '').trim() !== '' ? sp.get('bucketMs').trim() : null;

  const rawOw = Number((sp.get('outputWeight') || '').trim());
  const outputWeight = (rawOw === 3 || rawOw === 5) ? rawOw : 1;

  const rawCww = Number((sp.get('cacheWriteWeight') || '').trim());
  const cacheWriteWeight = (rawCww === 1.25 || rawCww === 2) ? rawCww : 1;

  const rawEvent = (sp.get('event') || '').trim().toUpperCase();
  const event = GATE_HEALTH_TAG_ORDER.includes(rawEvent) ? rawEvent : '';

  const rawLimitStr = sp.has('limit') ? (sp.get('limit') || '').trim() : '';
  const rawLimitNum = rawLimitStr !== '' ? Number(rawLimitStr) : NaN;
  const limit = Number.isFinite(rawLimitNum)
    ? Math.max(1, Math.min(200, Math.floor(rawLimitNum)))
    : 100;

  return {
    mode,
    tier,
    includeTier2: tier === 'all',
    excludeGuided: tier === 'causal',
    source,
    cachedWeight,
    outputWeight,
    cacheWriteWeight,
    event,
    limit,
    cohort,
    duration,
    depth,
    projects,
    window: windowName,
    rawStartMs,
    rawEndMs,
    rawBucket,
    rawBucketMs,
  };
}

function stage1FilterTrees(trees, convById, params, opts = {}) {
  const applyPerWindowMetrics = opts.applyPerWindowMetrics !== false;
  const projSet = params.projects.length ? new Set(params.projects) : null;
  const wantSource = (params.source === 'antigravity' || params.source === 'claude') ? params.source : 'all';
  return trees.filter((t) => {
    const pid = safeProjId(t.project && t.project.projId);
    if (projSet && !projSet.has(pid)) return false;
    if (wantSource !== 'all' && resolveTreeSource(t, convById) !== wantSource) return false;

    if (params.cohort === 'governed') {
      if (!t.isGoverned) return false;
    } else if (params.cohort === 'v0.2.0' || params.cohort === 'backfill') {
      if (t.cohort !== params.cohort) return false;
    } else if (applyPerWindowMetrics) {
      if (params.cohort === 'has_reads') {
        if (!treeHasReads(t, convById)) return false;
      } else if (params.cohort === 'cold') {
        if (!(t.turnCount <= 5)) return false;
      } else if (params.cohort === 'deep') {
        if (!(t.turnCount >= 6)) return false;
      }
    }

    if (applyPerWindowMetrics) {
      if (params.depth === 'cold' && !(t.turnCount <= 5)) return false;
      if (params.depth === 'deep' && !(t.turnCount >= 6)) return false;

      const dur = Number.isFinite(t.durationMs) ? t.durationMs : 0;
      if (params.duration === 'lt1m' && !(dur < 60000)) return false;
      if (params.duration === '1to5m' && !(dur >= 60000 && dur < 300000)) return false;
      if (params.duration === '5to20m' && !(dur >= 300000 && dur <= 1200000)) return false;
      if (params.duration === 'gt20m' && !(dur > 1200000)) return false;
    }

    return true;
  });
}

function resolveTimeWindow(params, trees, nowMs) {
  const safeNow = Math.max(0, Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now()));
  const maxAllowed = safeNow + ONE_DAY_MS;
  let minObserved = Infinity;
  let maxObserved = -Infinity;
  for (const t of trees) {
    for (const u of Array.isArray(t.turns) ? t.turns : []) {
      if (Number.isFinite(u.tsMs)) {
        if (u.tsMs < minObserved) minObserved = u.tsMs;
        if (u.tsMs > maxObserved) maxObserved = u.tsMs;
      }
    }
  }

  let startMs;
  let endMs;
  if (params.rawStartMs !== null || params.rawEndMs !== null) {
    const parsedEnd = params.rawEndMs !== null ? Number(params.rawEndMs) : safeNow;
    const rawEnd = Number.isFinite(parsedEnd) ? parsedEnd : safeNow;
    endMs = Math.min(maxAllowed, Math.max(0, Math.floor(rawEnd)));

    const fallbackStart = Number.isFinite(minObserved)
      ? Math.min(endMs, Math.max(0, Math.floor(minObserved)))
      : Math.max(0, endMs - ONE_HOUR_MS);
    const parsedStart = params.rawStartMs !== null ? Number(params.rawStartMs) : fallbackStart;
    const rawStart = Number.isFinite(parsedStart) ? parsedStart : fallbackStart;
    startMs = Math.min(endMs, Math.max(0, Math.floor(rawStart)));
  } else if (params.window !== 'all' && Object.prototype.hasOwnProperty.call(WINDOW_PRESETS, params.window)) {
    endMs = Math.min(maxAllowed, safeNow);
    startMs = Math.max(0, endMs - WINDOW_PRESETS[params.window]);
  } else if (Number.isFinite(minObserved)) {
    const hi = Number.isFinite(maxObserved) ? Math.max(safeNow, maxObserved) : safeNow;
    endMs = Math.min(maxAllowed, Math.max(0, Math.floor(hi)));
    startMs = Math.min(endMs, Math.max(0, Math.floor(minObserved)));
  } else {
    endMs = safeNow;
    startMs = Math.max(0, endMs - ONE_HOUR_MS);
  }

  return { startMs, endMs };
}

function filterDataset(indexer, params, nowMs) {
  const { allTrees, convList, convById, projMetaMap, globalGovernedTrees } = getIndexerDerived(indexer);
  const isBoundedWindow = params.window !== 'all' || params.rawStartMs !== null || params.rawEndMs !== null;
  const scopedTrees = scopeTreesByProjectsAndSource(allTrees, convById, params);
  const preStage = stage1FilterTrees(allTrees, convById, params, { applyPerWindowMetrics: !isBoundedWindow });
  const windowBasis = preStage.length > 0 ? preStage : (scopedTrees.length > 0 ? scopedTrees : allTrees);
  const { startMs, endMs } = resolveTimeWindow(params, windowBasis, nowMs);
  let filtered = engine.filterTrees(preStage, { windowStartMs: startMs, windowEndMs: endMs });
  if (isBoundedWindow) {
    filtered = filtered.filter((f) => {
      if (params.cohort === 'has_reads') {
        if (estimateFilteredReadCount(f, convById, startMs, endMs, true) < 1) return false;
      } else if (params.cohort === 'cold') {
        if (!(f.turns.length <= 5)) return false;
      } else if (params.cohort === 'deep') {
        if (!(f.turns.length >= 6)) return false;
      }
      if (params.depth === 'cold' && !(f.turns.length <= 5)) return false;
      if (params.depth === 'deep' && !(f.turns.length >= 6)) return false;
      if (params.duration !== 'all') {
        const dur = inWindowDurationMs(f.turns);
        if (params.duration === 'lt1m' && !(dur < 60000)) return false;
        if (params.duration === '1to5m' && !(dur >= 60000 && dur < 300000)) return false;
        if (params.duration === '5to20m' && !(dur >= 300000 && dur <= 1200000)) return false;
        if (params.duration === 'gt20m' && !(dur > 1200000)) return false;
      }
      return true;
    });
  }
  return { allTrees, convList, convById, projMetaMap, globalGovernedTrees, filtered, startMs, endMs, isBoundedWindow };
}

function splitVerifiedDirect(verifiedTokens, rawEnfSum, rawGuiSum) {
  const ver = cleanZero(Math.max(0, Number(verifiedTokens) || 0));
  if (!(ver > 0)) return { enforcedDirectTokens: 0, guidedDirectTokens: 0 };
  const rawEnf = Math.max(0, Number(rawEnfSum) || 0);
  const rawGui = Math.max(0, Number(rawGuiSum) || 0);
  const rawSum = rawEnf + rawGui;
  if (!(rawSum > 0)) return { enforcedDirectTokens: 0, guidedDirectTokens: 0 };
  const enforcedDirectTokens = Math.abs(rawSum - ver) < 1e-12
    ? cleanZero(Math.min(ver, rawEnf))
    : cleanZero(Math.min(ver, ver * (rawEnf / rawSum)));
  const guidedDirectTokens = cleanZero(Math.max(0, ver - enforcedDirectTokens));
  return { enforcedDirectTokens, guidedDirectTokens };
}

function decomposeEvents(events, mode, cw, tier2Tokens, includeTier2) {
  let posSum = 0;
  let enforcedPosSum = 0;
  let guidedPosSum = 0;
  let penSum = 0;
  for (const e of events) {
    const v = engine.savedValue(e, mode, cw);
    if (e.tier === '1c' || e.tier === '1e') {
      penSum += v;
    } else {
      posSum += v;
      if (isGuidedEvent(e)) guidedPosSum += v;
      else enforcedPosSum += v;
    }
  }
  const verifiedTokens = cleanZero(posSum >= 0 ? posSum : 0);
  const { enforcedDirectTokens, guidedDirectTokens } = splitVerifiedDirect(verifiedTokens, enforcedPosSum, guidedPosSum);
  const negativeTokens = cleanZero(posSum >= 0 ? penSum : penSum + posSum);
  const calibratedTokens = cleanZero(includeTier2 ? Math.max(0, Number(tier2Tokens) || 0) : 0);
  const netSavedTokens = cleanZero(verifiedTokens + calibratedTokens + negativeTokens);
  return {
    verifiedTokens,
    enforcedDirectTokens,
    guidedDirectTokens,
    calibratedTokens,
    negativeTokens,
    netSavedTokens,
  };
}

function summarizeGroup(groupFiltered, projId, projName, params, convById, ctxOpts = {}) {
  const { mode, cachedWeight, includeTier2 } = params;
  let readCount = 0;
  const perTreeVals = [];

  if (mode === 4) {
    let dSum = 0;
    let cfSum = 0;
    let actualPeakSum = 0;
    let enforcedSum = 0;
    let guidedSum = 0;
    for (const f of groupFiltered) {
      readCount += estimateFilteredReadCount(f, convById, ctxOpts.startMs, ctxOpts.endMs, ctxOpts.isBoundedWindow);
      const split = getMode4SplitForTree(ctxOpts.indexer, f, ctxOpts.startMs, ctxOpts.endMs, params.tier, ctxOpts.isBoundedWindow);
      dSum += split.full.deltaPeak;
      cfSum += split.full.cfPeak;
      actualPeakSum += split.full.actualPeak;
      enforcedSum += split.enforcedDelta;
      guidedSum += split.guidedDelta;
      perTreeVals.push(split.full.deltaPeak);
    }
    perTreeVals.sort((a, b) => a - b);
    const p50Tokens = cleanZero(percentile(perTreeVals, 0.5));
    const p90Tokens = cleanZero(percentile(perTreeVals, 0.9));
    const saved = cleanZero(dSum);
    const enforcedDirectTokens = cleanZero(Math.min(saved, Math.max(0, enforcedSum)));
    const guidedDirectTokens = cleanZero(Math.max(0, saved - enforcedDirectTokens));
    const out = {
      projId,
      projName,
      verifiedTokens: saved,
      enforcedDirectTokens,
      guidedDirectTokens,
      calibratedTokens: 0,
      negativeTokens: 0,
      netSavedTokens: saved,
      actualTokens: cleanZero(actualPeakSum),
      savingsPct: cleanZero(dSum / Math.max(cfSum, 1) * 100),
      p50Tokens,
      p90Tokens,
      treeCount: groupFiltered.length,
      readCount,
    };
    if (typeof ctxOpts.projLabel === 'string') out.projLabel = ctxOpts.projLabel;
    if (Array.isArray(ctxOpts.sources)) out.sources = ctxOpts.sources;
    return out;
  }

  const agg = engine.aggregate(groupFiltered, mode, {
    cachedWeight,
    includeTier2,
    outputWeight: params.outputWeight,
    cacheWriteWeight: params.cacheWriteWeight,
  });
  const allEvents = [];
  let tier2Sum = 0;
  for (const f of groupFiltered) {
    readCount += estimateFilteredReadCount(f, convById, ctxOpts.startMs, ctxOpts.endMs, ctxOpts.isBoundedWindow);
    let s = 0;
    for (const e of f.events) {
      s += engine.savedValue(e, mode, cachedWeight);
      allEvents.push(e);
    }
    const t2 = engine.tier2ForFiltered(f, mode, cachedWeight);
    tier2Sum += t2;
    if (includeTier2) s += t2;
    perTreeVals.push(s);
  }
  perTreeVals.sort((a, b) => a - b);
  const p50Tokens = cleanZero(percentile(perTreeVals, 0.5));
  const p90Tokens = cleanZero(percentile(perTreeVals, 0.9));

  const decomp = decomposeEvents(allEvents, mode, cachedWeight, tier2Sum, includeTier2);
  const out = {
    projId,
    projName,
    verifiedTokens: decomp.verifiedTokens,
    enforcedDirectTokens: decomp.enforcedDirectTokens,
    guidedDirectTokens: decomp.guidedDirectTokens,
    calibratedTokens: decomp.calibratedTokens,
    negativeTokens: decomp.negativeTokens,
    netSavedTokens: decomp.netSavedTokens,
    actualTokens: cleanZero(agg.actual),
    savingsPct: cleanZero(agg.rate),
    p50Tokens,
    p90Tokens,
    treeCount: groupFiltered.length,
    readCount,
  };
  if (typeof ctxOpts.projLabel === 'string') out.projLabel = ctxOpts.projLabel;
  if (Array.isArray(ctxOpts.sources)) out.sources = ctxOpts.sources;
  return out;
}

function computeLiveContextTokens(allTrees, activeSet) {
  return computeLiveContextDetails(allTrees, activeSet).mostRecentContextTokens;
}

function computeLiveContextDetailsInternal(allTrees, activeSet) {
  let maxCtx = 0;
  let maxAnyCtx = 0;
  let foundRoot = false;
  let bestRootTs = -Infinity;
  let bestRootTurnIdx = -1;
  let bestRootCtx = 0;
  let bestRootProjId = engine.UNASSIGNED.projId;
  let bestRootProjName = engine.UNASSIGNED.projName;

  let foundAny = false;
  let bestAnyTs = -Infinity;
  let bestAnyTurnIdx = -1;
  let bestAnyCtx = 0;
  let bestAnyProjId = engine.UNASSIGNED.projId;
  let bestAnyProjName = engine.UNASSIGNED.projName;

  for (const t of allTrees) {
    const isActive = activeSet.has(t.rootId) || (Array.isArray(t.members) && t.members.some((m) => activeSet.has(m)));
    if (!isActive) continue;
    const projId = safeProjId(t.project && t.project.projId);
    const projName = safeProjName(t.project && t.project.projName);

    let hasRoot = false;
    let latestTs = -Infinity;
    let latestTurnIdx = -1;
    let latestCtx = 0;

    let hasAny = false;
    let anyLatestTs = -Infinity;
    let anyLatestTurnIdx = -1;
    let anyLatestCtx = 0;

    for (const u of Array.isArray(t.turns) ? t.turns : []) {
      const ts = Number.isFinite(u.tsMs) ? u.tsMs : -Infinity;
      const idx = Number.isFinite(u.turnIdx) ? u.turnIdx : -1;
      const ctx = Number.isFinite(u.ctx) ? u.ctx : 0;
      if (
        ts > anyLatestTs ||
        (ts === anyLatestTs && idx > anyLatestTurnIdx) ||
        (ts === anyLatestTs && idx === anyLatestTurnIdx && ctx >= anyLatestCtx)
      ) {
        hasAny = true;
        anyLatestTs = ts;
        anyLatestTurnIdx = idx;
        anyLatestCtx = ctx;
      }
      if (!u.isRoot) continue;
      if (
        ts > latestTs ||
        (ts === latestTs && idx > latestTurnIdx) ||
        (ts === latestTs && idx === latestTurnIdx && ctx >= latestCtx)
      ) {
        hasRoot = true;
        latestTs = ts;
        latestTurnIdx = idx;
        latestCtx = ctx;
      }
    }

    if (hasRoot && latestCtx > maxCtx) maxCtx = latestCtx;
    if (hasAny && anyLatestCtx > maxAnyCtx) maxAnyCtx = anyLatestCtx;

    if (hasRoot) {
      if (
        !foundRoot ||
        latestTs > bestRootTs ||
        (latestTs === bestRootTs && latestTurnIdx > bestRootTurnIdx) ||
        (latestTs === bestRootTs && latestTurnIdx === bestRootTurnIdx && latestCtx > bestRootCtx)
      ) {
        foundRoot = true;
        bestRootTs = latestTs;
        bestRootTurnIdx = latestTurnIdx;
        bestRootCtx = latestCtx;
        bestRootProjId = projId;
        bestRootProjName = projName;
      }
    }

    if (hasAny) {
      if (
        !foundAny ||
        anyLatestTs > bestAnyTs ||
        (anyLatestTs === bestAnyTs && anyLatestTurnIdx > bestAnyTurnIdx) ||
        (anyLatestTs === bestAnyTs && anyLatestTurnIdx === bestAnyTurnIdx && anyLatestCtx > bestAnyCtx)
      ) {
        foundAny = true;
        bestAnyTs = anyLatestTs;
        bestAnyTurnIdx = anyLatestTurnIdx;
        bestAnyCtx = anyLatestCtx;
        bestAnyProjId = projId;
        bestAnyProjName = projName;
      }
    }
  }

  const mostRecentContextTokens = foundRoot ? bestRootCtx : (foundAny ? bestAnyCtx : 0);
  const mostRecentFirewallZone = firewallZoneFor(mostRecentContextTokens);
  const maxActiveContextTokens = foundRoot ? maxCtx : (foundAny ? Math.max(maxCtx, maxAnyCtx) : 0);
  const liveContextProjId = foundRoot
    ? bestRootProjId
    : (foundAny ? bestAnyProjId : engine.UNASSIGNED.projId);
  const liveContextProjName = foundRoot
    ? bestRootProjName
    : (foundAny ? bestAnyProjName : engine.UNASSIGNED.projName);

  return {
    liveContextTokens: mostRecentContextTokens,
    firewallZone: mostRecentFirewallZone,
    mostRecentContextTokens,
    mostRecentFirewallZone,
    maxActiveContextTokens,
    liveContextProjName,
    liveContextProjId,
  };
}

function computeLiveContextDetails(allTrees, activeSet) {
  const d = computeLiveContextDetailsInternal(allTrees, activeSet);
  return {
    liveContextTokens: d.liveContextTokens,
    firewallZone: d.firewallZone,
    mostRecentContextTokens: d.mostRecentContextTokens,
    mostRecentFirewallZone: d.mostRecentFirewallZone,
    maxActiveContextTokens: d.maxActiveContextTokens,
    liveContextProjName: d.liveContextProjName,
  };
}

function computeMechanismTotals(filtered, params) {
  const evalMode = params.mode === 4 ? 3 : params.mode;
  const cw = params.cachedWeight;
  let t1a = 0;
  let t1bEnforced = 0;
  let t1bGuided = 0;
  let t1d = 0;
  let t1ce = 0;
  let t2 = 0;
  for (const f of filtered) {
    for (const e of f.events) {
      const v = engine.savedValue(e, evalMode, cw);
      if (e.tier === '1a') t1a += v;
      else if (e.tier === '1b') {
        if (e.enforced) t1bEnforced += v;
        else t1bGuided += v;
      } else if (e.tier === '1d') t1d += v;
      else if (e.tier === '1c' || e.tier === '1e') t1ce += v;
    }
    if (params.includeTier2 && params.mode !== 4) {
      t2 += engine.tier2ForFiltered(f, evalMode, cw);
    }
  }
  return {
    t1a: cleanZero(t1a),
    t1b: cleanZero(t1bEnforced + t1bGuided),
    t1bEnforced: cleanZero(t1bEnforced),
    t1bGuided: cleanZero(t1bGuided),
    t1d: cleanZero(t1d),
    t2: cleanZero(t2),
    t1ce: cleanZero(t1ce),
  };
}

function buildMechanisms(filtered, params) {
  const m = computeMechanismTotals(filtered, params);
  const rows = [
    { key: '1a', label: 'Duplicate-read blocks', tokens: m.t1a },
    {
      key: '1b',
      label: 'Range slicing',
      tokens: m.t1b,
      enforcedTokens: m.t1bEnforced,
      guidedTokens: m.t1bGuided,
    },
    { key: '1d', label: 'Lean subagent header shedding', tokens: m.t1d },
    { key: '2', label: 'Calibrated routing (local A/B)', tokens: m.t2 },
    { key: '1c_1e', label: 'Retry tax & over-delegation', tokens: m.t1ce },
  ];
  const gross = rows.reduce((s, r) => s + Math.abs(r.tokens), 0);
  return rows.map((r) => {
    const out = {
      key: r.key,
      label: r.label,
      tokens: r.tokens,
      pct: cleanZero(gross > 0 ? (r.tokens / gross) * 100 : 0),
    };
    if (r.key === '1b') {
      out.enforcedTokens = r.enforcedTokens;
      out.guidedTokens = r.guidedTokens;
    }
    return out;
  });
}

function buildMechanismsDetailed(filtered, params) {
  const m = computeMechanismTotals(filtered, params);
  const rows = [
    { key: '1a', label: 'Duplicate-read blocks', tokens: m.t1a },
    { key: '1b_enforced', label: 'Range slicing (hook-enforced)', tokens: m.t1bEnforced },
    { key: '1b_guided', label: 'Bounded range reads (rule / voluntary)', tokens: m.t1bGuided },
    { key: '1d', label: 'Lean subagent header shedding', tokens: m.t1d },
    { key: '2', label: 'Calibrated routing (local A/B)', tokens: m.t2 },
    { key: '1c_1e', label: 'Retry tax & over-delegation', tokens: m.t1ce },
  ];
  const gross = rows.reduce((s, r) => s + Math.abs(r.tokens), 0);
  return rows.map((r) => ({
    key: r.key,
    label: r.label,
    tokens: r.tokens,
    pct: cleanZero(gross > 0 ? (r.tokens / gross) * 100 : 0),
  }));
}

function fmtTokensPlain(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Label the Tier 2 row when it shows 0 only because the measured pooled local A/B rate was
// negative and calibration clamped it to 0. Uses the measured values; nothing is substituted.
function tier2ClampNote(status, params) {
  if (!status || !status.clamped || !params.includeTier2 || params.mode === 4) return null;
  if (!Number.isFinite(status.rawRate)) return null;
  const n = status.summaryCount;
  return 'Clamped to 0: pooled local A/B raw rate ' + (status.rawRate * 100).toFixed(2) + '% (' +
    n + ' ' + (n === 1 ? 'summary' : 'summaries') + ', TG=OFF ' + fmtTokensPlain(status.baselineTokens) +
    ' vs TG=ON ' + fmtTokensPlain(status.governedTokens) + ' cumulative input tokens)';
}

function withTier2Note(rows, note) {
  if (!note) return rows;
  return rows.map((r) => (r.key === '2' ? { ...r, note } : r));
}

function healthSeverityRank(severity) {
  if (severity === 'critical') return 3;
  if (severity === 'warn') return 2;
  return 1;
}

function gateHealthTagRank(tag) {
  const idx = GATE_HEALTH_TAG_ORDER.indexOf(tag);
  return idx >= 0 ? idx : GATE_HEALTH_TAG_ORDER.length;
}

function buildGateHealthData(filtered, params, projMetaMap) {
  const evalMode = params.mode === 4 ? 3 : params.mode;
  const cw = params.cachedWeight;
  const allItems = [];

  for (const f of filtered) {
    const pid = safeProjId(f.tree.project && f.tree.project.projId);
    const pname = safeProjName(f.tree.project && f.tree.project.projName);
    const metaEntry = projMetaMap && projMetaMap.get(pid);
    const projLabel = metaEntry ? metaEntry.projLabel : pname;
    const rootId = typeof f.tree.rootId === 'string' ? f.tree.rootId : '';

    let peakRootCtx = 0;
    let peakRootTs = 0;
    for (const u of f.turns) {
      if (!u.isRoot) continue;
      if (u.ctx >= peakRootCtx) {
        peakRootCtx = u.ctx;
        peakRootTs = Number.isFinite(u.tsMs) ? u.tsMs : peakRootTs;
      }
    }
    if (peakRootCtx >= FIREWALL_CEILING) {
      const peakRounded = Math.round(peakRootCtx);
      allItems.push({
        alert: {
          tsMs: peakRootTs,
          severity: 'critical',
          tag: 'FIREWALL',
          message: 'Coordinator reached ' + peakRounded + ' tokens (>= 135K firewall ceiling)',
          projId: pid,
          projName: pname,
          projLabel,
          convId: rootId,
        },
        sumTokens: 0,
        peakTokens: peakRounded,
      });
    } else if (peakRootCtx >= FIREWALL_DELEGATE_MIN) {
      const peakRounded = Math.round(peakRootCtx);
      allItems.push({
        alert: {
          tsMs: peakRootTs,
          severity: 'warn',
          tag: 'DELEGATE',
          message: 'Coordinator entered delegation zone at ' + peakRounded + ' tokens (>= 80K)',
          projId: pid,
          projName: pname,
          projLabel,
          convId: rootId,
        },
        sumTokens: 0,
        peakTokens: peakRounded,
      });
    }

    let overDelTotal = 0;
    let overDelTs = 0;
    let overDelConv = rootId;
    for (const e of f.events) {
      const ts = Number.isFinite(e.tsMs) ? e.tsMs : 0;
      const cid = typeof e.convId === 'string' ? e.convId : rootId;
      if (e.tier === '1c') {
        const cost = Math.round(Math.abs(engine.savedValue(e, evalMode, cw)));
        allItems.push({
          alert: {
            tsMs: ts,
            severity: 'warn',
            tag: 'RETRY_TAX',
            message: 'Hook denial retry cost ' + cost + ' weighted tokens',
            projId: pid,
            projName: pname,
            projLabel,
            convId: cid,
          },
          sumTokens: cost,
          peakTokens: cost,
        });
      } else if (e.tier === '1a' && e.uncached > 0) {
        const dupTok = Math.round(e.uncached);
        allItems.push({
          alert: {
            tsMs: ts,
            severity: 'info',
            tag: 'DENY_DUP',
            message: 'Blocked duplicate read (' + dupTok + ' tokens avoided on turn 1)',
            projId: pid,
            projName: pname,
            projLabel,
            convId: cid,
          },
          sumTokens: dupTok,
          peakTokens: dupTok,
        });
      } else if (e.tier === '1e') {
        overDelTotal += engine.savedValue(e, evalMode, cw);
        if (ts >= overDelTs) {
          overDelTs = ts;
          overDelConv = cid;
        }
      }
    }
    if (overDelTotal < 0) {
      const overCost = Math.round(Math.abs(overDelTotal));
      allItems.push({
        alert: {
          tsMs: overDelTs,
          severity: 'warn',
          tag: 'OVER_DELEGATE',
          message: 'Cold-coordinator over-delegation penalty (' + Math.round(overDelTotal) + ' weighted tokens)',
          projId: pid,
          projName: pname,
          projLabel,
          convId: overDelConv,
        },
        sumTokens: overCost,
        peakTokens: overCost,
      });
    }
  }

  allItems.sort((a, b) => (b.alert.tsMs - a.alert.tsMs) || a.alert.tag.localeCompare(b.alert.tag));
  const alerts = allItems.slice(0, MAX_GATE_HEALTH).map((item) => item.alert);

  const groupMap = new Map();
  for (const item of allItems) {
    const a = item.alert;
    let g = groupMap.get(a.tag);
    if (!g) {
      g = {
        tag: a.tag,
        severity: a.severity,
        count: 0,
        latestTsMs: 0,
        totalTokens: 0,
        maxTokens: 0,
        projMap: new Map(),
        recentAlerts: [],
      };
      groupMap.set(a.tag, g);
    }
    g.count += 1;
    if (healthSeverityRank(a.severity) > healthSeverityRank(g.severity)) {
      g.severity = a.severity;
    }
    if (a.tsMs > g.latestTsMs) {
      g.latestTsMs = a.tsMs;
    }
    g.totalTokens += item.sumTokens;
    if (item.peakTokens > g.maxTokens) {
      g.maxTokens = item.peakTokens;
    }
    let pEntry = g.projMap.get(a.projId);
    if (!pEntry) {
      pEntry = {
        projId: a.projId,
        projName: a.projName,
        projLabel: a.projLabel,
        count: 0,
        latestTsMs: 0,
      };
      g.projMap.set(a.projId, pEntry);
    }
    pEntry.count += 1;
    if (a.tsMs > pEntry.latestTsMs) {
      pEntry.latestTsMs = a.tsMs;
    }
    if (g.recentAlerts.length < MAX_GATE_HEALTH) {
      g.recentAlerts.push(a);
    }
  }

  const groups = [];
  for (const g of groupMap.values()) {
    const projects = Array.from(g.projMap.values()).sort((a, b) =>
      (b.count - a.count) ||
      (b.latestTsMs - a.latestTsMs) ||
      a.projName.localeCompare(b.projName));
    groups.push({
      tag: g.tag,
      severity: g.severity,
      count: g.count,
      latestTsMs: g.latestTsMs,
      totalTokens: g.totalTokens,
      maxTokens: g.maxTokens,
      projectCount: projects.length,
      projects,
      recentAlerts: g.recentAlerts,
    });
  }
  groups.sort((a, b) => (gateHealthTagRank(a.tag) - gateHealthTagRank(b.tag)) || a.tag.localeCompare(b.tag));

  return {
    alerts,
    summary: {
      totalCount: allItems.length,
      shownLimit: MAX_GATE_HEALTH,
      groups,
    },
  };
}

function buildGateHealth(filtered, params, projMetaMap) {
  return buildGateHealthData(filtered, params, projMetaMap).alerts;
}

function countCompactionsForItem(f, startMs, endMs, isBoundedWindow) {
  const t = f && f.tree;
  if (!t) return 0;
  const tsList = Array.isArray(t.compactionTsMs) ? t.compactionTsMs : null;
  if (isBoundedWindow) {
    if (!tsList) return 0;
    let count = 0;
    for (const ts of tsList) {
      if (Number.isFinite(ts) && ts >= startMs && ts <= endMs) count += 1;
    }
    return count;
  }
  if (Number.isFinite(t.compactionCount)) return Math.max(0, Math.floor(t.compactionCount));
  return tsList ? tsList.length : 0;
}

function countInWindowTsList(tsList, fallbackCount, f, startMs, endMs, isBoundedWindow) {
  if (!isBoundedWindow) return Math.max(0, Math.floor(Number(fallbackCount) || 0));
  if (Array.isArray(tsList)) {
    let count = 0;
    for (const ts of tsList) {
      if (Number.isFinite(ts) && ts >= startMs && ts <= endMs) count += 1;
    }
    return count;
  }
  const t = f && f.tree;
  const allTurns = Array.isArray(t && t.turns) && Array.isArray(f && f.turns) && f.turns.length === t.turns.length;
  return allTurns ? Math.max(0, Math.floor(Number(fallbackCount) || 0)) : 0;
}

function countUserPromptsForItem(f, startMs, endMs, isBoundedWindow) {
  const t = f && f.tree;
  if (!t) return 0;
  return countInWindowTsList(t.userPromptTsMs, t.userPrompts, f, startMs, endMs, isBoundedWindow);
}

function countSequentialMultiSlicesForItem(f, startMs, endMs, isBoundedWindow) {
  const t = f && f.tree;
  if (!t) return 0;
  return countInWindowTsList(t.sequentialMultiSliceTsMs, t.sequentialMultiSliceCount, f, startMs, endMs, isBoundedWindow);
}

const QUOTA_BUCKET_SPECS = Object.freeze([
  { bucketId: 'gemini-5h', label: 'Gemini 5h', source: 'antigravity', window: '5h', pool: 'antigravity-gemini' },
  { bucketId: 'gemini-weekly', label: 'Gemini Weekly', source: 'antigravity', window: 'weekly', pool: 'antigravity-gemini' },
  { bucketId: '3p-5h', label: 'Antigravity 3P 5h', source: 'antigravity', window: '5h', pool: 'antigravity-3p' },
  { bucketId: '3p-weekly', label: 'Antigravity 3P Weekly', source: 'antigravity', window: 'weekly', pool: 'antigravity-3p' },
  { bucketId: 'claude-5h', label: 'Claude Code 5h', source: 'claude', window: '5h', pool: 'claude' },
  { bucketId: 'claude-7d', label: 'Claude Code 7d', source: 'claude', window: '7d', pool: 'claude' },
]);
const CORE_QUOTA_BUCKET_IDS = new Set(QUOTA_BUCKET_SPECS.map((s) => s.bucketId));
const BANNED_QUOTA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CLAUDE_FAMILY_RE = /^[a-z0-9._-]{1,32}$/i;

function isValidClaudeFamily(family) {
  if (typeof family !== 'string' || !CLAUDE_FAMILY_RE.test(family)) return false;
  const fam = family.toLowerCase();
  if (!/[a-z0-9]/.test(fam)) return false;
  if (BANNED_QUOTA_KEYS.has(fam)) return false;
  const sepTokens = fam.split(/[-./\s]+/).filter(Boolean);
  for (const tok of sepTokens) {
    if (BANNED_QUOTA_KEYS.has(tok)) return false;
  }
  const tokens = fam.split(/[-_./\s]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  for (const tok of tokens) {
    if (BANNED_QUOTA_KEYS.has(tok)) return false;
  }
  return true;
}

function modelMatchesClaudeFamily(modelKey, family) {
  const fam = typeof family === 'string' ? family.trim().toLowerCase() : '';
  if (!fam) return false;
  const famTokens = fam.split(/[-_./\s]+/).filter(Boolean);
  const modelTokens = String(modelKey || '').toLowerCase().split(/[-_./\s]+/).filter(Boolean);
  if (famTokens.length === 0 || modelTokens.length < famTokens.length) return false;
  for (let i = 0; i <= modelTokens.length - famTokens.length; i++) {
    let matched = true;
    for (let j = 0; j < famTokens.length; j++) {
      if (modelTokens[i + j] !== famTokens[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function capitalizeLabel(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function collectExtraClaudeQuotaSpecs(quotaSnapshots) {
  const snaps = Array.isArray(quotaSnapshots) ? quotaSnapshots : [];
  const ids = new Set();
  for (const s of snaps) {
    if (!s || s.source !== 'claude' || !s.buckets || typeof s.buckets !== 'object') continue;
    for (const bucketId of Object.keys(s.buckets)) {
      if (BANNED_QUOTA_KEYS.has(bucketId)) continue;
      if (CORE_QUOTA_BUCKET_IDS.has(bucketId)) continue;
      if (bucketId.toLowerCase().startsWith('claude-7d-') && !isValidClaudeFamily(bucketId.slice('claude-7d-'.length))) {
        continue;
      }
      const b = s.buckets[bucketId];
      if (!b || !Number.isFinite(b.usedPct) || !Number.isFinite(b.remainingPct)) continue;
      ids.add(bucketId);
    }
  }
  return [...ids].sort().map((bucketId) => {
    const m = /^claude-7d-([a-z0-9._-]+)$/i.exec(bucketId);
    if (m) {
      const family = m[1].toLowerCase();
      if (!isValidClaudeFamily(family)) return null;
      return {
        bucketId,
        label: 'Claude 7d (' + capitalizeLabel(family) + ')',
        source: 'claude',
        window: '7d',
        pool: 'claude:' + family,
        modelFamily: family,
      };
    }
    if (bucketId === 'claude-spend') {
      return {
        bucketId: 'claude-spend',
        label: 'Claude Spend Limit',
        source: 'claude',
        window: 'spend',
        pool: 'claude',
        maxWindowMs: 31 * 86400e3,
      };
    }
    return {
      bucketId,
      label: bucketId,
      source: 'claude',
      window: 'custom',
      pool: null,
    };
  }).filter(Boolean);
}

function classifySubscriptionPool(source, modelKey) {
  if (source === 'claude') return 'claude';
  const m = typeof modelKey === 'string' ? modelKey.trim() : '';
  if (/^gemini/i.test(m)) return 'antigravity-gemini';
  if (m && m !== 'unknown') return 'antigravity-3p';
  return 'unknown';
}

function normalizeModelKey(rawModel) {
  return (typeof rawModel === 'string' && rawModel.trim()) ? rawModel.trim().slice(0, 120) : 'unknown';
}

function getPricingRate(pricingModels, modelKey) {
  return (pricingModels && Object.prototype.hasOwnProperty.call(pricingModels, modelKey))
    ? pricingModels[modelKey]
    : null;
}

function computeRateUsd(uncachedTok, cacheWriteTok, cacheReadTok, outputTok, ctx, rate) {
  if (!rate) return null;
  const mult = (rate.longCtxThreshold !== null && Number.isFinite(rate.longCtxThreshold) && ctx >= rate.longCtxThreshold)
    ? (Number.isFinite(rate.longCtxMultiplier) && rate.longCtxMultiplier >= 1 ? rate.longCtxMultiplier : 1)
    : 1;
  return ((uncachedTok * rate.inputPer1M +
    cacheWriteTok * rate.cacheWritePer1M +
    cacheReadTok * rate.cacheReadPer1M +
    outputTok * rate.outputPer1M) / 1000000) * mult;
}

function computeTurnUsd(rawIn, cacheCr, cacheRd, outTok, ctx, rate) {
  return computeRateUsd(rawIn, cacheCr, cacheRd, outTok, ctx, rate);
}

function computeEventSavedUsd(ev, ctx, rate, turn = null) {
  if (!ev || !rate) return null;
  let uncached = Number.isFinite(ev.uncached) ? ev.uncached : 0;
  let cacheWrite = 0;
  if (ev.tier === '1c') {
    if (Number.isFinite(ev.retryRawInput) || Number.isFinite(ev.retryCacheCreate)) {
      uncached = Number.isFinite(ev.retryRawInput) ? ev.retryRawInput : 0;
      cacheWrite = Number.isFinite(ev.retryCacheCreate) ? ev.retryCacheCreate : 0;
    } else if (turn && typeof turn === 'object') {
      const tInputs = extractTurnPricingInputs(turn);
      const turnInTotal = tInputs.rawIn + tInputs.cacheCr;
      if (tInputs.cacheCr > 0 && turnInTotal > 0 && uncached < 0) {
        const totalMag = Math.abs(uncached);
        const cwMag = Math.min(totalMag, tInputs.cacheCr);
        cacheWrite = -cwMag;
        uncached = -(totalMag - cwMag);
      }
    }
  }
  const cached = Number.isFinite(ev.cached) ? ev.cached : 0;
  const retryOutput = Number.isFinite(ev.retryOutput) ? ev.retryOutput : 0;
  return computeRateUsd(uncached, cacheWrite, cached, retryOutput, ctx, rate);
}

function extractTurnPricingInputs(u) {
  const rawIn = Number.isFinite(u && u.rawInput)
    ? u.rawInput
    : Math.max(0, (Number(u && u.input) || 0) - (Number(u && u.cacheCreate) || 0));
  const cacheCr = Number.isFinite(u && u.cacheCreate) ? u.cacheCreate : 0;
  const cacheRd = Number.isFinite(u && u.cacheRead) ? u.cacheRead : 0;
  const outTok = Number.isFinite(u && u.output) ? u.output : 0;
  const ctx = Number.isFinite(u && u.ctx) ? u.ctx : (rawIn + cacheCr + cacheRd);
  const modelKey = normalizeModelKey(u && u.model);
  return { rawIn, cacheCr, cacheRd, outTok, ctx, modelKey };
}

function ensureModelEntry(modelMap, modelKey, rate) {
  let mEntry = modelMap.get(modelKey);
  if (!mEntry) {
    mEntry = {
      model: modelKey,
      turns: 0,
      rawInputTokens: 0,
      cacheCreateTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      longContextTurns200k: 0,
      priced: Boolean(rate),
      estimatedUsd: rate ? 0 : null,
      savedUsd: rate ? 0 : null,
    };
    modelMap.set(modelKey, mEntry);
  }
  return mEntry;
}

function buildUsageEfficiencyAndModels(evalFiltered, overall, pricingConfig, startMs, endMs, isBoundedWindow, convById = null, claudeFamilies = []) {
  const pricingModels = (pricingConfig && pricingConfig.models && typeof pricingConfig.models === 'object')
    ? pricingConfig.models
    : {};
  let rawInputTokens = 0;
  let cacheCreateTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let longContextTurns200k = 0;
  let totalTurns = 0;
  let compactionCount = 0;
  let userPrompts = 0;
  let sequentialMultiSliceCount = 0;
  let pricedActualUsd = 0;
  let grossSavedUsd = 0;
  let frictionUsd = 0;
  let pricedTokensTotal = 0;
  let unpricedTokensTotal = 0;
  const retryTurnKeys = new Set();

  const makePoolAcc = () => ({ actualUsd: 0, savedUsd: 0, grossSavedUsd: 0, frictionUsd: 0, pricedTurns: 0, totalTurns: 0 });
  const poolTotals = {
    'antigravity-gemini': makePoolAcc(),
    'antigravity-3p': makePoolAcc(),
    'claude': makePoolAcc(),
  };
  const activeClaudeFamilies = [];
  const seenFam = new Set();
  for (const rawFam of Array.isArray(claudeFamilies) ? claudeFamilies : []) {
    const fam = typeof rawFam === 'string' ? rawFam.trim().toLowerCase() : '';
    if (!fam || !isValidClaudeFamily(fam) || seenFam.has(fam)) continue;
    seenFam.add(fam);
    activeClaudeFamilies.push(fam);
    const famPool = 'claude:' + fam;
    if (!Object.prototype.hasOwnProperty.call(poolTotals, famPool)) {
      poolTotals[famPool] = makePoolAcc();
    }
  }

  const cohortAcc = {
    governed: { treeCount: 0, prompts: 0, turns: 0, output: 0, rawIn: 0, cacheCr: 0, cacheRd: 0 },
    ungoverned: { treeCount: 0, prompts: 0, turns: 0, output: 0, rawIn: 0, cacheCr: 0, cacheRd: 0 },
  };
  const modelMap = new Map();

  for (const f of evalFiltered) {
    const t = f && f.tree;
    const treeSource = resolveTreeSource(t, convById);
    const isGov = Boolean(t && t.isGoverned);
    const cAcc = isGov ? cohortAcc.governed : cohortAcc.ungoverned;
    cAcc.treeCount += 1;
    const prompts = countUserPromptsForItem(f, startMs, endMs, isBoundedWindow);
    userPrompts += prompts;
    cAcc.prompts += prompts;
    sequentialMultiSliceCount += countSequentialMultiSlicesForItem(f, startMs, endMs, isBoundedWindow);
    compactionCount += countCompactionsForItem(f, startMs, endMs, isBoundedWindow);

    const turnByKey = new Map();
    for (const u of Array.isArray(f && f.turns) ? f.turns : []) {
      turnByKey.set((u.convId || '') + '#' + u.turnIdx, u);
      const { rawIn, cacheCr, cacheRd, outTok, ctx, modelKey } = extractTurnPricingInputs(u);
      const isLong200k = ctx >= 200000;

      rawInputTokens += rawIn;
      cacheCreateTokens += cacheCr;
      cacheReadTokens += cacheRd;
      outputTokens += outTok;
      totalTurns += 1;
      if (isLong200k) longContextTurns200k += 1;

      cAcc.turns += 1;
      cAcc.output += outTok;
      cAcc.rawIn += rawIn;
      cAcc.cacheCr += cacheCr;
      cAcc.cacheRd += cacheRd;

      const rate = getPricingRate(pricingModels, modelKey);
      const mEntry = ensureModelEntry(modelMap, modelKey, rate);
      mEntry.turns += 1;
      mEntry.rawInputTokens += rawIn;
      mEntry.cacheCreateTokens += cacheCr;
      mEntry.cacheReadTokens += cacheRd;
      mEntry.outputTokens += outTok;
      if (isLong200k) mEntry.longContextTurns200k += 1;

      const turnTokens = rawIn + cacheCr + cacheRd + outTok;
      const pool = classifySubscriptionPool(treeSource, modelKey);
      const pAcc = Object.prototype.hasOwnProperty.call(poolTotals, pool) ? poolTotals[pool] : null;
      if (pAcc) pAcc.totalTurns += 1;
      const matchingFamilies = (pool === 'claude' && activeClaudeFamilies.length > 0)
        ? activeClaudeFamilies.filter((fam) => modelMatchesClaudeFamily(modelKey, fam))
        : [];
      for (const fam of matchingFamilies) {
        poolTotals['claude:' + fam].totalTurns += 1;
      }
      if (rate) {
        const turnUsd = computeTurnUsd(rawIn, cacheCr, cacheRd, outTok, ctx, rate);
        mEntry.estimatedUsd += turnUsd;
        pricedActualUsd += turnUsd;
        pricedTokensTotal += turnTokens;
        if (pAcc) {
          pAcc.pricedTurns += 1;
          pAcc.actualUsd += turnUsd;
        }
        for (const fam of matchingFamilies) {
          const fpAcc = poolTotals['claude:' + fam];
          fpAcc.pricedTurns += 1;
          fpAcc.actualUsd += turnUsd;
        }
      } else {
        unpricedTokensTotal += turnTokens;
      }
    }

    const rootTag = (t && typeof t.rootId === 'string') ? t.rootId : '';
    for (const e of Array.isArray(f && f.events) ? f.events : []) {
      if (!e) continue;
      if (e.tier === '1c') {
        retryTurnKeys.add(rootTag + '|' + (e.convId || '') + '#' + e.turnIdx);
      }
      const turn = turnByKey.get((e.convId || '') + '#' + e.turnIdx) || null;
      const rawEvModel = (typeof e.model === 'string' && e.model.trim())
        ? e.model
        : (turn && typeof turn.model === 'string' ? turn.model : '');
      const evModelKey = normalizeModelKey(rawEvModel);
      const rate = getPricingRate(pricingModels, evModelKey);
      if (!rate) continue;
      const evCtx = (typeof e.ctx === 'number' && Number.isFinite(e.ctx) && (e.ctx > 0 || !turn))
        ? e.ctx
        : (turn && Number.isFinite(turn.ctx) ? turn.ctx : 0);
      const evUsd = computeEventSavedUsd(e, evCtx, rate, turn);
      if (!Number.isFinite(evUsd)) continue;
      const mEntry = ensureModelEntry(modelMap, evModelKey, rate);
      mEntry.savedUsd += evUsd;
      if (evUsd >= 0) grossSavedUsd += evUsd;
      else frictionUsd += Math.abs(evUsd);
      const evPool = classifySubscriptionPool(treeSource, evModelKey);
      const epAcc = Object.prototype.hasOwnProperty.call(poolTotals, evPool) ? poolTotals[evPool] : null;
      if (epAcc) {
        epAcc.savedUsd += evUsd;
        if (evUsd >= 0) epAcc.grossSavedUsd += evUsd;
        else epAcc.frictionUsd += Math.abs(evUsd);
      }
      if (evPool === 'claude' && activeClaudeFamilies.length > 0) {
        for (const fam of activeClaudeFamilies) {
          if (!modelMatchesClaudeFamily(evModelKey, fam)) continue;
          const efpAcc = poolTotals['claude:' + fam];
          efpAcc.savedUsd += evUsd;
          if (evUsd >= 0) efpAcc.grossSavedUsd += evUsd;
          else efpAcc.frictionUsd += Math.abs(evUsd);
        }
      }
    }
  }

  const totalInputTokens = cleanZero(rawInputTokens + cacheCreateTokens + cacheReadTokens);
  const cacheHitRatePct = cleanZero(totalInputTokens > 0 ? (cacheReadTokens / totalInputTokens) * 100 : 0);
  const totalAllTokens = totalInputTokens + outputTokens;
  const outputSharePct = cleanZero(totalAllTokens > 0 ? (outputTokens / totalAllTokens) * 100 : 0);

  const denialRetryTurns = retryTurnKeys.size;
  const grossPositiveSavedTokens = cleanZero((overall.verifiedTokens || 0) + (overall.calibratedTokens || 0));
  const frictionPenaltyTokens = cleanZero(Math.abs(overall.negativeTokens || 0));
  const summarizeCohort = (c) => {
    const cIn = c.rawIn + c.cacheCr + c.cacheRd;
    return {
      treeCount: c.treeCount,
      turnsPerPrompt: cleanZero(c.prompts > 0 ? c.turns / c.prompts : 0),
      outputPerPrompt: cleanZero(c.prompts > 0 ? c.output / c.prompts : 0),
      cacheHitRatePct: cleanZero(cIn > 0 ? (c.cacheRd / cIn) * 100 : 0),
    };
  };

  let pricedModelCount = 0;
  let unpricedModelCount = 0;
  const byModel = [...modelMap.values()].map((m) => {
    if (m.priced) pricedModelCount += 1;
    else unpricedModelCount += 1;
    const estUsd = m.priced ? cleanZero(m.estimatedUsd) : null;
    const savedUsd = m.priced ? cleanZero(m.savedUsd) : null;
    const costSavingsPct = m.priced ? pctOfBaseline(estUsd, savedUsd) : null;
    return {
      ...m,
      rawInputTokens: cleanZero(m.rawInputTokens),
      cacheCreateTokens: cleanZero(m.cacheCreateTokens),
      cacheReadTokens: cleanZero(m.cacheReadTokens),
      outputTokens: cleanZero(m.outputTokens),
      estimatedUsd: estUsd,
      savedUsd,
      costSavingsPct,
    };
  });
  byModel.sort((a, b) => {
    const totA = a.rawInputTokens + a.cacheCreateTokens + a.cacheReadTokens + a.outputTokens;
    const totB = b.rawInputTokens + b.cacheCreateTokens + b.cacheReadTokens + b.outputTokens;
    return (totB - totA) || a.model.localeCompare(b.model);
  });

  const cleanPricedActualUsd = cleanZero(pricedActualUsd);
  const cleanGrossSavedUsd = cleanZero(grossSavedUsd);
  const cleanFrictionUsd = cleanZero(frictionUsd);
  const cleanPricedSavedUsd = cleanZero(cleanGrossSavedUsd - cleanFrictionUsd);
  const coverageDenom = pricedTokensTotal + unpricedTokensTotal;
  const pricedCoveragePct = cleanZero(coverageDenom > 0 ? (pricedTokensTotal / coverageDenom) * 100 : 0);
  const costWeightedSavingsPct = pricedModelCount > 0
    ? pctOfBaseline(cleanPricedActualUsd, cleanPricedSavedUsd)
    : null;

  for (const p of Object.values(poolTotals)) {
    p.actualUsd = cleanZero(p.actualUsd);
    p.savedUsd = cleanZero(p.savedUsd);
    p.grossSavedUsd = cleanZero(p.grossSavedUsd);
    p.frictionUsd = cleanZero(p.frictionUsd);
  }

  return {
    usageBreakdown: {
      rawInputTokens: cleanZero(rawInputTokens),
      cacheCreateTokens: cleanZero(cacheCreateTokens),
      cacheReadTokens: cleanZero(cacheReadTokens),
      outputTokens: cleanZero(outputTokens),
      totalInputTokens,
      cacheHitRatePct,
      outputSharePct,
      longContextTurns200k,
      totalTurns,
      compactionCount,
    },
    efficiency: {
      userPrompts,
      turnsPerPrompt: cleanZero(userPrompts > 0 ? totalTurns / userPrompts : 0),
      outputPerPrompt: cleanZero(userPrompts > 0 ? outputTokens / userPrompts : 0),
      denialRetryTurns,
      denialRetryRatePct: cleanZero(totalTurns > 0 ? (denialRetryTurns / totalTurns) * 100 : 0),
      grossPositiveSavedTokens,
      frictionPenaltyTokens,
      frictionLossPct: cleanZero(grossPositiveSavedTokens > 0 ? (frictionPenaltyTokens / grossPositiveSavedTokens) * 100 : 0),
      sequentialMultiSliceCount,
      observationalByCohort: {
        governed: summarizeCohort(cohortAcc.governed),
        ungoverned: summarizeCohort(cohortAcc.ungoverned),
      },
    },
    byModel,
    costWeighted: {
      pricedActualUsd: cleanPricedActualUsd,
      pricedSavedUsd: cleanPricedSavedUsd,
      grossSavedUsd: cleanGrossSavedUsd,
      frictionUsd: cleanFrictionUsd,
      costWeightedSavingsPct,
      pricedCoveragePct,
      pricedModelCount,
      unpricedModelCount,
    },
    poolTotals,
  };
}

function pctOfBaseline(actual, saved) {
  const base = actual + saved;
  if (base > 0) return cleanZero((saved / base) * 100);
  return saved < 0 ? null : 0;
}

function upperBoundTs(entries, targetTs) {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].tsMs <= targetTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function buildSubscriptionQuotaCalibration(allTrees, pricingConfig, quotaSnapshots, poolTotals, convById = null) {
  const pricingModels = (pricingConfig && pricingConfig.models && typeof pricingConfig.models === 'object')
    ? pricingConfig.models
    : {};
  const snaps = Array.isArray(quotaSnapshots) ? quotaSnapshots : [];
  const extraClaudeSpecs = collectExtraClaudeQuotaSpecs(snaps);
  const allSpecs = QUOTA_BUCKET_SPECS.concat(extraClaudeSpecs);
  const claudeFamilies = [];
  const seenFam = new Set();
  for (const spec of extraClaudeSpecs) {
    if (spec.modelFamily && isValidClaudeFamily(spec.modelFamily) && !seenFam.has(spec.modelFamily)) {
      seenFam.add(spec.modelFamily);
      claudeFamilies.push(spec.modelFamily);
    }
  }

  const turnsByPool = Object.create(null);
  turnsByPool['antigravity-gemini'] = [];
  turnsByPool['antigravity-3p'] = [];
  turnsByPool['claude'] = [];
  for (const fam of claudeFamilies) {
    turnsByPool['claude:' + fam] = [];
  }

  for (const tree of Array.isArray(allTrees) ? allTrees : []) {
    const treeSource = resolveTreeSource(tree, convById);
    for (const u of Array.isArray(tree && tree.turns) ? tree.turns : []) {
      if (!Number.isFinite(u && u.tsMs)) continue;
      const { rawIn, cacheCr, cacheRd, outTok, ctx, modelKey } = extractTurnPricingInputs(u);
      const rate = getPricingRate(pricingModels, modelKey);
      if (!rate) continue;
      const pool = classifySubscriptionPool(treeSource, modelKey);
      if (!Object.prototype.hasOwnProperty.call(turnsByPool, pool)) continue;
      const usd = computeTurnUsd(rawIn, cacheCr, cacheRd, outTok, ctx, rate);
      if (Number.isFinite(usd) && usd > 0) {
        turnsByPool[pool].push({ tsMs: u.tsMs, usd });
        if (pool === 'claude' && claudeFamilies.length > 0) {
          for (const fam of claudeFamilies) {
            if (modelMatchesClaudeFamily(modelKey, fam)) {
              turnsByPool['claude:' + fam].push({ tsMs: u.tsMs, usd });
            }
          }
        }
      }
    }
  }

  const prefixByPool = Object.create(null);
  for (const [pool, list] of Object.entries(turnsByPool)) {
    list.sort((a, b) => a.tsMs - b.tsMs);
    const prefix = new Array(list.length + 1);
    prefix[0] = 0;
    for (let i = 0; i < list.length; i++) {
      prefix[i + 1] = prefix[i] + list[i].usd;
    }
    prefixByPool[pool] = { list, prefix };
  }

  let calibratedBucketCount = 0;
  const buckets = allSpecs.map((spec) => {
    const matching = [];
    for (const s of snaps) {
      if (!s || s.source !== spec.source || !Number.isFinite(s.ts)) continue;
      if (!s.buckets || !Object.prototype.hasOwnProperty.call(s.buckets, spec.bucketId)) continue;
      const b = s.buckets[spec.bucketId];
      if (!b || !Number.isFinite(b.usedPct) || !Number.isFinite(b.remainingPct)) continue;
      matching.push({ ts: s.ts, bucket: b });
    }
    matching.sort((a, b) => a.ts - b.ts);

    const latest = matching.length > 0 ? matching[matching.length - 1] : null;
    const poolIdx = (spec.pool !== null && Object.prototype.hasOwnProperty.call(prefixByPool, spec.pool))
      ? prefixByPool[spec.pool]
      : null;
    let validIntervals = 0;
    let totalDeltaPct = 0;
    let totalIntervalUsd = 0;
    let pendingZeroUsd = 0;
    let pendingStartTs = null;

    const maxWindowMs = (Number.isFinite(spec.maxWindowMs) && spec.maxWindowMs > 0)
      ? spec.maxWindowMs
      : (spec.window === '5h'
        ? 18e6
        : ((spec.window === 'weekly' || spec.window === '7d') ? 6048e5 : 18e6));
    if (poolIdx) {
      for (let i = 1; i < matching.length; i++) {
        const s1 = matching[i - 1];
        const s2 = matching[i];
        const b1 = s1.bucket;
        const b2 = s2.bucket;
        if (b1.disabled || b2.disabled || !(s2.ts > s1.ts)) {
          pendingZeroUsd = 0;
          pendingStartTs = null;
          continue;
        }
        const r1 = b1.resetAt ? Date.parse(b1.resetAt) : NaN;
        const r2 = b2.resetAt ? Date.parse(b2.resetAt) : NaN;
        const hasR1 = Number.isFinite(r1);
        const hasR2 = Number.isFinite(r2);
        if (hasR1 && s2.ts >= r1) {
          pendingZeroUsd = 0;
          pendingStartTs = null;
          continue;
        }
        let sameCycle = false;
        if (hasR1 && hasR2) {
          sameCycle = r1 === r2;
        } else if (hasR1 !== hasR2) {
          pendingZeroUsd = 0;
          pendingStartTs = null;
          continue;
        } else {
          sameCycle = b2.usedPct >= b1.usedPct && (s2.ts - s1.ts) <= maxWindowMs;
        }
        if (!sameCycle || !(b2.usedPct < 99.999)) {
          pendingZeroUsd = 0;
          pendingStartTs = null;
          continue;
        }
        const deltaUsedPct = b2.usedPct - b1.usedPct;
        if (deltaUsedPct < 0) {
          pendingZeroUsd = 0;
          pendingStartTs = null;
          continue;
        }
        const loIdx = upperBoundTs(poolIdx.list, s1.ts);
        const hiIdx = upperBoundTs(poolIdx.list, s2.ts);
        const intervalUsd = poolIdx.prefix[hiIdx] - poolIdx.prefix[loIdx];
        if (!hasR1 && !hasR2 && pendingStartTs !== null && (s2.ts - pendingStartTs) > maxWindowMs) {
          pendingZeroUsd = 0;
          pendingStartTs = null;
        }
        if (deltaUsedPct === 0) {
          if (intervalUsd > 0) {
            if (pendingStartTs === null) pendingStartTs = s1.ts;
            pendingZeroUsd += intervalUsd;
          }
          continue;
        }
        const mergedUsd = pendingZeroUsd + intervalUsd;
        pendingZeroUsd = 0;
        pendingStartTs = null;
        if (!(mergedUsd > 0)) continue;
        validIntervals += 1;
        totalDeltaPct += deltaUsedPct;
        totalIntervalUsd += mergedUsd;
      }
    }

    const pctPerUsd = (validIntervals >= 1 && totalDeltaPct > 0 && totalIntervalUsd > 0)
      ? cleanZero(totalDeltaPct / totalIntervalUsd)
      : null;
    const impliedBudgetUsd = (pctPerUsd !== null && pctPerUsd > 0)
      ? cleanZero(100 / pctPerUsd)
      : null;

    const pt = (spec.pool !== null && poolTotals && Object.prototype.hasOwnProperty.call(poolTotals, spec.pool) && poolTotals[spec.pool])
      ? poolTotals[spec.pool]
      : { actualUsd: 0, savedUsd: 0, pricedTurns: 0 };
    const windowActualUsd = cleanZero(pt.actualUsd);
    const windowSavedUsd = cleanZero(pt.savedUsd);
    const windowCostSavingsPct = pt.pricedTurns > 0
      ? pctOfBaseline(windowActualUsd, windowSavedUsd)
      : null;

    const calibrated = pctPerUsd !== null;
    if (calibrated) calibratedBucketCount += 1;

    return {
      bucketId: spec.bucketId,
      label: spec.label,
      source: spec.source,
      window: spec.window,
      pool: spec.pool,
      snapshotCount: matching.length,
      latestTs: latest ? latest.ts : null,
      latestUsedPct: latest ? cleanZero(latest.bucket.usedPct) : null,
      latestRemainingPct: latest ? cleanZero(latest.bucket.remainingPct) : null,
      latestResetAt: latest ? (latest.bucket.resetAt || null) : null,
      disabled: latest ? Boolean(latest.bucket.disabled) : false,
      calibrated,
      validIntervals,
      pctPerUsd,
      impliedBudgetUsd,
      windowActualUsd,
      windowSavedUsd,
      windowCostSavingsPct,
      estimatedActualQuotaPts: calibrated ? cleanZero(windowActualUsd * pctPerUsd) : null,
      estimatedSavedQuotaPts: calibrated ? cleanZero(windowSavedUsd * pctPerUsd) : null,
    };
  });

  return {
    snapshotCount: snaps.length,
    calibratedBucketCount,
    buckets,
  };
}

function buildSnapshotPayload(indexer, params, nowMs) {
  const { allTrees, convList, convById, projMetaMap, globalGovernedTrees, filtered, startMs, endMs, isBoundedWindow } = filterDataset(indexer, params, nowMs);
  const evalFiltered = applyTierToFiltered(filtered, params.tier);
  const activeIds = indexer.getActiveConvIds();
  const activeSet = new Set(activeIds);
  const liveTrees = scopeTreesByProjectsAndSource(allTrees, convById, params);
  const liveContextDetails = computeLiveContextDetailsInternal(liveTrees, activeSet);
  const liveContextTokens = liveContextDetails.mostRecentContextTokens;
  const firewallZone = liveContextDetails.mostRecentFirewallZone;
  const liveContextProjId = liveContextDetails.liveContextProjId;
  const liveMeta = projMetaMap.get(liveContextProjId);
  const liveContextProjLabel = liveMeta ? liveMeta.projLabel : liveContextDetails.liveContextProjName;

  const governedFiltered = evalFiltered.filter((f) => f.tree && f.tree.isGoverned);
  const filteredGovernedTrees = governedFiltered.length;
  const filteredActiveSet = new Set();
  for (const f of filtered) {
    const t = f && f.tree;
    if (!t) continue;
    if (t.rootId && activeSet.has(t.rootId)) filteredActiveSet.add(t.rootId);
    for (const id of Array.isArray(t.members) ? t.members : []) {
      if (activeSet.has(id)) filteredActiveSet.add(id);
    }
  }
  const filteredActiveConversations = filteredActiveSet.size;

  const ctxOpts = { indexer, startMs, endMs, isBoundedWindow };
  const overall = summarizeGroup(evalFiltered, '__overall__', 'Overall', params, convById, ctxOpts);
  let governedP50Tokens = 0;
  let governedP90Tokens = 0;
  if (governedFiltered.length > 0) {
    const govSummary = summarizeGroup(governedFiltered, '__governed__', 'Governed', params, convById, ctxOpts);
    governedP50Tokens = govSummary.p50Tokens;
    governedP90Tokens = govSummary.p90Tokens;
  }

  let mode4PeakSaved = 0;
  let mode4CoordPeak = 0;
  let peakCoordSource = params.source === 'claude' ? 'claude' : 'antigravity';
  let hasCoordPeakOwner = false;
  for (const f of evalFiltered) {
    const split = getMode4SplitForTree(indexer, f, startMs, endMs, params.tier, isBoundedWindow);
    mode4PeakSaved += split.full.deltaPeak;
    if (split.full.coordPeak > mode4CoordPeak || (!hasCoordPeakOwner && evalFiltered.length > 0)) {
      mode4CoordPeak = Math.max(mode4CoordPeak, split.full.coordPeak);
      peakCoordSource = resolveTreeSource(f.tree, convById);
      hasCoordPeakOwner = true;
    }
  }
  const peakSavedTokens = cleanZero(mode4PeakSaved);
  const ceilingMarginTokens = cleanZero(engine.PEAK_CEILING - mode4CoordPeak);
  const peakCoordTokens = cleanZero(mode4CoordPeak);

  const byProj = new Map();
  for (const f of evalFiltered) {
    const pid = safeProjId(f.tree.project && f.tree.project.projId);
    const pname = safeProjName(f.tree.project && f.tree.project.projName);
    if (!byProj.has(pid)) byProj.set(pid, { projId: pid, projName: pname, items: [] });
    byProj.get(pid).items.push(f);
  }
  const projects = [];
  for (const entry of byProj.values()) {
    const metaEntry = projMetaMap.get(entry.projId);
    const projLabel = metaEntry ? metaEntry.projLabel : entry.projName;
    const sources = metaEntry ? metaEntry.sources.slice() : ['antigravity'];
    projects.push(summarizeGroup(entry.items, entry.projId, entry.projName, params, convById, {
      ...ctxOpts,
      projLabel,
      sources,
    }));
  }
  projects.sort((a, b) =>
    (Math.abs(b.netSavedTokens) - Math.abs(a.netSavedTokens)) ||
    (b.actualTokens - a.actualTokens) ||
    a.projName.localeCompare(b.projName));

  const tier2Status = typeof indexer.getTier2CalibrationStatus === 'function'
    ? indexer.getTier2CalibrationStatus()
    : null;
  const pricingConfig = typeof indexer.getPricingConfig === 'function'
    ? indexer.getPricingConfig()
    : { loaded: false, models: {} };
  const pricingConfigured = Boolean(pricingConfig && pricingConfig.loaded && pricingConfig.models && Object.keys(pricingConfig.models).length > 0);
  const quotaSnapshots = typeof indexer.getQuotaSnapshots === 'function'
    ? indexer.getQuotaSnapshots()
    : [];
  const quotaSnapshotsLoaded = Array.isArray(quotaSnapshots) && quotaSnapshots.length > 0;
  const extraClaudeSpecs = collectExtraClaudeQuotaSpecs(quotaSnapshots);
  const claudeFamilies = [...new Set(extraClaudeSpecs.filter((s) => s.modelFamily).map((s) => s.modelFamily))];
  const analytics = buildUsageEfficiencyAndModels(evalFiltered, overall, pricingConfig, startMs, endMs, isBoundedWindow, convById, claudeFamilies);
  const quotaCalibration = buildSubscriptionQuotaCalibration(allTrees, pricingConfig, quotaSnapshots, analytics.poolTotals, convById);
  const tier2Note = tier2ClampNote(tier2Status, params);
  const gateHealthData = buildGateHealthData(evalFiltered, params, projMetaMap);

  const generatedAtMs = Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now());
  return {
    generatedAt: new Date(generatedAtMs).toISOString(),
    generatedAtMs,
    version: indexer.getVersion(),
    meta: {
      mode: params.mode,
      tier: params.tier,
      source: params.source,
      cachedWeight: params.cachedWeight,
      outputWeight: params.outputWeight,
      cacheWriteWeight: params.cacheWriteWeight,
      pricingConfigured,
      quotaSnapshotsLoaded,
      cohort: params.cohort,
      duration: params.duration,
      depth: params.depth,
      window: params.window,
      startMs,
      endMs,
      firewallZone,
      liveContextTokens,
      mostRecentContextTokens: liveContextDetails.mostRecentContextTokens,
      mostRecentFirewallZone: liveContextDetails.mostRecentFirewallZone,
      maxActiveContextTokens: liveContextDetails.maxActiveContextTokens,
      liveContextProjName: liveContextDetails.liveContextProjName,
      liveContextProjId,
      liveContextProjLabel,
      activeConversations: activeIds.length,
      filteredActiveConversations,
      governedTrees: globalGovernedTrees,
      filteredGovernedTrees,
      governedP50Tokens,
      governedP90Tokens,
      peakCoordTokens,
      peakCoordSource,
      totalTrees: allTrees.length,
      totalConversations: convList.length,
      tier2Calibration: tier2Status,
    },
    kpis: {
      savingsPct: overall.savingsPct,
      totalSavedTokens: overall.netSavedTokens,
      enforcedDirectTokens: overall.enforcedDirectTokens,
      guidedDirectTokens: overall.guidedDirectTokens,
      totalActualTokens: overall.actualTokens,
      p50Tokens: overall.p50Tokens,
      p90Tokens: overall.p90Tokens,
      peakSavedTokens,
      ceilingMarginTokens,
    },
    overall,
    usageBreakdown: analytics.usageBreakdown,
    efficiency: analytics.efficiency,
    byModel: analytics.byModel,
    subscriptionSavings: {
      costWeighted: analytics.costWeighted,
      quotaCalibration,
    },
    abScorecard: tier2Status && tier2Status.scorecard ? tier2Status.scorecard : null,
    projects,
    mechanisms: withTier2Note(buildMechanisms(evalFiltered, params), tier2Note),
    mechanismsDetailed: withTier2Note(buildMechanismsDetailed(evalFiltered, params), tier2Note),
    gateHealth: gateHealthData.alerts,
    gateHealthSummary: gateHealthData.summary,
  };
}

function alignedBucketCount(startMs, endMs, stepMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 1;
  const step = Math.max(1, Math.floor(Number.isFinite(stepMs) && stepMs > 0 ? stepMs : 60000));
  const count = Math.floor(endMs / step) - Math.floor(startMs / step) + 1;
  return Number.isFinite(count) && count > 1 ? count : 1;
}

function resolveBucketPlan(params, startMs, endMs) {
  const p = params && typeof params === 'object' ? params : {};
  const s = Number.isFinite(startMs) ? startMs : 0;
  const e = Number.isFinite(endMs) ? Math.max(s, endMs) : s;
  const rawSpan = e - s + 1;
  const span = Number.isFinite(rawSpan) && rawSpan > 1 ? rawSpan : 1;
  const minForCap = Math.ceil(span / MAX_BUCKETS);
  const maxPresetStep = BUCKET_STEPS[BUCKET_STEPS.length - 1];
  const stepUpForCap = (curStep) => {
    const nextTarget = curStep < maxPresetStep
      ? curStep + 1
      : Math.max(curStep + maxPresetStep, Math.ceil(span / (MAX_BUCKETS - 1)));
    const candidate = Number.isFinite(nextTarget) ? snapBucketStep(nextTarget) : curStep * 2;
    const grown = candidate > curStep ? candidate : curStep * 2;
    return Number.isFinite(grown) ? grown : Number.MAX_VALUE;
  };

  let explicitReq = null;
  if (p.rawBucketMs !== null && p.rawBucketMs !== undefined) {
    const n = Number(p.rawBucketMs);
    if (Number.isFinite(n) && n > 0) explicitReq = Math.floor(n);
  } else if (p.rawBucket && Object.prototype.hasOwnProperty.call(BUCKET_PRESETS, p.rawBucket)) {
    explicitReq = BUCKET_PRESETS[p.rawBucket];
  }

  if (explicitReq === null) {
    const autoTarget = Math.max(60000, Math.ceil(span / 120), minForCap);
    let step = Number.isFinite(autoTarget) ? snapBucketStep(autoTarget) : Number.MAX_VALUE;
    while (alignedBucketCount(s, e, step) > MAX_BUCKETS) {
      const nextStep = stepUpForCap(step);
      if (nextStep <= step) break;
      step = nextStep;
    }
    return { requestedBucketMs: step, effectiveBucketMs: step, autoCoarsened: false };
  }

  const requestedBucketMs = Math.max(60000, explicitReq);
  let effectiveBucketMs = requestedBucketMs;
  if (alignedBucketCount(s, e, effectiveBucketMs) > MAX_BUCKETS) {
    const baseTarget = Math.max(60000, requestedBucketMs, minForCap);
    effectiveBucketMs = Number.isFinite(baseTarget) ? snapBucketStep(baseTarget) : Number.MAX_VALUE;
    while (alignedBucketCount(s, e, effectiveBucketMs) > MAX_BUCKETS) {
      const nextStep = stepUpForCap(effectiveBucketMs);
      if (nextStep <= effectiveBucketMs) break;
      effectiveBucketMs = nextStep;
    }
  }
  const autoCoarsened = effectiveBucketMs > explicitReq;
  return { requestedBucketMs, effectiveBucketMs, autoCoarsened };
}

function firstValidInWindowTurnTs(turns, startMs, endMs) {
  for (const u of Array.isArray(turns) ? turns : []) {
    if (Number.isFinite(u && u.tsMs) && u.tsMs >= startMs && u.tsMs <= endMs) {
      return u.tsMs;
    }
  }
  return startMs;
}

function getProjAcc(map, pid, pname, plabel) {
  let entry = map.get(pid);
  if (!entry) {
    entry = {
      projId: pid,
      projName: pname,
      projLabel: plabel,
      treeCount: 0,
      posSum: 0,
      enforcedPosSum: 0,
      guidedPosSum: 0,
      penSum: 0,
      calibratedTokens: 0,
      peakSavedTokens: 0,
    };
    map.set(pid, entry);
  }
  return entry;
}

function summarizeProjAcc(entry, isMode4) {
  if (isMode4) {
    const savedTokens = cleanZero(entry.peakSavedTokens);
    return {
      verifiedTokens: savedTokens,
      enforcedDirectTokens: 0,
      guidedDirectTokens: 0,
      calibratedTokens: 0,
      savedTokens,
      negativeTokens: 0,
      netTokens: savedTokens,
    };
  }
  const ver = cleanZero(entry.posSum >= 0 ? entry.posSum : 0);
  const neg = cleanZero(entry.posSum >= 0 ? entry.penSum : entry.penSum + entry.posSum);
  const cal = cleanZero(entry.calibratedTokens);
  const savedTokens = cleanZero(ver + cal);
  const netTokens = cleanZero(savedTokens + neg);
  const { enforcedDirectTokens, guidedDirectTokens } = splitVerifiedDirect(
    ver,
    Math.max(0, entry.enforcedPosSum),
    Math.max(0, entry.guidedPosSum),
  );
  return {
    verifiedTokens: ver,
    enforcedDirectTokens,
    guidedDirectTokens,
    calibratedTokens: cal,
    savedTokens,
    negativeTokens: neg,
    netTokens,
  };
}

function buildBucketByProject(byProjMap, isMode4) {
  const byProject = [];
  for (const entry of byProjMap.values()) {
    const s = summarizeProjAcc(entry, isMode4);
    if (s.savedTokens > 0 || s.negativeTokens < 0) {
      byProject.push({
        projId: entry.projId,
        projName: entry.projName,
        projLabel: entry.projLabel,
        savedTokens: s.savedTokens,
        negativeTokens: s.negativeTokens,
        netTokens: s.netTokens,
      });
    }
  }
  byProject.sort((a, b) =>
    (b.savedTokens - a.savedTokens) ||
    (Math.abs(b.netTokens) - Math.abs(a.netTokens)) ||
    a.projName.localeCompare(b.projName));
  return byProject;
}

function buildTimeseriesPayload(indexer, params, nowMs) {
  const { projMetaMap, filtered, startMs, endMs, isBoundedWindow } = filterDataset(indexer, params, nowMs);
  const evalFiltered = applyTierToFiltered(filtered, params.tier);
  const { requestedBucketMs, effectiveBucketMs, autoCoarsened } = resolveBucketPlan(params, startMs, endMs);
  const alignedStartMs = Math.floor(startMs / effectiveBucketMs) * effectiveBucketMs;
  const n = Math.max(1, Math.min(MAX_BUCKETS, alignedBucketCount(startMs, endMs, effectiveBucketMs)));

  // Lock buckets to wall-clock multiples of effectiveBucketMs so completed
  // historical buckets never drift or split across rolling-window refreshes.
  // Clamp bucket 0's label to startMs so every bucket tsMs stays within
  // [startMs, endMs] while buckets i >= 1 sit on exact wall-clock boundaries.
  const acc = new Array(n);
  for (let i = 0; i < n; i++) {
    acc[i] = {
      tsMs: Math.max(startMs, alignedStartMs + i * effectiveBucketMs),
      posSum: 0,
      enforcedPosSum: 0,
      guidedPosSum: 0,
      penSum: 0,
      calibratedTokens: 0,
      peakSavedTokens: 0,
      peakEnforcedTokens: 0,
      peakGuidedTokens: 0,
      turnCount: 0,
      compactions: 0,
      byProj: new Map(),
    };
  }

  const idxOf = (tsMs) => {
    const raw = Math.floor((tsMs - alignedStartMs) / effectiveBucketMs);
    if (raw < 0) return 0;
    if (raw >= n) return n - 1;
    return raw;
  };

  let mode4TotalDelta = 0;
  let mode4TotalEnf = 0;
  let mode4TotalGui = 0;
  let mode4ActualPeakSum = 0;
  let mode4CfPeakSum = 0;
  const inWindowEvents = [];
  const windowProjMap = new Map();
  const isMode4 = params.mode === 4;

  for (const f of evalFiltered) {
    const pid = safeProjId(f.tree.project && f.tree.project.projId);
    const pname = safeProjName(f.tree.project && f.tree.project.projName);
    const metaEntry = projMetaMap.get(pid);
    const plabel = metaEntry ? metaEntry.projLabel : pname;
    const winProj = getProjAcc(windowProjMap, pid, pname, plabel);
    winProj.treeCount += 1;

    for (const u of f.turns) {
      if (!Number.isFinite(u.tsMs) || u.tsMs < startMs || u.tsMs > endMs) continue;
      acc[idxOf(u.tsMs)].turnCount += 1;
    }

    const compTsList = Array.isArray(f.tree && f.tree.compactionTsMs) ? f.tree.compactionTsMs : [];
    for (const cts of compTsList) {
      if (!Number.isFinite(cts) || cts < startMs || cts > endMs) continue;
      acc[idxOf(cts)].compactions += 1;
    }

    const split = getMode4SplitForTree(indexer, f, startMs, endMs, params.tier, isBoundedWindow);
    mode4TotalDelta += split.full.deltaPeak;
    if (split.full.deltaPeak > 0) {
      const ts = (Number.isFinite(split.full.peakTsMs) && split.full.peakTsMs >= startMs && split.full.peakTsMs <= endMs)
        ? split.full.peakTsMs
        : firstValidInWindowTurnTs(f.turns, startMs, endMs);
      const b = acc[idxOf(ts)];
      b.peakSavedTokens += split.full.deltaPeak;
      if (isMode4) {
        b.peakEnforcedTokens += split.enforcedDelta;
        b.peakGuidedTokens += split.guidedDelta;
        getProjAcc(b.byProj, pid, pname, plabel).peakSavedTokens += split.full.deltaPeak;
        winProj.peakSavedTokens += split.full.deltaPeak;
      }
    }

    if (isMode4) {
      mode4TotalEnf += split.enforcedDelta;
      mode4TotalGui += split.guidedDelta;
      mode4ActualPeakSum += split.full.actualPeak;
      mode4CfPeakSum += split.full.cfPeak;
    } else {
      for (const e of f.events) {
        if (!Number.isFinite(e.tsMs) || e.tsMs < startMs || e.tsMs > endMs) continue;
        inWindowEvents.push(e);
        const v = engine.savedValue(e, params.mode, params.cachedWeight);
        const b = acc[idxOf(e.tsMs)];
        const bp = getProjAcc(b.byProj, pid, pname, plabel);
        if (e.tier === '1c' || e.tier === '1e') {
          b.penSum += v;
          bp.penSum += v;
          winProj.penSum += v;
        } else {
          b.posSum += v;
          bp.posSum += v;
          winProj.posSum += v;
          if (isGuidedEvent(e)) {
            b.guidedPosSum += v;
            bp.guidedPosSum += v;
            winProj.guidedPosSum += v;
          } else {
            b.enforcedPosSum += v;
            bp.enforcedPosSum += v;
            winProj.enforcedPosSum += v;
          }
        }
      }

      const t2 = params.includeTier2 ? engine.tier2ForFiltered(f, params.mode, params.cachedWeight) : 0;
      if (t2 > 0 && f.turns.length > 0) {
        const validTurns = f.turns.filter((u) => Number.isFinite(u.tsMs) && u.tsMs >= startMs && u.tsMs <= endMs);
        if (validTurns.length > 0) {
          const totalW = validTurns.reduce((s, u) => s + Math.max(0, Number(u.ctx) || 0), 0);
          let assigned = 0;
          for (let i = 0; i < validTurns.length; i++) {
            const u = validTurns[i];
            let share;
            if (i === validTurns.length - 1) {
              share = t2 - assigned;
            } else {
              const w = totalW > 0 ? Math.max(0, Number(u.ctx) || 0) / totalW : 1 / validTurns.length;
              share = t2 * w;
              assigned += share;
            }
            const tb = acc[idxOf(u.tsMs)];
            tb.calibratedTokens += share;
            getProjAcc(tb.byProj, pid, pname, plabel).calibratedTokens += share;
            winProj.calibratedTokens += share;
          }
        }
      }
    }
  }

  let sumCalibrated = 0;
  let maxPeak = 0;
  let totalTurns = 0;
  let totalCompactions = 0;

  const buckets = acc.map((b) => {
    totalTurns += b.turnCount;
    totalCompactions += b.compactions;
    const peak = cleanZero(b.peakSavedTokens);
    if (peak > maxPeak) maxPeak = peak;
    const byProject = buildBucketByProject(b.byProj, isMode4);

    if (isMode4) {
      const enforcedDirectTokens = cleanZero(Math.min(peak, Math.max(0, b.peakEnforcedTokens)));
      const guidedDirectTokens = cleanZero(Math.max(0, peak - enforcedDirectTokens));
      return {
        tsMs: b.tsMs,
        savedTokens: peak,
        enforcedDirectTokens,
        guidedDirectTokens,
        negativeTokens: 0,
        netTokens: peak,
        verifiedTokens: peak,
        calibratedTokens: 0,
        peakSavedTokens: peak,
        turnCount: b.turnCount,
        compactions: b.compactions,
        byProject,
      };
    }

    let rawVer = 0;
    let rawEnf = 0;
    let rawGui = 0;
    let rawNeg = 0;
    let rawCal = 0;
    for (const entry of b.byProj.values()) {
      const s = summarizeProjAcc(entry, false);
      rawVer += s.verifiedTokens;
      rawEnf += s.enforcedDirectTokens;
      rawGui += s.guidedDirectTokens;
      rawNeg += s.negativeTokens;
      rawCal += s.calibratedTokens;
    }
    const verifiedTokens = cleanZero(rawVer);
    let enforcedDirectTokens = 0;
    let guidedDirectTokens = 0;
    if (verifiedTokens > 0 && (rawEnf + rawGui > 0)) {
      enforcedDirectTokens = cleanZero(Math.min(verifiedTokens, rawEnf));
      guidedDirectTokens = cleanZero(Math.max(0, verifiedTokens - enforcedDirectTokens));
    }
    const negativeTokens = cleanZero(rawNeg);
    const calibratedTokens = cleanZero(rawCal);
    const savedTokens = cleanZero(verifiedTokens + calibratedTokens);
    const netTokens = cleanZero(savedTokens + negativeTokens);

    sumCalibrated += calibratedTokens;

    return {
      tsMs: b.tsMs,
      savedTokens,
      enforcedDirectTokens,
      guidedDirectTokens,
      negativeTokens,
      netTokens,
      verifiedTokens,
      calibratedTokens,
      peakSavedTokens: peak,
      turnCount: b.turnCount,
      compactions: b.compactions,
      byProject,
    };
  });

  const projects = [];
  for (const entry of windowProjMap.values()) {
    const s = summarizeProjAcc(entry, isMode4);
    projects.push({
      projId: entry.projId,
      projName: entry.projName,
      projLabel: entry.projLabel,
      treeCount: entry.treeCount,
      savedTokens: s.savedTokens,
      negativeTokens: s.negativeTokens,
      netTokens: s.netTokens,
    });
  }
  projects.sort((a, b) =>
    (Math.abs(b.netTokens) - Math.abs(a.netTokens)) ||
    (b.savedTokens - a.savedTokens) ||
    (b.treeCount - a.treeCount) ||
    a.projName.localeCompare(b.projName));

  const generatedAtMs = Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now());

  let summary;
  if (isMode4) {
    const m4Total = cleanZero(mode4TotalDelta);
    const m4Enf = cleanZero(Math.min(m4Total, Math.max(0, mode4TotalEnf)));
    const m4Gui = cleanZero(Math.max(0, m4Total - m4Enf));
    summary = {
      savedTokens: m4Total,
      enforcedDirectTokens: m4Enf,
      guidedDirectTokens: m4Gui,
      negativeTokens: 0,
      netTokens: m4Total,
      verifiedTokens: m4Total,
      calibratedTokens: 0,
      peakSavedTokens: cleanZero(maxPeak),
      deltaPeakTokens: m4Total,
      actualTokens: cleanZero(mode4ActualPeakSum),
      savingsPct: cleanZero(mode4TotalDelta / Math.max(mode4CfPeakSum, 1) * 100),
      turnCount: totalTurns,
      compactions: totalCompactions,
      treeCount: evalFiltered.length,
    };
  } else {
    const tsAgg = engine.aggregate(evalFiltered, params.mode, {
      cachedWeight: params.cachedWeight,
      includeTier2: params.includeTier2,
      outputWeight: params.outputWeight,
      cacheWriteWeight: params.cacheWriteWeight,
    });
    const decomp = decomposeEvents(inWindowEvents, params.mode, params.cachedWeight, sumCalibrated, params.includeTier2);
    summary = {
      savedTokens: cleanZero(decomp.verifiedTokens + decomp.calibratedTokens),
      enforcedDirectTokens: decomp.enforcedDirectTokens,
      guidedDirectTokens: decomp.guidedDirectTokens,
      negativeTokens: decomp.negativeTokens,
      netTokens: decomp.netSavedTokens,
      verifiedTokens: decomp.verifiedTokens,
      calibratedTokens: decomp.calibratedTokens,
      peakSavedTokens: cleanZero(maxPeak),
      deltaPeakTokens: cleanZero(mode4TotalDelta),
      actualTokens: cleanZero(tsAgg.actual),
      savingsPct: cleanZero(tsAgg.rate),
      turnCount: totalTurns,
      compactions: totalCompactions,
      treeCount: evalFiltered.length,
    };
  }

  return {
    generatedAt: new Date(generatedAtMs).toISOString(),
    generatedAtMs,
    version: indexer.getVersion(),
    mode: params.mode,
    tier: params.tier,
    source: params.source,
    cachedWeight: params.cachedWeight,
    startMs,
    endMs,
    requestedBucketMs,
    effectiveBucketMs,
    autoCoarsened,
    bucketCount: buckets.length,
    summary,
    buckets,
    projects,
  };
}

function buildProjectsPayload(indexer, nowMs, sourceOrParams = 'all') {
  const { allTrees, convById, projMetaMap } = getIndexerDerived(indexer);
  const hasFilterParams = Boolean(sourceOrParams && typeof sourceOrParams === 'object');
  const rawSource = hasFilterParams ? sourceOrParams.source : sourceOrParams;
  const wantSource = (rawSource === 'antigravity' || rawSource === 'claude') ? rawSource : 'all';

  const matchingCounts = new Map();
  if (hasFilterParams) {
    const filterParams = { ...parseQueryParams(), ...sourceOrParams, projects: [] };
    const { filtered } = filterDataset(indexer, filterParams, nowMs);
    for (const f of filtered) {
      const pid = safeProjId(f.tree && f.tree.project && f.tree.project.projId);
      matchingCounts.set(pid, (matchingCounts.get(pid) || 0) + 1);
    }
  }

  const map = new Map();
  for (const t of allTrees) {
    if (wantSource !== 'all' && resolveTreeSource(t, convById) !== wantSource) continue;
    const projId = safeProjId(t.project && t.project.projId);
    const projName = safeProjName(t.project && t.project.projName);
    const metaEntry = projMetaMap.get(projId);
    const projLabel = metaEntry ? metaEntry.projLabel : projName;
    const sources = metaEntry ? metaEntry.sources.slice() : [resolveTreeSource(t, convById)];
    const endMs = Number.isFinite(t.endMs) ? Math.floor(t.endMs) : 0;
    const prev = map.get(projId);
    if (!prev) {
      map.set(projId, { projId, projName, projLabel, sources, treeCount: 1, lastActiveMs: endMs });
    } else {
      prev.treeCount += 1;
      if (endMs > prev.lastActiveMs) prev.lastActiveMs = endMs;
    }
  }
  const projects = [...map.values()]
    .map((entry) => ({
      ...entry,
      matchingTreeCount: hasFilterParams ? (matchingCounts.get(entry.projId) || 0) : entry.treeCount,
    }))
    .sort((a, b) => (b.lastActiveMs - a.lastActiveMs) || a.projName.localeCompare(b.projName));
  const generatedAtMs = Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now());
  return {
    generatedAt: new Date(generatedAtMs).toISOString(),
    generatedAtMs,
    version: indexer.getVersion(),
    source: wantSource,
    projects,
  };
}

function buildSessionsPayload(indexer, params, nowMs) {
  const { convById, projMetaMap, filtered, startMs, endMs, isBoundedWindow } = filterDataset(indexer, params, nowMs);
  const evalFiltered = applyTierToFiltered(filtered, params.tier);
  const ctxOpts = { indexer, startMs, endMs, isBoundedWindow };
  const items = [];

  for (const f of evalFiltered) {
    const t = f && f.tree;
    if (!t) continue;
    const pid = safeProjId(t.project && t.project.projId);
    const pname = safeProjName(t.project && t.project.projName);
    const metaEntry = projMetaMap.get(pid);
    const projLabel = metaEntry ? metaEntry.projLabel : pname;
    const source = resolveTreeSource(t, convById);

    const gateData = buildGateHealthData([f], params, projMetaMap);
    const alerts = gateData.summary.groups.map((g) => g.tag);
    if (params.event && !alerts.includes(params.event)) continue;

    const grp = summarizeGroup([f], pid, pname, params, convById, ctxOpts);
    let peakRootCtx = 0;
    let rawInputTokens = 0;
    let cacheCreateTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let lastActiveMs = 0;

    for (const u of Array.isArray(f.turns) ? f.turns : []) {
      const rawIn = Number.isFinite(u.rawInput)
        ? u.rawInput
        : Math.max(0, (Number(u.input) || 0) - (Number(u.cacheCreate) || 0));
      const cacheCr = Number.isFinite(u.cacheCreate) ? u.cacheCreate : 0;
      const cacheRd = Number.isFinite(u.cacheRead) ? u.cacheRead : 0;
      const outTok = Number.isFinite(u.output) ? u.output : 0;
      const ctx = Number.isFinite(u.ctx) ? u.ctx : (rawIn + cacheCr + cacheRd);
      if (u.isRoot && ctx > peakRootCtx) peakRootCtx = ctx;
      rawInputTokens += rawIn;
      cacheCreateTokens += cacheCr;
      cacheReadTokens += cacheRd;
      outputTokens += outTok;
      if (Number.isFinite(u.tsMs) && u.tsMs > lastActiveMs) lastActiveMs = Math.floor(u.tsMs);
    }
    if (!(lastActiveMs > 0) && Number.isFinite(t.endMs)) {
      lastActiveMs = Math.floor(t.endMs);
    }

    const subagentCount = Number.isFinite(t.subagentCount)
      ? Math.max(0, Math.floor(t.subagentCount))
      : Math.max(0, (Array.isArray(t.members) ? t.members.length - 1 : 0));

    items.push({
      projId: pid,
      projName: pname,
      projLabel,
      source,
      isGoverned: Boolean(t.isGoverned),
      turnCount: Array.isArray(f.turns) ? f.turns.length : 0,
      subagentCount,
      userPrompts: countUserPromptsForItem(f, startMs, endMs, isBoundedWindow),
      compactionCount: countCompactionsForItem(f, startMs, endMs, isBoundedWindow),
      peakRootCtx: cleanZero(peakRootCtx),
      firewallZone: firewallZoneFor(peakRootCtx),
      netSavedTokens: grp.netSavedTokens,
      enforcedTokens: grp.enforcedDirectTokens,
      guidedTokens: grp.guidedDirectTokens,
      negativeTokens: grp.negativeTokens,
      actualTokens: grp.actualTokens,
      savingsPct: grp.savingsPct,
      rawInputTokens: cleanZero(rawInputTokens),
      cacheCreateTokens: cleanZero(cacheCreateTokens),
      cacheReadTokens: cleanZero(cacheReadTokens),
      outputTokens: cleanZero(outputTokens),
      lastActiveMs,
      alerts,
    });
  }

  items.sort((a, b) =>
    (b.lastActiveMs - a.lastActiveMs) ||
    (Math.abs(b.netSavedTokens) - Math.abs(a.netSavedTokens)) ||
    a.projLabel.localeCompare(b.projLabel));

  const limit = Number.isFinite(params.limit) ? Math.max(1, Math.min(200, Math.floor(params.limit))) : 100;
  const sessions = items.slice(0, limit).map((item, idx) => ({
    sessionIndex: idx + 1,
    sessionLabel: 'Session #' + (idx + 1),
    ...item,
  }));

  const generatedAtMs = Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now());
  return {
    generatedAt: new Date(generatedAtMs).toISOString(),
    generatedAtMs,
    version: indexer.getVersion(),
    totalMatching: items.length,
    limit,
    event: typeof params.event === 'string' ? params.event : '',
    sessions,
  };
}

function createDashboardServer(options = {}) {
  const port = options.port === undefined ? DEFAULT_PORT : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError('Invalid port: expected integer 0..65535');
  }
  const portFallback = options.portFallback === true;
  const onFallbackLog = typeof options.onPortFallback === 'function'
    ? options.onPortFallback
    : (msg) => { process.stderr.write(msg); };
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxSseClients = Number.isInteger(options.maxSseClients) && options.maxSseClients > 0
    ? options.maxSseClients
    : DEFAULT_MAX_SSE_CLIENTS;
  const pingMs = Number.isFinite(options.pingMs) && options.pingMs > 0
    ? Math.floor(options.pingMs)
    : DEFAULT_PING_MS;
  const versionPollMs = Number.isFinite(options.versionPollMs) && options.versionPollMs > 0
    ? Math.floor(options.versionPollMs)
    : DEFAULT_VERSION_POLL_MS;
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
  const launchToken = (typeof options.launchToken === 'string' && options.launchToken.length > 0)
    ? options.launchToken
    : crypto.randomBytes(24).toString('hex');
  const cookieSecret = (typeof options.cookieSecret === 'string' && options.cookieSecret.length > 0)
    ? options.cookieSecret
    : crypto.randomBytes(24).toString('hex');

  const sseClients = new Set();
  let pingTimer = null;
  let versionTimer = null;
  let boundPort = null;
  let cookieName = '';
  let launchUrl = '';
  let running = false;
  let stopping = false;
  let lastBroadcastVersion = -1;

  const externalIndexer = !!options.indexer;
  const userOnChange = options.indexerOptions && typeof options.indexerOptions.onChange === 'function'
    ? options.indexerOptions.onChange
    : null;

  const indexer = externalIndexer
    ? options.indexer
    : createIndexer({
      ...(options.indexerOptions || {}),
      now,
      onChange: (ids) => {
        if (userOnChange) {
          try { userOnChange(ids); } catch { /* ignore */ }
        }
        broadcastUpdate();
      },
    });

  function sendJson(res, statusCode, bodyObj, isHead, extraHeaders) {
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(payload.length),
      ...(extraHeaders || {}),
    };
    res.writeHead(statusCode, headers);
    if (isHead) res.end();
    else res.end(payload);
  }

  function servePublicFile(res, fileName, contentType, isHead, extraHeaders) {
    const target = path.resolve(publicDir, fileName);
    if (target !== path.join(publicDir, fileName) || !target.startsWith(publicDir + path.sep)) {
      return sendJson(res, 404, { error: 'Not found' }, isHead);
    }
    let st;
    try {
      st = fs.lstatSync(target);
    } catch {
      return sendJson(res, 404, { error: 'Asset not found' }, isHead);
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return sendJson(res, 404, { error: 'Asset not found' }, isHead);
    }
    let buf;
    try {
      buf = fs.readFileSync(target);
    } catch {
      return sendJson(res, 500, { error: 'Failed to read asset' }, isHead);
    }
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Content-Length': String(buf.length),
      ...(extraHeaders || {}),
    };
    res.writeHead(200, headers);
    if (isHead) res.end();
    else res.end(buf);
  }

  function ensureSseTimers() {
    if (!pingTimer) {
      pingTimer = setInterval(() => {
        for (const clientRes of [...sseClients]) {
          try { clientRes.write(': ping\n\n'); } catch { removeSseClient(clientRes); }
        }
      }, pingMs);
      if (pingTimer.unref) pingTimer.unref();
    }
    if (externalIndexer && !versionTimer) {
      lastBroadcastVersion = indexer.getVersion();
      versionTimer = setInterval(() => {
        if (stopping || sseClients.size === 0) return;
        const cur = indexer.getVersion();
        if (cur !== lastBroadcastVersion) {
          broadcastUpdate();
        }
      }, versionPollMs);
      if (versionTimer.unref) versionTimer.unref();
    }
  }

  function stopSseTimersIfIdle() {
    if (sseClients.size > 0) return;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (versionTimer) { clearInterval(versionTimer); versionTimer = null; }
  }

  function removeSseClient(res) {
    if (!sseClients.delete(res)) return;
    stopSseTimersIfIdle();
  }

  function broadcastUpdate() {
    if (stopping) return;
    const ver = indexer.getVersion();
    lastBroadcastVersion = ver;
    if (sseClients.size === 0) return;
    const data = JSON.stringify({ version: ver, tsMs: Math.floor(now()) });
    const frame = 'event: update\ndata: ' + data + '\n\n';
    for (const clientRes of [...sseClients]) {
      try { clientRes.write(frame); } catch { removeSseClient(clientRes); }
    }
  }

  function isAuthorized(req) {
    return hasValidSessionCookie(req.headers.cookie, cookieName, cookieSecret) ||
      hasValidBearer(req.headers.authorization, launchToken);
  }

  function handleSse(req, res, isHead) {
    if (isHead) {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
      });
      res.end();
      return;
    }
    if (sseClients.size >= maxSseClients) {
      return sendJson(res, 503, { error: 'Too many SSE clients' }, false);
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(': connected\n\n');
    sseClients.add(res);
    ensureSseTimers();
    const cleanup = () => removeSseClient(res);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  function handleRequest(req, res) {
    const method = req.method || '';
    const isHead = method === 'HEAD';

    // 1. Strict Host header check (DNS-rebinding guard).
    const expectedHost = '127.0.0.1:' + boundPort;
    const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    if (rawHost !== expectedHost) {
      return sendJson(res, 403, { error: 'Forbidden host' }, isHead);
    }

    // 2. Strict HTTP method allowlist.
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { error: 'Method not allowed' }, false, { Allow: 'GET, HEAD' });
    }

    // 3. Parse URL safely (reject scheme-relative //host/... paths).
    const rawUrl = typeof req.url === 'string' ? req.url : '/';
    if (rawUrl.startsWith('//')) {
      return sendJson(res, 400, { error: 'Bad request' }, isHead);
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, 'http://' + expectedHost);
    } catch {
      return sendJson(res, 400, { error: 'Bad request' }, isHead);
    }
    const pathname = parsedUrl.pathname;

    // 4. Favicon returns 204 with security headers.
    if (pathname === '/favicon.ico') {
      res.writeHead(204, { ...SECURITY_HEADERS });
      res.end();
      return;
    }

    // 5. Root HTML entry: bootstrap via ?token= OR F5 reload via cookie/Bearer.
    if (pathname === '/' && !hasSuspiciousRawPath(rawUrl)) {
      if (parsedUrl.searchParams.has('token')) {
        const tokenParam = parsedUrl.searchParams.get('token') || '';
        const sfm = typeof req.headers['sec-fetch-mode'] === 'string'
          ? req.headers['sec-fetch-mode'].trim().toLowerCase()
          : '';
        if (!safeEquals(tokenParam, launchToken)) {
          return sendJson(res, 401, { error: 'Invalid launch token' }, isHead);
        }
        if (sfm && sfm !== 'navigate') {
          return sendJson(res, 403, { error: 'Bootstrap requires navigation mode' }, isHead);
        }
        const extra = method === 'GET'
          ? { 'Set-Cookie': cookieName + '=' + cookieSecret + '; HttpOnly; SameSite=Strict; Path=/' }
          : null;
        return servePublicFile(res, 'index.html', 'text/html; charset=utf-8', isHead, extra);
      }

      if (isBlockedFetchSite(req)) {
        return sendJson(res, 403, { error: 'Cross-site request rejected' }, isHead);
      }
      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Authentication required' }, isHead);
      }
      return servePublicFile(res, 'index.html', 'text/html; charset=utf-8', isHead, null);
    }

    // 6. All other routes require same-origin/none Sec-Fetch-Site and valid auth.
    if (isBlockedFetchSite(req)) {
      return sendJson(res, 403, { error: 'Cross-site request rejected' }, isHead);
    }
    if (!isAuthorized(req)) {
      return sendJson(res, 401, { error: 'Authentication required' }, isHead);
    }

    // Reject path-traversal attempts before route lookup.
    if (hasSuspiciousRawPath(rawUrl)) {
      return sendJson(res, 404, { error: 'Not found' }, isHead);
    }

    // 7. Strict static asset allowlist.
    if (Object.prototype.hasOwnProperty.call(STATIC_ASSETS, pathname)) {
      const asset = STATIC_ASSETS[pathname];
      return servePublicFile(res, asset.file, asset.type, isHead, null);
    }

    // 8. API routes.
    if (pathname === '/api/snapshot') {
      const params = parseQueryParams(parsedUrl.searchParams);
      return sendJson(res, 200, buildSnapshotPayload(indexer, params, now()), isHead);
    }
    if (pathname === '/api/timeseries') {
      const params = parseQueryParams(parsedUrl.searchParams);
      return sendJson(res, 200, buildTimeseriesPayload(indexer, params, now()), isHead);
    }
    if (pathname === '/api/projects') {
      const params = parseQueryParams(parsedUrl.searchParams);
      return sendJson(res, 200, buildProjectsPayload(indexer, now(), params), isHead);
    }
    if (pathname === '/api/sessions') {
      const params = parseQueryParams(parsedUrl.searchParams);
      return sendJson(res, 200, buildSessionsPayload(indexer, params, now()), isHead);
    }
    if (pathname === '/api/events') {
      return handleSse(req, res, isHead);
    }

    return sendJson(res, 404, { error: 'Not found' }, isHead);
  }

  const server = http.createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal server error' }, req.method === 'HEAD');
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    }
  });

  async function start() {
    if (running) {
      return { port: boundPort, host: '127.0.0.1', url: launchUrl, cookieName, launchToken };
    }
    stopping = false;
    if (options.startIndexer !== false && indexer && typeof indexer.start === 'function') {
      if (!indexer.isRunning || !indexer.isRunning()) {
        await indexer.start();
      }
    }
    lastBroadcastVersion = indexer.getVersion();

    function listenOnce(targetPort) {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          boundPort = addr && typeof addr === 'object' ? addr.port : targetPort;
          cookieName = 'tg_session_' + boundPort;
          launchUrl = 'http://127.0.0.1:' + boundPort + '/?token=' + launchToken;
          running = true;
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(targetPort, '127.0.0.1');
      });
    }

    try {
      try {
        await listenOnce(port);
      } catch (err) {
        if (portFallback && port !== 0 && err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
          onFallbackLog('[INFO] Port ' + port + ' unavailable (' + err.code + '); falling back to an available local port.\n');
          await listenOnce(0);
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (!externalIndexer && indexer && typeof indexer.stop === 'function') {
        try { indexer.stop(); } catch { /* ignore */ }
      }
      throw err;
    }

    return { port: boundPort, host: '127.0.0.1', url: launchUrl, cookieName, launchToken };
  }

  async function stop() {
    stopping = true;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (versionTimer) { clearInterval(versionTimer); versionTimer = null; }
    for (const clientRes of [...sseClients]) {
      try { clientRes.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    if (indexer && typeof indexer.stop === 'function') {
      try { indexer.stop(); } catch { /* ignore */ }
    }
    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    }
    running = false;
  }

  return {
    start,
    stop,
    broadcastUpdate,
    getAddress: () => (running ? { host: '127.0.0.1', port: boundPort } : null),
    getPort: () => boundPort,
    getLaunchUrl: () => launchUrl,
    getCookieName: () => cookieName,
    getSseCount: () => sseClients.size,
    isRunning: () => running,
    server,
    indexer,
  };
}

function parseCliArgs(argv) {
  const out = {
    port: DEFAULT_PORT,
    portExplicit: false,
    portFallback: false,
    once: false,
    noWatch: false,
    brainRoots: null,
    claudeProjectsRoots: null,
    telemetryDir: undefined,
  };
  let explicitFallbackFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') {
      out.once = true;
    } else if (arg === '--no-watch') {
      out.noWatch = true;
    } else if (arg === '--port-fallback') {
      explicitFallbackFlag = true;
    } else if (arg === '--port') {
      const next = argv[++i];
      const n = Number(next);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new RangeError('Invalid --port value: ' + String(next));
      }
      out.port = n;
      out.portExplicit = true;
    } else if (arg === '--brain-root') {
      const next = argv[++i];
      if (typeof next !== 'string' || !next) throw new Error('Missing --brain-root path');
      if (!out.brainRoots) out.brainRoots = [];
      out.brainRoots.push(next);
    } else if (arg === '--claude-root') {
      const next = argv[++i];
      if (typeof next !== 'string' || !next) throw new Error('Missing --claude-root path');
      if (!out.claudeProjectsRoots) out.claudeProjectsRoots = [];
      out.claudeProjectsRoots.push(next);
    } else if (arg === '--telemetry-dir') {
      const next = argv[++i];
      if (typeof next !== 'string') throw new Error('Missing --telemetry-dir path');
      out.telemetryDir = next;
    } else {
      throw new Error('Unknown argument: ' + arg);
    }
  }
  out.portFallback = explicitFallbackFlag || !out.portExplicit;
  return out;
}

async function runCli(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  const indexerOptions = { watchTelemetry: !args.noWatch && !args.once };
  if (args.brainRoots && args.claudeProjectsRoots) {
    indexerOptions.brainRoots = args.brainRoots;
    indexerOptions.claudeProjectsRoots = args.claudeProjectsRoots;
  } else if (args.brainRoots) {
    indexerOptions.brainRoots = args.brainRoots;
    indexerOptions.claudeProjectsRoots = [];
  } else if (args.claudeProjectsRoots) {
    indexerOptions.brainRoots = [];
    indexerOptions.claudeProjectsRoots = args.claudeProjectsRoots;
  }
  if (args.telemetryDir !== undefined) indexerOptions.telemetryDir = args.telemetryDir;
  if (!args.once) indexerOptions.backgroundBackfill = true;

  if (args.once) {
    const startWall = Date.now();
    let lastProgressWrite = 0;
    let printedProgress = false;
    indexerOptions.onProgress = (info) => {
      if (!info || typeof info !== 'object') return;
      const nowWall = Date.now();
      const elapsed = nowWall - startWall;
      if (info.phase === 'done') {
        if (printedProgress || elapsed >= 1000) {
          process.stderr.write(
            '[token-governor] indexed ' + (info.done || 0) + '/' + (info.total || 0) +
            ' transcripts (' + (info.trees || 0) + ' trees) in ' + elapsed + 'ms\n'
          );
        }
        return;
      }
      if (elapsed >= 1000 && (nowWall - lastProgressWrite >= 1000)) {
        lastProgressWrite = nowWall;
        printedProgress = true;
        process.stderr.write(
          '[token-governor] indexing ' + (info.done || 0) + '/' + (info.total || 0) + '...\n'
        );
      }
    };
    const idx = createIndexer(indexerOptions);
    try {
      await idx.start();
      const params = parseQueryParams(new URLSearchParams());
      const payload = buildSnapshotPayload(idx, params, Date.now());
      process.stdout.write(JSON.stringify(payload) + '\n');
    } finally {
      idx.stop();
    }
    return;
  }

  const srv = createDashboardServer({
    port: args.port,
    portFallback: args.portFallback,
    indexerOptions,
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    srv.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const info = await srv.start();
  process.stdout.write(JSON.stringify({
    status: 'listening',
    port: info.port,
    url: info.url,
  }) + '\n');
}

if (require.main === module) {
  runCli().catch((err) => {
    process.stderr.write((err && err.message ? err.message : String(err)) + '\n');
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_PORT,
  DEFAULT_MAX_SSE_CLIENTS,
  DEFAULT_PING_MS,
  MAX_BUCKETS,
  BUCKET_STEPS,
  STATIC_ASSETS,
  CSP_HEADER,
  SECURITY_HEADERS,
  safeEquals,
  parseCookies,
  hasValidSessionCookie,
  hasValidBearer,
  isBlockedFetchSite,
  hasSuspiciousRawPath,
  safeProjId,
  safeProjName,
  firewallZoneFor,
  computeLiveContextTokens,
  computeLiveContextDetails,
  snapBucketStep,
  alignedBucketCount,
  resolveBucketPlan,
  estimateTreeReadCount,
  estimateFilteredReadCount,
  treeHasReads,
  isGuidedEvent,
  resolveTreeSource,
  buildProjectMetaMap,
  classifySubscriptionPool,
  computeTurnUsd,
  computeEventSavedUsd,
  buildUsageEfficiencyAndModels,
  buildSubscriptionQuotaCalibration,
  parseQueryParams,
  buildGateHealthData,
  buildSnapshotPayload,
  buildTimeseriesPayload,
  buildProjectsPayload,
  buildSessionsPayload,
  createDashboardServer,
  parseCliArgs,
  runCli,
};
