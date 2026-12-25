'use strict';
// The road: a long-exposure photograph of traffic at night. Every pair of lights is one running
// agent, and it moves faster the more its session costs an hour. Nothing here is decoration only:
// no agents, no lights.
//
// Each light is a thin ribbon laid along a road in real perspective and drawn on the graphics card.
const Road = (() => {
  const HUES = { codex: [.36, .62, 1], claude: [1, .5, .2], antigravity: [.2, .95, .72], opencode: [1, .78, .25], grok: [1, .42, .68], hermes: [.4, .95, .45] };
  const FLOATS = 11, STEPS = 90, CAMERA = 4.6, FAR = 620;
  const RIBBON = `#version 300 es
    in vec2 at;                       // along the road 0..1, across the ribbon -1..1
    in vec4 where_;                   // lane, height, half width, tail length
    in vec4 look;                     // colour, strength
    in vec3 beat;                     // distance driven, gap to the next car, softness
    uniform vec2 size; uniform vec4 view; // vanishing x, horizon y, focal length, bend
    uniform float near;
    out float across, z, soft; out vec4 tint; out vec3 car;
    vec2 place(float d) {
      return vec2(view.x + view.z * (where_.x / d + view.w * d), view.y + view.z * (${CAMERA.toFixed(1)} - where_.y) / d);
    }
    void main() {
      z = near * pow(${FAR.toFixed(1)} / near, at.x);
      vec2 p = place(z), dir = normalize(place(z * 1.02) - p);
      float w = max(view.z * where_.z / z, .8) * (3.5 + beat.z * 9.);
      p += vec2(-dir.y, dir.x) * at.y * w;
      across = at.y; soft = beat.z; tint = look; car = vec3(beat.xy, where_.w);
      gl_Position = vec4(p / size * vec2(2, -2) + vec2(-1, 1), 0, 1);
    }`;
  const LIGHT = `#version 300 es
    precision highp float;
    in float across, z, soft; in vec4 tint; in vec3 car; out vec4 o;
    void main() {
      float a = abs(across), core = smoothstep(.34, .1, a) * (1. - soft), glow = exp(-a * a * 5.5) * (1. - a) * mix(.55, .6, soft);
      float d = fract((z + car.x) / car.y) * car.y;                 // distance behind the nearest lamp
      float streak = exp(-d / car.z) * smoothstep(0., z * .012 + .02, d);
      float haze = exp(-z / 260.) * smoothstep(${FAR.toFixed(1)}, 200., z);
      float power = (.13 + streak * 1.5) * haze * tint.a;
      vec3 c = mix(tint.rgb, vec3(1), core * streak * .72) * core + tint.rgb * glow;
      c *= power;
      o = vec4(c, max(c.r, max(c.g, c.b)));
    }`;
  const SKY = `#version 300 es
    in vec2 at; out vec2 p;
    void main() { p = at; gl_Position = vec4(at * 2. - 1., 0, 1); }`;
  const GLOW = `#version 300 es
    precision highp float;
    in vec2 p; out vec4 o; uniform vec2 size; uniform vec4 view; uniform vec4 warm;
    float grain(vec2 q) { return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec2 q = vec2(p.x * size.x, (1. - p.y) * size.y) - vec2(view.x + view.z * view.w * 260., view.y);
      float up = q.y < 0. ? 90. : 150.;
      float g = exp(-abs(q.y) / up) * exp(-q.x * q.x / (size.x * size.x * .11)) * .3 + exp(-dot(q, q) / 5200.) * .3;
      vec3 c = warm.rgb * g * warm.a + (grain(gl_FragCoord.xy) - .5) / 255.;   // grain hides banding
      o = vec4(max(c, 0.), max(c.r, max(c.g, c.b)));
    }`;

  const canvas = document.getElementById('road'), gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
  const still = matchMedia('(prefers-reduced-motion:reduce)');
  const lights = new Map();
  let out = new Float32Array(0);
  let W = 0, H = 0, horizon = 0, skyline = 0, speed = 0, wanted = 0, last = 0, raf = 0, clock = 0, focus = null, warm = [0, 0, 0, 0], onScreen = true;
  if (!gl) return { set() {}, focus() {}, kick() {} };

  const build = (vs, fs) => {
    const p = gl.createProgram();
    for (const [kind, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(kind);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    return p;
  };
  const ribbon = build(RIBBON, LIGHT), sky = build(SKY, GLOW), found = new Map(), at = (p, n) => {
    if (!found.has(p)) found.set(p, {});
    return found.get(p)[n] ??= gl.getUniformLocation(p, n);
  };
  const strip = new Float32Array((STEPS + 1) * 4);
  for (let i = 0; i <= STEPS; i++) strip.set([i / STEPS, -1, i / STEPS, 1], i * 4);
  const shape = gl.createBuffer(), each = gl.createBuffer(), square = gl.createBuffer(), ribbons = gl.createVertexArray(), quad = gl.createVertexArray();
  gl.bindVertexArray(ribbons);
  gl.bindBuffer(gl.ARRAY_BUFFER, shape); gl.bufferData(gl.ARRAY_BUFFER, strip, gl.STATIC_DRAW);
  let a = gl.getAttribLocation(ribbon, 'at');
  gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, each);
  for (const [name, n, from] of [['where_', 4, 0], ['look', 4, 4], ['beat', 3, 8]]) {
    a = gl.getAttribLocation(ribbon, name);
    gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, n, gl.FLOAT, false, FLOATS * 4, from * 4); gl.vertexAttribDivisor(a, 1);
  }
  gl.bindVertexArray(quad);
  gl.bindBuffer(gl.ARRAY_BUFFER, square); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  a = gl.getAttribLocation(sky, 'at');
  gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);

  function fit() {
    const k = Math.min(devicePixelRatio || 1, 1.5);
    W = canvas.clientWidth; H = canvas.clientHeight;
    const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const m = document.querySelector('.meter');       // the road starts just under the numbers
    skyline = Math.min(m.offsetTop + m.offsetHeight + 34, H - 120);
    horizon ||= skyline;
    kick();
  }

  // cars: [{ id, tool, n: agents, rate: $/hour }]; pace 0..1 is the whole road's speed.
  function set(cars, pace) {
    wanted = still.matches ? 0 : pace;
    const top = Math.max(...cars.map(c => c.rate), .01), seen = new Set(), list = [];
    cars.forEach((c, k) => {
      for (let i = 0; i < Math.min(c.n, 40); i++) list.push([c, k, i]);
    });
    // Sessions keep together, two lanes apart; the whole group is centred on the road.
    const gap = Math.min(3.1, 58 / Math.max(list.length, 1)), width = list.length + (cars.length - 1) * 1.2;
    list.forEach(([c, k, i], j) => {
      const id = c.id + ':' + i, seed = Math.abs(Math.sin((j + 1) * 78.233 + k * 12.9) * 43758.5) % 1;
      let l = lights.get(id);
      if (!l) {
        const base = HUES[c.tool] || [.9, .9, .9], t = [0, .28, -.18, .42][k % 4];     // sessions of one tool differ a little
        lights.set(id, l = { group: c.id, on: 0, driven: seed * 400, gap: 62 + seed * 60, tail: 26 + seed * 30, high: .55 + seed * .5,
          rgb: base.map((v, q) => t > 0 ? v + (1 - v) * t : v * (1 + t * [0, 1, 1][q])) });
        l.x = null;
      }
      l.goal = (j + k * 1.2 - (width - 1) / 2) * gap + (seed - .5) * .5;
      l.x ??= l.goal;
      l.pace = .55 + .9 * Math.sqrt(c.rate / top);
      l.want = 1;
      seen.add(id);
    });
    for (const [id, l] of lights) if (!seen.has(id)) l.want = 0;
    kick();
  }

  function frame(now) {
    raf = 0;
    if (now - last < 15) { raf = requestAnimationFrame(frame); return; }    // 60 a second is plenty, also on a 144 Hz screen
    const dt = Math.min(.05, (now - last) / 1000 || .016);
    last = now; clock += dt;
    speed += (wanted - speed) * (1 - Math.exp(-dt * 1.1));
    const ease = 1 - Math.exp(-dt * 2.4), mix = [0, 0, 0];
    let lit = 0, n = 0;
    if (out.length < lights.size * 4 * FLOATS) out = new Float32Array(lights.size * 8 * FLOATS);
    for (const [id, l] of lights) {
      const dim = focus && focus !== l.group ? .1 : 1;
      l.on += ((l.want * dim) - l.on) * ease;
      if (!l.want && l.on < .01) { lights.delete(id); continue; }
      l.x += (l.goal - l.x) * ease * .5;
      l.driven += dt * speed * l.pace * 78;
      lit += l.on;
      for (let q = 0; q < 3; q++) mix[q] += l.rgb[q] * l.on;
      const power = l.on * (.5 + .5 * Math.min(1, speed * 3));
      for (const side of [-.62, .62]) {
        out.set([l.x + side, l.high, .05, l.tail, l.rgb[0], l.rgb[1], l.rgb[2], power, l.driven, l.gap, 0], n); n += FLOATS;
        out.set([l.x + side, -l.high, .09, l.tail * .8, l.rgb[0], l.rgb[1], l.rgb[2], power * .3, l.driven, l.gap, 1], n); n += FLOATS;      // reflected in the wet road
      }
    }
    horizon += (skyline - horizon) * (still.matches ? 1 : 1 - Math.exp(-dt * 6));
    const k = 1 - Math.exp(-dt * 1.5), force = Math.min(1, .35 + lit / 26);
    for (let q = 0; q < 3; q++) warm[q] += ((lit > .01 ? mix[q] / lit : .5) - warm[q]) * k;
    warm[3] += ((lit > .01 ? force : .12) - warm[3]) * k;

    const focal = W * .42 + 160, near = Math.max(1.5, focal * (CAMERA - 1) / (H - horizon + 60));
    const bend = still.matches ? .0005 : .00062 * Math.sin(clock * .07 + .9);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(11 / 255, 11 / 255, 12 / 255, 1);   // the page's own background, so nothing needs blending with it
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    for (const p of [sky, ribbon]) {
      gl.useProgram(p);
      gl.uniform2f(at(p, 'size'), W, H);
      gl.uniform4f(at(p, 'view'), W / 2, horizon, focal, bend);
    }
    gl.uniform1f(at(ribbon, 'near'), near);
    gl.useProgram(sky); gl.uniform4f(at(sky, 'warm'), ...warm);
    gl.bindVertexArray(quad); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (n) {
      gl.useProgram(ribbon); gl.bindVertexArray(ribbons);
      gl.bindBuffer(gl.ARRAY_BUFFER, each); gl.bufferData(gl.ARRAY_BUFFER, out, gl.DYNAMIC_DRAW, 0, n);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (STEPS + 1) * 2, n / FLOATS);
    }
    // Sleep once the road is empty or stopped and everything has settled.
    const settled = [...lights.values()].every(l => Math.abs(l.want * (focus && focus !== l.group ? .1 : 1) - l.on) < .004 && Math.abs(l.goal - l.x) < .01);
    if (onScreen && (Math.abs(skyline - horizon) > .3 || speed > .002 || wanted > 0 || !settled || Math.abs(warm[3] - (lit > .01 ? force : .12)) > .004)) raf = requestAnimationFrame(frame);
  }
  function kick() {
    if (!raf && onScreen && W) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }
  const sized = new ResizeObserver(fit);
  sized.observe(canvas); sized.observe(document.querySelector('.meter'));
  new IntersectionObserver(e => { onScreen = e[e.length - 1].isIntersecting; kick(); }).observe(canvas);
  canvas.addEventListener('webglcontextlost', () => { canvas.hidden = true; });
  return { set, kick, focus(id) { focus = id; kick(); }, colour: id => { for (const l of lights.values()) if (l.group === id) return `rgb(${l.rgb.map(v => Math.round(v * 255))})`; } };
})();
