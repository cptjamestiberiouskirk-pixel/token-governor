(function () {
  'use strict';

  var canvas = document.getElementById('stage-webgl');
  if (!canvas) {
    window.TGStage = {
      setTheme: function () {},
      setZone: function () {},
      setLowGpu: function () {},
      isWebGL2: function () { return false; },
      isLowGpu: function () { return true; },
    };
    return;
  }

  var THEMES = {
    'astral-teal': {
      bgTop: [0.028, 0.075, 0.112],
      bgBot: [0.018, 0.044, 0.068],
      accent: [0.168, 0.890, 0.776],
      grid: [0.168, 0.780, 0.720],
    },
    'obsidian-razor': {
      bgTop: [0.024, 0.036, 0.056],
      bgBot: [0.014, 0.020, 0.032],
      accent: [0.220, 0.949, 0.831],
      grid: [0.240, 0.720, 0.820],
    },
  };

  var ZONES = {
    COLD: [0.168, 0.890, 0.776],
    WARM: [0.460, 0.840, 0.720],
    DELEGATE: [0.941, 0.706, 0.298],
    FIREWALL: [0.910, 0.294, 0.373],
  };

  var prefersReduced = false;
  try {
    prefersReduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) {
    prefersReduced = false;
  }

  var state = {
    theme: 'astral-teal',
    zone: 'COLD',
    lowGpu: prefersReduced,
    hidden: !!document.hidden,
    useWebGL2: false,
    contextLost: false,
    rafId: 0,
    timeSec: 0,
    lastFrameMs: 0,
    width: 1,
    height: 1,
    curBgTop: THEMES['astral-teal'].bgTop.slice(),
    curBgBot: THEMES['astral-teal'].bgBot.slice(),
    curAccent: THEMES['astral-teal'].accent.slice(),
    curGrid: THEMES['astral-teal'].grid.slice(),
    curZone: ZONES.COLD.slice(),
  };

  var gl = null;
  var ctx2d = null;
  var program = null;
  var vao = null;
  var uniforms = {};

  var VERT_SRC = [
    '#version 300 es',
    'precision highp float;',
    'const vec2 POS[3] = vec2[3](',
    '  vec2(-1.0, -1.0),',
    '  vec2( 3.0, -1.0),',
    '  vec2(-1.0,  3.0)',
    ');',
    'out vec2 vUv;',
    'void main() {',
    '  vec2 p = POS[gl_VertexID];',
    '  vUv = p * 0.5 + 0.5;',
    '  gl_Position = vec4(p, 0.0, 1.0);',
    '}',
  ].join('\n');

  var FRAG_SRC = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vUv;',
    'out vec4 fragColor;',
    'uniform vec2 u_res;',
    'uniform float u_time;',
    'uniform vec3 u_bgTop;',
    'uniform vec3 u_bgBot;',
    'uniform vec3 u_accent;',
    'uniform vec3 u_grid;',
    'uniform vec3 u_zone;',
    'void main() {',
    '  vec2 uv = vUv;',
    '  vec2 px = uv * u_res;',
    '  float aspect = u_res.x / max(u_res.y, 1.0);',
    '  vec3 col = mix(u_bgBot, u_bgTop, smoothstep(0.0, 1.0, uv.y));',
    '',
    '  vec2 heroPos = vec2(0.5, 0.78);',
    '  vec2 dHero = (uv - heroPos) * vec2(aspect, 1.0);',
    '  float rHero = length(dHero);',
    '  float breath = 0.92 + 0.08 * sin(u_time * 0.55);',
    '  float heroGlow = exp(-rHero * rHero * 3.8) * 0.22 * breath;',
    '  col += mix(u_accent, u_zone, 0.58) * heroGlow;',
    '',
    '  vec2 brandPos = vec2(0.08, 0.93);',
    '  vec2 dBrand = (uv - brandPos) * vec2(aspect, 1.0);',
    '  float rBrand = length(dBrand);',
    '  col += u_accent * exp(-rBrand * rBrand * 5.2) * 0.14;',
    '',
    '  float gridStep = 56.0;',
    '  vec2 g = abs(fract(px / gridStep - 0.5) - 0.5) / fwidth(px / gridStep);',
    '  float gLine = 1.0 - min(min(g.x, g.y), 1.0);',
    '  float gridFade = exp(-rHero * rHero * 1.45) * 0.55 + 0.18;',
    '  col += u_grid * gLine * 0.045 * gridFade;',
    '',
    '  float ring1 = smoothstep(0.0028, 0.0, abs(rHero - 0.21));',
    '  float ring2 = smoothstep(0.0024, 0.0, abs(rHero - 0.37));',
    '  float ring3 = smoothstep(0.0022, 0.0, abs(rHero - 0.56));',
    '  float ang = atan(dHero.y, dHero.x);',
    '  float sweep = ang - u_time * 0.08;',
    '  float dashes = smoothstep(0.35, 0.65, sin(sweep * 24.0));',
    '  float ticks = smoothstep(0.92, 0.99, cos((ang + u_time * 0.03) * 48.0));',
    '  float ringMask = ring1 * 0.095 + ring2 * (0.055 + 0.035 * dashes) + ring3 * (0.04 + 0.035 * ticks);',
    '  col += mix(u_accent, u_zone, 0.35) * ringMask;',
    '',
    '  float beamAngle = mod(ang - u_time * 0.12 + 3.14159265, 6.2831853);',
    '  float beam = exp(-beamAngle * 3.8) * smoothstep(0.62, 0.12, rHero) * 0.042;',
    '  col += mix(u_accent, u_zone, 0.45) * beam;',
    '',
    '  vec2 vig = uv - 0.5;',
    '  float vignette = 1.0 - dot(vig, vig) * 0.62;',
    '  col *= clamp(vignette, 0.55, 1.0);',
    '  fragColor = vec4(col, 1.0);',
    '}',
  ].join('\n');

  function compileShader(context, type, src) {
    var sh = context.createShader(type);
    if (!sh) return null;
    context.shaderSource(sh, src);
    context.compileShader(sh);
    if (!context.getShaderParameter(sh, context.COMPILE_STATUS)) {
      context.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function initWebGL2() {
    state.useWebGL2 = false;
    try {
      var context = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false,
      });
      if (!context) return false;
      var vs = compileShader(context, context.VERTEX_SHADER, VERT_SRC);
      var fs = compileShader(context, context.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) return false;
      var prog = context.createProgram();
      if (!prog) return false;
      context.attachShader(prog, vs);
      context.attachShader(prog, fs);
      context.linkProgram(prog);
      context.deleteShader(vs);
      context.deleteShader(fs);
      if (!context.getProgramParameter(prog, context.LINK_STATUS)) {
        context.deleteProgram(prog);
        return false;
      }
      gl = context;
      program = prog;
      vao = gl.createVertexArray();
      uniforms = {
        res: gl.getUniformLocation(program, 'u_res'),
        time: gl.getUniformLocation(program, 'u_time'),
        bgTop: gl.getUniformLocation(program, 'u_bgTop'),
        bgBot: gl.getUniformLocation(program, 'u_bgBot'),
        accent: gl.getUniformLocation(program, 'u_accent'),
        grid: gl.getUniformLocation(program, 'u_grid'),
        zone: gl.getUniformLocation(program, 'u_zone'),
      };
      state.useWebGL2 = true;
      return true;
    } catch (e) {
      gl = null;
      state.useWebGL2 = false;
      return false;
    }
  }

  function init2D() {
    try {
      ctx2d = canvas.getContext('2d', { alpha: false });
    } catch (e) {
      ctx2d = null;
    }
  }

  function lerpVec3(cur, target, factor) {
    cur[0] += (target[0] - cur[0]) * factor;
    cur[1] += (target[1] - cur[1]) * factor;
    cur[2] += (target[2] - cur[2]) * factor;
  }

  function rgbCss(v, alpha) {
    var r = Math.round(Math.max(0, Math.min(1, v[0])) * 255);
    var g = Math.round(Math.max(0, Math.min(1, v[1])) * 255);
    var b = Math.round(Math.max(0, Math.min(1, v[2])) * 255);
    return alpha === undefined
      ? 'rgb(' + r + ',' + g + ',' + b + ')'
      : 'rgba(' + r + ',' + g + ',' + b + ',' + alpha.toFixed(3) + ')';
  }

  function snapColorsToTarget() {
    var th = THEMES[state.theme] || THEMES['astral-teal'];
    var zn = ZONES[state.zone] || ZONES.COLD;
    state.curBgTop = th.bgTop.slice();
    state.curBgBot = th.bgBot.slice();
    state.curAccent = th.accent.slice();
    state.curGrid = th.grid.slice();
    state.curZone = zn.slice();
  }

  function stepColors(dtSec) {
    var th = THEMES[state.theme] || THEMES['astral-teal'];
    var zn = ZONES[state.zone] || ZONES.COLD;
    var f = Math.min(1, dtSec * 4.0);
    lerpVec3(state.curBgTop, th.bgTop, f);
    lerpVec3(state.curBgBot, th.bgBot, f);
    lerpVec3(state.curAccent, th.accent, f);
    lerpVec3(state.curGrid, th.grid, f);
    lerpVec3(state.curZone, zn, f);
  }

  function renderWebGL2() {
    if (!gl || !program) return;
    gl.viewport(0, 0, state.width, state.height);
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.uniform2f(uniforms.res, state.width, state.height);
    gl.uniform1f(uniforms.time, state.timeSec);
    gl.uniform3fv(uniforms.bgTop, state.curBgTop);
    gl.uniform3fv(uniforms.bgBot, state.curBgBot);
    gl.uniform3fv(uniforms.accent, state.curAccent);
    gl.uniform3fv(uniforms.grid, state.curGrid);
    gl.uniform3fv(uniforms.zone, state.curZone);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  function render2D() {
    if (!ctx2d) return;
    var w = state.width;
    var h = state.height;

    var bgGrad = ctx2d.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, rgbCss(state.curBgTop));
    bgGrad.addColorStop(1, rgbCss(state.curBgBot));
    ctx2d.fillStyle = bgGrad;
    ctx2d.fillRect(0, 0, w, h);

    var hx = w * 0.5;
    var hy = h * 0.22;
    var hr = Math.max(w, h) * 0.45;
    var heroGrad = ctx2d.createRadialGradient(hx, hy, 0, hx, hy, hr);
    var blend = [
      state.curAccent[0] * 0.45 + state.curZone[0] * 0.55,
      state.curAccent[1] * 0.45 + state.curZone[1] * 0.55,
      state.curAccent[2] * 0.45 + state.curZone[2] * 0.55,
    ];
    heroGrad.addColorStop(0, rgbCss(blend, 0.2));
    heroGrad.addColorStop(1, rgbCss(blend, 0.0));
    ctx2d.fillStyle = heroGrad;
    ctx2d.fillRect(0, 0, w, h);

    var bx = w * 0.08;
    var by = h * 0.07;
    var br = Math.max(w, h) * 0.28;
    var brandGrad = ctx2d.createRadialGradient(bx, by, 0, bx, by, br);
    brandGrad.addColorStop(0, rgbCss(state.curAccent, 0.14));
    brandGrad.addColorStop(1, rgbCss(state.curAccent, 0.0));
    ctx2d.fillStyle = brandGrad;
    ctx2d.fillRect(0, 0, w, h);

    var step = 56;
    ctx2d.strokeStyle = rgbCss(state.curGrid, 0.04);
    ctx2d.lineWidth = 1;
    ctx2d.beginPath();
    for (var x = 0; x < w; x += step) {
      ctx2d.moveTo(x + 0.5, 0);
      ctx2d.lineTo(x + 0.5, h);
    }
    for (var y = 0; y < h; y += step) {
      ctx2d.moveTo(0, y + 0.5);
      ctx2d.lineTo(w, y + 0.5);
    }
    ctx2d.stroke();

    var minDim = Math.min(w, h);
    var radii = [minDim * 0.21, minDim * 0.37, minDim * 0.56];
    for (var i = 0; i < radii.length; i++) {
      ctx2d.beginPath();
      ctx2d.strokeStyle = rgbCss(blend, i === 0 ? 0.09 : 0.055);
      ctx2d.lineWidth = 1;
      if (i === 1) ctx2d.setLineDash([8, 10]);
      else ctx2d.setLineDash([]);
      ctx2d.arc(hx, hy, radii[i], 0, Math.PI * 2);
      ctx2d.stroke();
    }
    ctx2d.setLineDash([]);
  }

  function drawFrame() {
    if (state.contextLost) return;
    if (state.useWebGL2) renderWebGL2();
    else render2D();
  }

  function resize() {
    var dpr = Math.min(window.devicePixelRatio || 1, state.lowGpu ? 1 : 1.5);
    var w = Math.max(1, Math.floor(window.innerWidth * dpr));
    var h = Math.max(1, Math.floor(window.innerHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      state.width = w;
      state.height = h;
    }
    drawFrame();
  }

  function stopLoop() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
  }

  function tick(nowMs) {
    state.rafId = 0;
    if (state.hidden || state.lowGpu || state.contextLost) return;
    var dt = state.lastFrameMs ? Math.min(0.1, (nowMs - state.lastFrameMs) / 1000) : 0.016;
    state.lastFrameMs = nowMs;
    state.timeSec += dt;
    stepColors(dt);
    drawFrame();
    state.rafId = requestAnimationFrame(tick);
  }

  function syncLoop() {
    if (state.contextLost) return;
    if (state.hidden || state.lowGpu) {
      stopLoop();
      snapColorsToTarget();
      drawFrame();
      return;
    }
    if (!state.rafId) {
      state.lastFrameMs = 0;
      state.rafId = requestAnimationFrame(tick);
    }
  }

  canvas.addEventListener('webglcontextlost', function (ev) {
    ev.preventDefault();
    stopLoop();
    state.useWebGL2 = false;
    state.contextLost = true;
    gl = null;
    program = null;
    vao = null;
    uniforms = {};
    canvas.classList.add('stage-webgl-fallback');
  });

  canvas.addEventListener('webglcontextrestored', function () {
    state.contextLost = false;
    if (initWebGL2()) {
      canvas.classList.remove('stage-webgl-fallback');
      snapColorsToTarget();
      resize();
      syncLoop();
    }
  });

  document.addEventListener('visibilitychange', function () {
    state.hidden = !!document.hidden;
    syncLoop();
  });

  window.addEventListener('resize', resize, { passive: true });

  if (!initWebGL2()) {
    init2D();
    if (!ctx2d) {
      canvas.classList.add('stage-webgl-fallback');
    }
  }
  snapColorsToTarget();
  resize();
  syncLoop();

  window.TGStage = {
    setTheme: function (themeName) {
      if (Object.prototype.hasOwnProperty.call(THEMES, themeName)) {
        state.theme = themeName;
        if (state.lowGpu || state.hidden) {
          snapColorsToTarget();
          drawFrame();
        }
      }
    },
    setZone: function (zoneName) {
      var key = String(zoneName || 'COLD').toUpperCase();
      if (Object.prototype.hasOwnProperty.call(ZONES, key)) {
        state.zone = key;
        if (state.lowGpu || state.hidden) {
          snapColorsToTarget();
          drawFrame();
        }
      }
    },
    setLowGpu: function (flag) {
      state.lowGpu = !!flag;
      resize();
      syncLoop();
    },
    isWebGL2: function () {
      return state.useWebGL2;
    },
    isLowGpu: function () {
      return state.lowGpu;
    },
  };
})();
