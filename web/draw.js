'use strict';
// Small drawing helpers. Names from logs only ever enter the page as text, never as markup.
const $ = id => document.getElementById(id);
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {}))
    k === 'style' ? e.style.cssText = v : k in e ? e[k] = v : e.setAttribute(k, v);
  e.append(...kids.filter(k => k != null));
  return e;
}
function svg(tag, attrs, ...kids) {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  e.append(...kids);
  return e;
}
const DAY = 864e5, COLORS = 8;
const color = i => `var(--c${i})`;
const calm = matchMedia('(prefers-reduced-motion:reduce)');

const money = v => v >= 1000 ? '$' + Math.round(v).toLocaleString('en-US') : v >= 100 ? '$' + v.toFixed(0)
  : v > 0 && v < .01 ? 'under 1¢' : '$' + v.toFixed(2);
const count = v => v >= 1e9 ? (v / 1e9).toFixed(v >= 1e11 ? 0 : 1) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(v >= 1e8 ? 0 : 1) + 'M'
  : v >= 1e4 ? Math.round(v / 1e3) + 'K' : Math.round(v).toLocaleString('en-US');
const times = v => v >= 20 ? Math.round(v) + '×' : v.toFixed(1) + '×';
const formats = new Map();                       // making a date format is slow, using one is not
const date = (t, o = { day: 'numeric', month: 'short' }) => {
  const k = JSON.stringify(o);
  if (!formats.has(k)) formats.set(k, new Intl.DateTimeFormat('en-GB', o));
  return formats.get(k).format(t);
};
const plural = (n, w) => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;
const midnight = t => new Date(t).setHours(0, 0, 0, 0);
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return +d; };

// ---- tooltip
function tip(ev, title, lines) {
  const t = $('tip');
  t.replaceChildren(el('div', {}, title), ...lines.map(([c, name, v]) =>
    el('div', {}, c ? el('u', { style: 'background:' + c }) : null, el('span', {}, name), el('b', {}, v))));
  t.hidden = false;
  const r = t.getBoundingClientRect();
  t.style.left = Math.max(8, ev.clientX + 18 + r.width > innerWidth ? ev.clientX - r.width - 18 : ev.clientX + 18) + 'px';
  t.style.top = Math.max(8, Math.min(innerHeight - r.height - 8, ev.clientY - r.height / 2)) + 'px';
}
const untip = () => { $('tip').hidden = true; };

// ---- the meter. It rolls like a real odometer: each wheel turns as the one to its right passes 9.
const meter = { shown: 0, target: 0, asMoney: true, shape: '', raf: 0 };
const meterText = v => meter.asMoney ? '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Math.floor(v).toLocaleString('en-US');
function paintMeter(v) {
  meter.shown = v;
  const o = $('odo'), units = Math.max(0, meter.asMoney ? v * 100 : v), s = meterText(Math.floor(units + 1e-6) / (meter.asMoney ? 100 : 1)), shape = s.replace(/\d/g, '0');
  if (shape !== meter.shape) {
    meter.shape = shape;
    const dot = s.lastIndexOf('.');
    o.replaceChildren(...[...s].map((c, i) => {
      const late = dot > 0 && i >= dot ? ' cents' : '';
      return /\d/.test(c) ? el('span', { className: 'drum' + late }, el('b', {}, ...[...'01234567890'].map(d => el('i', {}, d)))) : el('span', { className: late }, c);
    }));
    fitMeter();
  }
  let place = 1, below = 0;
  for (let i = o.children.length - 1; i >= 0; i--) {
    if (!o.children[i].classList.contains('drum')) continue;
    const digit = place === 1 ? units % 10 : Math.floor(units / place) % 10 + Math.max(0, below - 9);
    const drum = o.children[i], y = (-digit * 1.16).toFixed(4);
    if (drum.at !== y) {                          // most wheels stand still most of the time
      drum.at = y;
      drum.firstChild.style.transform = `translateY(${y}em)`;
      drum.classList.toggle('turning', digit % 1 > 1e-3);
    }
    below = digit; place *= 10;
  }
}
// As large as the window allows.
function fitMeter() {
  const o = $('odo'), room = o.parentElement.clientWidth - 2 * parseFloat(getComputedStyle(o.parentElement).paddingLeft);
  if (!fitMeter.done) {
    const probe = el('span', { style: 'position:absolute;visibility:hidden' });
    o.append(probe);
    o.style.fontSize = '200px';
    const widest = Math.max(...[...'0123456789'].map(c => { probe.textContent = c; return probe.getBoundingClientRect().width; }));
    probe.remove();
    if (widest) { o.style.setProperty('--dw', (widest / 200 + .004).toFixed(4) + 'em'); fitMeter.done = true; }
  }
  o.style.fontSize = '100px';
  const wide = o.getBoundingClientRect().width || 1;
  o.style.fontSize = Math.min(room / wide * 100, innerHeight * (document.body.classList.contains('replaying') ? .17 : .29), 280).toFixed(1) + 'px';
}
// Moves from what is showing to `value` over `ms`. Live updates take one refresh interval, so the
// meter keeps turning between two real readings instead of jumping.
function odometer(value, asMoney, ms) {
  if (asMoney !== meter.asMoney) { meter.asMoney = asMoney; meter.shown = value; }
  cancelAnimationFrame(meter.raf);
  meter.target = value;
  const done = () => { paintMeter(asMoney ? Math.round(value * 100) / 100 : Math.round(value)); $('odo').setAttribute('aria-label', meterText(value) + (asMoney ? '' : ' tokens')); };
  const from = meter.shown, t0 = performance.now();
  if (!ms || calm.matches || Math.abs(value - from) < .005) return done();
  const step = t => {
    const f = Math.min(1, Math.max(0, (t - t0) / ms));
    if (f >= 1) return done();
    paintMeter(from + (value - from) * (ms > 3000 ? f : 1 - (1 - f) ** 4));
    meter.raf = requestAnimationFrame(step);
  };
  meter.raf = requestAnimationFrame(step);
}
function glide(node, value, format) {
  const from = node.now ?? 0, t0 = performance.now();
  cancelAnimationFrame(node.raf);
  if (calm.matches || Math.abs(value - from) < .005) { node.now = value; node.textContent = format(value); return; }
  const step = t => {
    const f = Math.min(1, Math.max(0, (t - t0) / 1400));
    node.now = from + (value - from) * (1 - (1 - f) ** 3);
    node.textContent = format(node.now);
    if (f < 1) node.raf = requestAnimationFrame(step);
  };
  node.raf = requestAnimationFrame(step);
}
function nice(v) {
  const p = 10 ** Math.floor(Math.log10(v || 1));
  return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].map(k => k * p).find(k => k >= v);
}

