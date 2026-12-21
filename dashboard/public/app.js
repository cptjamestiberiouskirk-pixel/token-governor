if (location.search) history.replaceState(null, '', location.pathname);
(function () {
  'use strict';

  var FIREWALL_CEILING = 135000;
  var RING_CX = 110;
  var RING_CY = 110;
  var DONUT_R = 84;
  var DONUT_CIRC = 2 * Math.PI * DONUT_R;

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
    '1b_guided': 'Rule-guided voluntary savings: tokens avoided when the agent proactively passed StartLine/EndLine or offset/limit on a large file in a governed session without needing a denial first.',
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

  var PROJ_PALETTE = [
    '#2be3c6',
    '#4ea8f5',
    '#f0b44c',
    '#c084fc',
    '#f472b6',
    '#84cc16',
    '#fb923c',
    '#818cf8',
  ];
  var OTHER_PROJ_COLOR = '#7c95a6';

  var COHORT_LABELS = {
    has_reads: '>= 1 read',
    governed: 'Governed',
    all: 'All',
    cold: 'Cold <= 5',
    deep: 'Deep >= 6',
  };

  var DURATION_LABELS = {
    lt1m: '< 1m',
    '1to5m': '1-5m',
    '5to20m': '5-20m',
    gt20m: '> 20m',
  };

  var PROJ_SORT_DEFAULT_DIR = {
    project: 'asc',
    saved: 'desc',
    scale: 'desc',
    p50: 'desc',
    p90: 'desc',
    pct: 'desc',
  };

  var HEALTH_TAG_ORDER = ['FIREWALL', 'DELEGATE', 'OVER_DELEGATE', 'RETRY_TAX', 'DENY_DUP'];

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
  var storedTsColor = readStorage('tg_ts_color', 'project');
  if (storedTsColor !== 'project' && storedTsColor !== 'type') {
    storedTsColor = 'project';
  }

  var state = {
    theme: storedTheme,
    streamerMode: readStorage('tg_streamer', '0') === '1',
    lowGpu: initialLowGpu,
    tsColorMode: storedTsColor,
    mode: 1,
    tier: 'verified',
    cachedWeight: 0.1,
    outputWeight: 1,
    cacheWriteWeight: 1,
    cohort: 'has_reads',
    window: 'all',
    bucket: 'auto',
    customRange: false,
    startMs: null,
    endMs: null,
    duration: 'all',
    depth: 'all',
    source: 'all',
    hideZeroProjects: false,
    projSortCol: 'saved',
    projSortDir: 'desc',
    healthEventFilter: 'ALL',
    healthGroupByEvent: false,
    healthExpandedGroups: new Set(),
    sessionDrawerOpen: false,
    sessionDrawerCtx: null,
    sessionDrawerData: null,
    sessionDrawerTrigger: null,
    sessionDrawerSeq: 0,
    selectedProjects: new Set(),
    allProjects: [],
    maskIndex: new Map(),
    projColorMap: new Map(),
    projRowCache: new Map(),
    projOrderKey: '',
    autoStartStr: '',
    autoEndStr: '',
    snapshot: null,
    timeseries: null,
    hoverIdx: -1,
    sseState: 'reconnecting',
    fetchSeq: 0,
    activeAbort: null,
    inFlight: false,
    pendingBackgroundRefresh: false,
    loadingTimer: 0,
    lastError: '',
    prunedRetrySeq: 0,
    refreshTimer: 0,
    refreshToken: 0,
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
    outputWeightGroup: document.getElementById('output-weight-group'),
    cacheWriteWeightGroup: document.getElementById('cache-write-weight-group'),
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
    kpiDistSub: document.getElementById('kpi-dist-sub'),
    kpiCeilingStrip: document.getElementById('kpi-ceiling-strip'),
    kpiCeilingValue: document.getElementById('kpi-ceiling-value'),
    reactorDonutWrap: document.getElementById('reactor-donut-wrap'),
    reactorSvg: document.getElementById('reactor-svg'),
    savingsDonutTrack: document.getElementById('savings-donut-track'),
    savingsDonutFill: document.getElementById('savings-donut-fill'),
    reactorTicks: document.getElementById('reactor-ticks'),
    reactorDonutTip: document.getElementById('reactor-donut-tip'),
    reactorTitle: document.getElementById('reactor-title'),
    reactorPct: document.getElementById('reactor-pct'),
    reactorSub: document.getElementById('reactor-sub'),
    liveCtxDock: document.getElementById('live-ctx-dock'),
    reactorBadge: document.getElementById('reactor-badge'),
    reactorCtxVal: document.getElementById('reactor-ctx-val'),
    ctxSegCold: document.getElementById('ctx-seg-cold'),
    ctxSegWarm: document.getElementById('ctx-seg-warm'),
    ctxSegDelegate: document.getElementById('ctx-seg-delegate'),
    ctxSegFirewall: document.getElementById('ctx-seg-firewall'),
    ctxBarMarker: document.getElementById('ctx-bar-marker'),
    chart1HideZero: document.getElementById('chart1-hide-zero'),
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
    chart2Card: document.getElementById('chart2-card'),
    tsScopeBar: document.getElementById('ts-scope-bar'),
    tsScopeSummary: document.getElementById('ts-scope-summary'),
    tsFilterChips: document.getElementById('ts-filter-chips'),
    tsLoadingPill: document.getElementById('ts-loading-pill'),
    tsResetFilters: document.getElementById('ts-reset-filters'),
    tsProjectLegend: document.getElementById('ts-project-legend'),
    tsWrap: document.getElementById('ts-canvas-wrap'),
    tsCanvas: document.getElementById('timeseries-canvas'),
    tsTooltip: document.getElementById('timeseries-tooltip'),
    mechBar: document.getElementById('mech-bar'),
    mechList: document.getElementById('mech-list'),
    healthGroupToggle: document.getElementById('health-group-toggle'),
    healthFilterBar: document.getElementById('health-filter-bar'),
    healthCount: document.getElementById('health-count'),
    healthList: document.getElementById('health-list'),
    usageMixBar: document.getElementById('usage-mix-bar'),
    usageMixChips: document.getElementById('usage-mix-chips'),
    efficiencyGrid: document.getElementById('efficiency-grid'),
    observationalCohortBox: document.getElementById('observational-cohort-box'),
    pricingStatusPill: document.getElementById('pricing-status-pill'),
    modelUsageTable: document.getElementById('model-usage-table'),
    subscriptionQuotaBox: document.getElementById('subscription-quota-box'),
    abScorecard: document.getElementById('ab-scorecard'),
    sessionDrawer: document.getElementById('session-drawer'),
    sessionDrawerCard: document.getElementById('session-drawer-card'),
    sessionDrawerTitle: document.getElementById('session-drawer-title'),
    sessionDrawerSub: document.getElementById('session-drawer-sub'),
    sessionDrawerClose: document.getElementById('session-drawer-close'),
    sessionDrawerBody: document.getElementById('session-drawer-body'),
    hudTooltip: document.getElementById('hud-tooltip'),
    hudTooltipTitle: document.getElementById('hud-tooltip-title'),
    hudTooltipBody: document.getElementById('hud-tooltip-body'),
  };

  var staticControls = {
    themeBtns: document.querySelectorAll('.theme-btn'),
    modeBtns: document.querySelectorAll('.mode-btn'),
    cwBtns: document.querySelectorAll('.cw-btn'),
    owBtns: document.querySelectorAll('.ow-btn'),
    cwwBtns: document.querySelectorAll('.cww-btn'),
    tierBtns: document.querySelectorAll('.tier-btn'),
    sourceBtns: document.querySelectorAll('[data-source]'),
    cohortBtns: document.querySelectorAll('[data-cohort]'),
    tsColorBtns: document.querySelectorAll('[data-ts-color]'),
    windowBtns: document.querySelectorAll('[data-window]'),
    bucketBtns: document.querySelectorAll('[data-bucket]'),
    projSortBtns: document.querySelectorAll('[data-sort-col]'),
    healthFilterBtns: document.querySelectorAll('[data-health-filter]'),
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

  function getProjectColor(projId) {
    var id = projId || '__unknown__';
    if (!state.projColorMap.has(id)) {
      var idx = state.projColorMap.size % PROJ_PALETTE.length;
      state.projColorMap.set(id, PROJ_PALETTE[idx]);
    }
    return state.projColorMap.get(id);
  }

  function displayProjName(projId, projName, projLabel) {
    var idx = ensureMaskEntry(projId);
    if (state.streamerMode) {
      return 'Project #' + idx;
    }
    return projLabel || projName || 'General / No Workspace';
  }

  function resolveLiveProjDisplay(rawProjName, rawProjId, rawProjLabel) {
    var raw = typeof rawProjName === 'string' ? rawProjName.trim() : '';
    var lbl = typeof rawProjLabel === 'string' ? rawProjLabel.trim() : '';
    if (!raw && !lbl && !rawProjId) return '';
    if (!state.streamerMode) return lbl || raw;
    if (rawProjId) {
      return displayProjName(rawProjId, raw, lbl);
    }
    var pool = state.allProjects || [];
    for (var i = 0; i < pool.length; i++) {
      if (pool[i] && (pool[i].projName === raw || pool[i].projLabel === raw)) {
        return displayProjName(pool[i].projId, raw, pool[i].projLabel);
      }
    }
    var snapProjs = state.snapshot && Array.isArray(state.snapshot.projects) ? state.snapshot.projects : [];
    for (var j = 0; j < snapProjs.length; j++) {
      if (snapProjs[j] && (snapProjs[j].projName === raw || snapProjs[j].projLabel === raw)) {
        return displayProjName(snapProjs[j].projId, raw, snapProjs[j].projLabel);
      }
    }
    if (raw === 'General / No Workspace') {
      return displayProjName('__unassigned__', raw, lbl);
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
      if (node.id === 'project-popover' || node.id === 'session-drawer') return null;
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

  // --- Pure 360deg Savings Donut & Horizontal LIVE CTX Meter ---

  function polarToXY(cx, cy, r, deg) {
    var rad = (deg * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  function initReactorGeometry() {
    if (els.reactorTicks) {
      var cardinalAngles = [-90, 0, 90, 180];
      var svgNs = els.reactorTicks.namespaceURI;
      while (els.reactorTicks.firstChild) els.reactorTicks.removeChild(els.reactorTicks.firstChild);
      for (var i = 0; i < cardinalAngles.length; i++) {
        var p1 = polarToXY(RING_CX, RING_CY, 95, cardinalAngles[i]);
        var p2 = polarToXY(RING_CX, RING_CY, 102, cardinalAngles[i]);
        var line = document.createElementNS(svgNs, 'line');
        line.setAttribute('x1', p1.x.toFixed(2));
        line.setAttribute('y1', p1.y.toFixed(2));
        line.setAttribute('x2', p2.x.toFixed(2));
        line.setAttribute('y2', p2.y.toFixed(2));
        line.setAttribute('stroke', 'rgba(139,169,184,0.44)');
        line.setAttribute('stroke-width', '1.2');
        els.reactorTicks.appendChild(line);
      }
    }
    updateSavingsDonut(0);
    renderFirewallZone('COLD');
    updateLiveCtxMeter(0, 'COLD');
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

  function computeCtxMarkerPct(liveTokens) {
    var ctx = Math.max(0, Number.isFinite(liveTokens) ? liveTokens : 0);
    if (ctx <= FIREWALL_CEILING) {
      return (ctx / FIREWALL_CEILING) * 75;
    }
    var overRatio = 1 - Math.exp(-(ctx - FIREWALL_CEILING) / 180000);
    return 76 + overRatio * (97 - 76);
  }

  function updateLiveCtxMeter(liveTokens, zone) {
    var pct = computeCtxMarkerPct(liveTokens);
    var z = String(zone || 'COLD').toUpperCase();
    if (!els.ctxBarMarker) return;
    if (els.ctxBarMarker.style) {
      els.ctxBarMarker.style.left = pct.toFixed(2) + '%';
    }
    els.ctxBarMarker.setAttribute('data-ctx-pct', pct.toFixed(2));
    els.ctxBarMarker.classList.remove('zone-cold', 'zone-warm', 'zone-delegate', 'zone-firewall');
    if (z === 'FIREWALL') {
      els.ctxBarMarker.classList.add('zone-firewall');
    } else if (z === 'DELEGATE') {
      els.ctxBarMarker.classList.add('zone-delegate');
    } else if (z === 'WARM') {
      els.ctxBarMarker.classList.add('zone-warm');
    } else {
      els.ctxBarMarker.classList.add('zone-cold');
    }
  }

  // --- Theme / Streamer / GPU Controls ---

  function applyTheme(themeName) {
    state.theme = themeName === 'obsidian-razor' ? 'obsidian-razor' : 'astral-teal';
    document.documentElement.setAttribute('data-theme', state.theme);
    writeStorage('tg_theme', state.theme);
    var btns = staticControls.themeBtns;
    for (var i = 0; i < btns.length; i++) {
      var active = btns[i].getAttribute('data-theme-choice') === state.theme;
      btns[i].classList.toggle('active', active);
      btns[i].setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (window.TGStage && typeof window.TGStage.setTheme === 'function') {
      window.TGStage.setTheme(state.theme);
    }
    if (state.snapshot) {
      updateLiveCtxMeter(state.snapshot.meta.liveContextTokens, state.snapshot.meta.firewallZone);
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
      renderDiagnostics(state.snapshot);
    }
    if (state.sessionDrawerOpen && state.sessionDrawerData) {
      renderSessionDrawer(state.sessionDrawerData);
    }
    renderTimeseriesScope();
    renderTimeseriesLegend();
    drawTimeseries();
    if (state.hoverIdx >= 0) {
      showTooltip(state.hoverIdx);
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
    var cohortBtns = staticControls.cohortBtns;
    for (var k = 0; k < cohortBtns.length; k++) {
      var act = cohortBtns[k].getAttribute('data-cohort') === state.cohort;
      cohortBtns[k].classList.toggle('active', act);
      cohortBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
    }
  }

  function syncTsColorButtons() {
    var tsColorBtns = staticControls.tsColorBtns;
    for (var k = 0; k < tsColorBtns.length; k++) {
      var act = tsColorBtns[k].getAttribute('data-ts-color') === state.tsColorMode;
      tsColorBtns[k].classList.toggle('active', act);
      tsColorBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
    }
  }

  function syncSourceButtons() {
    var srcBtns = staticControls.sourceBtns;
    for (var k = 0; k < srcBtns.length; k++) {
      var act = srcBtns[k].getAttribute('data-source') === state.source;
      srcBtns[k].classList.toggle('active', act);
      srcBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
    }
  }

  function syncWindowButtons() {
    var winBtns = staticControls.windowBtns;
    for (var k = 0; k < winBtns.length; k++) {
      var act = !state.customRange && winBtns[k].getAttribute('data-window') === state.window;
      winBtns[k].classList.toggle('active', act);
      winBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
    }
  }

  function toggleProjectSelection(projId) {
    if (!projId) return;
    if (state.selectedProjects.has(projId)) {
      state.selectedProjects.delete(projId);
    } else {
      state.selectedProjects.add(projId);
    }
    renderProjectFilter();
    renderTimeseriesScope();
    renderTimeseriesLegend();
    refreshAll();
  }

  // --- Query Construction ---

  function buildProjectsQuery() {
    var sp = new URLSearchParams();
    sp.set('cohort', state.cohort);
    sp.set('duration', state.duration);
    sp.set('depth', state.depth);
    if (state.source && state.source !== 'all') {
      sp.set('source', state.source);
    }
    if (state.customRange && (state.startMs !== null || state.endMs !== null)) {
      if (state.startMs !== null) sp.set('startMs', String(state.startMs));
      if (state.endMs !== null) sp.set('endMs', String(state.endMs));
    } else {
      sp.set('window', state.window);
    }
    var qs = sp.toString();
    return qs ? ('?' + qs) : '';
  }

  function buildSharedParams(includeBucket) {
    var sp = new URLSearchParams();
    sp.set('mode', String(state.mode));
    sp.set('tier', state.tier);
    sp.set('cachedWeight', String(state.cachedWeight));
    if (state.mode === 1) {
      if (state.outputWeight !== 1) sp.set('outputWeight', String(state.outputWeight));
      if (state.cacheWriteWeight !== 1) sp.set('cacheWriteWeight', String(state.cacheWriteWeight));
    }
    sp.set('cohort', state.cohort);
    sp.set('duration', state.duration);
    sp.set('depth', state.depth);
    if (state.source && state.source !== 'all') {
      sp.set('source', state.source);
    }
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

  function isRollingWindowActive() {
    if (state.customRange && (state.startMs !== null || state.endMs !== null)) {
      return state.endMs === null;
    }
    return state.window !== 'all';
  }

  // --- Rendering Sections ---

  function renderFirewallZone(zone) {
    var z = String(zone || 'COLD').toUpperCase();
    els.zoneCold.classList.toggle('active', z === 'COLD');
    els.zoneWarm.classList.toggle('active', z === 'WARM');
    els.zoneDelegate.classList.toggle('active', z === 'DELEGATE');
    els.zoneFirewall.classList.toggle('active', z === 'FIREWALL');

    var segMap = [
      { el: els.ctxSegCold, key: 'COLD' },
      { el: els.ctxSegWarm, key: 'WARM' },
      { el: els.ctxSegDelegate, key: 'DELEGATE' },
      { el: els.ctxSegFirewall, key: 'FIREWALL' },
    ];
    for (var i = 0; i < segMap.length; i++) {
      var item = segMap[i];
      if (!item.el) continue;
      var isAct = item.key === z;
      item.el.classList.toggle('seg-active', isAct);
      item.el.setAttribute('data-active', isAct ? 'true' : 'false');
    }

    els.reactorBadge.classList.remove('zone-cold', 'zone-warm', 'zone-delegate', 'zone-firewall');
    if (z === 'FIREWALL') {
      els.reactorBadge.classList.add('zone-firewall');
      els.reactorBadge.textContent = 'FIREWALL';
    } else if (z === 'DELEGATE') {
      els.reactorBadge.classList.add('zone-delegate');
      els.reactorBadge.textContent = 'DELEGATE';
    } else if (z === 'WARM') {
      els.reactorBadge.classList.add('zone-warm');
      els.reactorBadge.textContent = 'WARM';
    } else {
      els.reactorBadge.classList.add('zone-cold');
      els.reactorBadge.textContent = 'COLD';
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

    var activeConvs = Number.isFinite(meta.filteredActiveConversations)
      ? meta.filteredActiveConversations
      : (Number.isFinite(meta.activeConversations) ? meta.activeConversations : 0);
    var treeCount = snap.overall && Number.isFinite(snap.overall.treeCount) ? snap.overall.treeCount : 0;
    var governedTrees = Number.isFinite(meta.filteredGovernedTrees)
      ? meta.filteredGovernedTrees
      : (Number.isFinite(meta.governedTrees) ? meta.governedTrees : 0);
    els.kpiSavedPill.textContent =
      activeConvs + ' active convs / ' + treeCount + ' trees (' + governedTrees + ' governed)';
    els.kpiSavedPill.classList.remove('pill-emerald', 'pill-crimson');
    els.kpiSavedPill.classList.add(heroVal < 0 ? 'pill-crimson' : 'pill-emerald');

    var cwNote = '';
    if (state.mode === 1) {
      var cwParts = [state.cachedWeight + 'x cached'];
      if (state.outputWeight !== 1) cwParts.push(state.outputWeight + 'x out');
      if (state.cacheWriteWeight !== 1) cwParts.push(state.cacheWriteWeight + 'x cache-write');
      cwNote = ' (' + cwParts.join(', ') + ')';
    }
    var tierNote = state.tier === 'causal'
      ? 'Causal enforced only'
      : (state.tier === 'verified' ? 'Direct (Enforced + Guided)' : 'Direct + Calibrated');
    var directSplitNote = '';
    if (
      state.tier !== 'causal' &&
      Number.isFinite(kpis.enforcedDirectTokens) &&
      Number.isFinite(kpis.guidedDirectTokens)
    ) {
      directSplitNote =
        ' | Enforced: ' + fmtCompact(kpis.enforcedDirectTokens, false) +
        ' / Guided: ' + fmtCompact(kpis.guidedDirectTokens, false);
    }
    els.kpiSavedSub.textContent =
      'Actual context: ' + fmtCompact(kpis.totalActualTokens, false) + ' | ' +
      modeInfo.short + cwNote + ' | ' + tierNote + directSplitNote;

    setTipAttrs(
      els.kpiSavedCard,
      modeInfo.savedLabel + ' (' + modeInfo.short + ')',
      'Net saved tokens: ' + fmtInt(heroVal) + ' | Actual context: ' + fmtInt(kpis.totalActualTokens || 0) + '.\n' +
      'Savings % formula: Net Saved / (Actual + Net Saved) = ' + fmtPct(kpis.savingsPct) + '.\n' +
      'Coverage: ' + activeConvs + ' active chats (2h), ' + governedTrees + ' governed of ' + treeCount + ' matching trees.'
    );

    // Pure 360deg Savings Donut + Separate Docked Horizontal LIVE CTX Meter
    var lines = modeInfo.ringTitle.split('\n');
    while (els.reactorTitle.firstChild) els.reactorTitle.removeChild(els.reactorTitle.firstChild);
    els.reactorTitle.appendChild(document.createTextNode(lines[0] + ' '));
    els.reactorTitle.appendChild(document.createElement('br'));
    els.reactorTitle.appendChild(document.createTextNode(lines[1] || ''));

    var heroSavedNum = Number.isFinite(heroVal) ? heroVal : 0;
    var actualNum = Number.isFinite(kpis.totalActualTokens) ? kpis.totalActualTokens : 0;
    var baselineNum = Math.max(0, actualNum + heroSavedNum);

    els.reactorPct.textContent = fmtPct(kpis.savingsPct);
    if (els.reactorSub) {
      els.reactorSub.textContent = fmtCompact(heroSavedNum, false) + ' of ' + fmtCompact(baselineNum, false);
    }
    updateSavingsDonut(kpis.savingsPct);

    var donutTitle = 'Savings Donut: ' + lines.join(' ') + ' (' + fmtPct(kpis.savingsPct) + ')';
    var donutBody =
      'Savings Donut: ' + fmtPct(kpis.savingsPct) + ' saved (' +
      fmtInt(heroSavedNum) + ' saved vs ' + fmtInt(baselineNum) + ' counterfactual baseline; ' +
      fmtInt(actualNum) + ' actual).\n' +
      'Governed coverage: ' + governedTrees + ' of ' + treeCount + ' matching trees.';
    setTipAttrs(els.reactorDonutWrap, donutTitle, donutBody);
    setTipAttrs(els.reactorSvg, donutTitle, donutBody);
    setTipAttrs(els.savingsDonutTrack, donutTitle, donutBody);
    setTipAttrs(els.savingsDonutFill, donutTitle, donutBody);
    setTipAttrs(els.reactorDonutTip, donutTitle, donutBody);

    var liveCtx = Number.isFinite(meta.liveContextTokens) ? meta.liveContextTokens : 0;
    var liveZone = String(meta.firewallZone || 'COLD').toUpperCase();
    var recentCtx = Number.isFinite(meta.mostRecentContextTokens) ? meta.mostRecentContextTokens : liveCtx;
    var recentZone = String(meta.mostRecentFirewallZone || liveZone).toUpperCase();
    var peakActiveCtx = Number.isFinite(meta.maxActiveContextTokens) ? meta.maxActiveContextTokens : liveCtx;
    var peakZone = peakActiveCtx >= 135000
      ? 'FIREWALL'
      : (peakActiveCtx >= 80000 ? 'DELEGATE' : (peakActiveCtx >= 60000 ? 'WARM' : 'COLD'));
    var recentProj = resolveLiveProjDisplay(meta.liveContextProjName, meta.liveContextProjId, meta.liveContextProjLabel);
    var projSuffix = recentProj ? ' (' + recentProj + ')' : '';

    els.reactorCtxVal.textContent = fmtCompact(liveCtx, false) + ' / 135K';
    renderFirewallZone(liveZone);
    updateLiveCtxMeter(liveCtx, liveZone);

    var liveSummaryLines =
      'Most-recent active chat: ' + fmtCompact(recentCtx, false) + ' tokens [' + recentZone + ']' + projSuffix + '.\n' +
      '2h peak active chat: ' + fmtCompact(peakActiveCtx, false) + ' / 135K ceiling [' + peakZone + '].\n' +
      'To return to green COLD < 60K: ' + COMPACT_RECOVERY_NOTE;

    var liveDockTitle = 'LIVE CTX Linear Meter (' + liveZone + ')';
    var liveDockBody =
      'Every AI turn re-sends prior chat history (context replay).\n' + liveSummaryLines;

    setTipAttrs(els.liveCtxDock, liveDockTitle, liveDockBody);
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
    if (els.kpiDistSub && els.kpiDistSub.classList) {
      if (
        state.cohort !== 'governed' &&
        governedTrees > 0 &&
        treeCount > governedTrees &&
        Number.isFinite(meta.governedP50Tokens) &&
        Number.isFinite(meta.governedP90Tokens)
      ) {
        var ungovPct = Math.round(((treeCount - governedTrees) / treeCount) * 100);
        els.kpiDistSub.textContent =
          '(' + ungovPct + '% ungoverned = 0) Governed (' + governedTrees + '): P50 ' +
          fmtCompact(meta.governedP50Tokens, false) + ' / P90 ' + fmtCompact(meta.governedP90Tokens, false);
        els.kpiDistSub.classList.remove('hidden');
      } else {
        els.kpiDistSub.classList.add('hidden');
      }
    }
    if (state.mode === 4) {
      els.kpiCeilingStrip.classList.remove('hidden');
      var ceilingText = fmtInt(kpis.ceilingMarginTokens) + ' tokens';
      if (
        (kpis.ceilingMarginTokens || 0) < 0 &&
        meta.peakCoordSource === 'claude' &&
        (meta.peakCoordTokens || 0) > 200000
      ) {
        ceilingText += ' (peak ' + fmtCompact(meta.peakCoordTokens, false) + ' in Claude Code 1M-window session)';
      }
      els.kpiCeilingValue.textContent = ceilingText;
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

  function projectDirectSplit(p) {
    var ver = Math.max(0, (p && p.verifiedTokens) || 0);
    var rawEnf = p && Number.isFinite(p.enforcedTokens)
      ? p.enforcedTokens
      : (p && Number.isFinite(p.enforcedDirectTokens) ? p.enforcedDirectTokens : NaN);
    var rawGui = p && Number.isFinite(p.guidedTokens)
      ? p.guidedTokens
      : (p && Number.isFinite(p.guidedDirectTokens) ? p.guidedDirectTokens : NaN);
    if (Number.isFinite(rawEnf) || Number.isFinite(rawGui)) {
      return {
        enf: Math.max(0, Number.isFinite(rawEnf) ? rawEnf : 0),
        gui: Math.max(0, Number.isFinite(rawGui) ? rawGui : 0),
      };
    }
    return { enf: ver, gui: 0 };
  }

  function syncProjSortHeaders() {
    var btns = staticControls.projSortBtns;
    if (!btns || !btns.length) return;
    for (var i = 0; i < btns.length; i++) {
      var btn = btns[i];
      if (!btn || typeof btn.getAttribute !== 'function') continue;
      var col = btn.getAttribute('data-sort-col');
      var isSorted = col === state.projSortCol;
      var isAsc = isSorted && state.projSortDir === 'asc';
      var isDesc = isSorted && state.projSortDir === 'desc';
      if (btn.classList && typeof btn.classList.toggle === 'function') {
        btn.classList.toggle('is-sorted', isSorted);
        btn.classList.toggle('sort-asc', isAsc);
        btn.classList.toggle('sort-desc', isDesc);
      }
      if (btn.parentElement && typeof btn.parentElement.setAttribute === 'function') {
        btn.parentElement.setAttribute('aria-sort', isSorted ? (isAsc ? 'ascending' : 'descending') : 'none');
      }
    }
  }

  function toggleProjSort(col) {
    if (!col || !Object.prototype.hasOwnProperty.call(PROJ_SORT_DEFAULT_DIR, col)) return;
    if (state.projSortCol === col) {
      state.projSortDir = state.projSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      state.projSortCol = col;
      state.projSortDir = PROJ_SORT_DEFAULT_DIR[col];
    }
    syncProjSortHeaders();
    if (state.snapshot) renderChart1(state.snapshot);
  }

  function compareProjects(a, b) {
    var col = state.projSortCol || 'saved';
    var mult = state.projSortDir === 'asc' ? 1 : -1;
    var aName = displayProjName(a.projId, a.projName, a.projLabel);
    var bName = displayProjName(b.projId, b.projName, b.projLabel);
    var diff = 0;

    if (col === 'project') {
      diff = aName.localeCompare(bName, undefined, { sensitivity: 'base', numeric: true });
      if (diff !== 0) return diff * mult;
    } else if (col === 'scale') {
      var aSpread = Math.max(0, (a.p90Tokens || 0) - (a.p50Tokens || 0));
      var bSpread = Math.max(0, (b.p90Tokens || 0) - (b.p50Tokens || 0));
      diff = aSpread - bSpread;
      if (diff !== 0) return diff * mult;
      diff = (a.p90Tokens || 0) - (b.p90Tokens || 0);
      if (diff !== 0) return diff * mult;
      diff = (a.p50Tokens || 0) - (b.p50Tokens || 0);
      if (diff !== 0) return diff * mult;
    } else if (col === 'p50') {
      diff = (a.p50Tokens || 0) - (b.p50Tokens || 0);
      if (diff !== 0) return diff * mult;
    } else if (col === 'p90') {
      diff = (a.p90Tokens || 0) - (b.p90Tokens || 0);
      if (diff !== 0) return diff * mult;
    } else if (col === 'pct') {
      diff = (a.savingsPct || 0) - (b.savingsPct || 0);
      if (diff !== 0) return diff * mult;
    } else {
      diff = (a.netSavedTokens || 0) - (b.netSavedTokens || 0);
      if (diff !== 0) return diff * mult;
    }

    var netTie = (b.netSavedTokens || 0) - (a.netSavedTokens || 0);
    if (netTie !== 0) return netTie;
    var actTie = (b.actualTokens || 0) - (a.actualTokens || 0);
    if (actTie !== 0) return actTie;
    return aName.localeCompare(bName, undefined, { sensitivity: 'base', numeric: true });
  }

  function renderChart1(snap) {
    syncProjSortHeaders();
    var projects = Array.isArray(snap.projects) ? snap.projects : [];
    var overall = snap.overall || {};

    var zeroCount = 0;
    for (var zIdx = 0; zIdx < projects.length; zIdx++) {
      var pz = projects[zIdx];
      if (
        (pz.netSavedTokens || 0) === 0 &&
        (pz.verifiedTokens || 0) === 0 &&
        (pz.calibratedTokens || 0) === 0 &&
        (pz.negativeTokens || 0) === 0
      ) {
        zeroCount += 1;
      }
    }

    if (els.chart1HideZero && els.chart1HideZero.classList) {
      if (zeroCount > 0 && zeroCount < projects.length) {
        els.chart1HideZero.classList.remove('hidden');
        els.chart1HideZero.textContent = state.hideZeroProjects
          ? ('Show all projects (' + zeroCount + ' hidden)')
          : ('Hide 0-saved projects (' + zeroCount + ')');
        if (typeof els.chart1HideZero.setAttribute === 'function') {
          els.chart1HideZero.setAttribute('aria-pressed', state.hideZeroProjects ? 'true' : 'false');
        }
      } else {
        els.chart1HideZero.classList.add('hidden');
      }
    }

    var displayList = state.hideZeroProjects && zeroCount > 0 && zeroCount < projects.length
      ? projects.filter(function (px) {
          return (
            (px.netSavedTokens || 0) !== 0 ||
            (px.verifiedTokens || 0) !== 0 ||
            (px.calibratedTokens || 0) !== 0 ||
            (px.negativeTokens || 0) !== 0
          );
        })
      : projects.slice();

    displayList.sort(compareProjects);

    while (els.projRows.firstChild) els.projRows.removeChild(els.projRows.firstChild);

    if (displayList.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No sessions match the current filters yet. Try switching Cohort to All or widening the time window.';
      els.projRows.appendChild(empty);
    } else {
      var maxBar = 1;
      var maxWhisker = 1;
      for (var i = 0; i < displayList.length; i++) {
        var p0 = displayList[i];
        var split0 = projectDirectSplit(p0);
        var mag = split0.enf + split0.gui + Math.max(0, p0.calibratedTokens || 0) + Math.abs(Math.min(0, p0.negativeTokens || 0));
        if (mag > maxBar) maxBar = mag;
        var pMax = Math.max(Math.abs(p0.p50Tokens || 0), Math.abs(p0.p90Tokens || 0));
        if (pMax > maxWhisker) maxWhisker = pMax;
      }

      var hasNarrowNeg = false;
      for (var nIdx = 0; nIdx < displayList.length; nIdx++) {
        var pn = Math.abs(Math.min(0, displayList[nIdx].negativeTokens || 0));
        if (pn > 0 && (pn / maxBar) * 94 < 12) {
          hasNarrowNeg = true;
          break;
        }
      }
      var barScale = hasNarrowNeg ? 82 : 94;

      for (var j = 0; j < displayList.length; j++) {
        var p = displayList[j];
        var label = displayProjName(p.projId, p.projName, p.projLabel);
        var isSelected = state.selectedProjects.has(p.projId);
        var pColor = getProjectColor(p.projId);

        var row = document.createElement('div');
        row.className = 'proj-grid proj-row' + (isSelected ? ' is-selected' : '');
        row.setAttribute('role', 'row');

        var nameCol = document.createElement('div');
        nameCol.className = 'proj-name-col';

        var nameCell = document.createElement('div');
        nameCell.className = 'proj-name-cell is-clickable';
        nameCell.setAttribute('role', 'button');
        nameCell.setAttribute('tabindex', '0');
        nameCell.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
        setTipAttrs(
          nameCell,
          label,
          (p.treeCount || 0) + ' matching root session trees | ' + (p.readCount || 0) + ' file reads.\n' +
          'Net saved: ' + fmtInt(p.netSavedTokens || 0) + ' tokens (' + fmtPct(p.savingsPct || 0) + ').\n' +
          'Click to ' + (isSelected ? 'clear project filter.' : 'filter dashboard to this project.')
        );
        (function (pid) {
          nameCell.addEventListener('click', function () {
            toggleProjectSelection(pid);
          });
          nameCell.addEventListener('keydown', function (ev) {
            if (ev && (ev.key === 'Enter' || ev.key === ' ')) {
              if (typeof ev.preventDefault === 'function') ev.preventDefault();
              toggleProjectSelection(pid);
            }
          });
        })(p.projId);
        var dot = document.createElement('span');
        dot.className = 'proj-dot' + (p.netSavedTokens < 0 ? ' is-neg' : '');
        if (p.netSavedTokens >= 0 && dot.style) {
          dot.style.background = pColor;
          dot.style.boxShadow = '0 0 7px ' + pColor;
        }
        var nameSpan = document.createElement('span');
        nameSpan.className = 'proj-name-text';
        nameSpan.textContent = label;
        nameSpan.title = label;
        nameCell.appendChild(dot);
        nameCell.appendChild(nameSpan);
        nameCol.appendChild(nameCell);

        var projSessBtn = document.createElement('button');
        projSessBtn.type = 'button';
        projSessBtn.className = 'proj-sessions-btn';
        projSessBtn.textContent = 'Sessions';
        setTipAttrs(projSessBtn, label + ' Sessions', 'Inspect anonymized root sessions for ' + label + ' in the active filter window.');
        (function (pid, pName, pLbl, btnEl) {
          projSessBtn.addEventListener('click', function (ev) {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            openSessionDrawer({ projId: pid, projName: pName, projLabel: pLbl, triggerEl: btnEl });
          });
        })(p.projId, p.projName || '', label, projSessBtn);
        nameCol.appendChild(projSessBtn);
        row.appendChild(nameCol);

        var barLane = document.createElement('div');
        barLane.className = 'proj-bar-lane';
        barLane.setAttribute('role', 'cell');
        var splitP = projectDirectSplit(p);
        var enfTok = splitP.enf;
        var guiTok = splitP.gui;
        var cal = Math.max(0, p.calibratedTokens || 0);
        var neg = Math.abs(Math.min(0, p.negativeTokens || 0));
        var shownAnyLabel = false;
        var shownNegOutside = false;

        if (enfTok > 0) {
          var ePct = (enfTok / maxBar) * barScale;
          var eInside = ePct >= 11;
          if (eInside) shownAnyLabel = true;
          barLane.appendChild(createBarSegment(
            'bar-seg-verified',
            ePct,
            fmtCompact(enfTok, false),
            label + ' - Causal Enforced Savings',
            fmtInt(enfTok) + ' tokens avoided directly via duplicate-read blocks (1a), hook-enforced line-range slicing (1b), and lean subagent header shedding (1d).',
            eInside
          ));
        }
        if (guiTok > 0) {
          var gPct = (guiTok / maxBar) * barScale;
          var gInside = gPct >= 11;
          if (gInside) shownAnyLabel = true;
          barLane.appendChild(createBarSegment(
            'bar-seg-guided',
            gPct,
            fmtCompact(guiTok, false),
            label + ' - Guided Direct Savings (Voluntary 1b)',
            fmtInt(guiTok) + ' tokens avoided via voluntary bounded line-range reads in governed sessions.',
            gInside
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
            if (enfTok === 0 && guiTok === 0 && cal === 0) shownAnyLabel = true;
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
        wLane.setAttribute('role', 'cell');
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
        p50Col.setAttribute('role', 'cell');
        p50Col.textContent = fmtInt(p.p50Tokens);
        setTipAttrs(p50Col, projP50Title, P50_EXPLAIN);
        row.appendChild(p50Col);

        var p90Col = document.createElement('span');
        p90Col.className = 'proj-num-val';
        p90Col.setAttribute('role', 'cell');
        p90Col.textContent = fmtInt(p.p90Tokens);
        setTipAttrs(p90Col, projP90Title, P90_EXPLAIN);
        row.appendChild(p90Col);

        var pctCol = document.createElement('span');
        pctCol.className = 'proj-pct-val' + (p.savingsPct < 0 ? ' is-neg' : '');
        pctCol.setAttribute('role', 'cell');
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
    if (state.hideZeroProjects && zeroCount > 0 && zeroCount < projects.length) {
      els.projTotalLabel.textContent = 'Total (' + displayList.length + ' of ' + projects.length + ' projects)';
    } else {
      els.projTotalLabel.textContent = 'Total (' + projects.length + ' ' + noun + ')';
    }
    els.projTotalSaved.textContent = fmtInt(overall.netSavedTokens || 0);
    els.projTotalPct.textContent = fmtPct(overall.savingsPct || 0);
    if (els.projTotalSaved.classList) {
      els.projTotalSaved.classList.toggle('is-neg', (overall.netSavedTokens || 0) < 0);
    }
    if (els.projTotalPct.classList) {
      els.projTotalPct.classList.toggle('is-neg', (overall.savingsPct || 0) < 0);
    }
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
      var tokVal = item.tokens || 0;
      var absShare = gross > 0 ? (Math.abs(tokVal) / gross) * 100 : 0;
      var signedShare = gross > 0 ? (tokVal / gross) * 100 : 0;
      var label = MECH_LABELS[item.key] || item.label || item.key;
      var mechTipTitle = label + ' (' + fmtPct(signedShare) + ' share)';
      var mechTipBody =
        (MECH_TIPS[item.key] || 'Measured mechanism attribution share.') +
        '\nImpact: ' + fmtInt(tokVal) + ' tokens.' +
        (typeof item.note === 'string' && item.note ? '\n' + item.note + '.' : '');

      if (absShare > 0.2) {
        var seg = document.createElement('div');
        seg.className = 'mech-seg mech-seg-' + item.key;
        seg.style.width = absShare.toFixed(2) + '%';
        setTipAttrs(seg, mechTipTitle, mechTipBody);
        if (absShare >= 9.5) {
          seg.textContent = fmtPct(signedShare);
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
      pct.className = 'mech-pct' + (tokVal < 0 ? ' is-neg' : '');
      pct.textContent = fmtPct(signedShare);
      var tok = document.createElement('span');
      tok.className = 'mech-tokens' + (tokVal < 0 ? ' is-neg' : '');
      tok.textContent = fmtInt(tokVal);

      line.appendChild(sw);
      line.appendChild(lbl);
      line.appendChild(pct);
      line.appendChild(tok);
      if (typeof item.note === 'string' && item.note) {
        var note = document.createElement('span');
        note.className = 'mech-note';
        note.textContent = item.note;
        line.appendChild(note);
      }
      els.mechList.appendChild(line);
    }
  }

  function healthSevRank(sev) {
    if (sev === 'critical') return 3;
    if (sev === 'warn') return 2;
    return 1;
  }

  function healthTagOrderRank(tag) {
    var idx = HEALTH_TAG_ORDER.indexOf(tag);
    return idx >= 0 ? idx : HEALTH_TAG_ORDER.length;
  }

  function parseHealthAlertTokens(a) {
    var msg = a && typeof a.message === 'string' ? a.message : '';
    var tag = (a && a.tag) || '';
    var m = null;
    if (tag === 'FIREWALL') {
      m = msg.match(/reached\s+(-?\d+)\s+tokens/i);
      return { sumTokens: 0, peakTokens: m ? Math.max(0, Number(m[1]) || 0) : 0 };
    }
    if (tag === 'DELEGATE') {
      m = msg.match(/at\s+(-?\d+)\s+tokens/i);
      return { sumTokens: 0, peakTokens: m ? Math.max(0, Number(m[1]) || 0) : 0 };
    }
    if (tag === 'RETRY_TAX') {
      m = msg.match(/cost\s+(-?\d+)\s+weighted/i);
      var rVal = m ? Math.abs(Number(m[1]) || 0) : 0;
      return { sumTokens: rVal, peakTokens: rVal };
    }
    if (tag === 'DENY_DUP') {
      m = msg.match(/\((\d+)\s+tokens avoided/i);
      var dVal = m ? Math.max(0, Number(m[1]) || 0) : 0;
      return { sumTokens: dVal, peakTokens: dVal };
    }
    if (tag === 'OVER_DELEGATE') {
      m = msg.match(/\((-?\d+)\s+weighted tokens/i);
      var oVal = m ? Math.abs(Number(m[1]) || 0) : 0;
      return { sumTokens: oVal, peakTokens: oVal };
    }
    return { sumTokens: 0, peakTokens: 0 };
  }

  function normalizeGateHealthSummary(snap) {
    var rawSummary = snap && snap.gateHealthSummary;
    if (rawSummary && Array.isArray(rawSummary.groups)) {
      return {
        totalCount: Number.isFinite(rawSummary.totalCount) ? rawSummary.totalCount : 0,
        shownLimit: Number.isFinite(rawSummary.shownLimit) ? rawSummary.shownLimit : 50,
        groups: rawSummary.groups,
      };
    }

    var alerts = Array.isArray(snap && snap.gateHealth) ? snap.gateHealth : [];
    var groupMap = new Map();
    for (var i = 0; i < alerts.length; i++) {
      var a = alerts[i];
      if (!a) continue;
      var tag = a.tag || 'GATE';
      var sev = a.severity === 'critical' ? 'critical' : (a.severity === 'warn' ? 'warn' : 'info');
      var ts = Number.isFinite(a.tsMs) ? a.tsMs : 0;
      var pid = a.projId || 'unassigned';
      var pname = a.projName || 'General / No Workspace';
      var plabel = a.projLabel || pname;
      var tok = parseHealthAlertTokens(a);

      var g = groupMap.get(tag);
      if (!g) {
        g = {
          tag: tag,
          severity: sev,
          count: 0,
          latestTsMs: 0,
          totalTokens: 0,
          maxTokens: 0,
          projMap: new Map(),
          recentAlerts: [],
        };
        groupMap.set(tag, g);
      }
      g.count += 1;
      if (healthSevRank(sev) > healthSevRank(g.severity)) g.severity = sev;
      if (ts > g.latestTsMs) g.latestTsMs = ts;
      g.totalTokens += tok.sumTokens;
      if (tok.peakTokens > g.maxTokens) g.maxTokens = tok.peakTokens;

      var pe = g.projMap.get(pid);
      if (!pe) {
        pe = { projId: pid, projName: pname, projLabel: plabel, count: 0, latestTsMs: 0 };
        g.projMap.set(pid, pe);
      }
      pe.count += 1;
      if (ts > pe.latestTsMs) pe.latestTsMs = ts;
      if (g.recentAlerts.length < 50) g.recentAlerts.push(a);
    }

    var groups = [];
    groupMap.forEach(function (g) {
      var projects = Array.from(g.projMap.values()).sort(function (x, y) {
        return (y.count - x.count) || (y.latestTsMs - x.latestTsMs) || x.projName.localeCompare(y.projName);
      });
      groups.push({
        tag: g.tag,
        severity: g.severity,
        count: g.count,
        latestTsMs: g.latestTsMs,
        totalTokens: g.totalTokens,
        maxTokens: g.maxTokens,
        projectCount: projects.length,
        projects: projects,
        recentAlerts: g.recentAlerts,
      });
    });
    groups.sort(function (x, y) {
      return (healthTagOrderRank(x.tag) - healthTagOrderRank(y.tag)) || x.tag.localeCompare(y.tag);
    });

    return {
      totalCount: alerts.length,
      shownLimit: 50,
      groups: groups,
    };
  }

  function formatHealthGroupDetail(g) {
    var projN = Number.isFinite(g.projectCount) ? g.projectCount : (Array.isArray(g.projects) ? g.projects.length : 0);
    var projPhrase = projN + (projN === 1 ? ' project' : ' projects');
    if (g.tag === 'FIREWALL') {
      return (g.maxTokens > 0 ? ('Peak ' + fmtInt(g.maxTokens) + ' tokens (>= 135K)') : 'Reached >= 135K firewall ceiling') + ' across ' + projPhrase;
    }
    if (g.tag === 'DELEGATE') {
      return (g.maxTokens > 0 ? ('Peak ' + fmtInt(g.maxTokens) + ' tokens (>= 80K)') : 'Entered >= 80K delegation zone') + ' across ' + projPhrase;
    }
    if (g.tag === 'RETRY_TAX') {
      return 'Total retry cost: ' + fmtInt(g.totalTokens || 0) + ' weighted tokens across ' + projPhrase;
    }
    if (g.tag === 'DENY_DUP') {
      return 'Total avoided: ' + fmtInt(g.totalTokens || 0) + ' turn-1 tokens across ' + projPhrase;
    }
    if (g.tag === 'OVER_DELEGATE') {
      return 'Total penalty: ' + fmtInt(-(g.totalTokens || 0)) + ' weighted tokens across ' + projPhrase;
    }
    return g.count + (g.count === 1 ? ' event' : ' events') + ' across ' + projPhrase;
  }

  function syncHealthControls(summary) {
    if (els.healthGroupToggle) {
      if (els.healthGroupToggle.classList && typeof els.healthGroupToggle.classList.toggle === 'function') {
        els.healthGroupToggle.classList.toggle('active', !!state.healthGroupByEvent);
      }
      if (typeof els.healthGroupToggle.setAttribute === 'function') {
        els.healthGroupToggle.setAttribute('aria-pressed', state.healthGroupByEvent ? 'true' : 'false');
      }
    }

    var btns = staticControls.healthFilterBtns;
    if (!btns || !btns.length) return;
    var countByTag = new Map();
    var groups = summary && Array.isArray(summary.groups) ? summary.groups : [];
    for (var i = 0; i < groups.length; i++) {
      countByTag.set(groups[i].tag, groups[i].count || 0);
    }
    var total = summary && Number.isFinite(summary.totalCount) ? summary.totalCount : 0;

    for (var k = 0; k < btns.length; k++) {
      var btn = btns[k];
      if (!btn || typeof btn.getAttribute !== 'function') continue;
      var filterTag = btn.getAttribute('data-health-filter') || 'ALL';
      var isAct = filterTag === (state.healthEventFilter || 'ALL');
      var cnt = filterTag === 'ALL' ? total : (countByTag.get(filterTag) || 0);
      if (btn.classList && typeof btn.classList.toggle === 'function') {
        btn.classList.toggle('active', isAct);
        btn.classList.toggle('is-empty', cnt === 0);
      }
      if (typeof btn.setAttribute === 'function') {
        btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
      }
      var baseLabel = filterTag === 'ALL' ? 'All' : filterTag;
      btn.textContent = cnt > 0 ? (baseLabel + ' (' + cnt + ')') : baseLabel;
    }
  }

  function renderHealthAlertRow(a, isNested) {
    var sev = a.severity === 'critical' ? 'critical' : (a.severity === 'warn' ? 'warn' : 'info');
    var tagKey = a.tag || 'GATE';
    var tipInfo = HEALTH_TIPS[tagKey] || HEALTH_TIPS.GATE;
    var projLabel = displayProjName(a.projId, a.projName, a.projLabel);
    var row = document.createElement('div');
    row.className = 'health-row sev-' + sev + (isNested ? ' is-nested' : '');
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
    var hSessBtn = document.createElement('button');
    hSessBtn.type = 'button';
    hSessBtn.className = 'health-sessions-btn';
    hSessBtn.textContent = 'Sessions';
    setTipAttrs(hSessBtn, tagKey + ' Sessions - ' + projLabel, 'Inspect anonymized sessions with ' + tagKey + ' events for ' + projLabel + '.');
    (function (pid, pName, pLbl, evTag, btnEl) {
      hSessBtn.addEventListener('click', function (ev) {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
        openSessionDrawer({ projId: pid, projName: pName, projLabel: pLbl, event: evTag, triggerEl: btnEl });
      });
    })(a.projId, a.projName || '', projLabel, tagKey, hSessBtn);
    metaRow.appendChild(projBadge);
    metaRow.appendChild(ts);
    metaRow.appendChild(hSessBtn);

    msgWrap.appendChild(msg);
    msgWrap.appendChild(metaRow);

    row.appendChild(dot);
    row.appendChild(tag);
    row.appendChild(msgWrap);
    return row;
  }

  function renderHealthEmptyRow(activeTag, generatedAtMs) {
    var isAll = !activeTag || activeTag === 'ALL';
    var tipInfo = isAll ? HEALTH_TIPS.GATE : (HEALTH_TIPS[activeTag] || HEALTH_TIPS.GATE);
    var okRow = document.createElement('div');
    okRow.className = 'health-row sev-info';
    setTipAttrs(okRow, tipInfo.title, isAll ? tipInfo.body : ('No ' + activeTag + ' events in current filter window.\n' + tipInfo.body));

    var okDot = document.createElement('span');
    okDot.className = 'health-dot';
    var okTag = document.createElement('span');
    okTag.className = 'health-tag';
    okTag.textContent = isAll ? 'GATE' : activeTag;
    var okMsgWrap = document.createElement('div');
    okMsgWrap.className = 'health-msg-wrap';
    var okMsg = document.createElement('span');
    okMsg.className = 'health-msg';
    okMsg.textContent = isAll
      ? 'All governance checks nominal in current filter window'
      : ('No ' + activeTag + ' events in current filter window');
    var okMeta = document.createElement('div');
    okMeta.className = 'health-meta';
    var okTs = document.createElement('span');
    okTs.className = 'health-ts';
    okTs.textContent = fmtHms(generatedAtMs || Date.now());
    okMeta.appendChild(okTs);
    okMsgWrap.appendChild(okMsg);
    okMsgWrap.appendChild(okMeta);

    okRow.appendChild(okDot);
    okRow.appendChild(okTag);
    okRow.appendChild(okMsgWrap);
    return okRow;
  }

  function renderGateHealth(snap) {
    var alerts = Array.isArray(snap.gateHealth) ? snap.gateHealth : [];
    var summary = normalizeGateHealthSummary(snap);
    var activeTag = state.healthEventFilter || 'ALL';
    syncHealthControls(summary);

    while (els.healthList.firstChild) els.healthList.removeChild(els.healthList.firstChild);

    if (state.healthGroupByEvent) {
      var visibleGroups = activeTag === 'ALL'
        ? summary.groups
        : summary.groups.filter(function (g) { return g && g.tag === activeTag; });
      var totalGroupedEvents = 0;
      for (var gi = 0; gi < visibleGroups.length; gi++) {
        totalGroupedEvents += visibleGroups[gi].count || 0;
      }
      if (visibleGroups.length === 0) {
        els.healthCount.textContent = activeTag === 'ALL' ? '0 events' : ('0 ' + activeTag);
        els.healthList.appendChild(renderHealthEmptyRow(activeTag, snap.generatedAtMs));
        return;
      }

      els.healthCount.textContent =
        visibleGroups.length + (visibleGroups.length === 1 ? ' group / ' : ' groups / ') +
        totalGroupedEvents + (totalGroupedEvents === 1 ? ' event' : ' events');

      for (var gIdx = 0; gIdx < visibleGroups.length; gIdx++) {
        var grp = visibleGroups[gIdx];
        var gSev = grp.severity === 'critical' ? 'critical' : (grp.severity === 'warn' ? 'warn' : 'info');
        var gTip = HEALTH_TIPS[grp.tag] || HEALTH_TIPS.GATE;
        var isExpanded = state.healthExpandedGroups.has(grp.tag);
        var detailText = formatHealthGroupDetail(grp);

        var card = document.createElement('div');
        card.className = 'health-group-card sev-' + gSev;

        var headBtn = document.createElement('button');
        headBtn.type = 'button';
        headBtn.className = 'health-group-head';
        headBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
        setTipAttrs(
          headBtn,
          gTip.title + ' (' + grp.count + ')',
          detailText + '\n' + gTip.body + '\nClick to ' + (isExpanded ? 'collapse' : 'expand') + ' recent events.'
        );
        (function (tagToToggle) {
          headBtn.addEventListener('click', function () {
            if (state.healthExpandedGroups.has(tagToToggle)) {
              state.healthExpandedGroups.delete(tagToToggle);
            } else {
              state.healthExpandedGroups.add(tagToToggle);
            }
            if (state.snapshot) renderGateHealth(state.snapshot);
          });
        })(grp.tag);

        var gDot = document.createElement('span');
        gDot.className = 'health-dot';
        var gTagEl = document.createElement('span');
        gTagEl.className = 'health-tag';
        gTagEl.textContent = grp.tag;

        var gBody = document.createElement('div');
        gBody.className = 'health-msg-wrap';

        var gTop = document.createElement('div');
        gTop.className = 'health-group-top';
        var gMsg = document.createElement('span');
        gMsg.className = 'health-msg';
        gMsg.textContent = detailText;
        var gRight = document.createElement('span');
        gRight.className = 'health-group-right';
        var gTotalBadge = document.createElement('span');
        gTotalBadge.className = 'health-group-total';
        gTotalBadge.textContent = grp.count + (grp.count === 1 ? ' event' : ' events');
        var gCaret = document.createElement('span');
        gCaret.className = 'health-group-caret';
        gCaret.setAttribute('aria-hidden', 'true');
        gRight.appendChild(gTotalBadge);
        gRight.appendChild(gCaret);
        gTop.appendChild(gMsg);
        gTop.appendChild(gRight);

        var gMeta = document.createElement('div');
        gMeta.className = 'health-meta';
        var gProjList = document.createElement('div');
        gProjList.className = 'health-proj-list';
        var grpProjs = Array.isArray(grp.projects) ? grp.projects : [];
        var shownProjs = Math.min(3, grpProjs.length);
        for (var pi = 0; pi < shownProjs; pi++) {
          var gp = grpProjs[pi];
          var gpBadge = document.createElement('span');
          gpBadge.className = 'health-proj';
          var gpLabel = displayProjName(gp.projId, gp.projName, gp.projLabel);
          gpBadge.textContent = gp.count > 1 ? (gpLabel + ' (x' + gp.count + ')') : gpLabel;
          gProjList.appendChild(gpBadge);
        }
        if (grpProjs.length > 3) {
          var moreChip = document.createElement('span');
          moreChip.className = 'health-proj';
          moreChip.textContent = '+' + (grpProjs.length - 3) + ' more';
          gProjList.appendChild(moreChip);
        }
        var gTs = document.createElement('span');
        gTs.className = 'health-ts';
        gTs.textContent = fmtHms(grp.latestTsMs);
        gMeta.appendChild(gProjList);
        gMeta.appendChild(gTs);

        gBody.appendChild(gTop);
        gBody.appendChild(gMeta);

        headBtn.appendChild(gDot);
        headBtn.appendChild(gTagEl);
        headBtn.appendChild(gBody);
        card.appendChild(headBtn);

        var grpActions = document.createElement('div');
        grpActions.className = 'health-group-actions';
        var grpSessBtn = document.createElement('button');
        grpSessBtn.type = 'button';
        grpSessBtn.className = 'health-sessions-btn';
        grpSessBtn.textContent = 'Sessions';
        setTipAttrs(grpSessBtn, grp.tag + ' Sessions', 'Inspect anonymized sessions with ' + grp.tag + ' events in the active filter window.');
        (function (evTag, btnEl) {
          grpSessBtn.addEventListener('click', function (ev) {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            openSessionDrawer({ event: evTag, triggerEl: btnEl });
          });
        })(grp.tag, grpSessBtn);
        grpActions.appendChild(grpSessBtn);
        card.appendChild(grpActions);

        if (isExpanded && Array.isArray(grp.recentAlerts) && grp.recentAlerts.length > 0) {
          var itemsWrap = document.createElement('div');
          itemsWrap.className = 'health-group-items';
          for (var ai = 0; ai < grp.recentAlerts.length; ai++) {
            itemsWrap.appendChild(renderHealthAlertRow(grp.recentAlerts[ai], true));
          }
          if (grp.count > grp.recentAlerts.length) {
            var moreNote = document.createElement('div');
            moreNote.className = 'health-group-more';
            moreNote.textContent =
              'Showing newest ' + grp.recentAlerts.length + ' of ' + grp.count + ' ' + grp.tag + ' events in current filter window';
            itemsWrap.appendChild(moreNote);
          }
          card.appendChild(itemsWrap);
        }

        els.healthList.appendChild(card);
      }
      return;
    }

    var visibleAlerts = alerts;
    var totalMatching = Math.max(alerts.length, summary.totalCount || 0);
    if (activeTag !== 'ALL') {
      var matchedGroup = null;
      for (var mi = 0; mi < summary.groups.length; mi++) {
        if (summary.groups[mi] && summary.groups[mi].tag === activeTag) {
          matchedGroup = summary.groups[mi];
          break;
        }
      }
      if (matchedGroup && Array.isArray(matchedGroup.recentAlerts)) {
        visibleAlerts = matchedGroup.recentAlerts;
        totalMatching = Number.isFinite(matchedGroup.count) ? matchedGroup.count : visibleAlerts.length;
      } else {
        visibleAlerts = alerts.filter(function (x) { return x && x.tag === activeTag; });
        totalMatching = visibleAlerts.length;
      }
    }

    if (totalMatching > visibleAlerts.length) {
      els.healthCount.textContent = activeTag === 'ALL'
        ? (visibleAlerts.length + ' of ' + totalMatching + ' events')
        : (visibleAlerts.length + ' of ' + totalMatching + ' ' + activeTag);
    } else if (activeTag !== 'ALL') {
      els.healthCount.textContent = visibleAlerts.length + ' ' + activeTag;
    } else {
      els.healthCount.textContent = visibleAlerts.length + (visibleAlerts.length === 1 ? ' event' : ' events');
    }

    if (visibleAlerts.length === 0) {
      els.healthList.appendChild(renderHealthEmptyRow(activeTag, snap.generatedAtMs));
      return;
    }

    for (var i = 0; i < visibleAlerts.length; i++) {
      els.healthList.appendChild(renderHealthAlertRow(visibleAlerts[i], false));
    }
  }

  function clearChildren(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtRatio(val, digits) {
    var d = Number.isFinite(digits) ? digits : 2;
    return Number.isFinite(val) ? val.toFixed(d) : (0).toFixed(d);
  }

  function fmtSignedPct(val) {
    if (!Number.isFinite(val)) return '--';
    return (val > 0 ? '+' : '') + val.toFixed(1) + '%';
  }

  function fmtUsd(val, signed, fixedDigits) {
    if (!Number.isFinite(val)) return '--';
    var digits = Number.isFinite(fixedDigits) ? fixedDigits : (Math.abs(val) > 0 && Math.abs(val) < 1 ? 4 : 2);
    var absStr = Math.abs(val).toFixed(digits);
    var prefix = val < 0 ? '-$' : (signed && val > 0 ? '+$' : '$');
    return prefix + absStr;
  }

  function fmtQuotaPts(val, signed) {
    if (!Number.isFinite(val)) return '--';
    var prefix = (signed && val > 0) ? '+' : '';
    return prefix + val.toFixed(2) + '% pts';
  }

  function renderDiagnostics(snap) {
    if (!snap) return;
    var ub = (snap && snap.usageBreakdown && typeof snap.usageBreakdown === 'object') ? snap.usageBreakdown : {};
    var eff = (snap && snap.efficiency && typeof snap.efficiency === 'object') ? snap.efficiency : {};

    var rawIn = Number(ub.rawInputTokens) || 0;
    var cacheCr = Number(ub.cacheCreateTokens) || 0;
    var cacheRd = Number(ub.cacheReadTokens) || 0;
    var outTok = Number(ub.outputTokens) || 0;
    var totalMix = rawIn + cacheCr + cacheRd + outTok;

    var mixSegs = [
      {
        cls: 'mix-seg-raw',
        label: 'Raw Input',
        tokens: rawIn,
        tip: 'Uncached fresh prompt input tokens sent without hitting an existing cache prefix.',
      },
      {
        cls: 'mix-seg-cache-create',
        label: 'Cache Write',
        tokens: cacheCr,
        tip: 'Prompt tokens written into the provider prompt cache for reuse across subsequent turns.',
      },
      {
        cls: 'mix-seg-cache-read',
        label: 'Cache Read',
        tokens: cacheRd,
        tip: 'Cached prompt tokens replayed from prompt cache at discounted read cost.',
      },
      {
        cls: 'mix-seg-output',
        label: 'Output',
        tokens: outTok,
        tip: 'Assistant output tokens generated across matching turns.',
      },
    ];

    if (els.usageMixBar) {
      clearChildren(els.usageMixBar);
      if (totalMix > 0) {
        for (var ms = 0; ms < mixSegs.length; ms++) {
          var item = mixSegs[ms];
          var share = (item.tokens / totalMix) * 100;
          if (share <= 0.2) continue;
          var seg = document.createElement('div');
          seg.className = 'mix-seg ' + item.cls;
          if (seg.style) seg.style.width = share.toFixed(2) + '%';
          setTipAttrs(seg, item.label + ' (' + fmtPct(share) + ')', item.tip + '\nTokens: ' + fmtInt(item.tokens));
          if (share >= 9) {
            seg.textContent = fmtPct(share);
          }
          els.usageMixBar.appendChild(seg);
        }
      } else {
        var emptyBar = document.createElement('div');
        emptyBar.className = 'mix-empty';
        emptyBar.textContent = 'No token breakdown in active window';
        els.usageMixBar.appendChild(emptyBar);
      }
    }

    if (els.usageMixChips) {
      clearChildren(els.usageMixChips);
      for (var mc = 0; mc < mixSegs.length; mc++) {
        var ch = mixSegs[mc];
        var chShare = totalMix > 0 ? (ch.tokens / totalMix) * 100 : 0;
        var chip = document.createElement('div');
        chip.className = 'mix-chip';
        setTipAttrs(chip, ch.label + ' (' + fmtPct(chShare) + ')', ch.tip + '\nTokens: ' + fmtInt(ch.tokens));
        var cHead = document.createElement('div');
        cHead.className = 'mix-chip-head';
        var cSw = document.createElement('span');
        cSw.className = 'mix-chip-swatch ' + ch.cls;
        var cLbl = document.createElement('span');
        cLbl.textContent = ch.label;
        cHead.appendChild(cSw);
        cHead.appendChild(cLbl);

        var cVal = document.createElement('div');
        cVal.className = 'mix-chip-val';
        var cTok = document.createElement('span');
        cTok.textContent = fmtCompact(ch.tokens, false);
        var cPct = document.createElement('span');
        cPct.className = 'mix-chip-pct';
        cPct.textContent = fmtPct(chShare);
        cVal.appendChild(cTok);
        cVal.appendChild(cPct);

        chip.appendChild(cHead);
        chip.appendChild(cVal);
        els.usageMixChips.appendChild(chip);
      }
    }

    if (els.efficiencyGrid) {
      clearChildren(els.efficiencyGrid);
      var effStats = [
        {
          label: 'Cache Hit Rate',
          val: fmtPct(ub.cacheHitRatePct || 0),
          sub: fmtCompact(cacheRd, false) + ' / ' + fmtCompact(ub.totalInputTokens || 0, false) + ' in',
          tip: 'Share of total input tokens (raw + cache write + cache read) served from prompt cache reads.',
        },
        {
          label: 'Turns / Prompt',
          val: fmtRatio(eff.turnsPerPrompt, 2),
          sub: fmtInt(ub.totalTurns || 0) + ' turns / ' + fmtInt(eff.userPrompts || 0) + ' prompts',
          tip: 'Average model turns executed per user prompt in matching root session trees.',
        },
        {
          label: 'Output / Prompt',
          val: fmtCompact(eff.outputPerPrompt || 0, false),
          sub: fmtPct(ub.outputSharePct || 0) + ' output share',
          tip: 'Average output tokens generated per user prompt and share of total token volume.',
        },
        {
          label: 'Denial Retries',
          val: fmtPct(eff.denialRetryRatePct || 0),
          sub: fmtInt(eff.denialRetryTurns || 0) + ' retry turns',
          tip: 'Percentage of turns that hit a PreToolUse denial retry cost (1c).',
        },
        {
          label: 'Friction Loss',
          val: fmtPct(eff.frictionLossPct || 0),
          sub: fmtCompact(eff.frictionPenaltyTokens || 0, false) + ' / ' + fmtCompact(eff.grossPositiveSavedTokens || 0, false),
          tip: 'Share of gross positive savings offset by hook-denial retries (1c) and cold over-delegations (1e).',
        },
        {
          label: 'Compactions / >=200K',
          val: fmtInt(ub.compactionCount || 0) + ' / ' + fmtInt(ub.longContextTurns200k || 0),
          sub: fmtInt(eff.sequentialMultiSliceCount || 0) + ' seq multi-slice',
          tip: 'Context compactions recorded alongside >=200K-token turns and sequential multi-slice read chains.',
        },
      ];
      for (var es = 0; es < effStats.length; es++) {
        var st = effStats[es];
        var box = document.createElement('div');
        box.className = 'eff-stat';
        setTipAttrs(box, st.label, st.tip);
        var lEl = document.createElement('span');
        lEl.className = 'eff-label';
        lEl.textContent = st.label;
        var vEl = document.createElement('span');
        vEl.className = 'eff-value';
        vEl.textContent = st.val;
        var sEl = document.createElement('span');
        sEl.className = 'eff-sub';
        sEl.textContent = st.sub;
        box.appendChild(lEl);
        box.appendChild(vEl);
        box.appendChild(sEl);
        els.efficiencyGrid.appendChild(box);
      }
    }

    if (els.observationalCohortBox) {
      clearChildren(els.observationalCohortBox);
      var obs = (eff && eff.observationalByCohort && typeof eff.observationalByCohort === 'object')
        ? eff.observationalByCohort
        : {};
      var gov = obs.governed || {};
      var ungov = obs.ungoverned || {};

      var obsHead = document.createElement('div');
      obsHead.className = 'obs-cohort-head';
      var obsBadge = document.createElement('span');
      obsBadge.className = 'obs-cohort-badge';
      obsBadge.textContent = 'Observational cohort split (not causal)';
      var obsNote = document.createElement('span');
      obsNote.className = 'obs-cohort-note';
      obsNote.textContent = 'Unadjusted window averages across governed vs ungoverned trees';
      obsHead.appendChild(obsBadge);
      obsHead.appendChild(obsNote);

      var obsCols = document.createElement('div');
      obsCols.className = 'obs-cohort-cols';
      var cohortDefs = [
        { title: 'Governed (' + fmtInt(gov.treeCount || 0) + ' trees)', data: gov },
        { title: 'Ungoverned (' + fmtInt(ungov.treeCount || 0) + ' trees)', data: ungov },
      ];
      for (var cd = 0; cd < cohortDefs.length; cd++) {
        var cDef = cohortDefs[cd];
        var cBox = document.createElement('div');
        cBox.className = 'obs-cohort-col';
        var cTitle = document.createElement('div');
        cTitle.className = 'obs-cohort-title';
        cTitle.textContent = cDef.title;
        var cMet = document.createElement('div');
        cMet.className = 'obs-cohort-metrics';
        cMet.textContent =
          fmtRatio(cDef.data.turnsPerPrompt, 2) + ' turns/prompt | ' +
          fmtCompact(cDef.data.outputPerPrompt || 0, false) + ' out/prompt | ' +
          fmtPct(cDef.data.cacheHitRatePct || 0) + ' cache hit';
        cBox.appendChild(cTitle);
        cBox.appendChild(cMet);
        obsCols.appendChild(cBox);
      }
      els.observationalCohortBox.appendChild(obsHead);
      els.observationalCohortBox.appendChild(obsCols);
    }

    var models = Array.isArray(snap.byModel) ? snap.byModel : [];
    var pricingConfigured = !!(snap.meta && snap.meta.pricingConfigured);
    if (els.pricingStatusPill) {
      var pricedCount = 0;
      for (var pm = 0; pm < models.length; pm++) {
        if (models[pm] && models[pm].priced === true) pricedCount += 1;
      }
      if (pricingConfigured) {
        els.pricingStatusPill.textContent = pricedCount > 0 ? ('Local Rate Card (' + pricedCount + ' priced)') : 'Local Rate Card';
        if (els.pricingStatusPill.classList) els.pricingStatusPill.classList.add('is-priced');
      } else {
        els.pricingStatusPill.textContent = 'Unpriced';
        if (els.pricingStatusPill.classList) els.pricingStatusPill.classList.remove('is-priced');
      }
    }

    if (els.modelUsageTable) {
      clearChildren(els.modelUsageTable);
      if (models.length === 0) {
        var noModels = document.createElement('div');
        noModels.className = 'diag-empty';
        noModels.textContent = 'No model turn usage recorded in active filter window.';
        els.modelUsageTable.appendChild(noModels);
      } else {
        var mTable = document.createElement('table');
        mTable.className = 'diag-table';
        var mHead = document.createElement('thead');
        var mHeadRow = document.createElement('tr');
        var mHeaders = ['Model', 'Turns', 'Raw In', 'Cache W / R', 'Output', '>=200K', 'API-Eq USD', 'Saved USD / %'];
        for (var mh = 0; mh < mHeaders.length; mh++) {
          var th = document.createElement('th');
          th.textContent = mHeaders[mh];
          mHeadRow.appendChild(th);
        }
        mHead.appendChild(mHeadRow);
        mTable.appendChild(mHead);

        var mBody = document.createElement('tbody');
        for (var mr = 0; mr < models.length; mr++) {
          var mod = models[mr];
          if (!mod) continue;
          var tr = document.createElement('tr');

          var tdName = document.createElement('td');
          tdName.textContent = mod.model || 'unknown';
          tdName.title = mod.model || 'unknown';

          var tdTurns = document.createElement('td');
          tdTurns.textContent = fmtInt(mod.turns || 0);

          var tdRaw = document.createElement('td');
          tdRaw.textContent = fmtCompact(mod.rawInputTokens || 0, false);

          var tdCache = document.createElement('td');
          tdCache.textContent = fmtCompact(mod.cacheCreateTokens || 0, false) + ' / ' + fmtCompact(mod.cacheReadTokens || 0, false);

          var tdOut = document.createElement('td');
          tdOut.textContent = fmtCompact(mod.outputTokens || 0, false);

          var tdLong = document.createElement('td');
          tdLong.textContent = fmtInt(mod.longContextTurns200k || 0);

          var tdCost = document.createElement('td');
          var isPriced = mod.priced === true && Number.isFinite(mod.estimatedUsd);
          tdCost.className = isPriced ? 'cost-priced' : 'cost-unpriced';
          tdCost.textContent = isPriced ? ('$' + mod.estimatedUsd.toFixed(4)) : 'Unpriced';

          var tdSaved = document.createElement('td');
          var hasSaved = mod.priced === true && Number.isFinite(mod.savedUsd);
          if (hasSaved) {
            tdSaved.className = 'cost-saved-val' + (mod.savedUsd > 0 ? ' is-positive' : (mod.savedUsd < 0 ? ' is-negative' : ''));
            tdSaved.textContent = fmtUsd(mod.savedUsd, true, 4) + (Number.isFinite(mod.costSavingsPct) ? (' (' + fmtSignedPct(mod.costSavingsPct) + ')') : ' (--)');
          } else {
            tdSaved.className = 'cost-saved-unpriced';
            tdSaved.textContent = '--';
          }

          tr.appendChild(tdName);
          tr.appendChild(tdTurns);
          tr.appendChild(tdRaw);
          tr.appendChild(tdCache);
          tr.appendChild(tdOut);
          tr.appendChild(tdLong);
          tr.appendChild(tdCost);
          tr.appendChild(tdSaved);
          mBody.appendChild(tr);
        }
        mTable.appendChild(mBody);
        els.modelUsageTable.appendChild(mTable);
      }
    }

    if (els.subscriptionQuotaBox) {
      clearChildren(els.subscriptionQuotaBox);
      var subSav = (snap && snap.subscriptionSavings && typeof snap.subscriptionSavings === 'object')
        ? snap.subscriptionSavings
        : null;
      var cw = (subSav && subSav.costWeighted && typeof subSav.costWeighted === 'object')
        ? subSav.costWeighted
        : {};
      var qc = (subSav && subSav.quotaCalibration && typeof subSav.quotaCalibration === 'object')
        ? subSav.quotaCalibration
        : {};

      var pricedModels = Number.isFinite(cw.pricedModelCount) ? cw.pricedModelCount : 0;
      var unpricedModels = Number.isFinite(cw.unpricedModelCount) ? cw.unpricedModelCount : 0;
      var hasPricedModels = pricedModels > 0;
      var cwPct = cw.costWeightedSavingsPct;
      var cwSaved = cw.pricedSavedUsd;
      var cwActual = cw.pricedActualUsd;
      var cwCov = Number.isFinite(cw.pricedCoveragePct) ? cw.pricedCoveragePct : 0;
      var cwFriction = Number.isFinite(cw.frictionUsd) ? cw.frictionUsd : 0;

      var cwHead = document.createElement('div');
      cwHead.className = 'sub-section-head';
      var cwTitle = document.createElement('span');
      cwTitle.className = 'sub-section-title';
      cwTitle.textContent = 'Cost-Weighted Quota Share (API-Equiv)';
      var cwBadge = document.createElement('span');
      cwBadge.className = 'sub-quota-pill ' + (hasPricedModels ? 'is-calibrated' : 'is-uncalibrated');
      cwBadge.textContent = hasPricedModels
        ? (fmtPct(cwCov) + ' priced coverage')
        : 'Unpriced';
      cwHead.appendChild(cwTitle);
      cwHead.appendChild(cwBadge);
      els.subscriptionQuotaBox.appendChild(cwHead);

      var cwGrid = document.createElement('div');
      cwGrid.className = 'sub-cost-summary';
      var cwItems = [
        {
          label: 'Cost-Weighted Savings %',
          val: (hasPricedModels && Number.isFinite(cwPct)) ? fmtSignedPct(cwPct) : '--',
          cls: (hasPricedModels && Number.isFinite(cwPct))
            ? (cwPct > 0 ? ' is-positive' : (cwPct < 0 ? ' is-negative' : ''))
            : ' is-unpriced',
          sub: hasPricedModels ? 'API-equiv weighted' : 'Unpriced',
        },
        {
          label: 'Saved API-Equiv USD',
          val: (hasPricedModels && Number.isFinite(cwSaved)) ? fmtUsd(cwSaved, true) : 'Unpriced',
          cls: (hasPricedModels && Number.isFinite(cwSaved))
            ? (cwSaved > 0 ? ' is-positive' : (cwSaved < 0 ? ' is-negative' : ''))
            : ' is-unpriced',
          sub: hasPricedModels
            ? (cwFriction > 0 ? ('Friction: -' + fmtUsd(cwFriction, false)) : 'Net of local friction')
            : 'Configure pricing.local.json',
        },
        {
          label: 'Actual API-Equiv USD',
          val: (hasPricedModels && Number.isFinite(cwActual)) ? fmtUsd(cwActual, false) : 'Unpriced',
          cls: (hasPricedModels && Number.isFinite(cwActual)) ? '' : ' is-unpriced',
          sub: 'Priced window spend',
        },
        {
          label: 'Priced Coverage %',
          val: fmtPct(cwCov),
          cls: hasPricedModels ? '' : ' is-unpriced',
          sub: (pricedModels + unpricedModels) > 0
            ? (pricedModels + ' priced / ' + unpricedModels + ' unpriced')
            : 'Unpriced (0 models)',
        },
      ];
      for (var ci = 0; ci < cwItems.length; ci++) {
        var cIt = cwItems[ci];
        var cCard = document.createElement('div');
        cCard.className = 'sub-cost-item';
        var cLbl = document.createElement('span');
        cLbl.className = 'sub-cost-label';
        cLbl.textContent = cIt.label;
        var cVal = document.createElement('span');
        cVal.className = 'sub-cost-value' + cIt.cls;
        cVal.textContent = cIt.val;
        var cSub = document.createElement('span');
        cSub.className = 'sub-cost-sub';
        cSub.textContent = cIt.sub;
        cCard.appendChild(cLbl);
        cCard.appendChild(cVal);
        cCard.appendChild(cSub);
        cwGrid.appendChild(cCard);
      }
      els.subscriptionQuotaBox.appendChild(cwGrid);

      var totalSnapshots = Number.isFinite(qc.snapshotCount) ? qc.snapshotCount : 0;
      var calBucketCount = Number.isFinite(qc.calibratedBucketCount) ? qc.calibratedBucketCount : 0;
      var allBuckets = Array.isArray(qc.buckets) ? qc.buckets : [];
      var activeBuckets = [];
      for (var bi = 0; bi < allBuckets.length; bi++) {
        var bk = allBuckets[bi];
        if (!bk || typeof bk !== 'object') continue;
        if ((bk.snapshotCount || 0) > 0 || (bk.windowActualUsd || 0) > 0 || (bk.windowSavedUsd || 0) !== 0) {
          activeBuckets.push(bk);
        }
      }

      var qcHead = document.createElement('div');
      qcHead.className = 'sub-section-head';
      var qcTitle = document.createElement('span');
      qcTitle.className = 'sub-section-title';
      qcTitle.textContent = 'Subscription Plan Quota Calibration';
      var qcBadge = document.createElement('span');
      qcBadge.className = 'sub-quota-pill ' + (calBucketCount > 0 ? 'is-calibrated' : 'is-uncalibrated');
      qcBadge.textContent = calBucketCount > 0
        ? ('Calibrated (' + calBucketCount + ' bucket' + (calBucketCount === 1 ? '' : 's') + ')')
        : 'Uncalibrated';
      qcHead.appendChild(qcTitle);
      qcHead.appendChild(qcBadge);
      els.subscriptionQuotaBox.appendChild(qcHead);

      if (totalSnapshots === 0) {
        var emptyPanel = document.createElement('div');
        emptyPanel.className = 'sub-quota-empty';

        var emptyTop = document.createElement('div');
        emptyTop.className = 'sub-quota-empty-top';
        var emptyPill = document.createElement('span');
        emptyPill.className = 'sub-quota-pill is-uncalibrated';
        emptyPill.textContent = 'Uncalibrated';
        var emptyMsg = document.createElement('span');
        emptyMsg.className = 'sub-quota-empty-msg';
        emptyMsg.textContent = 'No local quota snapshots collected yet. Capture snapshots to calibrate subscription quota:';
        emptyTop.appendChild(emptyPill);
        emptyTop.appendChild(emptyMsg);
        emptyPanel.appendChild(emptyTop);

        var cmdList = document.createElement('div');
        cmdList.className = 'sub-cmd-list';
        var cmds = [
          { label: 'Antigravity', cmd: 'pwsh -NoProfile -File ./dashboard.ps1 -SnapshotQuota' },
          { label: 'Claude Code statusLine', cmd: 'node ./dashboard/quota-snapshot.js --claude-statusline' },
        ];
        for (var cm = 0; cm < cmds.length; cm++) {
          var cmdRow = document.createElement('div');
          cmdRow.className = 'sub-cmd-row';
          var cmdLbl = document.createElement('span');
          cmdLbl.className = 'sub-cmd-label';
          cmdLbl.textContent = cmds[cm].label + ':';
          var cmdCode = document.createElement('code');
          cmdCode.className = 'sub-cmd';
          cmdCode.textContent = cmds[cm].cmd;
          cmdRow.appendChild(cmdLbl);
          cmdRow.appendChild(cmdCode);
          cmdList.appendChild(cmdRow);
        }
        emptyPanel.appendChild(cmdList);
        els.subscriptionQuotaBox.appendChild(emptyPanel);
      }
      if (activeBuckets.length > 0) {
        var bGrid = document.createElement('div');
        bGrid.className = 'sub-bucket-grid';
        for (var ab = 0; ab < activeBuckets.length; ab++) {
          var bkt = activeBuckets[ab];
          var bCard = document.createElement('div');
          bCard.className = 'sub-bucket-card';

          var bHead = document.createElement('div');
          bHead.className = 'sub-bucket-head';
          var bLbl = document.createElement('span');
          bLbl.className = 'sub-bucket-label';
          bLbl.textContent = bkt.label || bkt.bucketId || 'Bucket';

          var bStatus = document.createElement('span');
          if (bkt.disabled) {
            bStatus.className = 'sub-quota-pill is-disabled';
            bStatus.textContent = 'Disabled';
          } else if (bkt.calibrated === true) {
            bStatus.className = 'sub-quota-pill is-calibrated';
            bStatus.textContent = 'Calibrated';
          } else {
            bStatus.className = 'sub-quota-pill is-uncalibrated';
            bStatus.textContent = 'Uncalibrated';
          }
          bHead.appendChild(bLbl);
          bHead.appendChild(bStatus);
          bCard.appendChild(bHead);

          var bSnaps = Number.isFinite(bkt.snapshotCount) ? bkt.snapshotCount : 0;
          if (bSnaps > 0) {
            var usedPct = Number.isFinite(bkt.latestUsedPct) ? bkt.latestUsedPct : 0;
            var remPct = Number.isFinite(bkt.latestRemainingPct) ? bkt.latestRemainingPct : Math.max(0, 100 - usedPct);
            var barWrap = document.createElement('div');
            barWrap.className = 'sub-bucket-bar-wrap';

            var barMeta = document.createElement('div');
            barMeta.className = 'sub-bucket-bar-meta';
            barMeta.textContent = 'Used ' + fmtPct(usedPct) + ' | Remaining ' + fmtPct(remPct);
            barWrap.appendChild(barMeta);

            var barTrack = document.createElement('div');
            barTrack.className = 'sub-bucket-bar';
            var barFill = document.createElement('div');
            barFill.className = 'sub-bucket-bar-fill' +
              (bkt.disabled ? ' is-disabled' : (usedPct >= 80 ? ' is-high' : ''));
            if (barFill.style) {
              barFill.style.width = Math.min(100, Math.max(0, usedPct)).toFixed(1) + '%';
            }
            barTrack.appendChild(barFill);
            barWrap.appendChild(barTrack);
            bCard.appendChild(barWrap);

            var bMeta = document.createElement('div');
            bMeta.className = 'sub-bucket-meta';
            bMeta.textContent =
              bSnaps + (bSnaps === 1 ? ' snapshot' : ' snapshots') +
              ' | Reset: ' + (bkt.latestResetAt || '--');
            bCard.appendChild(bMeta);
          }

          var bStats = document.createElement('div');
          bStats.className = 'sub-bucket-stats';
          if (bkt.calibrated === true) {
            var stSaved = document.createElement('div');
            stSaved.className = 'sub-bucket-stat';
            var stSavedL = document.createElement('span');
            stSavedL.className = 'sub-bucket-stat-label';
            stSavedL.textContent = 'Est. Quota Saved';
            var stSavedV = document.createElement('span');
            var estSavedPts = Number.isFinite(bkt.estimatedSavedQuotaPts) ? bkt.estimatedSavedQuotaPts : 0;
            stSavedV.className = 'sub-bucket-stat-val' + (estSavedPts > 0 ? ' is-positive' : (estSavedPts < 0 ? ' is-negative' : ''));
            stSavedV.textContent = fmtQuotaPts(estSavedPts, true);
            stSaved.appendChild(stSavedL);
            stSaved.appendChild(stSavedV);

            var stUsed = document.createElement('div');
            stUsed.className = 'sub-bucket-stat';
            var stUsedL = document.createElement('span');
            stUsedL.className = 'sub-bucket-stat-label';
            stUsedL.textContent = 'Est. Window Used';
            var stUsedV = document.createElement('span');
            stUsedV.className = 'sub-bucket-stat-val';
            stUsedV.textContent = fmtQuotaPts(Number.isFinite(bkt.estimatedActualQuotaPts) ? bkt.estimatedActualQuotaPts : 0, false);
            stUsed.appendChild(stUsedL);
            stUsed.appendChild(stUsedV);

            var stCap = document.createElement('div');
            stCap.className = 'sub-bucket-stat sub-bucket-stat-wide';
            var stCapL = document.createElement('span');
            stCapL.className = 'sub-bucket-stat-label';
            stCapL.textContent = 'Implied Capacity';
            var stCapV = document.createElement('span');
            stCapV.className = 'sub-bucket-stat-val';
            var ivCount = Number.isFinite(bkt.validIntervals) ? bkt.validIntervals : 0;
            stCapV.textContent = (Number.isFinite(bkt.impliedBudgetUsd) && bkt.impliedBudgetUsd > 0)
              ? ('~' + fmtUsd(bkt.impliedBudgetUsd, false) + ' / 100% across ' + ivCount + ' interval' + (ivCount === 1 ? '' : 's'))
              : ('-- across ' + ivCount + ' interval' + (ivCount === 1 ? '' : 's'));
            stCap.appendChild(stCapL);
            stCap.appendChild(stCapV);

            bStats.appendChild(stSaved);
            bStats.appendChild(stUsed);
            bStats.appendChild(stCap);
          } else {
            var ivUncal = Number.isFinite(bkt.validIntervals) ? bkt.validIntervals : 0;
            var uncalNote = document.createElement('div');
            uncalNote.className = 'sub-bucket-uncal';
            uncalNote.textContent =
              'Uncalibrated (' + ivUncal + ' valid non-reset interval' + (ivUncal === 1 ? '' : 's') +
              ' spanning priced activity)';
            bStats.appendChild(uncalNote);

            if ((bkt.windowActualUsd || 0) > 0 || (bkt.windowSavedUsd || 0) !== 0) {
              var winUsdNote = document.createElement('div');
              winUsdNote.className = 'sub-bucket-meta';
              winUsdNote.textContent =
                'Window API-equiv: ' + fmtUsd(bkt.windowActualUsd || 0, false) +
                ' actual | ' + fmtUsd(bkt.windowSavedUsd || 0, true) + ' saved';
              bStats.appendChild(winUsdNote);
            }
          }
          bCard.appendChild(bStats);
          bGrid.appendChild(bCard);
        }
        els.subscriptionQuotaBox.appendChild(bGrid);
      } else if (totalSnapshots > 0) {
        var noBucketPanel = document.createElement('div');
        noBucketPanel.className = 'sub-quota-empty';
        noBucketPanel.textContent = 'Uncalibrated: ' + totalSnapshots + ' snapshot(s) present, no matching quota buckets active.';
        els.subscriptionQuotaBox.appendChild(noBucketPanel);
      }

      var qcDisclaimer = document.createElement('div');
      qcDisclaimer.className = 'sub-quota-note';
      qcDisclaimer.textContent =
        'Calibrated locally from account-wide snapshots (Uncalibrated until 2+ non-reset snapshots span priced activity); proportional estimate, not counterfactual ground truth.';
      els.subscriptionQuotaBox.appendChild(qcDisclaimer);
    }

    if (els.abScorecard) {
      clearChildren(els.abScorecard);
      var sc = snap.abScorecard && typeof snap.abScorecard === 'object' ? snap.abScorecard : null;
      var t2 = snap.meta && snap.meta.tier2Calibration && typeof snap.meta.tier2Calibration === 'object'
        ? snap.meta.tier2Calibration
        : null;

      var makeInfoIcon = function () {
        var icon = document.createElement('span');
        icon.className = 'ab-info-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = '?';
        return icon;
      };

      var scHead = document.createElement('div');
      scHead.className = 'ab-score-head';
      scHead.setAttribute('tabindex', '0');
      setTipAttrs(
        scHead,
        'What is the Paired A/B Calibration Scorecard?',
        'This compares side-by-side tests where the same coding task ran twice on your computer: once with Token Governor turned OFF and once with it turned ON. "Off -> On" shows the combined totals across all saved test pairs in scratch/ab-results/. "Delta" is On minus Off: green with a minus (-) means Token Governor used less (better); red with a plus (+) means it used more (worse), except Blocked Reads where blocking wasteful reads can help. "Unclamped raw" is the honest combined % saved across all test pairs (negative means ON used more total tokens overall). "Tier 2" is the extra bonus applied to your main dashboard; if the combined test result is negative, Tier 2 safely locks at 0.0% instead of guessing. Hover or focus any box below for a plain-English explanation.'
      );
      var scTitleWrap = document.createElement('span');
      scTitleWrap.className = 'ab-score-title-wrap';
      var scTitle = document.createElement('span');
      scTitle.className = 'ab-score-title';
      scTitle.textContent = 'Paired A/B Calibration Scorecard';
      scTitleWrap.appendChild(scTitle);
      scTitleWrap.appendChild(makeInfoIcon());
      var scStatus = document.createElement('span');
      scStatus.className = 'ab-score-status';

      if (sc) {
        var rawPct = Number.isFinite(sc.rawSavingsRatePct)
          ? sc.rawSavingsRatePct
          : (t2 && Number.isFinite(t2.rawRate) ? t2.rawRate * 100 : null);
        var isClamped = !!(t2 && t2.clamped);
        var tier2Pct = (t2 && Number.isFinite(t2.savingsRate))
          ? t2.savingsRate * 100
          : (rawPct !== null ? Math.max(0, rawPct) : 0);
        scStatus.textContent =
          (sc.summaryCount || 0) + ' paired | Unclamped raw: ' +
          (rawPct !== null ? fmtSignedPct(rawPct) : '--') +
          ' | Tier 2: ' + tier2Pct.toFixed(1) + '%' +
          (isClamped ? ' (clamped to 0%)' : '');
        scHead.appendChild(scTitleWrap);
        scHead.appendChild(scStatus);
        els.abScorecard.appendChild(scHead);

        var abRows = document.createElement('div');
        abRows.className = 'ab-score-rows';
        var metricDefs = [
          {
            key: 'cumCtx',
            label: 'Cum Context',
            lowerGood: true,
            tip: 'Total text (measured in tokens) sent into the AI across every step of the test, including helper subagents. Lower is better: a green minus (-) means Token Governor kept chats smaller.',
          },
          {
            key: 'cumUncachedIn',
            label: 'Fresh Input',
            lowerGood: true,
            tip: 'Brand-new text sent to the AI that was not reused from cache. Fresh input costs full price, so lower is better.',
          },
          {
            key: 'cumCacheCreate',
            label: 'Cache Write',
            lowerGood: true,
            tip: 'Text stored into the AI prompt cache so later steps can reuse it cheaply. Lower means less upfront cache setup cost.',
          },
          {
            key: 'cumCacheRead',
            label: 'Cache Read',
            lowerGood: true,
            tip: 'Earlier text reused from the AI prompt cache. Cached reads are much cheaper than fresh input, and lower still means smaller prompts overall.',
          },
          {
            key: 'cumOut',
            label: 'Output',
            lowerGood: true,
            tip: 'All text and reasoning the AI wrote in its replies. Output tokens are usually the most expensive part, so lower is better.',
          },
          {
            key: 'turns',
            label: 'Turns',
            lowerGood: true,
            tip: 'How many back-and-forth AI steps it took to finish the test tasks. Fewer turns usually means less waiting and lower cost.',
          },
          {
            key: 'wallSeconds',
            label: 'Wall Time',
            isSec: true,
            lowerGood: true,
            tip: 'Total real-world clock time (in seconds) from start to finish. Lower means the task finished faster.',
          },
          {
            key: 'totalReads',
            label: 'Total Reads',
            lowerGood: true,
            tip: 'Total number of file-read calls the AI made during the tests. Fewer reads means less repeated file scanning.',
          },
          {
            key: 'blockedReads',
            label: 'Blocked Reads',
            lowerGood: false,
            tip: 'How many oversized or duplicate file reads Token Governor actively stopped. Zero means the AI stayed within read rules on its own without needing a hard block.',
          },
        ];
        for (var md = 0; md < metricDefs.length; md++) {
          var mDef = metricDefs[md];
          var mv = sc[mDef.key];
          if (!mv || typeof mv !== 'object') continue;

          var mCard = document.createElement('div');
          mCard.className = 'ab-metric-card';
          mCard.setAttribute('tabindex', '0');
          setTipAttrs(mCard, mDef.label, mDef.tip);
          var mName = document.createElement('span');
          mName.className = 'ab-metric-name';
          mName.textContent = mDef.label;

          var mVals = document.createElement('span');
          mVals.className = 'ab-metric-vals';
          var offText = mDef.isSec ? (fmtRatio(mv.off, 1) + 's') : fmtCompact(mv.off || 0, false);
          var onText = mDef.isSec ? (fmtRatio(mv.on, 1) + 's') : fmtCompact(mv.on || 0, false);
          mVals.textContent = 'Off ' + offText + ' -> On ' + onText;

          var mDelta = document.createElement('span');
          var dVal = Number(mv.delta) || 0;
          var dCls = 'delta-flat';
          if (dVal !== 0) {
            var isGood = mDef.lowerGood ? dVal < 0 : dVal > 0;
            dCls = isGood ? 'delta-good' : 'delta-warn';
          }
          mDelta.className = 'ab-metric-delta ' + dCls;
          var dStr = mDef.isSec
            ? ((dVal > 0 ? '+' : '') + dVal.toFixed(1) + 's')
            : fmtCompact(dVal, true);
          var dPctStr = Number.isFinite(mv.deltaPct) ? (' (' + fmtSignedPct(mv.deltaPct) + ')') : '';
          mDelta.textContent = 'Delta ' + dStr + dPctStr;

          mCard.appendChild(mName);
          mCard.appendChild(mVals);
          mCard.appendChild(mDelta);
          abRows.appendChild(mCard);
        }
        els.abScorecard.appendChild(abRows);
        if (Array.isArray(sc.quotaBuckets) && sc.quotaBuckets.length > 0) {
          var qSec = document.createElement('div');
          qSec.className = 'ab-quota-section';
          var qHead = document.createElement('div');
          qHead.className = 'ab-quota-head';
          qHead.setAttribute('tabindex', '0');
          setTipAttrs(
            qHead,
            'Measured Paired A/B Quota Delta',
            'Actual percentage of your subscription plan limit used during the OFF vs ON benchmark runs. Lower (green minus) means Token Governor burned less of your subscription bar on the exact same task.'
          );
          qHead.textContent = 'Measured Paired A/B Quota Delta';
          qSec.appendChild(qHead);

          var qRows = document.createElement('div');
          qRows.className = 'ab-score-rows';
          for (var qb = 0; qb < sc.quotaBuckets.length; qb++) {
            var qItem = sc.quotaBuckets[qb];
            if (!qItem || typeof qItem !== 'object') continue;
            var qCard = document.createElement('div');
            qCard.className = 'ab-metric-card ab-quota-card';
            qCard.setAttribute('tabindex', '0');
            setTipAttrs(
              qCard,
              (qItem.bucketId || 'Quota bucket') + ' (A/B Quota Delta)',
              'Direct subscription limit drop measured before and after each OFF and ON test run for this quota pool. Green minus (-) means Token Governor used less of your plan limit.'
            );

            var qName = document.createElement('span');
            qName.className = 'ab-metric-name';
            var qPairs = Number.isFinite(qItem.pairCount) ? qItem.pairCount : 0;
            qName.textContent = (qItem.bucketId || 'bucket') + ' (' + qPairs + ' paired)';

            var qVals = document.createElement('span');
            qVals.className = 'ab-metric-vals';
            var offP = Number.isFinite(qItem.offPct) ? qItem.offPct : 0;
            var onP = Number.isFinite(qItem.onPct) ? qItem.onPct : 0;
            qVals.textContent = 'Off ' + offP.toFixed(2) + '% -> On ' + onP.toFixed(2) + '%';

            var qDelta = document.createElement('span');
            var dPts = Number.isFinite(qItem.deltaPct) ? qItem.deltaPct : (onP - offP);
            var qCls = 'delta-flat';
            if (dPts < 0) qCls = 'delta-good';
            else if (dPts > 0) qCls = 'delta-warn';
            qDelta.className = 'ab-metric-delta ' + qCls;
            var dPtsStr = (dPts > 0 ? '+' : '') + dPts.toFixed(2) + '% pts';
            var relStr = Number.isFinite(qItem.relativeDeltaPct)
              ? (' (' + fmtSignedPct(qItem.relativeDeltaPct) + ')')
              : '';
            qDelta.textContent = 'Delta ' + dPtsStr + relStr;

            qCard.appendChild(qName);
            qCard.appendChild(qVals);
            qCard.appendChild(qDelta);
            qRows.appendChild(qCard);
          }
          qSec.appendChild(qRows);
          els.abScorecard.appendChild(qSec);
        }
      } else if (t2 && t2.summaryCount > 0) {
        var rawT2 = Number.isFinite(t2.rawRate) ? t2.rawRate * 100 : null;
        var activeT2 = Number.isFinite(t2.savingsRate) ? t2.savingsRate * 100 : 0;
        scStatus.textContent =
          t2.summaryCount + ' summaries | Unclamped raw: ' +
          (rawT2 !== null ? fmtSignedPct(rawT2) : '--') +
          ' | Tier 2: ' + activeT2.toFixed(1) + '%' +
          (t2.clamped ? ' (clamped to 0%)' : '');
        scHead.appendChild(scTitleWrap);
        scHead.appendChild(scStatus);
        els.abScorecard.appendChild(scHead);
      } else {
        scStatus.textContent = '0 local A/B summaries';
        scHead.appendChild(scTitleWrap);
        scHead.appendChild(scStatus);
        els.abScorecard.appendChild(scHead);
        var noAb = document.createElement('div');
        noAb.className = 'diag-empty';
        noAb.textContent = 'No paired local ab-summary.json benchmarks on disk (Tier 2 routing adds 0 tokens).';
        els.abScorecard.appendChild(noAb);
      }
    }
  }

  function closeSessionDrawer(restoreFocus) {
    var wasOpen = state.sessionDrawerOpen;
    state.sessionDrawerOpen = false;
    state.sessionDrawerSeq += 1;
    if (state.sessionDrawerAbort && typeof state.sessionDrawerAbort.abort === 'function') {
      state.sessionDrawerAbort.abort();
      state.sessionDrawerAbort = null;
    }
    if (els.sessionDrawer && els.sessionDrawer.classList) {
      els.sessionDrawer.classList.add('hidden');
    }
    var trig = state.sessionDrawerTrigger;
    state.sessionDrawerTrigger = null;
    if (restoreFocus && wasOpen && trig && typeof trig.focus === 'function') {
      try {
        trig.focus();
      } catch (e) {
        // Ignore detached trigger focus errors.
      }
    }
  }

  function renderSessionDrawer(data) {
    if (!els.sessionDrawerBody) return;
    var ctx = state.sessionDrawerCtx || {};
    var sessions = Array.isArray(data && data.sessions) ? data.sessions : [];
    var totalMatching = Number.isFinite(data && data.totalMatching) ? data.totalMatching : sessions.length;
    var limit = Number.isFinite(data && data.limit) ? data.limit : 100;

    var scopeTitle = 'Session Drill-Down';
    if (ctx.projId) {
      var pm = findProjMetaById(ctx.projId);
      var projTitle = displayProjName(ctx.projId, ctx.projName || (pm ? pm.projName : ''), ctx.projLabel || (pm ? pm.projLabel : ''));
      scopeTitle = ctx.event ? (ctx.event + ' Sessions - ' + projTitle) : ('Sessions - ' + projTitle);
    } else if (ctx.event) {
      scopeTitle = ctx.event + ' Sessions';
    }
    if (els.sessionDrawerTitle) {
      els.sessionDrawerTitle.textContent = scopeTitle;
    }
    if (els.sessionDrawerSub) {
      var countDesc = totalMatching > sessions.length
        ? ('Showing newest ' + sessions.length + ' of ' + fmtInt(totalMatching) + ' anonymized sessions (limit ' + limit + ')')
        : (fmtInt(totalMatching) + (totalMatching === 1 ? ' anonymized session' : ' anonymized sessions'));
      els.sessionDrawerSub.textContent = countDesc;
    }

    clearChildren(els.sessionDrawerBody);
    if (sessions.length === 0) {
      var emptyMsg = document.createElement('div');
      emptyMsg.className = 'diag-empty';
      emptyMsg.textContent = 'No matching sessions found in the active filter window.';
      els.sessionDrawerBody.appendChild(emptyMsg);
      return;
    }

    var table = document.createElement('table');
    table.className = 'session-table';
    var thead = document.createElement('thead');
    var hRow = document.createElement('tr');
    var cols = ['Session', 'Project', 'Source / Status', 'Turns / Prompts', 'Peak Root Ctx', 'Net Saved', 'Savings %', 'Alerts & Last Active'];
    for (var hi = 0; hi < cols.length; hi++) {
      var th = document.createElement('th');
      th.textContent = cols[hi];
      hRow.appendChild(th);
    }
    thead.appendChild(hRow);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    for (var si = 0; si < sessions.length; si++) {
      var s = sessions[si];
      if (!s) continue;
      var tr = document.createElement('tr');

      var tdLbl = document.createElement('td');
      tdLbl.textContent = s.sessionLabel || ('Session #' + (si + 1));

      var tdProj = document.createElement('td');
      var dispProj = displayProjName(s.projId, s.projName, s.projLabel);
      tdProj.textContent = dispProj;
      tdProj.title = dispProj;

      var tdSrc = document.createElement('td');
      var srcLabel = s.source || 'antigravity';
      tdSrc.textContent = srcLabel + (s.isGoverned ? ' / Gov' : ' / Raw');

      var tdTurns = document.createElement('td');
      var turnParts = [fmtInt(s.turnCount || 0) + 't', fmtInt(s.userPrompts || 0) + 'p'];
      if ((s.subagentCount || 0) > 0) turnParts.push(fmtInt(s.subagentCount) + ' sub');
      if ((s.compactionCount || 0) > 0) turnParts.push(fmtInt(s.compactionCount) + 'C');
      tdTurns.textContent = turnParts.join(' / ');

      var tdCtx = document.createElement('td');
      tdCtx.textContent = fmtCompact(s.peakRootCtx || 0, false) + ' [' + (s.firewallZone || 'COLD') + ']';

      var tdSaved = document.createElement('td');
      var netVal = Number(s.netSavedTokens) || 0;
      tdSaved.className = netVal < 0 ? 'session-neg' : (netVal > 0 ? 'session-pos' : '');
      tdSaved.textContent = fmtCompact(netVal, true);

      var tdPct = document.createElement('td');
      var pctVal = Number(s.savingsPct) || 0;
      tdPct.className = pctVal < 0 ? 'session-neg' : '';
      tdPct.textContent = fmtPct(pctVal);

      var tdAlerts = document.createElement('td');
      var alertsList = Array.isArray(s.alerts) ? s.alerts : [];
      for (var ai = 0; ai < alertsList.length; ai++) {
        var tag = alertsList[ai];
        var pill = document.createElement('span');
        var sevCls = tag === 'FIREWALL' ? ' sev-critical' : ((tag === 'DELEGATE' || tag === 'OVER_DELEGATE' || tag === 'RETRY_TAX') ? ' sev-warn' : '');
        pill.className = 'session-alert-pill' + sevCls;
        pill.textContent = tag;
        tdAlerts.appendChild(pill);
      }
      var tsSpan = document.createElement('span');
      tsSpan.textContent = fmtHms(s.lastActiveMs);
      tdAlerts.appendChild(tsSpan);

      tr.appendChild(tdLbl);
      tr.appendChild(tdProj);
      tr.appendChild(tdSrc);
      tr.appendChild(tdTurns);
      tr.appendChild(tdCtx);
      tr.appendChild(tdSaved);
      tr.appendChild(tdPct);
      tr.appendChild(tdAlerts);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    els.sessionDrawerBody.appendChild(table);
  }

  async function openSessionDrawer(ctx) {
    if (!els.sessionDrawer) return;
    hideHudTooltip();
    state.sessionDrawerCtx = ctx || {};
    state.sessionDrawerTrigger = (ctx && ctx.triggerEl) ? ctx.triggerEl : null;
    state.sessionDrawerData = null;
    state.sessionDrawerOpen = true;

    if (state.sessionDrawerAbort && typeof state.sessionDrawerAbort.abort === 'function') {
      state.sessionDrawerAbort.abort();
    }
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.sessionDrawerAbort = controller;
    var seq = ++state.sessionDrawerSeq;

    if (els.sessionDrawer.classList) {
      els.sessionDrawer.classList.remove('hidden');
    }
    if (els.sessionDrawerTitle) {
      var initTitle = 'Session Drill-Down';
      if (ctx && ctx.projId) {
        var pm = findProjMetaById(ctx.projId);
        var pDisp = displayProjName(ctx.projId, ctx.projName || (pm ? pm.projName : ''), ctx.projLabel || (pm ? pm.projLabel : ''));
        initTitle = ctx.event ? (ctx.event + ' Sessions - ' + pDisp) : ('Sessions - ' + pDisp);
      } else if (ctx && ctx.event) {
        initTitle = ctx.event + ' Sessions';
      }
      els.sessionDrawerTitle.textContent = initTitle;
    }
    if (els.sessionDrawerSub) {
      els.sessionDrawerSub.textContent = 'Loading anonymized sessions...';
    }
    if (els.sessionDrawerBody) {
      clearChildren(els.sessionDrawerBody);
      var loadEl = document.createElement('div');
      loadEl.className = 'diag-empty';
      loadEl.textContent = 'Loading anonymized sessions...';
      els.sessionDrawerBody.appendChild(loadEl);
    }
    if (els.sessionDrawerClose && typeof els.sessionDrawerClose.focus === 'function') {
      try {
        els.sessionDrawerClose.focus();
      } catch (e) {
        // Ignore focus errors in non-visual environments.
      }
    }

    try {
      var sp = new URLSearchParams(buildSharedParams(false));
      if (ctx && ctx.projId) sp.set('projects', ctx.projId);
      if (ctx && ctx.event) sp.set('event', ctx.event);
      var data = await apiGet('/api/sessions?' + sp.toString(), controller ? controller.signal : undefined);
      if (seq !== state.sessionDrawerSeq || !state.sessionDrawerOpen) return;
      state.sessionDrawerData = data;
      renderSessionDrawer(data);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (seq !== state.sessionDrawerSeq || !state.sessionDrawerOpen) return;
      if (els.sessionDrawerSub) {
        els.sessionDrawerSub.textContent = 'Unable to load sessions';
      }
      if (els.sessionDrawerBody) {
        clearChildren(els.sessionDrawerBody);
        var errEl = document.createElement('div');
        errEl.className = 'diag-empty';
        errEl.textContent = 'Failed to fetch anonymized sessions (' + ((err && err.message) ? err.message : 'error') + ').';
        els.sessionDrawerBody.appendChild(errEl);
      }
    } finally {
      if (seq === state.sessionDrawerSeq) {
        state.sessionDrawerAbort = null;
      }
    }
  }

  function formatProjectCountText(item) {
    var total = item.treeCount || 0;
    if (Number.isFinite(item.matchingTreeCount) && item.matchingTreeCount !== total) {
      return item.matchingTreeCount + '/' + total;
    }
    return String(total);
  }

  function renderProjectFilter() {
    var rawList = Array.isArray(state.allProjects) ? state.allProjects : [];
    for (var i = 0; i < rawList.length; i++) {
      ensureMaskEntry(rawList[i].projId);
      getProjectColor(rawList[i].projId);
    }

    var hasMatchingCounts = false;
    var hasZeroMatch = false;
    var hasPosMatch = false;
    for (var m = 0; m < rawList.length; m++) {
      if (Number.isFinite(rawList[m].matchingTreeCount)) {
        hasMatchingCounts = true;
        if (rawList[m].matchingTreeCount > 0) hasPosMatch = true;
        else hasZeroMatch = true;
      }
    }

    var ordered;
    if (hasMatchingCounts && hasPosMatch && hasZeroMatch) {
      ordered = rawList
        .map(function (item, idx) { return { item: item, idx: idx }; })
        .sort(function (a, b) {
          var aIn = (a.item.matchingTreeCount > 0 || state.selectedProjects.has(a.item.projId)) ? 0 : 1;
          var bIn = (b.item.matchingTreeCount > 0 || state.selectedProjects.has(b.item.projId)) ? 0 : 1;
          if (aIn !== bIn) return aIn - bIn;
          return a.idx - b.idx;
        })
        .map(function (w) { return w.item; });
    } else {
      ordered = rawList.slice();
    }

    var btnTarget = els.projectFilterLabel || els.projectFilterBtn;
    if (btnTarget) {
      if (state.selectedProjects.size === 0) {
        btnTarget.textContent = 'All projects';
      } else if (state.selectedProjects.size === 1) {
        var onlyId = Array.from(state.selectedProjects)[0];
        var found = rawList.find(function (x) { return x.projId === onlyId; });
        btnTarget.textContent = displayProjName(onlyId, found ? found.projName : onlyId, found ? found.projLabel : '');
      } else {
        btnTarget.textContent = state.selectedProjects.size + ' selected';
      }
    }

    var selCount = state.selectedProjects.size;
    if (els.projSelectAll) {
      if (els.projSelectAll.classList) {
        els.projSelectAll.classList.toggle('active', selCount === 0);
      }
      if (typeof els.projSelectAll.setAttribute === 'function') {
        els.projSelectAll.setAttribute('aria-pressed', selCount === 0 ? 'true' : 'false');
      }
    }
    if (els.projSelectNone) {
      els.projSelectNone.disabled = selCount === 0;
      if (typeof els.projSelectNone.setAttribute === 'function') {
        els.projSelectNone.setAttribute('aria-disabled', selCount === 0 ? 'true' : 'false');
      }
      els.projSelectNone.textContent = selCount > 0 ? ('Clear (' + selCount + ')') : 'Clear';
    }

    if (!els.projectChecklist) return;

    if (ordered.length === 0) {
      state.projRowCache.clear();
      state.projOrderKey = '';
      while (els.projectChecklist.firstChild) {
        els.projectChecklist.removeChild(els.projectChecklist.firstChild);
      }
      var none = document.createElement('div');
      none.className = 'project-check-count';
      none.textContent = 'No projects indexed yet';
      els.projectChecklist.appendChild(none);
      return;
    }

    var orderIds = [];
    for (var oi = 0; oi < ordered.length; oi++) {
      orderIds.push(ordered[oi].projId || '');
    }
    var nextOrderKey = orderIds.join('\n');

    var canUpdateInPlace =
      ordered.length > 0 &&
      nextOrderKey === state.projOrderKey &&
      state.projRowCache.size === ordered.length &&
      els.projectChecklist.children.length === ordered.length;
    if (canUpdateInPlace) {
      for (var u = 0; u < ordered.length; u++) {
        if (!state.projRowCache.has(ordered[u].projId)) {
          canUpdateInPlace = false;
          break;
        }
      }
    }

    if (canUpdateInPlace) {
      for (var u2 = 0; u2 < ordered.length; u2++) {
        var uItem = ordered[u2];
        var entry = state.projRowCache.get(uItem.projId);
        var uLbl = displayProjName(uItem.projId, uItem.projName, uItem.projLabel);
        var uCol = getProjectColor(uItem.projId);
        var uZero = Number.isFinite(uItem.matchingTreeCount) && uItem.matchingTreeCount === 0 && !state.selectedProjects.has(uItem.projId);
        entry.cb.checked = state.selectedProjects.has(uItem.projId);
        if (entry.swatch && entry.swatch.style) entry.swatch.style.background = uCol;
        entry.nm.textContent = uLbl;
        entry.nm.title = uLbl;
        entry.cnt.textContent = formatProjectCountText(uItem);
        if (entry.row && entry.row.classList) {
          entry.row.classList.toggle('is-zero-in-view', uZero);
        }
      }
      return;
    }

    var savedScrollTop = typeof els.projectChecklist.scrollTop === 'number' ? els.projectChecklist.scrollTop : 0;
    var focusedProjId = '';
    var activeEl = typeof document !== 'undefined' && document.activeElement ? document.activeElement : null;
    if (activeEl && typeof activeEl.getAttribute === 'function') {
      var pidAttr = activeEl.getAttribute('data-proj-id');
      if (pidAttr) focusedProjId = pidAttr;
    }

    state.projRowCache.clear();
    while (els.projectChecklist.firstChild) {
      els.projectChecklist.removeChild(els.projectChecklist.firstChild);
    }

    var focusTarget = null;
    for (var j = 0; j < ordered.length; j++) {
      (function (item) {
        var isZero = Number.isFinite(item.matchingTreeCount) && item.matchingTreeCount === 0 && !state.selectedProjects.has(item.projId);
        var row = document.createElement('label');
        row.className = 'project-check-row' + (isZero ? ' is-zero-in-view' : '');

        var left = document.createElement('span');
        left.className = 'project-check-left';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = state.selectedProjects.has(item.projId);
        if (typeof cb.setAttribute === 'function') {
          cb.setAttribute('data-proj-id', item.projId || '');
        }
        cb.addEventListener('change', function () {
          if (cb.checked) state.selectedProjects.add(item.projId);
          else state.selectedProjects.delete(item.projId);
          renderProjectFilter();
          renderTimeseriesScope();
          renderTimeseriesLegend();
          refreshAll();
        });

        var swatch = document.createElement('span');
        swatch.className = 'project-check-swatch';
        if (swatch.style) {
          swatch.style.background = getProjectColor(item.projId);
        }

        var nm = document.createElement('span');
        nm.className = 'project-check-name';
        var itemLabel = displayProjName(item.projId, item.projName, item.projLabel);
        nm.textContent = itemLabel;
        nm.title = itemLabel;

        var cnt = document.createElement('span');
        cnt.className = 'project-check-count';
        cnt.textContent = formatProjectCountText(item);

        left.appendChild(cb);
        left.appendChild(swatch);
        left.appendChild(nm);
        row.appendChild(left);
        row.appendChild(cnt);
        els.projectChecklist.appendChild(row);
        state.projRowCache.set(item.projId, { row: row, cb: cb, swatch: swatch, nm: nm, cnt: cnt });
        if (focusedProjId && item.projId === focusedProjId) {
          focusTarget = cb;
        }
      })(ordered[j]);
    }
    state.projOrderKey = nextOrderKey;
    if (typeof els.projectChecklist.scrollTop === 'number') {
      els.projectChecklist.scrollTop = savedScrollTop;
    }
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus();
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
    if (els.coarsenBadge && els.coarsenBadge.classList) {
      if (ts.autoCoarsened) {
        els.coarsenBadge.textContent = 'Auto-coarsened (' + fmtBucketLabel(ts.effectiveBucketMs) + ')';
        els.coarsenBadge.classList.remove('hidden');
      } else {
        els.coarsenBadge.classList.add('hidden');
      }
    }

    if (!state.customRange && Number.isFinite(ts.startMs) && Number.isFinite(ts.endMs)) {
      state.autoStartStr = toDatetimeLocalValue(ts.startMs);
      state.autoEndStr = toDatetimeLocalValue(ts.endMs);
      var activeEl = typeof document !== 'undefined' && document.activeElement ? document.activeElement : null;
      if (els.filterStart && activeEl !== els.filterStart) {
        els.filterStart.value = state.autoStartStr;
      }
      if (els.filterEnd && activeEl !== els.filterEnd) {
        els.filterEnd.value = state.autoEndStr;
      }
    }
  }

  function findProjMetaById(projId) {
    var list = state.allProjects || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].projId === projId) return list[i];
    }
    var snapProjs = state.snapshot && Array.isArray(state.snapshot.projects) ? state.snapshot.projects : [];
    for (var j = 0; j < snapProjs.length; j++) {
      if (snapProjs[j] && snapProjs[j].projId === projId) return snapProjs[j];
    }
    return null;
  }

  function renderTimeseriesScope() {
    if (els.tsScopeSummary) {
      var ts = state.timeseries;
      var snap = state.snapshot;
      var tsProjs = ts && Array.isArray(ts.projects) ? ts.projects : null;
      var snapProjs = snap && Array.isArray(snap.projects) ? snap.projects : [];
      var activeProjCount = 0;
      if (tsProjs) {
        for (var tp = 0; tp < tsProjs.length; tp++) {
          if (tsProjs[tp] && ((tsProjs[tp].savedTokens || 0) > 0 || (tsProjs[tp].negativeTokens || 0) < 0 || (tsProjs[tp].treeCount || 0) > 0)) {
            activeProjCount += 1;
          }
        }
      } else {
        activeProjCount = snapProjs.length;
      }

      var projScopeText;
      if (state.selectedProjects.size === 0) {
        projScopeText = activeProjCount > 0 ? ('All projects (' + activeProjCount + ' active)') : 'All projects';
      } else if (state.selectedProjects.size === 1) {
        var onlyId = Array.from(state.selectedProjects)[0];
        var pm = findProjMetaById(onlyId);
        projScopeText = displayProjName(onlyId, pm ? pm.projName : onlyId, pm ? pm.projLabel : '');
      } else {
        projScopeText = state.selectedProjects.size + ' projects selected';
      }

      var rangeText = state.customRange
        ? 'Custom range'
        : (state.window === 'all' ? 'All time' : ('Window: ' + state.window));
      var cohortText = COHORT_LABELS[state.cohort] || state.cohort;
      var netTok = ts && ts.summary && Number.isFinite(ts.summary.netTokens)
        ? ts.summary.netTokens
        : (snap && snap.overall && Number.isFinite(snap.overall.netSavedTokens) ? snap.overall.netSavedTokens : 0);
      var trees = ts && ts.summary && Number.isFinite(ts.summary.treeCount)
        ? ts.summary.treeCount
        : (snap && snap.overall && Number.isFinite(snap.overall.treeCount) ? snap.overall.treeCount : 0);
      var netText = fmtCompact(netTok, true) + ' net (' + fmtInt(trees) + (trees === 1 ? ' tree)' : ' trees)');

      els.tsScopeSummary.textContent = 'Showing: ' + projScopeText + ' | ' + rangeText + ' | Cohort: ' + cohortText + ' | ' + netText;
    }

    var hasFilters =
      state.selectedProjects.size > 0 ||
      state.duration !== 'all' ||
      state.depth !== 'all' ||
      state.source !== 'all' ||
      state.customRange;

    if (els.tsFilterChips) {
      while (els.tsFilterChips.firstChild) {
        els.tsFilterChips.removeChild(els.tsFilterChips.firstChild);
      }

      function addChip(labelText, colorHex, onRemove) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ts-chip';
        if (colorHex) {
          var sw = document.createElement('span');
          sw.className = 'ts-chip-swatch';
          if (sw.style) sw.style.background = colorHex;
          chip.appendChild(sw);
        }
        var lbl = document.createElement('span');
        lbl.className = 'ts-chip-label';
        lbl.textContent = labelText;
        var x = document.createElement('span');
        x.className = 'ts-chip-x';
        x.textContent = 'x';
        if (typeof x.setAttribute === 'function') x.setAttribute('aria-hidden', 'true');
        chip.appendChild(lbl);
        chip.appendChild(x);
        chip.addEventListener('click', onRemove);
        els.tsFilterChips.appendChild(chip);
      }

      state.selectedProjects.forEach(function (pid) {
        var pm2 = findProjMetaById(pid);
        var pName = displayProjName(pid, pm2 ? pm2.projName : pid, pm2 ? pm2.projLabel : '');
        addChip(pName, getProjectColor(pid), function () {
          toggleProjectSelection(pid);
        });
      });

      if (state.duration !== 'all') {
        addChip('Duration: ' + (DURATION_LABELS[state.duration] || state.duration), '', function () {
          state.duration = 'all';
          if (els.filterDuration) els.filterDuration.value = 'all';
          renderTimeseriesScope();
          refreshAll();
        });
      }

      if (state.depth !== 'all') {
        addChip('Depth: ' + (state.depth === 'cold' ? '1-5 turns' : '6+ turns'), '', function () {
          state.depth = 'all';
          if (els.filterDepth) els.filterDepth.value = 'all';
          renderTimeseriesScope();
          refreshAll();
        });
      }

      if (state.source !== 'all') {
        addChip('Host: ' + (state.source === 'claude' ? 'Claude Code' : 'Antigravity'), '', function () {
          state.source = 'all';
          syncSourceButtons();
          renderProjectFilter();
          renderTimeseriesScope();
          refreshAll();
        });
      }

      if (state.customRange) {
        addChip('Custom dates', '', function () {
          state.customRange = false;
          state.startMs = null;
          state.endMs = null;
          state.autoStartStr = '';
          state.autoEndStr = '';
          if (els.filterStart) els.filterStart.value = '';
          if (els.filterEnd) els.filterEnd.value = '';
          syncWindowButtons();
          renderTimeseriesScope();
          refreshAll();
        });
      }
    }

    if (els.tsResetFilters && els.tsResetFilters.classList) {
      els.tsResetFilters.classList.toggle('hidden', !hasFilters);
    }
  }

  function deriveTsProjectList(ts) {
    if (ts && Array.isArray(ts.projects) && ts.projects.length > 0) {
      return ts.projects;
    }
    var buckets = ts && Array.isArray(ts.buckets) ? ts.buckets : [];
    var byId = new Map();
    for (var i = 0; i < buckets.length; i++) {
      var list = buckets[i] && Array.isArray(buckets[i].byProject) ? buckets[i].byProject : [];
      for (var j = 0; j < list.length; j++) {
        var bp = list[j];
        if (!bp || !bp.projId) continue;
        var prev = byId.get(bp.projId);
        if (!prev) {
          byId.set(bp.projId, {
            projId: bp.projId,
            projName: bp.projName,
            projLabel: bp.projLabel,
            savedTokens: Number(bp.savedTokens) || 0,
            negativeTokens: Number(bp.negativeTokens) || 0,
            netTokens: Number(bp.netTokens) || 0,
          });
        } else {
          prev.savedTokens += Number(bp.savedTokens) || 0;
          prev.negativeTokens += Number(bp.negativeTokens) || 0;
          prev.netTokens += Number(bp.netTokens) || 0;
        }
      }
    }
    if (byId.size > 0) {
      return Array.from(byId.values()).sort(function (a, b) {
        return (b.savedTokens - a.savedTokens) || String(a.projName || '').localeCompare(String(b.projName || ''));
      });
    }
    return state.snapshot && Array.isArray(state.snapshot.projects) ? state.snapshot.projects : [];
  }

  function derivePositiveBarProjects(ts) {
    var allProjList = deriveTsProjectList(ts);
    var metaById = new Map();
    for (var mi = 0; mi < allProjList.length; mi++) {
      var mp = allProjList[mi];
      if (mp && mp.projId && !metaById.has(mp.projId)) {
        metaById.set(mp.projId, mp);
      }
    }

    var buckets = ts && Array.isArray(ts.buckets) ? ts.buckets : [];
    var bucketPosById = new Map();
    for (var bi = 0; bi < buckets.length; bi++) {
      var bpList = buckets[bi] && Array.isArray(buckets[bi].byProject) ? buckets[bi].byProject : [];
      for (var bj = 0; bj < bpList.length; bj++) {
        var bp = bpList[bj];
        if (!bp || !bp.projId) continue;
        var bpSaved = Math.max(0, Number(bp.savedTokens) || 0);
        if (bpSaved <= 0) continue;
        var prev = bucketPosById.get(bp.projId);
        if (!prev) {
          var meta = metaById.get(bp.projId);
          var entry = {
            projId: bp.projId,
            projName: (meta && meta.projName) || bp.projName,
            projLabel: (meta && meta.projLabel) || bp.projLabel,
            bucketSavedTokens: bpSaved,
            bucketNetTokens: Number(bp.netTokens) || 0,
            savedTokens: meta && Number.isFinite(meta.savedTokens) ? meta.savedTokens : bpSaved,
          };
          if (meta && Number.isFinite(meta.netTokens)) entry.netTokens = meta.netTokens;
          if (meta && Number.isFinite(meta.netSavedTokens)) entry.netSavedTokens = meta.netSavedTokens;
          if (meta && Number.isFinite(meta.peakSavedTokens)) entry.peakSavedTokens = meta.peakSavedTokens;
          if (meta && Number.isFinite(meta.negativeTokens)) entry.negativeTokens = meta.negativeTokens;
          bucketPosById.set(bp.projId, entry);
        } else {
          prev.bucketSavedTokens += bpSaved;
          prev.bucketNetTokens += Number(bp.netTokens) || 0;
        }
      }
    }

    if (bucketPosById.size > 0) {
      return Array.from(bucketPosById.values()).sort(function (a, b) {
        var aNet = Number.isFinite(a.netTokens) ? a.netTokens : a.bucketNetTokens;
        var bNet = Number.isFinite(b.netTokens) ? b.netTokens : b.bucketNetTokens;
        return (
          (b.bucketSavedTokens - a.bucketSavedTokens) ||
          (Math.abs(bNet) - Math.abs(aNet)) ||
          String(a.projName || '').localeCompare(String(b.projName || ''))
        );
      });
    }

    var fallback = [];
    for (var fi = 0; fi < allProjList.length; fi++) {
      var fp = allProjList[fi];
      if (!fp || !fp.projId) continue;
      var fpSaved = Number.isFinite(fp.savedTokens)
        ? fp.savedTokens
        : (Number(fp.verifiedTokens || 0) + Number(fp.calibratedTokens || 0));
      if (fpSaved > 0) {
        fallback.push(fp);
      }
    }
    return fallback;
  }

  function computeTopProjectIds(projList) {
    var list = Array.isArray(projList) ? projList : [];
    var limit = list.length > 8 ? 7 : 8;
    var topSet = new Set();
    for (var i = 0; i < Math.min(limit, list.length); i++) {
      if (list[i] && list[i].projId) {
        ensureMaskEntry(list[i].projId);
        getProjectColor(list[i].projId);
        topSet.add(list[i].projId);
      }
    }
    return topSet;
  }

  function renderTimeseriesLegend() {
    if (!els.tsProjectLegend) return;
    while (els.tsProjectLegend.firstChild) {
      els.tsProjectLegend.removeChild(els.tsProjectLegend.firstChild);
    }

    var hasCompactions = false;
    var tsBuckets = state.timeseries && Array.isArray(state.timeseries.buckets) ? state.timeseries.buckets : [];
    for (var bi = 0; bi < tsBuckets.length; bi++) {
      if ((Number(tsBuckets[bi] && tsBuckets[bi].compactions) || 0) > 0) {
        hasCompactions = true;
        break;
      }
    }

    function addStaticItem(colorHex, labelText, valText) {
      var item = document.createElement('span');
      item.className = 'ts-legend-static';
      var sw = document.createElement('span');
      sw.className = 'ts-legend-swatch';
      if (sw.style) sw.style.background = colorHex;
      var nm = document.createElement('span');
      nm.className = 'ts-legend-name';
      nm.textContent = labelText;
      item.appendChild(sw);
      item.appendChild(nm);
      if (valText) {
        var v = document.createElement('span');
        v.className = 'ts-legend-val';
        v.textContent = valText;
        item.appendChild(v);
      }
      els.tsProjectLegend.appendChild(item);
    }

    function appendCompactionLegend() {
      if (hasCompactions) {
        addStaticItem('#f0b44c', 'Compaction', '');
      }
    }

    if (state.tsColorMode === 'type') {
      addStaticItem('#34e89e', 'Enforced (causal)', '');
      if (state.tier !== 'causal') {
        addStaticItem('#4ea8f5', 'Guided (voluntary 1b)', '');
      }
      if (state.tier === 'all' && state.mode !== 4) {
        addStaticItem('#38a8b8', 'Calibrated (routed)', '');
      }
      if (state.mode !== 4) {
        addStaticItem('#e84b5f', 'Over-delegation (negative)', '');
      }
      appendCompactionLegend();
      return;
    }

    var allProjList = deriveTsProjectList(state.timeseries);
    var positiveBarProjects = derivePositiveBarProjects(state.timeseries);
    var topSet = computeTopProjectIds(positiveBarProjects);
    var visibleProjs = positiveBarProjects;
    if (visibleProjs.length === 0) {
      visibleProjs = [];
      for (var i = 0; i < allProjList.length; i++) {
        var tp = allProjList[i];
        if (!tp || !tp.projId) continue;
        var netVal = Number.isFinite(tp.netTokens)
          ? tp.netTokens
          : (Number.isFinite(tp.netSavedTokens) ? tp.netSavedTokens : Number(tp.negativeTokens || 0));
        if (netVal !== 0 || state.selectedProjects.has(tp.projId)) {
          visibleProjs.push(tp);
        }
      }
    }

    if (visibleProjs.length === 0) {
      addStaticItem(OTHER_PROJ_COLOR, 'No active project savings in window', '');
      appendCompactionLegend();
      return;
    }

    var otherCount = 0;
    var otherTokens = 0;
    for (var j = 0; j < visibleProjs.length; j++) {
      var proj = visibleProjs[j];
      if (positiveBarProjects.length > 8 && !topSet.has(proj.projId)) {
        otherCount += 1;
        otherTokens += Number.isFinite(proj.netTokens)
          ? proj.netTokens
          : (Number.isFinite(proj.netSavedTokens) ? proj.netSavedTokens : (Number(proj.savedTokens) || 0));
        continue;
      }
      (function (p) {
        var isSel = state.selectedProjects.has(p.projId);
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ts-legend-item' + (isSel ? ' active' : '');
        if (typeof btn.setAttribute === 'function') {
          btn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
        }
        var sw = document.createElement('span');
        sw.className = 'ts-legend-swatch';
        if (sw.style) sw.style.background = getProjectColor(p.projId);
        var nm = document.createElement('span');
        nm.className = 'ts-legend-name';
        var disp = displayProjName(p.projId, p.projName, p.projLabel);
        nm.textContent = disp;
        nm.title = disp;
        var valEl = document.createElement('span');
        valEl.className = 'ts-legend-val';
        var tok = state.mode === 4
          ? (Number.isFinite(p.peakSavedTokens) ? p.peakSavedTokens : (Number(p.netSavedTokens) || Number(p.savedTokens) || 0))
          : (Number.isFinite(p.netTokens) ? p.netTokens : (Number.isFinite(p.netSavedTokens) ? p.netSavedTokens : (Number(p.savedTokens) || 0)));
        valEl.textContent = fmtCompact(tok, true);
        btn.appendChild(sw);
        btn.appendChild(nm);
        btn.appendChild(valEl);
        btn.addEventListener('click', function () {
          toggleProjectSelection(p.projId);
        });
        els.tsProjectLegend.appendChild(btn);
      })(proj);
    }

    if (otherCount > 0) {
      addStaticItem(OTHER_PROJ_COLOR, 'Other (' + otherCount + ')', fmtCompact(otherTokens, true));
    }
    appendCompactionLegend();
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
    var colGuided = cs.getPropertyValue('--accent-guided').trim() || '#4ea8f5';
    var colCal = cs.getPropertyValue('--accent-calibrated').trim() || '#38a8b8';
    var colAmber = cs.getPropertyValue('--accent-amber').trim() || '#f0b44c';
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

    var guidedGrad = ctx.createLinearGradient(0, padT, 0, zeroY);
    guidedGrad.addColorStop(0, colGuided);
    guidedGrad.addColorStop(1, 'rgba(78, 168, 245, 0.32)');

    var negGrad = ctx.createLinearGradient(0, zeroY, 0, padT + plotH);
    negGrad.addColorStop(0, 'rgba(232, 75, 95, 0.45)');
    negGrad.addColorStop(1, colCrimson);

    var positiveTsProjs = derivePositiveBarProjects(ts);
    var topProjSet = computeTopProjectIds(positiveTsProjs);
    var projOrderIdx = new Map();
    for (var po = 0; po < positiveTsProjs.length; po++) {
      projOrderIdx.set(positiveTsProjs[po].projId, po);
    }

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
        var drewProjectStack = false;

        if (state.tsColorMode === 'project' && Array.isArray(bk.byProject) && bk.byProject.length > 0) {
          var projSegs = [];
          var otherPosVal = 0;
          var projSum = 0;
          for (var bpIdx = 0; bpIdx < bk.byProject.length; bpIdx++) {
            var bp = bk.byProject[bpIdx];
            if (!bp) continue;
            var bpVal = Math.max(0, Number(bp.savedTokens) || 0);
            if (bpVal <= 0) continue;
            ensureMaskEntry(bp.projId);
            getProjectColor(bp.projId);
            projSum += bpVal;
            if (topProjSet.size === 0 || topProjSet.has(bp.projId)) {
              projSegs.push({
                projId: bp.projId,
                val: bpVal,
                color: getProjectColor(bp.projId),
                ord: projOrderIdx.has(bp.projId) ? projOrderIdx.get(bp.projId) : 9999,
              });
            } else {
              otherPosVal += bpVal;
            }
          }
          if (otherPosVal > 0) {
            projSegs.push({
              projId: '__other__',
              val: otherPosVal,
              color: OTHER_PROJ_COLOR,
              ord: 10000,
            });
          }
          if (projSegs.length > 0 && projSum > 0) {
            projSegs.sort(function (a, b) { return a.ord - b.ord; });
            var projStackDenom = Math.max(pos, projSum, 1);
            var pCurBot = zeroY;
            for (var ps = 0; ps < projSegs.length; ps++) {
              var seg = projSegs[ps];
              var segH = Math.max(1, (seg.val / projStackDenom) * hPos);
              ctx.fillStyle = seg.color;
              ctx.fillRect(cx - barW / 2, pCurBot - segH, barW, segH);
              pCurBot -= segH;
            }
            drewProjectStack = true;
          }
        }

        if (!drewProjectStack) {
          var rawEnf = Number.isFinite(bk.enforcedDirectTokens)
            ? bk.enforcedDirectTokens
            : (Number.isFinite(bk.enforcedTokens) ? bk.enforcedTokens : NaN);
          var rawGui = Number.isFinite(bk.guidedDirectTokens)
            ? bk.guidedDirectTokens
            : (Number.isFinite(bk.guidedTokens) ? bk.guidedTokens : NaN);
          var enf = Number.isFinite(rawEnf) || Number.isFinite(rawGui)
            ? Math.max(0, Number.isFinite(rawEnf) ? rawEnf : 0)
            : Math.max(0, pos - cal);
          var gui = Number.isFinite(rawEnf) || Number.isFinite(rawGui)
            ? Math.max(0, Number.isFinite(rawGui) ? rawGui : 0)
            : 0;
          var stackTotal = Math.max(pos, enf + gui + cal, 1);
          var curBot = zeroY;

          if (enf > 0) {
            var enfH = Math.max(1, (enf / stackTotal) * hPos);
            ctx.fillStyle = posGrad;
            ctx.fillRect(cx - barW / 2, curBot - enfH, barW, enfH);
            curBot -= enfH;
          }
          if (gui > 0) {
            var guiH = Math.max(1, (gui / stackTotal) * hPos);
            ctx.fillStyle = guidedGrad;
            ctx.fillRect(cx - barW / 2, curBot - guiH, barW, guiH);
            curBot -= guiH;
          }
          if (cal > 0 && cal <= pos) {
            var calH = Math.max(1, (cal / stackTotal) * hPos);
            ctx.fillStyle = colCal;
            ctx.globalAlpha = 0.78;
            ctx.fillRect(cx - barW / 2, topY, barW, calH);
            ctx.globalAlpha = 1;
          }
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
      var zeroRatio = Math.max(0.01, Math.min(0.99, (zeroY - padT) / plotH));
      var areaGrad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      areaGrad.addColorStop(0, 'rgba(43, 227, 198, 0.22)');
      areaGrad.addColorStop(zeroRatio, 'rgba(43, 227, 198, 0.02)');
      areaGrad.addColorStop(Math.min(0.995, zeroRatio + 0.002), 'rgba(232, 75, 95, 0.03)');
      areaGrad.addColorStop(1, 'rgba(232, 75, 95, 0.22)');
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

    // Compaction markers
    ctx.save();
    ctx.font = 'bold 10px ' + monoFont;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (var ci = 0; ci < n; ci++) {
      var cb = buckets[ci];
      var compCount = Number(cb && cb.compactions) || 0;
      if (compCount <= 0) continue;
      var ccx = padL + (ci + 0.5) * slotW;
      var compLineX = Math.round(ccx) + 0.5;
      ctx.strokeStyle = 'rgba(240, 180, 76, 0.72)';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(compLineX, padT);
      ctx.lineTo(compLineX, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      var badgeText = compCount > 1 ? ('C' + compCount) : 'C';
      var badgeW = Math.max(16, badgeText.length * 7 + 8);
      var badgeH = 14;
      var badgeX = Math.max(padL, Math.min(padL + plotW - badgeW, ccx - badgeW / 2));
      var badgeY = padT + 2;
      ctx.fillStyle = 'rgba(11, 24, 34, 0.9)';
      ctx.strokeStyle = colAmber;
      ctx.lineWidth = 1;
      ctx.fillRect(badgeX, badgeY, badgeW, badgeH);
      ctx.strokeRect(badgeX, badgeY, badgeW, badgeH);
      ctx.fillStyle = colAmber;
      ctx.fillText(badgeText, badgeX + badgeW / 2, padT + 9);
    }
    ctx.restore();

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
    if (els.tsTooltip && els.tsTooltip.classList) {
      els.tsTooltip.classList.add('hidden');
    }
  }

  function showTooltip(idx) {
    var buckets = tsPlot.buckets;
    if (idx < 0 || idx >= buckets.length) {
      hideTooltip();
      return;
    }
    var b = buckets[idx];
    var wrapRect = typeof els.tsWrap.getBoundingClientRect === 'function'
      ? els.tsWrap.getBoundingClientRect()
      : { left: 0, top: 0, width: 640, height: 240 };
    var vw = Number(window.innerWidth) || 1280;
    var vh = Number(window.innerHeight) || 800;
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

    var enfB = Number.isFinite(b.enforcedDirectTokens)
      ? b.enforcedDirectTokens
      : (Number.isFinite(b.enforcedTokens) ? b.enforcedTokens : 0);
    var guiB = Number.isFinite(b.guidedDirectTokens)
      ? b.guidedDirectTokens
      : (Number.isFinite(b.guidedTokens) ? b.guidedTokens : 0);
    if (state.tier !== 'causal' && (enfB > 0 || guiB > 0)) {
      var rEnf = document.createElement('div');
      rEnf.className = 'tt-row';
      var kEnf = document.createElement('span');
      kEnf.className = 'tt-key';
      var dEnf = document.createElement('span');
      dEnf.className = 'tt-dot tt-dot-saved';
      kEnf.appendChild(dEnf);
      kEnf.appendChild(document.createTextNode('Enforced:'));
      var vEnf = document.createElement('span');
      vEnf.className = 'tt-val tt-val-pos';
      vEnf.textContent = fmtCompact(enfB, true);
      rEnf.appendChild(kEnf);
      rEnf.appendChild(vEnf);
      els.tsTooltip.appendChild(rEnf);

      var rGui = document.createElement('div');
      rGui.className = 'tt-row';
      var kGui = document.createElement('span');
      kGui.className = 'tt-key';
      var dGui = document.createElement('span');
      dGui.className = 'tt-dot tt-dot-guided';
      kGui.appendChild(dGui);
      kGui.appendChild(document.createTextNode('Guided:'));
      var vGui = document.createElement('span');
      vGui.className = 'tt-val';
      vGui.textContent = fmtCompact(guiB, true);
      rGui.appendChild(kGui);
      rGui.appendChild(vGui);
      els.tsTooltip.appendChild(rGui);
    }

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

    var compN = Number(b.compactions) || 0;
    if (compN > 0) {
      var rComp = document.createElement('div');
      rComp.className = 'tt-row';
      var kComp = document.createElement('span');
      kComp.className = 'tt-key';
      var dComp = document.createElement('span');
      dComp.className = 'tt-swatch';
      if (dComp.style) dComp.style.background = '#f0b44c';
      kComp.appendChild(dComp);
      kComp.appendChild(document.createTextNode('Compactions:'));
      var vComp = document.createElement('span');
      vComp.className = 'tt-val';
      vComp.textContent = fmtInt(compN);
      rComp.appendChild(kComp);
      rComp.appendChild(vComp);
      els.tsTooltip.appendChild(rComp);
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

    if (Array.isArray(b.byProject) && b.byProject.length > 0) {
      var projEntries = b.byProject.filter(function (pe) {
        return pe && ((Number(pe.savedTokens) || 0) !== 0 || (Number(pe.negativeTokens) || 0) !== 0 || (Number(pe.netTokens) || 0) !== 0);
      });
      if (projEntries.length === 0) projEntries = b.byProject.slice();
      projEntries.sort(function (a, c) {
        var av = Math.abs(Number.isFinite(a.netTokens) ? a.netTokens : (Number(a.savedTokens) || 0));
        var cv = Math.abs(Number.isFinite(c.netTokens) ? c.netTokens : (Number(c.savedTokens) || 0));
        return cv - av;
      });
      if (projEntries.length > 0) {
        var pSec = document.createElement('div');
        pSec.className = 'tt-proj-section';
        var pHdr = document.createElement('div');
        pHdr.className = 'tt-proj-header';
        pHdr.textContent = 'Projects in bucket';
        pSec.appendChild(pHdr);

        var maxShow = vh < 420 ? Math.min(3, projEntries.length) : Math.min(5, projEntries.length);
        for (var pi = 0; pi < maxShow; pi++) {
          var pe = projEntries[pi];
          var peName = displayProjName(pe.projId, pe.projName, pe.projLabel);
          var peVal = state.mode === 4
            ? (Number.isFinite(pe.peakSavedTokens) ? pe.peakSavedTokens : (Number(pe.savedTokens) || 0))
            : (Number.isFinite(pe.netTokens) ? pe.netTokens : (Number(pe.savedTokens) || 0));
          var pr = document.createElement('div');
          pr.className = 'tt-proj-row';
          var pk = document.createElement('span');
          pk.className = 'tt-key';
          var pd = document.createElement('span');
          pd.className = 'tt-dot';
          if (pd.style) pd.style.background = getProjectColor(pe.projId);
          var pnm = document.createElement('span');
          pnm.className = 'tt-proj-name';
          pnm.textContent = peName;
          pk.appendChild(pd);
          pk.appendChild(pnm);
          var pv = document.createElement('span');
          pv.className = 'tt-val ' + (peVal < 0 ? 'tt-val-neg' : 'tt-val-pos');
          pv.textContent = fmtCompact(peVal, true);
          pr.appendChild(pk);
          pr.appendChild(pv);
          pSec.appendChild(pr);
        }
        if (projEntries.length > maxShow) {
          var moreRow = document.createElement('div');
          moreRow.className = 'tt-proj-row';
          var moreLbl = document.createElement('span');
          moreLbl.className = 'tt-key';
          moreLbl.textContent = '+' + (projEntries.length - maxShow) + ' more';
          moreRow.appendChild(moreLbl);
          pSec.appendChild(moreRow);
        }
        els.tsTooltip.appendChild(pSec);
      }
    }

    els.tsTooltip.classList.remove('hidden');
    var tipRect = typeof els.tsTooltip.getBoundingClientRect === 'function'
      ? els.tsTooltip.getBoundingClientRect()
      : null;
    var ttW = (tipRect && Number(tipRect.width)) || Number(els.tsTooltip.offsetWidth) || 220;
    var ttH = (tipRect && Number(tipRect.height)) || Number(els.tsTooltip.offsetHeight) || 180;
    var anchorViewX = (Number(wrapRect && wrapRect.left) || 0) + anchorX;
    var leftPx = anchorViewX + 14;
    if (leftPx + ttW > vw - 12) {
      leftPx = anchorViewX - ttW - 14;
    }
    leftPx = Math.max(12, Math.min(Math.max(12, vw - ttW - 12), leftPx));

    var topPx = (Number(wrapRect && wrapRect.top) || 0) + 12;
    if (topPx + ttH > vh - 12) {
      topPx = vh - ttH - 12;
    }
    topPx = Math.max(12, Math.min(Math.max(12, vh - ttH - 12), topPx));
    if (els.tsTooltip.style) {
      els.tsTooltip.style.left = Math.round(leftPx) + 'px';
      els.tsTooltip.style.top = Math.round(topPx) + 'px';
    }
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

  async function apiGet(url, signal) {
    var fetchOpts = { credentials: 'same-origin', cache: 'no-store' };
    if (signal) fetchOpts.signal = signal;
    var res = await fetch(url, fetchOpts);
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

  function setLoadingUi(loading, errMsg) {
    if (els.chart2Card && els.chart2Card.classList) {
      els.chart2Card.classList.toggle('is-updating', !!loading);
    }
    if (els.tsLoadingPill && els.tsLoadingPill.classList) {
      if (errMsg) {
        els.tsLoadingPill.textContent = errMsg;
        els.tsLoadingPill.classList.remove('hidden', 'is-loading');
        els.tsLoadingPill.classList.add('is-error');
      } else if (loading) {
        els.tsLoadingPill.textContent = 'Updating...';
        els.tsLoadingPill.classList.remove('hidden', 'is-error');
        els.tsLoadingPill.classList.add('is-loading');
      } else {
        els.tsLoadingPill.textContent = '';
        els.tsLoadingPill.classList.remove('is-loading', 'is-error');
        els.tsLoadingPill.classList.add('hidden');
      }
    }
  }

  async function refreshAll(opts) {
    var isBg = !!(opts && opts.background);
    if (isBg && state.inFlight) {
      state.pendingBackgroundRefresh = true;
      return;
    }

    if (state.refreshTimer) {
      if (typeof clearTimeout === 'function') clearTimeout(state.refreshTimer);
      state.refreshTimer = 0;
    }
    state.refreshToken += 1;
    if (state.loadingTimer) {
      if (typeof clearTimeout === 'function') clearTimeout(state.loadingTimer);
      state.loadingTimer = 0;
    }
    if (!isBg && state.activeAbort && typeof state.activeAbort.abort === 'function') {
      state.activeAbort.abort();
    }
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.activeAbort = controller;
    var signal = controller ? controller.signal : undefined;

    var seq = ++state.fetchSeq;
    state.inFlight = true;
    state.pendingBackgroundRefresh = false;

    if (!isBg && typeof setTimeout === 'function') {
      state.loadingTimer = setTimeout(function () {
        if (!state.inFlight || state.fetchSeq !== seq) return;
        setLoadingUi(true, '');
      }, 120);
    }

    try {
      var snapQuery = buildSharedParams(false);
      var tsQuery = buildSharedParams(true);
      var projQuery = buildProjectsQuery();
      var results = await Promise.all([
        apiGet('/api/snapshot?' + snapQuery, signal),
        apiGet('/api/timeseries?' + tsQuery, signal),
        apiGet('/api/projects' + projQuery, signal),
      ]);
      if (seq !== state.fetchSeq) return;

      state.authFailed = false;
      state.lastError = '';
      showBanner('');
      if (state.sse && state.sse.readyState === 1 && state.sseState !== 'live') {
        setSseStatus('live');
      }

      state.snapshot = results[0];
      state.timeseries = results[1];
      state.allProjects = Array.isArray(results[2] && results[2].projects) ? results[2].projects : [];

      for (var i = 0; i < state.allProjects.length; i++) {
        ensureMaskEntry(state.allProjects[i].projId);
        getProjectColor(state.allProjects[i].projId);
      }
      var snapProjs = state.snapshot && Array.isArray(state.snapshot.projects) ? state.snapshot.projects : [];
      for (var spIdx = 0; spIdx < snapProjs.length; spIdx++) {
        ensureMaskEntry(snapProjs[spIdx].projId);
        getProjectColor(snapProjs[spIdx].projId);
      }
      var tsProjs = state.timeseries && Array.isArray(state.timeseries.projects) ? state.timeseries.projects : [];
      for (var tpIdx = 0; tpIdx < tsProjs.length; tpIdx++) {
        ensureMaskEntry(tsProjs[tpIdx].projId);
        getProjectColor(tsProjs[tpIdx].projId);
      }

      if (state.selectedProjects.size > 0 && (state.allProjects.length > 0 || state.source !== 'all')) {
        var availIds = new Set();
        for (var ap = 0; ap < state.allProjects.length; ap++) {
          availIds.add(state.allProjects[ap].projId);
        }
        var anyPruned = false;
        state.selectedProjects.forEach(function (pid) {
          if (!availIds.has(pid)) {
            state.selectedProjects.delete(pid);
            anyPruned = true;
          }
        });
        if (anyPruned && state.prunedRetrySeq !== seq) {
          state.prunedRetrySeq = seq;
          renderProjectFilter();
          renderTimeseriesScope();
          state.inFlight = false;
          state.activeAbort = null;
          if (state.loadingTimer) {
            if (typeof clearTimeout === 'function') clearTimeout(state.loadingTimer);
            state.loadingTimer = 0;
          }
          return refreshAll({ background: false });
        }
      }

      if (els.lastSync) {
        els.lastSync.textContent = 'SYNC ' + fmtHms(state.snapshot.generatedAtMs || Date.now());
      }
      renderProjectFilter();
      renderHero(state.snapshot);
      renderChart1(state.snapshot);
      renderMechanisms(state.snapshot);
      renderGateHealth(state.snapshot);
      renderDiagnostics(state.snapshot);
      updateTimeseriesMeta(state.timeseries);
      renderTimeseriesScope();
      renderTimeseriesLegend();
      state.hoverIdx = -1;
      hideTooltip();
      drawTimeseries();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (seq !== state.fetchSeq) return;
      state.lastError = (err && err.message) ? String(err.message) : 'Refresh error';
      if (!state.authFailed) {
        setSseStatus('offline');
        setLoadingUi(false, 'Update failed (' + state.lastError + ')');
      } else {
        setLoadingUi(false, 'Session unauthorized');
      }
    } finally {
      if (seq === state.fetchSeq) {
        if (state.loadingTimer) {
          if (typeof clearTimeout === 'function') clearTimeout(state.loadingTimer);
          state.loadingTimer = 0;
        }
        if (state.lastError) {
          if (els.chart2Card && els.chart2Card.classList) {
            els.chart2Card.classList.remove('is-updating');
          }
        } else {
          setLoadingUi(false, '');
        }
        state.activeAbort = null;
        state.inFlight = false;
        if (state.pendingBackgroundRefresh) {
          state.pendingBackgroundRefresh = false;
          scheduleRefresh();
        }
      }
    }
  }

  function scheduleRefresh() {
    if (state.refreshTimer && typeof clearTimeout === 'function') {
      clearTimeout(state.refreshTimer);
    }
    var token = ++state.refreshToken;
    state.refreshTimer = setTimeout(function () {
      if (!state.refreshTimer || state.refreshToken !== token) return;
      state.refreshTimer = 0;
      refreshAll({ background: true });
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
    var themeBtns = staticControls.themeBtns;
    for (var i = 0; i < themeBtns.length; i++) {
      themeBtns[i].addEventListener('click', function (ev) {
        applyTheme(ev.currentTarget.getAttribute('data-theme-choice'));
      });
    }

    // Mode switcher
    var modeBtns = staticControls.modeBtns;
    for (var m = 0; m < modeBtns.length; m++) {
      modeBtns[m].addEventListener('click', function (ev) {
        var nextMode = Number(ev.currentTarget.getAttribute('data-mode')) || 1;
        state.mode = nextMode;
        for (var k = 0; k < modeBtns.length; k++) {
          var act = Number(modeBtns[k].getAttribute('data-mode')) === nextMode;
          modeBtns[k].classList.toggle('active', act);
          modeBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        if (els.cwGroup && els.cwGroup.classList) els.cwGroup.classList.toggle('hidden', nextMode !== 1);
        if (els.outputWeightGroup && els.outputWeightGroup.classList) els.outputWeightGroup.classList.toggle('hidden', nextMode !== 1);
        if (els.cacheWriteWeightGroup && els.cacheWriteWeightGroup.classList) els.cacheWriteWeightGroup.classList.toggle('hidden', nextMode !== 1);
        refreshAll();
      });
    }

    // Cached weight toggle (Mode 1)
    var cwBtns = staticControls.cwBtns || [];
    for (var c = 0; c < cwBtns.length; c++) {
      if (!cwBtns[c] || typeof cwBtns[c].addEventListener !== 'function') continue;
      cwBtns[c].addEventListener('click', function (ev) {
        var cw = Number(ev.currentTarget.getAttribute('data-cw')) === 0.25 ? 0.25 : 0.1;
        state.cachedWeight = cw;
        for (var k = 0; k < cwBtns.length; k++) {
          if (!cwBtns[k]) continue;
          var act = Number(cwBtns[k].getAttribute('data-cw')) === cw;
          if (cwBtns[k].classList) cwBtns[k].classList.toggle('active', act);
          if (typeof cwBtns[k].setAttribute === 'function') cwBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Output weight toggle (Mode 1)
    var owBtns = staticControls.owBtns || [];
    for (var owIdx = 0; owIdx < owBtns.length; owIdx++) {
      if (!owBtns[owIdx] || typeof owBtns[owIdx].addEventListener !== 'function') continue;
      owBtns[owIdx].addEventListener('click', function (ev) {
        var rawOw = Number(ev.currentTarget.getAttribute('data-ow'));
        var ow = (rawOw === 3 || rawOw === 5) ? rawOw : 1;
        state.outputWeight = ow;
        for (var k = 0; k < owBtns.length; k++) {
          if (!owBtns[k]) continue;
          var act = Number(owBtns[k].getAttribute('data-ow')) === ow;
          if (owBtns[k].classList) owBtns[k].classList.toggle('active', act);
          if (typeof owBtns[k].setAttribute === 'function') owBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Cache write weight toggle (Mode 1)
    var cwwBtns = staticControls.cwwBtns || [];
    for (var cwwIdx = 0; cwwIdx < cwwBtns.length; cwwIdx++) {
      if (!cwwBtns[cwwIdx] || typeof cwwBtns[cwwIdx].addEventListener !== 'function') continue;
      cwwBtns[cwwIdx].addEventListener('click', function (ev) {
        var rawCww = Number(ev.currentTarget.getAttribute('data-cww'));
        var cww = rawCww === 1.25 ? 1.25 : 1;
        state.cacheWriteWeight = cww;
        for (var k = 0; k < cwwBtns.length; k++) {
          if (!cwwBtns[k]) continue;
          var act = Number(cwwBtns[k].getAttribute('data-cww')) === cww;
          if (cwwBtns[k].classList) cwwBtns[k].classList.toggle('active', act);
          if (typeof cwwBtns[k].setAttribute === 'function') cwwBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Tier switcher
    var tierBtns = staticControls.tierBtns;
    for (var t = 0; t < tierBtns.length; t++) {
      tierBtns[t].addEventListener('click', function (ev) {
        var rawTier = ev.currentTarget.getAttribute('data-tier');
        var tier = rawTier === 'causal' ? 'causal' : (rawTier === 'all' ? 'all' : 'verified');
        state.tier = tier;
        for (var k = 0; k < tierBtns.length; k++) {
          var act = tierBtns[k].getAttribute('data-tier') === tier;
          tierBtns[k].classList.toggle('active', act);
          tierBtns[k].setAttribute('aria-pressed', act ? 'true' : 'false');
        }
        refreshAll();
      });
    }

    // Host source filter pills
    var srcBtns = staticControls.sourceBtns;
    for (var sc = 0; sc < srcBtns.length; sc++) {
      srcBtns[sc].addEventListener('click', function (ev) {
        var rawSrc = ev.currentTarget.getAttribute('data-source');
        var src = rawSrc === 'antigravity' ? 'antigravity' : (rawSrc === 'claude' ? 'claude' : 'all');
        state.source = src;
        syncSourceButtons();
        if (src !== 'all' && state.selectedProjects.size > 0 && Array.isArray(state.allProjects)) {
          var byIdMap = new Map();
          for (var ap = 0; ap < state.allProjects.length; ap++) {
            byIdMap.set(state.allProjects[ap].projId, state.allProjects[ap]);
          }
          state.selectedProjects.forEach(function (pid) {
            var projItem = byIdMap.get(pid);
            if (projItem && Array.isArray(projItem.sources) && projItem.sources.indexOf(src) === -1) {
              state.selectedProjects.delete(pid);
            }
          });
        }
        renderProjectFilter();
        renderTimeseriesScope();
        refreshAll();
      });
    }

    // Chart 1 hide-zero-savings toggle
    if (els.chart1HideZero && typeof els.chart1HideZero.addEventListener === 'function') {
      els.chart1HideZero.addEventListener('click', function () {
        state.hideZeroProjects = !state.hideZeroProjects;
        if (state.snapshot) renderChart1(state.snapshot);
      });
    }

    // Chart 1 column sorting buttons
    var sortBtns = staticControls.projSortBtns;
    if (sortBtns && sortBtns.length) {
      for (var sb = 0; sb < sortBtns.length; sb++) {
        var sortBtn = sortBtns[sb];
        if (!sortBtn || typeof sortBtn.addEventListener !== 'function') continue;
        sortBtn.addEventListener('click', function (ev) {
          var targetBtn = ev && ev.currentTarget;
          var col = targetBtn && typeof targetBtn.getAttribute === 'function' ? targetBtn.getAttribute('data-sort-col') : '';
          toggleProjSort(col);
        });
      }
    }

    // Gate Health event filter pills & group-by-event toggle
    var healthFilterBtns = staticControls.healthFilterBtns;
    if (healthFilterBtns && healthFilterBtns.length) {
      for (var hf = 0; hf < healthFilterBtns.length; hf++) {
        var filterBtn = healthFilterBtns[hf];
        if (!filterBtn || typeof filterBtn.addEventListener !== 'function') continue;
        filterBtn.addEventListener('click', function (ev) {
          var targetBtn = ev && ev.currentTarget;
          var nextTag = targetBtn && typeof targetBtn.getAttribute === 'function'
            ? (targetBtn.getAttribute('data-health-filter') || 'ALL')
            : 'ALL';
          state.healthEventFilter = nextTag;
          if (state.snapshot) renderGateHealth(state.snapshot);
        });
      }
    }
    if (els.healthGroupToggle && typeof els.healthGroupToggle.addEventListener === 'function') {
      els.healthGroupToggle.addEventListener('click', function () {
        state.healthGroupByEvent = !state.healthGroupByEvent;
        if (state.snapshot) renderGateHealth(state.snapshot);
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
    var cohortBtns = staticControls.cohortBtns;
    for (var h = 0; h < cohortBtns.length; h++) {
      cohortBtns[h].addEventListener('click', function (ev) {
        var nextCohort = ev.currentTarget.getAttribute('data-cohort') || 'has_reads';
        state.cohort = nextCohort;
        if ((nextCohort === 'cold' && state.depth === 'deep') || (nextCohort === 'deep' && state.depth === 'cold')) {
          state.depth = 'all';
          if (els.filterDepth) els.filterDepth.value = 'all';
        }
        syncCohortButtons();
        renderTimeseriesScope();
        refreshAll();
      });
    }

    // Timeseries color mode pills
    var tsColorBtns = staticControls.tsColorBtns;
    for (var tc = 0; tc < tsColorBtns.length; tc++) {
      tsColorBtns[tc].addEventListener('click', function (ev) {
        var rawColor = ev.currentTarget.getAttribute('data-ts-color');
        state.tsColorMode = rawColor === 'type' ? 'type' : 'project';
        writeStorage('tg_ts_color', state.tsColorMode);
        syncTsColorButtons();
        renderTimeseriesLegend();
        drawTimeseries();
      });
    }

    // Scope bar reset filters button
    if (els.tsResetFilters && typeof els.tsResetFilters.addEventListener === 'function') {
      els.tsResetFilters.addEventListener('click', function () {
        state.selectedProjects.clear();
        state.duration = 'all';
        if (els.filterDuration) els.filterDuration.value = 'all';
        state.depth = 'all';
        if (els.filterDepth) els.filterDepth.value = 'all';
        state.source = 'all';
        syncSourceButtons();
        state.customRange = false;
        state.startMs = null;
        state.endMs = null;
        state.autoStartStr = '';
        state.autoEndStr = '';
        if (els.filterStart) els.filterStart.value = '';
        if (els.filterEnd) els.filterEnd.value = '';
        syncWindowButtons();
        renderProjectFilter();
        renderTimeseriesScope();
        renderTimeseriesLegend();
        refreshAll();
      });
    }

    // Window presets
    var winBtns = staticControls.windowBtns;
    for (var w = 0; w < winBtns.length; w++) {
      winBtns[w].addEventListener('click', function (ev) {
        state.window = ev.currentTarget.getAttribute('data-window') || 'all';
        state.customRange = false;
        state.startMs = null;
        state.endMs = null;
        state.autoStartStr = '';
        state.autoEndStr = '';
        syncWindowButtons();
        renderTimeseriesScope();
        refreshAll();
      });
    }

    // Bucket presets
    var bktBtns = staticControls.bucketBtns;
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
    function onDateInputChange(ev) {
      var changedEl = ev && (ev.currentTarget || ev.target);
      var rawS = els.filterStart ? els.filterStart.value : '';
      var rawE = els.filterEnd ? els.filterEnd.value : '';
      var sVal = rawS ? new Date(rawS).getTime() : NaN;
      var eVal = rawE ? new Date(rawE).getTime() : NaN;

      if (!state.customRange && changedEl === els.filterStart && state.autoEndStr && rawE === state.autoEndStr) {
        eVal = NaN;
        if (els.filterEnd) els.filterEnd.value = '';
        state.autoEndStr = '';
      }
      if (Number.isFinite(sVal) && Number.isFinite(eVal) && sVal > eVal) {
        var tmpMs = sVal;
        sVal = eVal;
        eVal = tmpMs;
        if (els.filterStart && els.filterEnd) {
          var tmpVal = els.filterStart.value;
          els.filterStart.value = els.filterEnd.value;
          els.filterEnd.value = tmpVal;
        }
      }
      state.startMs = Number.isFinite(sVal) ? sVal : null;
      state.endMs = Number.isFinite(eVal) ? eVal : null;
      state.customRange = state.startMs !== null || state.endMs !== null;
      if (!state.customRange) {
        state.autoStartStr = '';
        state.autoEndStr = '';
      }
      syncWindowButtons();
      renderTimeseriesScope();
      refreshAll();
    }
    els.filterStart.addEventListener('change', onDateInputChange);
    els.filterEnd.addEventListener('change', onDateInputChange);

    // Duration & Turn-Depth dropdowns
    els.filterDuration.addEventListener('change', function () {
      state.duration = els.filterDuration.value || 'all';
      renderTimeseriesScope();
      refreshAll();
    });
    els.filterDepth.addEventListener('change', function () {
      var nextDepth = els.filterDepth.value || 'all';
      state.depth = nextDepth;
      if ((nextDepth === 'cold' && state.cohort === 'deep') || (nextDepth === 'deep' && state.cohort === 'cold')) {
        state.cohort = 'has_reads';
        syncCohortButtons();
      }
      renderTimeseriesScope();
      refreshAll();
    });

    // Project multi-select popover
    function closePopover(restoreFocus) {
      var wasOpen = els.projectPopover && els.projectPopover.classList && !els.projectPopover.classList.contains('hidden');
      if (els.projectPopover && els.projectPopover.classList) {
        els.projectPopover.classList.add('hidden');
      }
      if (els.projectFilterBtn && typeof els.projectFilterBtn.setAttribute === 'function') {
        els.projectFilterBtn.setAttribute('aria-expanded', 'false');
      }
      if (restoreFocus && wasOpen && els.projectFilterBtn && typeof els.projectFilterBtn.focus === 'function') {
        els.projectFilterBtn.focus();
      }
    }

    els.projectFilterBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var open = els.projectPopover.classList.contains('hidden');
      els.projectPopover.classList.toggle('hidden', !open);
      els.projectFilterBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) hideHudTooltip();
    });

    els.projectPopover.addEventListener('click', function (ev) {
      ev.stopPropagation();
    });

    if (els.projectChecklist && typeof els.projectChecklist.addEventListener === 'function') {
      els.projectChecklist.addEventListener('scroll', hideHudTooltip, { passive: true });
    }

    els.projSelectAll.addEventListener('click', function () {
      state.selectedProjects.clear();
      renderProjectFilter();
      renderTimeseriesScope();
      renderTimeseriesLegend();
      refreshAll();
    });

    els.projSelectNone.addEventListener('click', function () {
      state.selectedProjects.clear();
      renderProjectFilter();
      renderTimeseriesScope();
      renderTimeseriesLegend();
      refreshAll();
    });

    if (els.sessionDrawerClose && typeof els.sessionDrawerClose.addEventListener === 'function') {
      els.sessionDrawerClose.addEventListener('click', function () {
        closeSessionDrawer(true);
      });
    }
    if (els.sessionDrawer && typeof els.sessionDrawer.addEventListener === 'function') {
      els.sessionDrawer.addEventListener('click', function (ev) {
        if (ev && ev.target === els.sessionDrawer) {
          closeSessionDrawer(true);
        }
      });
    }

    document.addEventListener('click', function () {
      closePopover(false);
    });
    document.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Escape') {
        closePopover(true);
        if (state.sessionDrawerOpen) closeSessionDrawer(true);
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
    window.addEventListener('scroll', function () {
      hideHudTooltip();
      if (state.hoverIdx !== -1) {
        state.hoverIdx = -1;
        drawTimeseries();
      }
      hideTooltip();
    }, { passive: true });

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
    els.tsCanvas.addEventListener('keydown', function (ev) {
      var buckets = tsPlot.buckets;
      if (!buckets || buckets.length === 0 || !ev) return;
      var key = ev.key;
      if (key === 'Escape') {
        if (state.hoverIdx !== -1) {
          state.hoverIdx = -1;
          drawTimeseries();
          hideTooltip();
        }
        return;
      }
      var nextIdx = state.hoverIdx;
      if (key === 'ArrowRight') {
        nextIdx = nextIdx < 0 ? 0 : Math.min(buckets.length - 1, nextIdx + 1);
      } else if (key === 'ArrowLeft') {
        nextIdx = nextIdx < 0 ? buckets.length - 1 : Math.max(0, nextIdx - 1);
      } else if (key === 'Home') {
        nextIdx = 0;
      } else if (key === 'End') {
        nextIdx = buckets.length - 1;
      } else {
        return;
      }
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      state.hoverIdx = nextIdx;
      drawTimeseries();
      showTooltip(nextIdx);
    });
    els.tsCanvas.addEventListener('blur', function () {
      if (state.hoverIdx !== -1) {
        state.hoverIdx = -1;
        drawTimeseries();
        hideTooltip();
      }
    });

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
  syncTsColorButtons();
  syncProjSortHeaders();
  applyStreamerMode(state.streamerMode);
  applyLowGpu(state.lowGpu);
  if (els.sessionDrawer && els.sessionDrawer.classList && !state.sessionDrawerOpen) {
    els.sessionDrawer.classList.add('hidden');
  }
  if (els.outputWeightGroup && els.outputWeightGroup.classList) {
    els.outputWeightGroup.classList.toggle('hidden', state.mode !== 1);
  }
  if (els.cacheWriteWeightGroup && els.cacheWriteWeightGroup.classList) {
    els.cacheWriteWeightGroup.classList.toggle('hidden', state.mode !== 1);
  }
  wireControls();
  connectSse();
  refreshAll();

  state.fallbackTimer = setInterval(function () {
    if (document.hidden || state.authFailed || state.refreshTimer || state.inFlight) return;
    if (state.sseState !== 'live' || isRollingWindowActive()) {
      refreshAll({ background: true });
    }
  }, 10000);
})();
