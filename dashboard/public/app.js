if (location.search) history.replaceState(null, '', location.pathname);
(function () {
  'use strict';

  var FIREWALL_CEILING = 135000;
  var RING_CX = 130;
  var RING_CY = 130;
  var DONUT_R = 80;
  var DONUT_CIRC = 2 * Math.PI * DONUT_R;
  var RING_R = 103;
  var RING_NEEDLE_INNER_R = 92;
  var RING_START_DEG = 140;
  var RING_FIREWALL_DEG = 362;
  var RING_END_DEG = 400;

  var COMPACT_RECOVERY_NOTE =
    'Run /compact in the large chat to summarize history below 60K, or start a fresh chat tab for your next task.';

  var MODE_META = {
    1: { savedLabel: 'Total Saved Tokens', ringTitle: 'Token-Weighted\nSavings %', short: 'Mode 1' },
    2: { savedLabel: 'Total Saved Tokens', ringTitle: 'Fresh Input\nSavings %', short: 'Mode 2' },
    3: { savedLabel: 'Total Saved Tokens', ringTitle: 'Cumulative\nSavings %', short: 'Mode 3' },
    4: { savedLabel: 'Peak Context Saved', ringTitle: 'Peak Context\nReduction %', short: 'Mode 4' },
  };

  var MECH_LABELS = {
    '1a': 'Duplicate-read blocks',
    '1b': 'Range slicing',
    '1b_enforced': 'Range slicing (hook-enforced)',
    '1b_guided': 'Bounded range reads (rule / voluntary)',
    '1d': 'Lean subagent header shedding',
    '2': 'Calibrated routing (local A/B)',
    '1c_1e': 'Retry tax & over-delegation',
  };

  var MECH_TIPS = {
    '1a': 'Tokens saved when PreToolUse matched a file SHA-256 hash + line range already in active chat context and blocked re-reading identical text.',
    '1b': 'Tokens avoided by reading bounded line ranges of large text files instead of loading the full file into context.',
    '1b_enforced': 'Causal hook savings: tokens avoided on large files (> 32 KB main / > 36 KB helper) after PreToolUse denied an unbounded read and forced <= 600/800-line slices.',
    '1b_guided': 'Rule-guided voluntary savings: tokens avoided when the agent proactively passed StartLine/EndLine on a large file in a governed session without needing a denial first.',
    '1d': 'Tokens saved on every subagent turn by running lean-worker or lean-auditor (built-in tools only) instead of loading full MCP server tool schemas.',
    '2': 'Estimated main-session replay savings from delegating multi-file work, shown only when local A/B benchmark calibration summaries exist on disk (0 otherwise).',
    '1c_1e': 'Honest negative deduction for extra tokens spent recovering from a hook denial (1c) or spawning a subagent on a small cold chat where startup overhead exceeded inline work (1e).',
  };

  var HEALTH_TIPS = {
    'GATE': {
      title: 'Gate Health: Nominal',
      body: 'No context-ceiling breaches, hook-retry penalties, or cold over-delegations occurred in the active filter window.',
    },
    'FIREWALL': {
      title: 'FIREWALL Alert (>= 135K Context)',
      body: 'A root Coordinator chat crossed 135,000 tokens in a single turn (high context replay cost). ' + COMPACT_RECOVERY_NOTE,
    },
    'DELEGATE': {
      title: 'DELEGATE Alert (80K-135K Context)',
      body: 'A root Coordinator chat entered the 80,000+ token delegation zone. Keep inline reads <= 600 lines and route multi-file edits or audits to lean-worker or lean-auditor.',
    },
    'RETRY_TAX': {
      title: 'RETRY_TAX (Hook Denial Turn Cost)',
      body: 'A PreToolUse hook denied an unbounded or duplicate read, costing one extra model turn. Deducted honestly from net saved tokens.',
    },
    'DENY_DUP': {
      title: 'DENY_DUP (Duplicate Read Avoided)',
      body: 'PreToolUse matched the file SHA-256 hash and line range against active chat context and skipped re-reading unchanged lines.',
    },
    'OVER_DELEGATE': {
      title: 'OVER_DELEGATE (Cold Subagent Overhead)',
      body: 'A subagent was spawned from a small cold main session (< 60K tokens, <= 5 turns) where subagent startup tokens cost more than inline work. Deducted honestly from net savings.',
    },
  };

  var P50_EXPLAIN =
    '50th percentile: half of matching root conversation trees saved at least this many tokens and half saved less (resists marathon outliers). ' +
    "Why can P50 be 0 in '>= 1 read'? Pre-plugin ungoverned chats truthfully record 0 saved tokens; when they outnumber governed chats, the median tree is 0. Click 'Governed' to see typical governed savings.";

  var P90_EXPLAIN =
    '90th percentile: top-10% heavy multi-file or multi-agent session trees saved at least this many tokens (90% saved this amount or less).';

  function readStorage(key, fallback) {
    try {
      var val = window.localStorage.getItem(key);
      return val === null ? fallback : val;
    } catch (e) {
      return fallback;
    }
  }

  function writeStorage(key, val) {
    try {
      window.localStorage.setItem(key, val);
    } catch (e) {
      // Ignore storage quota or private-mode restrictions.
    }
  }

  var reducedMotion = false;
  try {
    reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) {
    reducedMotion = false;
  }

  var storedGpu = readStorage('tg_low_gpu', null);
  var initialLowGpu = storedGpu !== null ? storedGpu === '1' : reducedMotion;
  var storedTheme = readStorage('tg_theme', 'astral-teal');
  if (storedTheme !== 'astral-teal' && storedTheme !== 'obsidian-razor') {
    storedTheme = 'astral-teal';
  }

  var state = {
    theme: storedTheme,
    streamerMode: readStorage('tg_streamer', '0') === '1',
    lowGpu: initialLowGpu,
    mode: 1,
    tier: 'verified',
    cachedWeight: 0.1,
    cohort: 'has_reads',
    window: 'all',
    bucket: 'auto',
    customRange: false,
    startMs: null,
    endMs: null,
    duration: 'all',
    depth: 'all',
    selectedProjects: new Set(),
    allProjects: [],
    maskIndex: new Map(),
    snapshot: null,
    timeseries: null,
    hoverIdx: -1,
    sseState: 'reconnecting',
    fetchSeq: 0,
    refreshTimer: 0,
    fallbackTimer: 0,
    sse: null,
    authFailed: false,
  };

  var els = {
    lastSync: document.getElementById('last-sync'),
    ssePill: document.getElementById('sse-pill'),
    sseLabel: document.getElementById('sse-label'),
    zoneCold: document.getElementById('zone-pill-cold'),
    zoneWarm: document.getElementById('zone-pill-warm'),
    zoneDelegate: document.getElementById('zone-pill-delegate'),
    zoneFirewall: document.getElementById('zone-pill-firewall'),
    cwGroup: document.getElementById('cached-weight-group'),
    toggleStreamer: document.getElementById('toggle-streamer'),
    toggleGpu: document.getElementById('toggle-gpu'),
    gpuLabelCinema: document.getElementById('gpu-label-cinema'),
    gpuLabelLow: document.getElementById('gpu-label-low'),
    authBanner: document.getElementById('auth-banner'),
    kpiSavedCard: document.getElementById('kpi-saved-card'),
    kpiSavedLabel: document.getElementById('kpi-saved-label'),
    kpiSavedValue: document.getElementById('kpi-saved-value'),
    kpiSavedPill: document.getElementById('kpi-saved-pill'),
    kpiSavedSub: document.getElementById('kpi-saved-sub'),
    kpiP50Col: document.getElementById('kpi-p50-col'),
    kpiP50Value: document.getElementById('kpi-p50-value'),
    kpiP90Col: document.getElementById('kpi-p90-col'),
    kpiP90Value: document.getElementById('kpi-p90-value'),
    kpiCeilingStrip: document.getElementById('kpi-ceiling-strip'),
    kpiCeilingValue: document.getElementById('kpi-ceiling-value'),
    savingsDonutTrack: document.getElementById('savings-donut-track'),
    savingsDonutFill: document.getElementById('savings-donut-fill'),
    reactorTrack: document.getElementById('reactor-track'),
    arcCold: document.getElementById('arc-cold'),
    arcWarm: document.getElementById('arc-warm'),
    arcDelegate: document.getElementById('arc-delegate'),
    arcFirewall: document.getElementById('arc-firewall'),
    reactorTicks: document.getElementById('reactor-ticks'),
    needleGroup: document.getElementById('reactor-needle-group'),
    needleLine: document.getElementById('reactor-needle-line'),
    needleHalo: document.getElementById('reactor-needle-halo'),
    needleDot: document.getElementById('reactor-needle-dot'),
    reactorDonutTip: document.getElementById('reactor-donut-tip'),
    reactorCtxTip: document.getElementById('reactor-ctx-tip'),
    reactorTitle: document.getElementById('reactor-title'),
    reactorPct: document.getElementById('reactor-pct'),
    reactorBadge: document.getElementById('reactor-badge'),
    reactorCtxVal: document.getElementById('reactor-ctx-val'),
    projRows: document.getElementById('proj-rows'),
    projTotalLabel: document.getElementById('proj-total-label'),
    projTotalSaved: document.getElementById('proj-total-saved'),
    projTotalPct: document.getElementById('proj-total-pct'),
    coarsenBadge: document.getElementById('coarsen-badge'),
    filterStart: document.getElementById('filter-start'),
    filterEnd: document.getElementById('filter-end'),
    filterDuration: document.getElementById('filter-duration'),
    filterDepth: document.getElementById('filter-depth'),
    projectFilterBtn: document.getElementById('project-filter-btn'),
    projectFilterLabel: document.getElementById('project-filter-label'),
    projectPopover: document.getElementById('project-popover'),
    projectChecklist: document.getElementById('project-checklist'),
    projSelectAll: document.getElementById('proj-select-all'),
    projSelectNone: document.getElementById('proj-select-none'),
    tsWrap: document.getElementById('ts-canvas-wrap'),
    tsCanvas: document.getElementById('timeseries-canvas'),
    tsTooltip: document.getElementById('timeseries-tooltip'),
    mechBar: document.getElementById('mech-bar'),
    mechList: document.getElementById('mech-list'),
    healthCount: document.getElementById('health-count'),
    healthList: document.getElementById('health-list'),
    hudTooltip: document.getElementById('hud-tooltip'),
    hudTooltipTitle: document.getElementById('hud-tooltip-title'),
    hudTooltipBody: document.getElementById('hud-tooltip-body'),
  };

  var tsPlot = {
    left: 62,
    right: 16,
    top: 18,
    bottom: 28,
    width: 1,
    height: 1,
    buckets: [],
  };

  // --- Pure-ASCII Formatters ---

  function fmtInt(n) {
    var v = Number.isFinite(n) ? Math.round(n) : 0;
    var neg = v < 0;
    var s = String(Math.abs(v));
    var out = '';
    for (var i = 0; i < s.length; i++) {
      if (i > 0 && (s.length - i) % 3 === 0) out += ',';
      out += s.charAt(i);
    }
    return neg ? '-' + out : out;
  }

  function fmtCompact(n, signed) {
    var v = Number.isFinite(n) ? n : 0;
    var abs = Math.abs(v);
    var prefix = v < 0 ? '-' : (signed && v > 0 ? '+' : '');
    if (abs >= 1e9) return prefix + (abs / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return prefix + (abs / 1e6).toFixed(abs >= 100e6 ? 0 : 1) + 'M';
    if (abs >= 1e3) return prefix + (abs / 1e3).toFixed(abs >= 100e3 ? 0 : 1) + 'K';
    return prefix + String(Math.round(abs));
  }

  function fmtPct(n) {
    var v = Number.isFinite(n) ? n : 0;
    return v.toFixed(1) + '%';
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function fmtHms(tsMs) {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return '--:--:--';
    var d = new Date(tsMs);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function fmtAxisTime(tsMs, spanMs) {
    var d = new Date(tsMs);
    if (spanMs > 48 * 3600000) {
      return MONTHS[d.getMonth()] + ' ' + pad2(d.getDate());
    }
    if (spanMs > 18 * 3600000) {
      return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':00';
    }
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtTooltipTime(tsMs) {
    var d = new Date(tsMs);
    return MONTHS[d.getMonth()] + ' ' + pad2(d.getDate()) + ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtBucketLabel(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '1m';
    if (ms >= 7 * 86400000) return Math.round(ms / (7 * 86400000)) + 'w';
    if (ms >= 86400000) return Math.round(ms / 86400000) + 'd';
    if (ms >= 3600000) return Math.round(ms / 3600000) + 'h';
    return Math.max(1, Math.round(ms / 60000)) + 'm';
  }

  function toDatetimeLocalValue(tsMs) {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
    var d = new Date(tsMs);
    return (
      d.getFullYear() + '-' +
      pad2(d.getMonth() + 1) + '-' +
      pad2(d.getDate()) + 'T' +
      pad2(d.getHours()) + ':' +
      pad2(d.getMinutes())
    );
  }

  function ensureMaskEntry(projId) {
    var id = projId || '__unknown__';
    if (!state.maskIndex.has(id)) {
      state.maskIndex.set(id, state.maskIndex.size + 1);
    }
    return state.maskIndex.get(id);
  }

  function displayProjName(projId, projName) {
    var idx = ensureMaskEntry(projId);
    if (state.streamerMode) {
      return 'Project #' + idx;
    }
    return projName || 'General / No Workspace';
  }

  function resolveLiveProjDisplay(rawProjName) {
    var raw = typeof rawProjName === 'string' ? rawProjName.trim() : '';
    if (!raw) return '';
    if (!state.streamerMode) return raw;
    var pool = state.allProjects || [];
    for (var i = 0; i < pool.length; i++) {
      if (pool[i] && pool[i].projName === raw) {
        return displayProjName(pool[i].projId, raw);
      }
    }
    var snapProjs = state.snapshot && Array.isArray(state.snapshot.projects) ? state.snapshot.projects : [];
    for (var j = 0; j < snapProjs.length; j++) {
      if (snapProjs[j] && snapProjs[j].projName === raw) {
        return displayProjName(snapProjs[j].projId, raw);
      }
    }
    if (raw === 'General / No Workspace') {
      return displayProjName('__unassigned__', raw);
    }
    return 'Masked Workspace';
  }

  // --- Frosted Plain-English HUD Tooltip Controller ---

  var activeTipTarget = null;

  function setTipAttrs(el, titleText, bodyText) {
    if (!el || typeof el.setAttribute !== 'function') return;
    el.setAttribute('data-tip-title', titleText || '');
    el.setAttribute('data-tip-body', bodyText || '');
    if (activeTipTarget === el && els.hudTooltipTitle && els.hudTooltipBody) {
      els.hudTooltipTitle.textContent = titleText || '';
      els.hudTooltipBody.textContent = bodyText || '';
    }
  }

  function findTipTarget(startNode) {
    var node = startNode;
    var depth = 0;
    while (node && depth < 16) {
      if (typeof node.getAttribute === 'function') {
        var t = node.getAttribute('data-tip-title');
        if (t) return node;
      }
      node = node.parentElement || node.parentNode || null;
      depth++;
    }
    return null;
  }

  function positionHudTooltip(clientX, clientY, targetEl) {
    if (!els.hudTooltip || !els.hudTooltip.style) return;
    var vw = Number(window.innerWidth) || 1280;
    var vh = Number(window.innerHeight) || 800;
    var tipRect = typeof els.hudTooltip.getBoundingClientRect === 'function'
      ? els.hudTooltip.getBoundingClientRect()
      : { width: 280, height: 96 };
    var tipW = Number(tipRect && tipRect.width) || Number(els.hudTooltip.offsetWidth) || 280;
    var tipH = Number(tipRect && tipRect.height) || Number(els.hudTooltip.offsetHeight) || 96;

    var x;
    var y;
    if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
      x = clientX + 14;
      y = clientY + 16;
      if (x + tipW > vw - 12) {
        x = clientX - tipW - 14;
      }
      if (y + tipH > vh - 12) {
        y = clientY - tipH - 14;
      }
    } else if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
      var r = targetEl.getBoundingClientRect();
      x = (Number(r.left) || 0) + ((Number(r.width) || 0) * 0.5) - (tipW * 0.5);
      y = (Number(r.top) || 0) + (Number(r.height) || 0) + 10;
      if (y + tipH > vh - 12) {
        y = (Number(r.top) || 0) - tipH - 10;
      }
    } else {
      x = 24;
      y = 24;
    }

    var clampedX = Math.max(12, Math.min(Math.max(12, vw - tipW - 12), Math.round(x)));
    var clampedY = Math.max(12, Math.min(Math.max(12, vh - tipH - 12), Math.round(y)));
    els.hudTooltip.style.left = clampedX + 'px';
    els.hudTooltip.style.top = clampedY + 'px';
  }

  function showHudTooltip(targetEl, clientX, clientY) {
    if (!els.hudTooltip || !els.hudTooltipTitle || !els.hudTooltipBody || !targetEl) return;
    var title = typeof targetEl.getAttribute === 'function' ? targetEl.getAttribute('data-tip-title') : '';
    var body = typeof targetEl.getAttribute === 'function' ? targetEl.getAttribute('data-tip-body') : '';
    if (!title) {
      hideHudTooltip();
      return;
    }
    activeTipTarget = targetEl;
    els.hudTooltipTitle.textContent = title;
    els.hudTooltipBody.textContent = body || '';
    els.hudTooltip.classList.remove('hidden');
    els.hudTooltip.setAttribute('aria-hidden', 'false');
    positionHudTooltip(clientX, clientY, targetEl);
  }

  function hideHudTooltip() {
    activeTipTarget = null;
    if (!els.hudTooltip) return;
    els.hudTooltip.classList.add('hidden');
    els.hudTooltip.setAttribute('aria-hidden', 'true');
  }

  // --- Reactor SVG Geometry ---

  function polarToXY(cx, cy, r, deg) {
    var rad = (deg * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  function describeArc(cx, cy, r, startDeg, endDeg) {
    var start = polarToXY(cx, cy, r, startDeg);
    var end = polarToXY(cx, cy, r, endDeg);
    var largeArc = endDeg - startDeg > 180 ? 1 : 0;
    return 'M ' + start.x.toFixed(2) + ' ' + start.y.toFixed(2) +
      ' A ' + r + ' ' + r + ' 0 ' + largeArc + ' 1 ' + end.x.toFixed(2) + ' ' + end.y.toFixed(2);
  }

  function initReactorGeometry() {
    els.reactorTrack.setAttribute('d', describeArc(RING_CX, RING_CY, RING_R, RING_START_DEG, RING_END_DEG));
    els.arcCold.setAttribute('d', describeArc(RING_CX, RING_CY, RING_R, 140, 236));
    els.arcWarm.setAttribute('d', describeArc(RING_CX, RING_CY, RING_R, 240, 268));
    els.arcDelegate.setAttribute('d', describeArc(RING_CX, RING_CY, RING_R, 272, 358));
    els.arcFirewall.setAttribute('d', describeArc(RING_CX, RING_CY, RING_R, 362, 400));

    var tickAngles = [140, 189, 238.7, 271.5, 316, 362, 400];
    var svgNs = els.reactorTicks.namespaceURI;
    while (els.reactorTicks.firstChild) els.reactorTicks.removeChild(els.reactorTicks.firstChild);
    for (var i = 0; i < tickAngles.length; i++) {
      var p1 = polarToXY(RING_CX, RING_CY, 109, tickAngles[i]);
      var p2 = polarToXY(RING_CX, RING_CY, 115, tickAngles[i]);
      var line = document.createElementNS(svgNs, 'line');
      line.setAttribute('x1', p1.x.toFixed(2));
      line.setAttribute('y1', p1.y.toFixed(2));
      line.setAttribute('x2', p2.x.toFixed(2));
      line.setAttribute('y2', p2.y.toFixed(2));
      line.setAttribute('stroke', 'rgba(139,169,184,0.48)');
      line.setAttribute('stroke-width', '1.2');
      els.reactorTicks.appendChild(line);
    }
    updateSavingsDonut(0);
    renderFirewallZone('COLD');
    updateReactorNeedle(0, 'COLD');
  }

  function updateSavingsDonut(savingsPct) {
    var pct = Number.isFinite(savingsPct) ? savingsPct : 0;
    if (els.reactorPct) {
      els.reactorPct.classList.toggle('is-negative', pct < 0);
    }
    if (!els.savingsDonutFill) return;
    if (Math.abs(pct) < 0.05) {
      els.savingsDonutFill.setAttribute('stroke-dasharray', '0.00 ' + DONUT_CIRC.toFixed(2));
      els.savingsDonutFill.setAttribute('stroke-dashoffset', '0');
      els.savingsDonutFill.setAttribute('stroke', 'url(#grad-cold)');
      els.savingsDonutFill.setAttribute('opacity', '0');
      els.savingsDonutFill.setAttribute('data-savings-pct', '0.0');
      return;
    }
    if (pct > 0) {
      var clampedPos = Math.min(100, Math.max(0, pct));
      var dashPos = (clampedPos / 100) * DONUT_CIRC;
      var gapPos = Math.max(0, DONUT_CIRC - dashPos);
      els.savingsDonutFill.setAttribute('stroke-dasharray', dashPos.toFixed(2) + ' ' + gapPos.toFixed(2));
      els.savingsDonutFill.setAttribute('stroke-dashoffset', '0');
      els.savingsDonutFill.setAttribute('stroke', 'url(#grad-cold)');
      els.savingsDonutFill.setAttribute('opacity', '1');
      els.savingsDonutFill.setAttribute('data-savings-pct', clampedPos.toFixed(1));
      return;
    }
    var clampedNeg = Math.min(100, Math.abs(pct));
    var dashNeg = (clampedNeg / 100) * DONUT_CIRC;
    var gapNeg = Math.max(0, DONUT_CIRC - dashNeg);
    els.savingsDonutFill.setAttribute('stroke-dasharray', dashNeg.toFixed(2) + ' ' + gapNeg.toFixed(2));
    els.savingsDonutFill.setAttribute('stroke-dashoffset', dashNeg.toFixed(2));
    els.savingsDonutFill.setAttribute('stroke', 'url(#grad-firewall)');
    els.savingsDonutFill.setAttribute('opacity', '1');
    els.savingsDonutFill.setAttribute('data-savings-pct', (-clampedNeg).toFixed(1));
  }

  function computeNeedleDeg(liveTokens) {
    var ctx = Math.max(0, Number.isFinite(liveTokens) ? liveTokens : 0);
    if (ctx <= FIREWALL_CEILING) {
      return RING_START_DEG + (ctx / FIREWALL_CEILING) * (RING_FIREWALL_DEG - RING_START_DEG);
    }
    var overRatio = 1 - Math.exp(-(ctx - FIREWALL_CEILING) / 180000);
    var minOverDeg = RING_FIREWALL_DEG + 3;
    var maxOverDeg = RING_END_DEG - 4;
    return minOverDeg + overRatio * (maxOverDeg - minOverDeg);
  }

  function updateReactorNeedle(liveTokens, zone) {
    var deg = computeNeedleDeg(liveTokens);

    var inner = polarToXY(RING_CX, RING_CY, RING_NEEDLE_INNER_R, deg);
    var tip = polarToXY(RING_CX, RING_CY, RING_R, deg);
    els.needleLine.setAttribute('x1', inner.x.toFixed(2));
    els.needleLine.setAttribute('y1', inner.y.toFixed(2));
    els.needleLine.setAttribute('x2', tip.x.toFixed(2));
    els.needleLine.setAttribute('y2', tip.y.toFixed(2));
    els.needleLine.setAttribute('data-angle-deg', deg.toFixed(2));
    els.needleHalo.setAttribute('cx', tip.x.toFixed(2));
    els.needleHalo.setAttribute('cy', tip.y.toFixed(2));
    els.needleDot.setAttribute('cx', tip.x.toFixed(2));
    els.needleDot.setAttribute('cy', tip.y.toFixed(2));

    var cs = getComputedStyle(document.documentElement);
    var strokeColor = cs.getPropertyValue('--accent-cyan').trim() || '#2be3c6';
    var haloColor = 'rgba(43, 227, 198, 0.34)';
    if (zone === 'FIREWALL') {
      strokeColor = cs.getPropertyValue('--accent-crimson').trim() || '#e84b5f';
      haloColor = 'rgba(232, 75, 95, 0.38)';
    } else if (zone === 'DELEGATE') {
      strokeColor = cs.getPropertyValue('--accent-amber').trim() || '#f0b44c';
      haloColor = 'rgba(240, 180, 76, 0.36)';
    } else if (zone === 'WARM') {
      strokeColor = '#96dfc9';
      haloColor = 'rgba(150, 223, 201, 0.32)';
    }
    els.needleDot.setAttribute('stroke', strokeColor);
    els.needleHalo.setAttribute('fill', haloColor);
  }

  // --- Theme / Streamer / GPU Controls ---

  function applyTheme(themeName) {
    state.theme = themeName === 'obsidian-razor' ? 'obsidian-razor' : 'astral-teal';
    document.documentElement.setAttribute('data-theme', state.theme);
    writeStorage('tg_theme', state.theme);
    var btns = document.querySelectorAll('.theme-btn');
    for (var i = 0; i < btns.length; i++) {
      var active = btns[i].getAttribute('data-theme-choice') === state.theme;
      btns[i].classList.toggle('active', active);
      btns[i].setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (window.TGStage && typeof window.TGStage.setTheme === 'function') {
      window.TGStage.setTheme(state.theme);
    }
    if (state.snapshot) {
      updateReactorNeedle(state.snapshot.meta.liveContextTokens, state.snapshot.meta.firewallZone);
    }
    drawTimeseries();
  }

  function applyStreamerMode(flag) {
    state.streamerMode = !!flag;
    writeStorage('tg_streamer', state.streamerMode ? '1' : '0');
    els.toggleStreamer.setAttribute('aria-checked', state.streamerMode ? 'true' : 'false');
    renderProjectFilter();
    if (state.snapshot) {
      renderHero(state.snapshot);
      renderChart1(state.snapshot);
      renderGateHealth(state.snapshot);
    }
  }

  function applyLowGpu(flag) {
    state.lowGpu = !!flag;
    writeStorage('tg_low_gpu', state.lowGpu ? '1' : '0');
    document.documentElement.setAttribute('data-low-gpu', state.lowGpu ? 'true' : 'false');
    els.toggleGpu.setAttribute('aria-checked', state.lowGpu ? 'true' : 'false');
    els.gpuLabelCinema.classList.toggle('active', !state.lowGpu);
    els.gpuLabelLow.classList.toggle('active', state.lowGpu);
    if (window.TGStage && typeof window.TGStage.setLowGpu === 'function') {
      window.TGStage.setLowGpu(state.lowGpu);
    }
  }

  function setSseStatus(status) {
    state.sseState = status;
    els.ssePill.classList.remove('state-live', 'state-reconnecting', 'state-offline');
    if (status === 'live') {
      els.ssePill.classList.add('state-live');
      els.sseLabel.textContent = 'LIVE';
    } else if (status === 'offline') {
      els.ssePill.classList.add('state-offline');
      els.sseLabel.textContent = 'OFFLINE';
    } else {
      els.ssePill.classList.add('state-reconnecting');
      els.sseLabel.textContent = 'RECONNECTING';
    }
  }

  function showBanner(msg) {
    if (!msg) {
      els.authBanner.classList.add('hidden');
      els.authBanner.textContent = '';
      return;
    }
    els.authBanner.textContent = msg;
    els.authBanner.classList.remove('hidden');
  }

  function syncCohortButtons() {
    var cohortBtns = document.querySelectorAll('[data-cohort]');
    for (var k = 0; k < cohortBtns.length; k++) {
      var act = cohortBtns[k].getAttribute('data-cohort') === state.cohort;
      cohortBtns[k].classList.toggle('active', act);
      cohortBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
    }
  }

  // --- Query Construction ---

  function buildSharedParams(includeBucket) {
    var sp = new URLSearchParams();
    sp.set('mode', String(state.mode));
    sp.set('tier', state.tier);
    sp.set('cachedWeight', String(state.cachedWeight));
    sp.set('cohort', state.cohort);
    sp.set('duration', state.duration);
    sp.set('depth', state.depth);
    if (state.selectedProjects.size > 0) {
      sp.set('projects', Array.from(state.selectedProjects).join(','));
    }
    if (state.customRange && (state.startMs !== null || state.endMs !== null)) {
      if (state.startMs !== null) sp.set('startMs', String(state.startMs));
      if (state.endMs !== null) sp.set('endMs', String(state.endMs));
    } else {
      sp.set('window', state.window);
    }
    if (includeBucket) {
      sp.set('bucket', state.bucket);
    }
    return sp.toString();
  }

  // --- Rendering Sections ---

  function renderFirewallZone(zone) {
    var z = String(zone || 'COLD').toUpperCase();
    els.zoneCold.classList.toggle('active', z === 'COLD');
    els.zoneWarm.classList.toggle('hidden', z !== 'WARM');
    els.zoneWarm.classList.toggle('active', z === 'WARM');
    els.zoneDelegate.classList.toggle('active', z === 'DELEGATE');
    els.zoneFirewall.classList.toggle('active', z === 'FIREWALL');

    var arcMap = [
      { el: els.arcCold, key: 'COLD' },
      { el: els.arcWarm, key: 'WARM' },
      { el: els.arcDelegate, key: 'DELEGATE' },
      { el: els.arcFirewall, key: 'FIREWALL' },
    ];
    for (var i = 0; i < arcMap.length; i++) {
      var item = arcMap[i];
      if (!item.el) continue;
      var isAct = item.key === z;
      item.el.classList.toggle('arc-active', isAct);
      item.el.setAttribute('opacity', isAct ? '0.95' : '0.22');
      item.el.setAttribute('filter', isAct ? 'url(#ring-glow)' : 'none');
    }

    els.reactorBadge.classList.remove('zone-cold', 'zone-warm', 'zone-delegate', 'zone-firewall');
    if (z === 'FIREWALL') {
      els.reactorBadge.classList.add('zone-firewall');
      els.reactorBadge.textContent = 'FIREWALL ZONE';
    } else if (z === 'DELEGATE') {
      els.reactorBadge.classList.add('zone-delegate');
      els.reactorBadge.textContent = 'DELEGATE ZONE';
    } else if (z === 'WARM') {
      els.reactorBadge.classList.add('zone-warm');
      els.reactorBadge.textContent = 'WARM ZONE';
    } else {
      els.reactorBadge.classList.add('zone-cold');
      els.reactorBadge.textContent = 'COLD ZONE';
    }

    if (window.TGStage && typeof window.TGStage.setZone === 'function') {
      window.TGStage.setZone(z);
    }
  }

  function renderHero(snap) {
    var meta = snap.meta || {};
    var kpis = snap.kpis || {};
    var modeInfo = MODE_META[state.mode] || MODE_META[1];

    els.kpiSavedLabel.textContent = modeInfo.savedLabel;
    var heroVal = state.mode === 4 ? kpis.peakSavedTokens : kpis.totalSavedTokens;
    els.kpiSavedValue.textContent = fmtInt(heroVal);
    els.kpiSavedValue.classList.toggle('is-negative', heroVal < 0);

    var activeConvs = Number.isFinite(meta.activeConversations) ? meta.activeConversations : 0;
    var treeCount = snap.overall && Number.isFinite(snap.overall.treeCount) ? snap.overall.treeCount : 0;
    var governedTrees = Number.isFinite(meta.governedTrees) ? meta.governedTrees : 0;
    els.kpiSavedPill.textContent =
      activeConvs + ' active convs / ' + treeCount + ' trees (' + governedTrees + ' governed)';
    els.kpiSavedPill.classList.remove('pill-emerald', 'pill-crimson');
    els.kpiSavedPill.classList.add(heroVal < 0 ? 'pill-crimson' : 'pill-emerald');

    var cwNote = state.mode === 1 ? ' (' + state.cachedWeight + 'x cached)' : '';
    var tierNote = state.tier === 'verified' ? 'Verified only' : 'Verified + Calibrated';
    els.kpiSavedSub.textContent =
      'Actual context: ' + fmtCompact(kpis.totalActualTokens, false) + ' | ' +
      modeInfo.short + cwNote + ' | ' + tierNote;

    setTipAttrs(
      els.kpiSavedCard,
      modeInfo.savedLabel + ' (' + modeInfo.short + ')',
      'Net saved tokens: ' + fmtInt(heroVal) + ' | Actual context: ' + fmtInt(kpis.totalActualTokens || 0) + '.\n' +
      'Savings % formula: Net Saved / (Actual + Net Saved) = ' + fmtPct(kpis.savingsPct) + '.\n' +
      'Coverage: ' + activeConvs + ' active chats (2h), ' + governedTrees + ' governed of ' + treeCount + ' matching trees.'
    );

    // Reactor Ring: Inner 0-100% Savings Donut + Separated Outer LIVE CTX Halo
    var lines = modeInfo.ringTitle.split('\n');
    while (els.reactorTitle.firstChild) els.reactorTitle.removeChild(els.reactorTitle.firstChild);
    els.reactorTitle.appendChild(document.createTextNode(lines[0]));
    els.reactorTitle.appendChild(document.createElement('br'));
    els.reactorTitle.appendChild(document.createTextNode(lines[1] || ''));

    els.reactorPct.textContent = fmtPct(kpis.savingsPct);
    updateSavingsDonut(kpis.savingsPct);

    var donutTitle = 'Inner Ring: ' + lines.join(' ') + ' (' + fmtPct(kpis.savingsPct) + ')';
    var donutBody =
      '360-degree savings donut fills 0% to 100% by exact rate: Net Saved / (Actual + Net Saved).\n' +
      'Net saved: ' + fmtInt(heroVal) + ' tokens | Governed coverage: ' + governedTrees + ' of ' + treeCount + ' trees.\n' +
      'Visually separated from the outer LIVE CTX context-size halo.';
    setTipAttrs(els.savingsDonutTrack, donutTitle, donutBody);
    setTipAttrs(els.savingsDonutFill, donutTitle, donutBody);
    setTipAttrs(els.reactorDonutTip, donutTitle, donutBody);

    var liveCtx = Number.isFinite(meta.liveContextTokens) ? meta.liveContextTokens : 0;
    var liveZone = String(meta.firewallZone || 'COLD').toUpperCase();
    var recentCtx = Number.isFinite(meta.mostRecentContextTokens) ? meta.mostRecentContextTokens : liveCtx;
    var recentZone = String(meta.mostRecentFirewallZone || liveZone).toUpperCase();
    var peakActiveCtx = Number.isFinite(meta.maxActiveContextTokens) ? meta.maxActiveContextTokens : liveCtx;
    var recentProj = resolveLiveProjDisplay(meta.liveContextProjName);
    var projSuffix = recentProj ? ' (' + recentProj + ')' : '';

    els.reactorCtxVal.textContent = fmtCompact(liveCtx, false) + ' / 135K';
    renderFirewallZone(liveZone);
    updateReactorNeedle(liveCtx, liveZone);

    var liveSummaryLines =
      'Most-recent active chat: ' + fmtCompact(recentCtx, false) + ' tokens [' + recentZone + ']' + projSuffix + '.\n' +
      '2h peak active chat: ' + fmtCompact(peakActiveCtx, false) + ' / 135K ceiling [' + liveZone + '].\n' +
      'To return to green COLD < 60K: ' + COMPACT_RECOVERY_NOTE;

    var outerGaugeTitle = 'Outer Halo: LIVE CTX Firewall Gauge (' + liveZone + ')';
    var outerGaugeBody =
      'Every AI turn re-sends prior chat history (context replay).\n' + liveSummaryLines;

    setTipAttrs(els.reactorTrack, outerGaugeTitle, outerGaugeBody);
    setTipAttrs(els.needleGroup, outerGaugeTitle, outerGaugeBody);
    setTipAttrs(els.reactorCtxTip, outerGaugeTitle, outerGaugeBody);
    setTipAttrs(
      els.zoneFirewall,
      'FIREWALL Zone (>= 135K Context)',
      'Active Coordinator chat in the last 2 hours reached >= 135,000 tokens (stage-split ceiling).\n' + liveSummaryLines
    );
    setTipAttrs(
      els.zoneDelegate,
      'DELEGATE Zone (80K-135K Context)',
      'Crossed the 80,000-token delegation reminder milestone; route multi-file work to lean-worker or lean-auditor.\n' + liveSummaryLines
    );
    setTipAttrs(
      els.zoneWarm,
      'WARM Zone (60K-80K Context)',
      'Main-session context is between 60,000 and 79,999 tokens; prefer lean helpers for multi-file tasks.\n' + liveSummaryLines
    );
    setTipAttrs(
      els.zoneCold,
      'COLD Zone (< 60K Context)',
      'Healthy main-session size (< 60,000 tokens replayed per turn); handle <= 5-turn tasks inline with <= 600-line reads.\n' +
      'Most-recent active chat: ' + fmtCompact(recentCtx, false) + ' tokens [' + recentZone + ']' + projSuffix + ' | 2h peak: ' + fmtCompact(peakActiveCtx, false) + '.'
    );

    // Right KPI Card
    els.kpiP50Value.textContent = fmtInt(kpis.p50Tokens);
    els.kpiP90Value.textContent = fmtInt(kpis.p90Tokens);
    setTipAttrs(
      els.kpiP50Col,
      'P50 Median: ' + fmtInt(kpis.p50Tokens) + ' tokens / tree',
      P50_EXPLAIN
    );
    setTipAttrs(
      els.kpiP90Col,
      'P90 Top-10%: ' + fmtInt(kpis.p90Tokens) + ' tokens / tree',
      P90_EXPLAIN
    );
    if (state.mode === 4) {
      els.kpiCeilingStrip.classList.remove('hidden');
      els.kpiCeilingValue.textContent = fmtInt(kpis.ceilingMarginTokens) + ' tokens';
    } else {
      els.kpiCeilingStrip.classList.add('hidden');
    }
  }

  function createBarSegment(cls, widthPct, labelText, tipTitle, tipBody, showInside) {
    var seg = document.createElement('div');
    var inside = typeof showInside === 'boolean' ? showInside : widthPct >= 11;
    seg.className = 'bar-seg ' + cls + (inside ? '' : ' bar-seg-narrow');
    seg.style.width = Math.max(0.8, Math.min(100, widthPct)).toFixed(2) + '%';
    setTipAttrs(seg, tipTitle, tipBody);
    if (inside) {
      seg.textContent = labelText;
    }
    return seg;
  }

  function renderChart1(snap) {
    var projects = Array.isArray(snap.projects) ? snap.projects : [];
    var overall = snap.overall || {};

    while (els.projRows.firstChild) els.projRows.removeChild(els.projRows.firstChild);

    if (projects.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No sessions match the current filters yet. Try switching Cohort to All or widening the time window.';
      els.projRows.appendChild(empty);
    } else {
      var maxBar = 1;
      var maxWhisker = 1;
      for (var i = 0; i < projects.length; i++) {
        var p0 = projects[i];
        var mag = Math.max(0, p0.verifiedTokens) + Math.max(0, p0.calibratedTokens) + Math.abs(Math.min(0, p0.negativeTokens));
        if (mag > maxBar) maxBar = mag;
        var pMax = Math.max(Math.abs(p0.p50Tokens || 0), Math.abs(p0.p90Tokens || 0));
        if (pMax > maxWhisker) maxWhisker = pMax;
      }

      var hasNarrowNeg = false;
      for (var nIdx = 0; nIdx < projects.length; nIdx++) {
        var pn = Math.abs(Math.min(0, projects[nIdx].negativeTokens || 0));
        if (pn > 0 && (pn / maxBar) * 96 < 12) {
          hasNarrowNeg = true;
          break;
        }
      }
      var barScale = hasNarrowNeg ? 84 : 96;

      for (var j = 0; j < projects.length; j++) {
        var p = projects[j];
        var label = displayProjName(p.projId, p.projName);

        var row = document.createElement('div');
        row.className = 'proj-grid proj-row';
        row.setAttribute('role', 'row');

        var nameCell = document.createElement('div');
        nameCell.className = 'proj-name-cell';
        setTipAttrs(
          nameCell,
          label,
          (p.treeCount || 0) + ' matching root session trees | ' + (p.readCount || 0) + ' file reads.\n' +
          'Net saved: ' + fmtInt(p.netSavedTokens || 0) + ' tokens (' + fmtPct(p.savingsPct || 0) + ').'
        );
        var dot = document.createElement('span');
        dot.className = 'proj-dot' + (p.netSavedTokens < 0 ? ' is-neg' : '');
        var nameSpan = document.createElement('span');
        nameSpan.className = 'proj-name-text';
        nameSpan.textContent = label;
        nameCell.appendChild(dot);
        nameCell.appendChild(nameSpan);
        row.appendChild(nameCell);

        var barLane = document.createElement('div');
        barLane.className = 'proj-bar-lane';
        var ver = Math.max(0, p.verifiedTokens || 0);
        var cal = Math.max(0, p.calibratedTokens || 0);
        var neg = Math.abs(Math.min(0, p.negativeTokens || 0));
        var shownAnyLabel = false;
        var shownNegOutside = false;

        if (ver > 0) {
          var vPct = (ver / maxBar) * barScale;
          var vInside = vPct >= 11;
          if (vInside) shownAnyLabel = true;
          barLane.appendChild(createBarSegment(
            'bar-seg-verified',
            vPct,
            fmtCompact(ver, false),
            label + ' - Verified Direct Savings',
            fmtInt(ver) + ' tokens avoided directly via duplicate-read blocks (1a), line-range slicing (1b), and lean subagent header shedding (1d).',
            vInside
          ));
        }
        if (cal > 0) {
          var cPct = (cal / maxBar) * barScale;
          var cInside = cPct >= 11;
          if (cInside) shownAnyLabel = true;
          barLane.appendChild(createBarSegment(
            'bar-seg-calibrated',
            cPct,
            fmtCompact(cal, false),
            label + ' - Calibrated Local A/B Routing',
            fmtInt(cal) + ' tokens estimated from local A/B benchmark calibration summaries on disk.',
            cInside
          ));
        }
        if (neg > 0) {
          var nPct = (neg / maxBar) * barScale;
          var nInside = nPct >= 12;
          var negCompact = fmtCompact(-neg, false);
          var negTipTitle = label + ' - Retry Tax & Over-Delegation';
          var negTipBody = fmtInt(-neg) + ' tokens deducted for hook-denial retry turns (1c) or cold-session subagent startup overhead (1e).';
          if (nInside) shownAnyLabel = true;
          barLane.appendChild(createBarSegment(
            'bar-seg-negative',
            nPct,
            negCompact,
            negTipTitle,
            negTipBody,
            nInside
          ));
          if (!nInside) {
            var negOut = document.createElement('span');
            negOut.className = 'bar-neg-outside';
            negOut.textContent = negCompact;
            setTipAttrs(negOut, negTipTitle, negTipBody);
            barLane.appendChild(negOut);
            shownNegOutside = true;
            if (ver === 0 && cal === 0) shownAnyLabel = true;
          }
        }
        if (!shownAnyLabel && !shownNegOutside) {
          var fallback = document.createElement('span');
          fallback.className = 'bar-inline-fallback';
          fallback.textContent = fmtCompact(p.netSavedTokens, true);
          setTipAttrs(
            fallback,
            label + ' - Net Saved Tokens',
            fmtInt(p.netSavedTokens || 0) + ' net saved tokens across ' + (p.treeCount || 0) + ' matching trees (0 tokens on pre-plugin ungoverned trees).'
          );
          barLane.appendChild(fallback);
        }
        row.appendChild(barLane);

        // Aligned P50/P90 Whisker Track
        var wLane = document.createElement('div');
        wLane.className = 'whisker-lane';
        var wBase = document.createElement('div');
        wBase.className = 'whisker-baseline';
        wLane.appendChild(wBase);

        var p50Pos = 5 + (Math.max(0, p.p50Tokens || 0) / maxWhisker) * 88;
        var p90Pos = 5 + (Math.max(0, p.p90Tokens || 0) / maxWhisker) * 88;
        var loPos = Math.min(p50Pos, p90Pos);
        var hiPos = Math.max(p50Pos, p90Pos);

        if (hiPos - loPos > 0.5) {
          var span = document.createElement('div');
          span.className = 'whisker-span';
          span.style.left = loPos.toFixed(2) + '%';
          span.style.width = (hiPos - loPos).toFixed(2) + '%';
          wLane.appendChild(span);
        }

        var splitDiamonds = Math.abs(p90Pos - p50Pos) < 2.5;
        var projP50Title = label + ' - P50 Median: ' + fmtInt(p.p50Tokens) + ' tokens';
        var projP90Title = label + ' - P90 Top-10%: ' + fmtInt(p.p90Tokens) + ' tokens';

        var m50 = document.createElement('div');
        m50.className = 'whisker-marker marker-p50' + (splitDiamonds ? ' whisker-split-p50' : '');
        m50.style.left = p50Pos.toFixed(2) + '%';
        setTipAttrs(m50, projP50Title, P50_EXPLAIN);
        var s50 = document.createElement('span');
        s50.className = 'whisker-stem';
        var d50 = document.createElement('span');
        d50.className = 'whisker-diamond';
        m50.appendChild(s50);
        m50.appendChild(d50);
        wLane.appendChild(m50);

        var m90 = document.createElement('div');
        m90.className = 'whisker-marker marker-p90' + (splitDiamonds ? ' whisker-split-p90' : '');
        m90.style.left = p90Pos.toFixed(2) + '%';
        setTipAttrs(m90, projP90Title, P90_EXPLAIN);
        var s90 = document.createElement('span');
        s90.className = 'whisker-stem';
        var d90 = document.createElement('span');
        d90.className = 'whisker-diamond';
        m90.appendChild(s90);
        m90.appendChild(d90);
        wLane.appendChild(m90);

        row.appendChild(wLane);

        var p50Col = document.createElement('span');
        p50Col.className = 'proj-num-val';
        p50Col.textContent = fmtInt(p.p50Tokens);
        setTipAttrs(p50Col, projP50Title, P50_EXPLAIN);
        row.appendChild(p50Col);

        var p90Col = document.createElement('span');
        p90Col.className = 'proj-num-val';
        p90Col.textContent = fmtInt(p.p90Tokens);
        setTipAttrs(p90Col, projP90Title, P90_EXPLAIN);
        row.appendChild(p90Col);

        var pctCol = document.createElement('span');
        pctCol.className = 'proj-pct-val' + (p.savingsPct < 0 ? ' is-neg' : '');
        pctCol.textContent = fmtPct(p.savingsPct);
        setTipAttrs(
          pctCol,
          label + ' - Savings Rate: ' + fmtPct(p.savingsPct),
          'Net Saved / (Actual + Net Saved) = ' + fmtInt(p.netSavedTokens || 0) + ' saved vs ' + fmtInt(p.actualTokens || 0) + ' actual context tokens.'
        );
        row.appendChild(pctCol);

        els.projRows.appendChild(row);
      }
    }

    var noun = projects.length === 1 ? 'project' : 'projects';
    els.projTotalLabel.textContent = 'Total (' + projects.length + ' ' + noun + ')';
    els.projTotalSaved.textContent = fmtInt(overall.netSavedTokens || 0);
    els.projTotalPct.textContent = fmtPct(overall.savingsPct || 0);
  }

  function renderMechanisms(snap) {
    var source = Array.isArray(snap.mechanismsDetailed)
      ? snap.mechanismsDetailed
      : (Array.isArray(snap.mechanisms) ? snap.mechanisms : []);
    var rows = [];
    for (var i = 0; i < source.length; i++) {
      var m = source[i];
      if (m.key === '1b' && Number.isFinite(m.enforcedTokens) && Number.isFinite(m.guidedTokens)) {
        rows.push({ key: '1b_enforced', label: MECH_LABELS['1b_enforced'], tokens: m.enforcedTokens });
        rows.push({ key: '1b_guided', label: MECH_LABELS['1b_guided'], tokens: m.guidedTokens });
      } else {
        rows.push(m);
      }
    }

    var gross = 0;
    for (var k = 0; k < rows.length; k++) gross += Math.abs(rows[k].tokens || 0);

    while (els.mechBar.firstChild) els.mechBar.removeChild(els.mechBar.firstChild);
    while (els.mechList.firstChild) els.mechList.removeChild(els.mechList.firstChild);

    for (var r = 0; r < rows.length; r++) {
      var item = rows[r];
      var share = gross > 0 ? (Math.abs(item.tokens || 0) / gross) * 100 : 0;
      var label = MECH_LABELS[item.key] || item.label || item.key;
      var mechTipTitle = label + ' (' + fmtPct(share) + ' share)';
      var mechTipBody =
        (MECH_TIPS[item.key] || 'Measured mechanism attribution share.') +
        '\nImpact: ' + fmtInt(item.tokens || 0) + ' tokens.';

      if (share > 0.2) {
        var seg = document.createElement('div');
        seg.className = 'mech-seg mech-seg-' + item.key;
        seg.style.width = share.toFixed(2) + '%';
        setTipAttrs(seg, mechTipTitle, mechTipBody);
        if (share >= 9.5) {
          seg.textContent = fmtPct(share);
        }
        els.mechBar.appendChild(seg);
      }

      var line = document.createElement('div');
      line.className = 'mech-row';
      setTipAttrs(line, mechTipTitle, mechTipBody);

      var sw = document.createElement('span');
      sw.className = 'mech-swatch mech-seg-' + item.key;
      var lbl = document.createElement('span');
      lbl.className = 'mech-label';
      lbl.textContent = label;
      var pct = document.createElement('span');
      pct.className = 'mech-pct';
      pct.textContent = fmtPct(share);
      var tok = document.createElement('span');
      tok.className = 'mech-tokens' + ((item.tokens || 0) < 0 ? ' is-neg' : '');
      tok.textContent = fmtInt(item.tokens || 0);

      line.appendChild(sw);
      line.appendChild(lbl);
      line.appendChild(pct);
      line.appendChild(tok);
      els.mechList.appendChild(line);
    }
  }

  function renderGateHealth(snap) {
    var alerts = Array.isArray(snap.gateHealth) ? snap.gateHealth : [];
    els.healthCount.textContent = alerts.length + (alerts.length === 1 ? ' event' : ' events');
    while (els.healthList.firstChild) els.healthList.removeChild(els.healthList.firstChild);

    if (alerts.length === 0) {
      var okRow = document.createElement('div');
      okRow.className = 'health-row sev-info';
      setTipAttrs(okRow, HEALTH_TIPS.GATE.title, HEALTH_TIPS.GATE.body);

      var okDot = document.createElement('span');
      okDot.className = 'health-dot';
      var okTag = document.createElement('span');
      okTag.className = 'health-tag';
      okTag.textContent = 'GATE';
      var okMsgWrap = document.createElement('div');
      okMsgWrap.className = 'health-msg-wrap';
      var okMsg = document.createElement('span');
      okMsg.className = 'health-msg';
      okMsg.textContent = 'All governance checks nominal in current filter window';
      var okMeta = document.createElement('div');
      okMeta.className = 'health-meta';
      var okTs = document.createElement('span');
      okTs.className = 'health-ts';
      okTs.textContent = fmtHms(snap.generatedAtMs || Date.now());
      okMeta.appendChild(okTs);
      okMsgWrap.appendChild(okMsg);
      okMsgWrap.appendChild(okMeta);

      okRow.appendChild(okDot);
      okRow.appendChild(okTag);
      okRow.appendChild(okMsgWrap);
      els.healthList.appendChild(okRow);
      return;
    }

    for (var i = 0; i < alerts.length; i++) {
      var a = alerts[i];
      var sev = a.severity === 'critical' ? 'critical' : (a.severity === 'warn' ? 'warn' : 'info');
      var tagKey = a.tag || 'GATE';
      var tipInfo = HEALTH_TIPS[tagKey] || HEALTH_TIPS.GATE;
      var projLabel = displayProjName(a.projId, a.projName);
      var row = document.createElement('div');
      row.className = 'health-row sev-' + sev;
      setTipAttrs(
        row,
        tipInfo.title + ' - ' + projLabel,
        (a.message ? a.message + '\n' : '') + tipInfo.body
      );

      var dot = document.createElement('span');
      dot.className = 'health-dot';
      var tag = document.createElement('span');
      tag.className = 'health-tag';
      tag.textContent = tagKey;

      var msgWrap = document.createElement('div');
      msgWrap.className = 'health-msg-wrap';
      var msg = document.createElement('span');
      msg.className = 'health-msg';
      msg.textContent = a.message || '';

      var metaRow = document.createElement('div');
      metaRow.className = 'health-meta';
      var projBadge = document.createElement('span');
      projBadge.className = 'health-proj';
      projBadge.textContent = projLabel;
      var ts = document.createElement('span');
      ts.className = 'health-ts';
      ts.textContent = fmtHms(a.tsMs);
      metaRow.appendChild(projBadge);
      metaRow.appendChild(ts);

      msgWrap.appendChild(msg);
      msgWrap.appendChild(metaRow);

      row.appendChild(dot);
      row.appendChild(tag);
      row.appendChild(msgWrap);
      els.healthList.appendChild(row);
    }
  }

  function renderProjectFilter() {
    var list = state.allProjects;
    for (var i = 0; i < list.length; i++) ensureMaskEntry(list[i].projId);

    var btnTarget = els.projectFilterLabel || els.projectFilterBtn;
    if (state.selectedProjects.size === 0) {
      btnTarget.textContent = 'All projects';
    } else if (state.selectedProjects.size === 1) {
      var onlyId = Array.from(state.selectedProjects)[0];
      var found = list.find(function (x) { return x.projId === onlyId; });
      btnTarget.textContent = displayProjName(onlyId, found ? found.projName : onlyId);
    } else {
      btnTarget.textContent = state.selectedProjects.size + ' selected';
    }

    while (els.projectChecklist.firstChild) {
      els.projectChecklist.removeChild(els.projectChecklist.firstChild);
    }

    if (list.length === 0) {
      var none = document.createElement('div');
      none.className = 'project-check-count';
      none.textContent = 'No projects indexed yet';
      els.projectChecklist.appendChild(none);
      return;
    }

    for (var j = 0; j < list.length; j++) {
      (function (item) {
        var row = document.createElement('label');
        row.className = 'project-check-row';

        var left = document.createElement('span');
        left.className = 'project-check-left';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = state.selectedProjects.has(item.projId);
        cb.addEventListener('change', function () {
          if (cb.checked) state.selectedProjects.add(item.projId);
          else state.selectedProjects.delete(item.projId);
          renderProjectFilter();
          refreshAll();
        });

        var nm = document.createElement('span');
        nm.className = 'project-check-name';
        nm.textContent = displayProjName(item.projId, item.projName);

        var cnt = document.createElement('span');
        cnt.className = 'project-check-count';
        cnt.textContent = String(item.treeCount || 0);

        left.appendChild(cb);
        left.appendChild(nm);
        row.appendChild(left);
        row.appendChild(cnt);
        els.projectChecklist.appendChild(row);
      })(list[j]);
    }
  }

  // --- Chart 2: High-DPI Interactive Timeseries Canvas ---

  function niceStep(range, maxTicks) {
    if (!Number.isFinite(range) || range <= 0) return 1;
    var rough = range / Math.max(1, maxTicks);
    var pow = Math.pow(10, Math.floor(Math.log10(rough)));
    var frac = rough / pow;
    var nice = frac <= 1 ? 1 : (frac <= 2 ? 2 : (frac <= 5 ? 5 : 10));
    return nice * pow;
  }

  function updateTimeseriesMeta(ts) {
    if (!ts) return;
    if (ts.autoCoarsened) {
      els.coarsenBadge.textContent = 'Auto-coarsened (' + fmtBucketLabel(ts.effectiveBucketMs) + ')';
      els.coarsenBadge.classList.remove('hidden');
    } else {
      els.coarsenBadge.classList.add('hidden');
    }

    if (!state.customRange && Number.isFinite(ts.startMs) && Number.isFinite(ts.endMs)) {
      els.filterStart.value = toDatetimeLocalValue(ts.startMs);
      els.filterEnd.value = toDatetimeLocalValue(ts.endMs);
    }
  }

  function drawTimeseries() {
    var canvas = els.tsCanvas;
    var wrap = els.tsWrap;
    if (!canvas || !wrap) return;
    var rect = wrap.getBoundingClientRect();
    var cssW = Math.max(200, Math.floor(rect.width));
    var cssH = Math.max(180, Math.floor(rect.height));
    var dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
      canvas.width = Math.floor(cssW * dpr);
      canvas.height = Math.floor(cssH * dpr);
    }

    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    var cs = getComputedStyle(document.documentElement);
    var colCyan = cs.getPropertyValue('--accent-cyan').trim() || '#2be3c6';
    var colEmerald = cs.getPropertyValue('--accent-emerald').trim() || '#34e89e';
    var colCal = cs.getPropertyValue('--accent-calibrated').trim() || '#38a8b8';
    var colCrimson = cs.getPropertyValue('--accent-crimson').trim() || '#e84b5f';
    var colText = cs.getPropertyValue('--text-secondary').trim() || '#8ba9b8';
    var colPrimary = cs.getPropertyValue('--text-primary').trim() || '#eaf6f8';
    var colMuted = cs.getPropertyValue('--text-muted').trim() || '#557282';
    var monoFont = cs.getPropertyValue('--font-mono').trim() || 'monospace';

    var padL = 62;
    var padR = 16;
    var padT = 18;
    var padB = 28;
    var plotW = Math.max(40, cssW - padL - padR);
    var plotH = Math.max(40, cssH - padT - padB);

    var ts = state.timeseries;
    var buckets = ts && Array.isArray(ts.buckets) ? ts.buckets : [];
    tsPlot = { left: padL, right: padR, top: padT, bottom: padB, width: plotW, height: plotH, buckets: buckets };

    var maxPos = 0;
    var maxNeg = 0;
    for (var i = 0; i < buckets.length; i++) {
      var b = buckets[i];
      var posVal = state.mode === 4 ? (b.peakSavedTokens || 0) : (b.savedTokens || 0);
      var negVal = state.mode === 4 ? 0 : Math.abs(Math.min(0, b.negativeTokens || 0));
      if (posVal > maxPos) maxPos = posVal;
      if (negVal > maxNeg) maxNeg = negVal;
    }

    var hasData = buckets.length > 0 && (maxPos > 0 || maxNeg > 0);
    if (!hasData) {
      var midY = padT + plotH * 0.65;
      ctx.strokeStyle = 'rgba(139, 169, 184, 0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, midY + 0.5);
      ctx.lineTo(padL + plotW, midY + 0.5);
      ctx.stroke();

      ctx.fillStyle = colMuted;
      ctx.font = '12px ' + monoFont;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No token savings recorded in the selected window', padL + plotW / 2, padT + plotH * 0.44);
      hideTooltip();
      return;
    }

    var yMax = maxPos > 0 ? maxPos * 1.16 : 100;
    var yMin = maxNeg > 0 ? -maxNeg * 1.24 : -yMax * 0.14;
    var ySpan = Math.max(1, yMax - yMin);

    function yOf(val) {
      return padT + ((yMax - val) / ySpan) * plotH;
    }

    var zeroY = yOf(0);
    var step = niceStep(ySpan, 5);
    var firstTick = Math.ceil(yMin / step) * step;

    ctx.font = '11px ' + monoFont;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    for (var tickVal = firstTick; tickVal <= yMax + step * 0.01; tickVal += step) {
      var ty = yOf(tickVal);
      if (ty < padT - 4 || ty > padT + plotH + 4) continue;
      var isZero = Math.abs(tickVal) < step * 0.001;
      ctx.strokeStyle = isZero ? 'rgba(139, 169, 184, 0.42)' : 'rgba(139, 169, 184, 0.11)';
      ctx.lineWidth = isZero ? 1.2 : 1;
      ctx.beginPath();
      ctx.moveTo(padL, Math.round(ty) + 0.5);
      ctx.lineTo(padL + plotW, Math.round(ty) + 0.5);
      ctx.stroke();

      ctx.fillStyle = tickVal < 0 ? colCrimson : colText;
      ctx.fillText(isZero ? '0' : fmtCompact(tickVal, true), padL - 8, ty);
    }

    var n = buckets.length;
    var slotW = plotW / Math.max(1, n);
    var barW = Math.max(1.5, Math.min(24, slotW * 0.72));

    // Bars (positive above zero, negative below zero)
    var posGrad = ctx.createLinearGradient(0, padT, 0, zeroY);
    posGrad.addColorStop(0, colEmerald);
    posGrad.addColorStop(1, 'rgba(43, 227, 198, 0.24)');

    var negGrad = ctx.createLinearGradient(0, zeroY, 0, padT + plotH);
    negGrad.addColorStop(0, 'rgba(232, 75, 95, 0.45)');
    negGrad.addColorStop(1, colCrimson);

    var points = [];
    for (var idx = 0; idx < n; idx++) {
      var bk = buckets[idx];
      var cx = padL + (idx + 0.5) * slotW;
      var pos = state.mode === 4 ? (bk.peakSavedTokens || 0) : (bk.savedTokens || 0);
      var cal = state.mode === 4 ? 0 : (bk.calibratedTokens || 0);
      var neg = state.mode === 4 ? 0 : (bk.negativeTokens || 0);
      var net = state.mode === 4 ? (bk.peakSavedTokens || 0) : (bk.netTokens || 0);

      if (pos > 0) {
        var topY = yOf(pos);
        var hPos = Math.max(1, zeroY - topY);
        ctx.fillStyle = posGrad;
        ctx.fillRect(cx - barW / 2, topY, barW, hPos);

        if (cal > 0 && cal < pos) {
          var calH = (cal / pos) * hPos;
          ctx.fillStyle = colCal;
          ctx.globalAlpha = 0.55;
          ctx.fillRect(cx - barW / 2, topY, barW, Math.max(1, calH));
          ctx.globalAlpha = 1;
        }
      }

      if (neg < 0) {
        var botY = yOf(neg);
        var hNeg = Math.max(1, botY - zeroY);
        ctx.fillStyle = negGrad;
        ctx.fillRect(cx - barW / 2, zeroY, barW, hNeg);
      }

      points.push({ x: cx, y: yOf(net), net: net });
    }

    // Smooth net spline + translucent area fill
    if (points.length >= 2) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (var p = 0; p < points.length - 1; p++) {
        var curr = points[p];
        var next = points[p + 1];
        var mx = (curr.x + next.x) * 0.5;
        var my = (curr.y + next.y) * 0.5;
        ctx.quadraticCurveTo(curr.x, curr.y, mx, my);
      }
      var lastPt = points[points.length - 1];
      ctx.lineTo(lastPt.x, lastPt.y);

      // Area under net spline to zeroY
      ctx.save();
      ctx.lineTo(lastPt.x, zeroY);
      ctx.lineTo(points[0].x, zeroY);
      ctx.closePath();
      var areaGrad = ctx.createLinearGradient(0, padT, 0, zeroY);
      areaGrad.addColorStop(0, 'rgba(43, 227, 198, 0.20)');
      areaGrad.addColorStop(1, 'rgba(43, 227, 198, 0.01)');
      ctx.fillStyle = areaGrad;
      ctx.fill();
      ctx.restore();

      // Stroke luminous curve
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (var q = 0; q < points.length - 1; q++) {
        var c2 = points[q];
        var n2 = points[q + 1];
        ctx.quadraticCurveTo(c2.x, c2.y, (c2.x + n2.x) * 0.5, (c2.y + n2.y) * 0.5);
      }
      ctx.lineTo(lastPt.x, lastPt.y);
      ctx.strokeStyle = colCyan;
      ctx.lineWidth = 1.9;
      if (!state.lowGpu) {
        ctx.shadowColor = colCyan;
        ctx.shadowBlur = 8;
      }
      ctx.stroke();
      ctx.restore();
    } else if (points.length === 1) {
      ctx.fillStyle = colCyan;
      ctx.beginPath();
      ctx.arc(points[0].x, points[0].y, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    // X-axis time labels
    var spanMs = Math.max(60000, (ts.endMs || 0) - (ts.startMs || 0));
    var xLabelCount = Math.min(n, Math.max(2, Math.floor(plotW / 92)));
    ctx.fillStyle = colText;
    ctx.font = '11px ' + monoFont;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (var xi = 0; xi < xLabelCount; xi++) {
      var bIdx = xLabelCount === 1 ? 0 : Math.round((xi / (xLabelCount - 1)) * (n - 1));
      var bx = padL + (bIdx + 0.5) * slotW;
      var clampedX = Math.max(padL + 22, Math.min(padL + plotW - 22, bx));
      ctx.fillText(fmtAxisTime(buckets[bIdx].tsMs, spanMs), clampedX, padT + plotH + 8);
    }

    // Hover crosshair + highlight marker
    if (state.hoverIdx >= 0 && state.hoverIdx < points.length) {
      var hp = points[state.hoverIdx];
      ctx.save();
      ctx.strokeStyle = 'rgba(234, 246, 248, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(hp.x) + 0.5, padT);
      ctx.lineTo(Math.round(hp.x) + 0.5, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.arc(hp.x, hp.y, 7.5, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(43, 227, 198, 0.28)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(hp.x, hp.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = colPrimary;
      ctx.strokeStyle = hp.net < 0 ? colCrimson : colCyan;
      ctx.lineWidth = 2;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  function hideTooltip() {
    els.tsTooltip.classList.add('hidden');
  }

  function showTooltip(idx) {
    var buckets = tsPlot.buckets;
    if (idx < 0 || idx >= buckets.length) {
      hideTooltip();
      return;
    }
    var b = buckets[idx];
    var wrapRect = els.tsWrap.getBoundingClientRect();
    var slotW = tsPlot.width / Math.max(1, buckets.length);
    var anchorX = tsPlot.left + (idx + 0.5) * slotW;

    while (els.tsTooltip.firstChild) els.tsTooltip.removeChild(els.tsTooltip.firstChild);

    var tHead = document.createElement('div');
    tHead.className = 'tt-time';
    tHead.textContent = fmtTooltipTime(b.tsMs);
    els.tsTooltip.appendChild(tHead);

    var r1 = document.createElement('div');
    r1.className = 'tt-row';
    var k1 = document.createElement('span');
    k1.className = 'tt-key';
    var d1 = document.createElement('span');
    d1.className = 'tt-dot tt-dot-saved';
    k1.appendChild(d1);
    k1.appendChild(document.createTextNode(state.mode === 4 ? 'Peak Saved:' : 'Saved:'));
    var v1 = document.createElement('span');
    v1.className = 'tt-val tt-val-pos';
    v1.textContent = fmtCompact(state.mode === 4 ? b.peakSavedTokens : b.savedTokens, true);
    r1.appendChild(k1);
    r1.appendChild(v1);
    els.tsTooltip.appendChild(r1);

    if (state.mode !== 4) {
      var r2 = document.createElement('div');
      r2.className = 'tt-row';
      var k2 = document.createElement('span');
      k2.className = 'tt-key';
      var d2 = document.createElement('span');
      d2.className = 'tt-dot tt-dot-neg';
      k2.appendChild(d2);
      k2.appendChild(document.createTextNode('Negative:'));
      var v2 = document.createElement('span');
      v2.className = 'tt-val tt-val-neg';
      v2.textContent = b.negativeTokens < 0 ? fmtCompact(b.negativeTokens, true) : '0';
      r2.appendChild(k2);
      r2.appendChild(v2);
      els.tsTooltip.appendChild(r2);
    }

    var div = document.createElement('div');
    div.className = 'tt-divider';
    els.tsTooltip.appendChild(div);

    var r3 = document.createElement('div');
    r3.className = 'tt-row tt-net';
    var k3 = document.createElement('span');
    k3.textContent = 'Net:';
    var v3 = document.createElement('span');
    var netVal = state.mode === 4 ? b.peakSavedTokens : b.netTokens;
    v3.className = 'tt-val ' + (netVal < 0 ? 'tt-val-neg' : 'tt-val-pos');
    v3.textContent = fmtCompact(netVal, true);
    r3.appendChild(k3);
    r3.appendChild(v3);
    els.tsTooltip.appendChild(r3);

    els.tsTooltip.classList.remove('hidden');
    var ttW = els.tsTooltip.offsetWidth || 184;
    var leftPx = anchorX + 14;
    if (leftPx + ttW > wrapRect.width - 10) {
      leftPx = Math.max(10, anchorX - ttW - 14);
    }
    els.tsTooltip.style.left = Math.round(leftPx) + 'px';
    els.tsTooltip.style.top = '12px';
  }

  function handleCanvasMove(clientX) {
    var buckets = tsPlot.buckets;
    if (!buckets || buckets.length === 0) return;
    var rect = els.tsCanvas.getBoundingClientRect();
    var x = clientX - rect.left;
    if (x < tsPlot.left || x > tsPlot.left + tsPlot.width) {
      if (state.hoverIdx !== -1) {
        state.hoverIdx = -1;
        drawTimeseries();
        hideTooltip();
      }
      return;
    }
    var ratio = (x - tsPlot.left) / Math.max(1, tsPlot.width);
    var idx = Math.max(0, Math.min(buckets.length - 1, Math.floor(ratio * buckets.length)));
    if (idx !== state.hoverIdx) {
      state.hoverIdx = idx;
      drawTimeseries();
    }
    showTooltip(idx);
  }

  // --- Data Fetching & SSE ---

  async function apiGet(url) {
    var res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) {
      state.authFailed = true;
      setSseStatus('offline');
      showBanner('Dashboard session expired or unauthorized. Re-run dashboard.ps1 to open a fresh authenticated URL.');
      throw new Error('Unauthorized');
    }
    if (!res.ok) {
      throw new Error('HTTP ' + res.status);
    }
    return res.json();
  }

  async function refreshAll() {
    var seq = ++state.fetchSeq;
    var snapQuery = buildSharedParams(false);
    var tsQuery = buildSharedParams(true);
    try {
      var results = await Promise.all([
        apiGet('/api/snapshot?' + snapQuery),
        apiGet('/api/timeseries?' + tsQuery),
        apiGet('/api/projects'),
      ]);
      if (seq !== state.fetchSeq) return;

      state.authFailed = false;
      showBanner('');

      state.snapshot = results[0];
      state.timeseries = results[1];
      state.allProjects = Array.isArray(results[2].projects) ? results[2].projects : [];

      for (var i = 0; i < state.allProjects.length; i++) {
        ensureMaskEntry(state.allProjects[i].projId);
      }

      els.lastSync.textContent = 'SYNC ' + fmtHms(state.snapshot.generatedAtMs || Date.now());
      renderProjectFilter();
      renderHero(state.snapshot);
      renderChart1(state.snapshot);
      renderMechanisms(state.snapshot);
      renderGateHealth(state.snapshot);
      updateTimeseriesMeta(state.timeseries);
      state.hoverIdx = -1;
      hideTooltip();
      drawTimeseries();
    } catch (err) {
      if (seq !== state.fetchSeq) return;
      if (!state.authFailed) {
        setSseStatus('offline');
      }
    }
  }

  function scheduleRefresh() {
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(function () {
      state.refreshTimer = 0;
      refreshAll();
    }, 180);
  }

  function connectSse() {
    if (typeof window.EventSource !== 'function') {
      setSseStatus('offline');
      return;
    }
    if (state.sse) {
      try { state.sse.close(); } catch (e) { /* ignore */ }
    }
    setSseStatus('reconnecting');
    var es = new EventSource('/api/events');
    state.sse = es;

    es.onopen = function () {
      if (state.authFailed) return;
      setSseStatus('live');
      showBanner('');
      scheduleRefresh();
    };

    es.addEventListener('update', function () {
      scheduleRefresh();
    });

    es.onerror = function () {
      if (state.authFailed) {
        setSseStatus('offline');
        try { es.close(); } catch (e) { /* ignore */ }
        return;
      }
      setSseStatus(es.readyState === 2 ? 'offline' : 'reconnecting');
    };
  }

  // --- Event Wiring ---

  function wireControls() {
    // Theme switcher
    var themeBtns = document.querySelectorAll('.theme-btn');
    for (var i = 0; i < themeBtns.length; i++) {
      themeBtns[i].addEventListener('click', function (ev) {
        applyTheme(ev.currentTarget.getAttribute('data-theme-choice'));
      });
    }

    // Mode switcher
    var modeBtns = document.querySelectorAll('.mode-btn');
    for (var m = 0; m < modeBtns.length; m++) {
      modeBtns[m].addEventListener('click', function (ev) {
        var nextMode = Number(ev.currentTarget.getAttribute('data-mode')) || 1;
        state.mode = nextMode;
        for (var k = 0; k < modeBtns.length; k++) {
          var act = Number(modeBtns[k].getAttribute('data-mode')) === nextMode;
          modeBtns[k].classList.toggle('active', act);
          modeBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        els.cwGroup.classList.toggle('hidden', nextMode !== 1);
        refreshAll();
      });
    }

    // Cached weight toggle (Mode 1)
    var cwBtns = document.querySelectorAll('.cw-btn');
    for (var c = 0; c < cwBtns.length; c++) {
      cwBtns[c].addEventListener('click', function (ev) {
        var cw = Number(ev.currentTarget.getAttribute('data-cw')) === 0.25 ? 0.25 : 0.1;
        state.cachedWeight = cw;
        for (var k = 0; k < cwBtns.length; k++) {
          var act = Number(cwBtns[k].getAttribute('data-cw')) === cw;
          cwBtns[k].classList.toggle('active', act);
          cwBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Tier switcher
    var tierBtns = document.querySelectorAll('.tier-btn');
    for (var t = 0; t < tierBtns.length; t++) {
      tierBtns[t].addEventListener('click', function (ev) {
        var tier = ev.currentTarget.getAttribute('data-tier') === 'verified' ? 'verified' : 'all';
        state.tier = tier;
        for (var k = 0; k < tierBtns.length; k++) {
          var act = tierBtns[k].getAttribute('data-tier') === tier;
          tierBtns[k].classList.toggle('active', act);
          tierBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Streamer Mode & GPU Mode switches
    els.toggleStreamer.addEventListener('click', function () {
      applyStreamerMode(!state.streamerMode);
    });
    els.toggleGpu.addEventListener('click', function () {
      applyLowGpu(!state.lowGpu);
    });

    // Cohort filter pills
    var cohortBtns = document.querySelectorAll('[data-cohort]');
    for (var h = 0; h < cohortBtns.length; h++) {
      cohortBtns[h].addEventListener('click', function (ev) {
        state.cohort = ev.currentTarget.getAttribute('data-cohort') || 'has_reads';
        syncCohortButtons();
        refreshAll();
      });
    }

    // Window presets
    var winBtns = document.querySelectorAll('[data-window]');
    for (var w = 0; w < winBtns.length; w++) {
      winBtns[w].addEventListener('click', function (ev) {
        state.window = ev.currentTarget.getAttribute('data-window') || 'all';
        state.customRange = false;
        state.startMs = null;
        state.endMs = null;
        for (var k = 0; k < winBtns.length; k++) {
          var act = winBtns[k].getAttribute('data-window') === state.window;
          winBtns[k].classList.toggle('active', act);
          winBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Bucket presets
    var bktBtns = document.querySelectorAll('[data-bucket]');
    for (var b = 0; b < bktBtns.length; b++) {
      bktBtns[b].addEventListener('click', function (ev) {
        state.bucket = ev.currentTarget.getAttribute('data-bucket') || 'auto';
        for (var k = 0; k < bktBtns.length; k++) {
          var act = bktBtns[k].getAttribute('data-bucket') === state.bucket;
          bktBtns[k].classList.toggle('active', act);
          bktBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Custom Start / End datetime pickers
    function onDateInputChange() {
      var sVal = els.filterStart.value ? new Date(els.filterStart.value).getTime() : NaN;
      var eVal = els.filterEnd.value ? new Date(els.filterEnd.value).getTime() : NaN;
      state.startMs = Number.isFinite(sVal) ? sVal : null;
      state.endMs = Number.isFinite(eVal) ? eVal : null;
      state.customRange = state.startMs !== null || state.endMs !== null;
      if (state.customRange) {
        for (var k = 0; k < winBtns.length; k++) {
          winBtns[k].classList.remove('active');
          winBtns[k].setAttribute('aria-pressed', 'false');
        }
      }
      refreshAll();
    }
    els.filterStart.addEventListener('change', onDateInputChange);
    els.filterEnd.addEventListener('change', onDateInputChange);

    // Duration & Turn-Depth dropdowns
    els.filterDuration.addEventListener('change', function () {
      state.duration = els.filterDuration.value || 'all';
      refreshAll();
    });
    els.filterDepth.addEventListener('change', function () {
      state.depth = els.filterDepth.value || 'all';
      refreshAll();
    });

    // Project multi-select popover
    function closePopover() {
      els.projectPopover.classList.add('hidden');
      els.projectFilterBtn.setAttribute('aria-expanded', 'false');
    }

    els.projectFilterBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var open = els.projectPopover.classList.contains('hidden');
      els.projectPopover.classList.toggle('hidden', !open);
      els.projectFilterBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    els.projectPopover.addEventListener('click', function (ev) {
      ev.stopPropagation();
    });

    els.projSelectAll.addEventListener('click', function () {
      state.selectedProjects.clear();
      for (var p = 0; p < state.allProjects.length; p++) {
        state.selectedProjects.add(state.allProjects[p].projId);
      }
      renderProjectFilter();
      refreshAll();
    });

    els.projSelectNone.addEventListener('click', function () {
      state.selectedProjects.clear();
      renderProjectFilter();
      refreshAll();
    });

    document.addEventListener('click', closePopover);
    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape') {
        closePopover();
        hideHudTooltip();
      }
    });

    // Delegated plain-English HUD tooltip listeners
    document.addEventListener('mouseover', function (ev) {
      var target = findTipTarget(ev && ev.target);
      if (target) {
        showHudTooltip(target, ev ? ev.clientX : NaN, ev ? ev.clientY : NaN);
      } else if (activeTipTarget) {
        hideHudTooltip();
      }
    });
    document.addEventListener('mousemove', function (ev) {
      if (!activeTipTarget) return;
      var target = findTipTarget(ev && ev.target);
      if (target) {
        if (target !== activeTipTarget) {
          showHudTooltip(target, ev ? ev.clientX : NaN, ev ? ev.clientY : NaN);
        } else {
          positionHudTooltip(ev ? ev.clientX : NaN, ev ? ev.clientY : NaN, target);
        }
      } else {
        hideHudTooltip();
      }
    });
    document.addEventListener('mouseleave', function () {
      hideHudTooltip();
    });
    document.addEventListener('focusin', function (ev) {
      var target = findTipTarget(ev && ev.target);
      if (target) {
        showHudTooltip(target, NaN, NaN);
      }
    });
    document.addEventListener('focusout', function () {
      hideHudTooltip();
    });
    window.addEventListener('scroll', hideHudTooltip, { passive: true });

    // Timeseries canvas hover interaction
    els.tsCanvas.addEventListener('mousemove', function (ev) {
      handleCanvasMove(ev.clientX);
    });
    els.tsCanvas.addEventListener('mouseleave', function () {
      state.hoverIdx = -1;
      drawTimeseries();
      hideTooltip();
    });
    els.tsCanvas.addEventListener('touchstart', function (ev) {
      if (ev.touches && ev.touches[0]) handleCanvasMove(ev.touches[0].clientX);
    }, { passive: true });
    els.tsCanvas.addEventListener('touchmove', function (ev) {
      if (ev.touches && ev.touches[0]) handleCanvasMove(ev.touches[0].clientX);
    }, { passive: true });

    if (typeof window.ResizeObserver === 'function') {
      var ro = new ResizeObserver(function () {
        drawTimeseries();
      });
      ro.observe(els.tsWrap);
    } else {
      window.addEventListener('resize', drawTimeseries, { passive: true });
    }
  }

  // --- Bootstrap ---

  initReactorGeometry();
  applyTheme(state.theme);
  applyStreamerMode(state.streamerMode);
  applyLowGpu(state.lowGpu);
  wireControls();
  connectSse();
  refreshAll();

  state.fallbackTimer = setInterval(function () {
    if (!document.hidden && state.sseState !== 'live' && !state.authFailed) {
      refreshAll();
    }
  }, 10000);
})();