// ---- stacked chart: columns per bucket, or areas for a running total
const chart = { geo: null };
function drawGrowth(b, fmt, running, pick) {
  const s = $('growth'), W = s.clientWidth, H = s.clientHeight, L = 58, R = 10, T = 14, B = 26;
  const n = b.start.length, x = i => L + (W - L - R) * i / n, bw = (W - L - R) / n;
  let vals = b.series.map(z => z.values);
  if (running) vals = vals.map(v => { let a = 0; return v.map(q => a += q); });
  const totals = b.start.map((_, i) => vals.reduce((a, v) => a + v[i], 0));
  const max = nice(Math.max(...totals, 0.01)), y = v => H - B - (H - T - B) * v / max;
  const kids = [];
  for (let k = 0; k <= 4; k++) {
    const v = max * k / 4, t = svg('text', { x: L - 9, y: y(v) + 4, 'text-anchor': 'end' });
    t.textContent = v ? fmt(v, true) : '0';
    kids.push(svg('path', { d: `M${L} ${y(v)}H${W - R}`, style: 'stroke:var(--line)' }), t);
  }
  let last = -99;
  b.start.forEach((t, i) => {
    const text = b.tick(t, i);
    if (!text || x(i) - last < 56 || x(i) > W - 40) return;
    last = x(i);
    const e = svg('text', { x: x(i), y: H - 7 });
    e.textContent = text;
    kids.push(e);
  });
  const g = svg('g', { 'clip-path': 'url(#reveal)' }), base = new Array(n).fill(0), gap = bw > 7 ? 2 : bw > 3 ? 1 : 0;
  vals.forEach((v, k) => {
    const c = b.series[k].color;
    if (running) {
      let up = '', down = '';
      v.forEach((q, i) => {
        up += `${i ? 'L' : 'M'}${x(i + 1)} ${y(base[i] + q)}`;
        down = `L${x(i + 1)} ${y(base[i])}` + down;
        base[i] += q;
      });
      if (n > 1) g.append(svg('path', { d: up + down + 'z', style: `fill:${c};stroke:var(--bg);stroke-width:1` }));
    } else {
      let d = '';
      v.forEach((q, i) => {
        const h = (H - T - B) * q / max;
        if (h > .2) d += `M${x(i)} ${y(base[i])}v${-Math.max(h - (h > 3 && k ? 1 : 0), .4)}h${bw - gap}v${Math.max(h - (h > 3 && k ? 1 : 0), .4)}z`;
        base[i] += q;
      });
      if (d) g.append(svg('path', { d, style: 'fill:' + c }));
    }
  });
  const clip = svg('rect', { x: 0, y: 0, width: W, height: H }), hair = svg('path', { style: 'stroke:var(--fg);stroke-width:1' });
  const sel = svg('rect', { y: T, height: H - T - B, width: 0, style: 'fill:var(--fg);opacity:.14' });
  s.replaceChildren(svg('defs', {}, svg('clipPath', { id: 'reveal' }, clip)), ...kids, sel, g, hair);
  s.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const index = ev => Math.max(0, Math.min(n - 1, Math.floor((ev.clientX - s.getBoundingClientRect().left - L) / bw)));
  let from = null, cur = -1;
  chart.held = () => from != null;
  const show = (i, ev) => {
    cur = i;
    hair.setAttribute('d', `M${x(i) + bw / 2} ${T}V${H - B}`);
    const rows = b.series.map((z, k) => [z.color, z.name, vals[k][i]]).filter(r => r[2] > 0).reverse();
    tip(ev, b.label(b.start[i]), [...rows.slice(0, 10).map(r => [r[0], r[1], fmt(r[2])]), [null, 'Total', fmt(totals[i])]]);
  };
  const hide = () => { untip(); hair.setAttribute('d', ''); };
  s.onpointermove = ev => {
    const i = index(ev);
    if (from != null) {
      sel.setAttribute('x', x(Math.min(from, i)));
      sel.setAttribute('width', bw * (Math.abs(i - from) + 1));
    }
    show(i, ev);
  };
  s.onpointerdown = ev => { if (ev.pointerType !== 'touch') { from = index(ev); s.setPointerCapture(ev.pointerId); } };
  s.onpointerup = ev => {
    const i = index(ev), a = from;
    from = null;
    sel.setAttribute('width', 0);
    if (a != null && a !== i) pick(b.start[Math.min(a, i)], b.start[Math.max(a, i) + 1] ?? b.end);
  };
  s.onpointercancel = () => { from = null; sel.setAttribute('width', 0); };
  s.onpointerleave = s.onblur = hide;
  s.onkeydown = ev => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    const i = Math.max(0, Math.min(n - 1, cur < 0 ? n - 1 : cur + (ev.key === 'ArrowLeft' ? -1 : 1))), r = s.getBoundingClientRect();
    show(i, { clientX: r.left + x(i), clientY: r.top + H / 2 });
  };
  chart.geo = { clip, x, W, H, n };
}

// ---- receipt, drawn on a canvas so what you see is what you save
function drawReceipt(r) {
  const c = $('paper'), W = 380, P = 26, rows = r.lines.length, H = 356 + rows * 38 + r.extra.length * 24, k = 2;
  c.width = W * k; c.height = H * k; c.style.width = W + 'px';
  const g = c.getContext('2d');
  g.scale(k, k);
  g.fillStyle = '#fbf9f2';
  g.beginPath(); g.moveTo(0, 8);
  for (let x = 0; x < W; x += 10) { g.lineTo(x + 5, 0); g.lineTo(x + 10, 8); }
  g.lineTo(W, H - 8);
  for (let x = W; x > 0; x -= 10) { g.lineTo(x - 5, H); g.lineTo(x - 10, H - 8); }
  g.fill();
  g.fillStyle = '#1b1a16';
  const mono = (s, w = 400) => { g.font = `${w} ${s}px "Cascadia Mono",Consolas,monospace`; };
  const mid = (t, y) => { g.textAlign = 'center'; g.fillText(t, W / 2, y); };
  const pair = (a, b, y) => {
    g.textAlign = 'right'; g.fillText(b, W - P, y);
    const room = W - 2 * P - g.measureText(b).width - 12;
    while (g.measureText(a).width > room) a = a.slice(0, -2) + '…';
    g.textAlign = 'left'; g.fillText(a, P, y);
  };
  const rule = y => { g.setLineDash([4, 4]); g.beginPath(); g.moveTo(P, y); g.lineTo(W - P, y); g.strokeStyle = '#1b1a16'; g.stroke(); g.setLineDash([]); };
  g.font = '700 34px Bahnschrift,sans-serif'; mid('METERHEAD', 52);
  mono(13); mid(r.period, 78); mid(r.sub, 97); rule(114);
  let y = 138;
  for (const [name, note, v] of r.lines) {
    mono(14); pair(name, v, y); mono(12); g.fillStyle = '#6a665a'; g.textAlign = 'left'; g.fillText(note, P, y + 16); g.fillStyle = '#1b1a16';
    y += 38;
  }
  rule(y - 8); y += 26;
  g.font = '700 30px Bahnschrift,sans-serif'; pair('TOTAL', r.total, y); y += 30;
  mono(13);
  for (const [a, b] of r.extra) { pair(a, b, y); y += 24; }
  rule(y); y += 30;
  mono(14, 600); mid(r.verdict, y); y += 22;
  mono(12); mid('API list price estimate, not a bill', y); y += 20;
  let x = P + 14, seed = r.seed;
  while (x < W - P - 14) { seed = (seed * 1103515245 + 12345) % 2147483648; const w = 1 + seed % 4; g.fillRect(x, y, w, 46); x += w + 1 + (seed >> 5) % 4; }
}
