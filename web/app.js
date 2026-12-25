'use strict';
const TOOLS = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', opencode: 'OpenCode', grok: 'Grok', hermes: 'Hermes' };
const ORDER = Object.keys(TOOLS);
const S = { range: 'all', from: 0, to: 0, off: new Set(), measure: 'cost', group: 'tool', view: 'per', tab: 'sessions', sort: 'cost', desc: true,
  shown: 25, find: '', focus: null, settings: { live: true }, plans: {}, whatif: {} };   // plan prices live in this window only, never on disk
let D = null, R = [], F = [], running = [], replaying = false;

const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? { signal: AbortSignal.timeout(30000) } : { method: 'POST', headers: { 'X-Meterhead': '1' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw Error(j.error || r.statusText);
  return j;
};
const sum = (a, f) => { let t = 0; for (const x of a) t += f(x); return t; };
const val = r => S.measure === 'cost' ? r.cost : r.tokens;
const fmt = (v, axis) => S.measure === 'cost' ? (axis && v >= 1e4 ? '$' + count(v) : money(v)) : count(v);
const toolName = t => TOOLS[t] || t;
const modelName = n => n.split('/').pop().replace(/(-contributor)?[-:]free$/, ' (free)').replace(/^claude-(\w+)-(\d+)-(\d+)/, (_, a, b, c) => `Claude ${a[0].toUpperCase() + a.slice(1)} ${b}.${c}`)
  .replace(/^gpt-([\d.]+)(?:-(\w))?/, (_, v, c) => 'GPT-' + v + (c ? ' ' + c.toUpperCase() : '')).replace(/^gemini-(\d+)-(\w+)-control$/, 'gemini-$1-$2').replace(/^gemini-(\d+)-(\w)/, (_, a, b) => `Gemini ${a} ${b.toUpperCase()}`)
  .replace(/^grok-/, 'Grok ').replace(/^Claude (.*)-(low|medium|high|xhigh|max)$/, 'Claude $1');

// ---------------------------------------------------------------- data in
function ingest(d) {
  if (d.cut && D) {
    d.rows = D.rows.filter(r => r[0] < d.cut).concat(d.rows);
    d.slots = D.slots.filter(s => s[0] < d.cut * 6).concat(d.slots);
    d.threads = { ...D.threads, ...d.threads };
  }
  if (!d.cut) S.whatif = {};
  D = d;
  R = d.rows.map(r => {
    const th = d.threads[r[1]], t = r[0] * 36e5, when = new Date(t);
    return { t, day: midnight(t), hod: when.getHours(), dow: (when.getDay() + 6) % 7, root: r[1], tool: th[0], project: th[1], raw: r[2],
      model: modelName(d.models[r[2]][0]), calls: r[3], fresh: r[4], read: r[5], write: r[6], out: r[7], think: r[8],
      cIn: r[9], cRead: r[10], cWrite: r[11], cOut: r[12], saved: r[13], effort: r[14], cost: r[9] + r[10] + r[11] + r[12], tokens: r[4] + r[5] + r[6] + r[7] };
  }).sort((a, b) => a.t - b.t);
  // Colours belong to a model or project for good, whatever is filtered.
  D.rank = {};
  for (const k of ['model', 'project']) {
    const t = {};
    for (const r of R) t[r[k]] = (t[r[k]] || 0) + r.cost + r.tokens * 1e-12;
    D.rank[k] = Object.keys(t).sort((a, b) => t[b] - t[a]);
  }
  D.modelTool = {};
  for (const r of R) D.modelTool[r.model] ??= r.tool;
}
const hue = (kind, name) => {
  const i = kind === 'tool' ? ORDER.indexOf(name) : D.rank[kind].indexOf(name);
  return color(i < 0 || i > 6 ? COLORS - 1 : i);
};
const keep = (r, skipRange) => !S.off.has(r.tool) && (!S.focus || r[S.focus.kind] === S.focus.key) && (skipRange || (r.t >= S.from && r.t < S.to));

function setRange(id, from, to) {
  const end = addDays(midnight(Date.now()), 1), first = R.length ? R[0].day : midnight(Date.now());
  S.range = id;
  if (id === 'custom') { S.from = from; S.to = to; } else {
    S.to = end;
    S.from = id === 'all' ? first : addDays(end, -id);
  }
}

// ---------------------------------------------------------------- getting around
// Every zoom and filter is a step in the window's history, so the Back button, Esc, Alt+Left and
// a mouse's back button all undo it.
const PRESETS = { 1: 'today', 7: 'the last 7 days', 30: 'the last 30 days', 90: 'the last 90 days', all: 'all time' };
const here = () => ({ range: S.range, from: S.from, to: S.to, focus: S.focus });
const named = v => v.focus ? v.focus.label : v.range !== 'custom' ? PRESETS[v.range] : addDays(v.from, 1) >= v.to ? date(v.from) : `${date(v.from)} to ${date(v.to - 1)}`;
const zoomed = () => !!S.focus || S.range === 'custom';
function go(change) {
  history.pushState({ view: { ...here(), ...change }, depth: (history.state?.depth || 0) + 1, back: named(here()) }, '');
  arrive();
}
function arrive() {
  const v = history.state?.view || { range: 'all', focus: null };
  S.focus = v.focus;
  setRange(v.range, v.from, v.to);
  untip();
  render();
}
function back() {
  if (history.state?.depth) return history.back();
  history.replaceState(null, '');
  arrive();
}
onpopstate = () => { if (replaying) replaying = 'stop'; else arrive(); };
for (const b of document.querySelectorAll('.back')) b.onclick = back;
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && zoomed() && !replaying && !document.querySelector('dialog[open]') && !ev.target.matches('input,select')) back();
});

// ---------------------------------------------------------------- controls
function seg(id, options, current, pick) {
  $(id).replaceChildren(...options.map(([k, label]) => {
    const b = el('button', { type: 'button' }, label);
    b.setAttribute('aria-pressed', String(k === current()));
    b.onclick = () => { pick(k); seg(id, options, current, pick); };
    return b;
  }));
}
function controls() {
  seg('ranges', [[1, 'Today'], [7, '7 days'], [30, '30 days'], [90, '90 days'], ['all', 'All time']], () => S.range, k => go({ range: k }));
  seg('measure', [['cost', 'Dollars'], ['tokens', 'Tokens']], () => S.measure, k => { S.measure = k; render(); });
  seg('group', [['tool', 'Tool'], ['model', 'Model'], ['project', 'Project']], () => S.group, k => { S.group = k; growth(); });
  seg('view', [['per', 'Per day'], ['sum', 'Running total']], () => S.view, k => { S.view = k; growth(); });
  seg('tab', [['sessions', 'Sessions'], ['project', 'Projects'], ['model', 'Models'], ['day', 'Days']], () => S.tab,
    k => { S.tab = k; S.shown = 25; S.sort = k === 'day' ? 'last' : 'cost'; S.desc = true; table(); });
  const have = ORDER.filter(t => R.some(r => r.tool === t));
  $('tools').replaceChildren(...have.map(t => {
    const b = el('button', { type: 'button', title: 'Show or hide ' + toolName(t) }, el('i', { style: 'background:' + hue('tool', t) }), toolName(t));
    b.setAttribute('aria-pressed', String(!S.off.has(t)));
    b.onclick = () => {
      S.off.has(t) ? S.off.delete(t) : S.off.add(t);
      if (S.off.size >= have.length) S.off.clear();
      render();
    };
    return b;
  }));
  for (const b of document.querySelectorAll('.back')) {
    b.hidden = !zoomed();
    b.title = 'Back to ' + (history.state?.back || 'all time') + ' (Esc)';
    b.textContent = b.closest('.controls') ? '← Back' : '← Back to ' + (history.state?.back || 'all time');
  }
}
function focusOn(kind, key, label) {
  go({ focus: S.focus?.kind === kind && S.focus.key === key ? null : { kind, key, label } });
  $('controls').scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth' });
}

// ---------------------------------------------------------------- sections
function render(live) {
  if (!D) return;
  F = R.filter(r => keep(r));
  controls(); total(live); now();
  for (const p of PARTS) if (!live || (p.seen && !(p.draw === growth && chart.held?.()))) { p.stale = false; p.draw(); } else p.stale = true;
}
// A live update only redraws what is on screen. The rest catches up as it scrolls into view.
const PARTS = [[growth, 'growth'], [reign, 'reign'], [efforts, 'effortBox'], [pay, 'pay'], [whatif, 'what'], [records, 'records'], [rhythm, 'rhythm'], [split, 'split'], [table, 'table']]
  .map(([draw, id]) => ({ draw, seen: false, stale: false, box: $(id).closest('section') }));
const watcher = new IntersectionObserver(list => {
  for (const e of list) for (const p of PARTS) if (p.box === e.target) {
    p.seen = e.isIntersecting;
    if (p.seen && p.stale && !replaying) { p.stale = false; p.draw(); }
  }
}, { rootMargin: '200px' });
for (const box of new Set(PARTS.map(p => p.box))) watcher.observe(box);

const span = () => S.range === 1 ? 'today' : S.range === 'all' ? `since ${date(S.from)}` : S.range === 'custom'
  ? (addDays(S.from, 1) >= S.to ? 'on ' + date(S.from) : `from ${date(S.from)} to ${date(S.to - 1)}`) : `in the last ${S.range} days`;

function total(live) {
  if (replaying) return;
  const cost = sum(F, r => r.cost), tokens = sum(F, r => r.tokens), free = sum(F.filter(r => !D.models[r.raw][2]), r => r.tokens);
  $('lead').textContent = (S.focus ? S.focus.label + ', ' : '') + (S.measure === 'cost' ? `${count(tokens)} tokens ${span()}, at API prices` : `tokens ${span()}, worth ${money(cost)} at API prices`)
    + (free > tokens * .05 ? `. ${count(free)} of them have no public price` : '');
  const value = S.measure === 'cost' ? cost : tokens;
  odometer(value, S.measure === 'cost', live && Math.abs(value - meter.shown) < value * .003 ? 5000 : 1300);
}

function buckets() {
  const days = Math.round((S.to - S.from) / DAY), W = $('growth').clientWidth - 70, start = [];
  let of, label, tick, mode;
  if (days <= 2) {
    mode = 'hour';
    for (let t = S.from; t < Math.min(S.to, Date.now()); t += 36e5) start.push(t);
    label = t => new Date(t).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    tick = t => new Date(t).getHours() % 3 ? '' : new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    of = r => r.t;
  } else {
    mode = W / days < 3.6 ? 'week' : 'day';
    let t = S.from;
    if (mode === 'week') t = addDays(t, -((new Date(t).getDay() + 6) % 7));
    for (; t < S.to; t = addDays(t, mode === 'week' ? 7 : 1)) start.push(t);
    label = t => (mode === 'week' ? 'Week of ' : '') + date(t, { weekday: mode === 'week' ? undefined : 'short', day: 'numeric', month: 'short' });
    let month = -1;
    tick = days > 62 ? (t, i) => { const m = new Date(t).getMonth(); if (i && m === month) return ''; month = m; return date(t, { month: 'short' }); } : t => date(t);
    of = mode === 'week' ? r => addDays(r.day, -r.dow) : r => r.day;
  }
  const at = new Map(start.map((t, i) => [t, i]));
  return { start, label, tick, mode, end: S.to, index: r => at.get(of(r)) };
}

function growth() {
  if (!D) return;
  const b = buckets(), kind = S.group, map = new Map(), top = kind === 'tool' ? ORDER : D.rank[kind].slice(0, 7);
  for (const r of F) {
    const k = top.includes(r[kind]) ? r[kind] : 'Everything else', i = b.index(r);
    if (i === undefined) continue;
    if (!map.has(k)) map.set(k, new Array(b.start.length).fill(0));
    map.get(k)[i] += val(r);
  }
  b.series = [...top, 'Everything else'].filter(k => map.has(k)).map(k => ({ name: kind === 'tool' ? toolName(k) : k, color: hue(kind, k), values: map.get(k) }));
  drawGrowth(b, fmt, S.view === 'sum', (from, to) => go({ range: 'custom', from, to }));
  $('legend').replaceChildren(...b.series.map(s => el('span', {}, el('i', { style: 'background:' + s.color }), s.name)));
  $('view').firstChild.textContent = { hour: 'Per hour', day: 'Per day', week: 'Per week' }[b.mode];
  $('growthTitle').textContent = headline();
}
function headline() {
  if (!F.length) return 'Nothing recorded for this selection';
  const what = S.measure === 'cost' ? 'Your burn' : 'Your token use', len = S.to - S.from;
  if (S.range === 'all') {
    const m = {};
    const month = {};                             // first of the month for each day, so years stay apart
    for (const r of F) { const k = month[r.day] ??= new Date(r.day).setDate(1); m[k] = (m[k] || 0) + val(r); }
    const [top, most] = best(m) || [S.to - 1, 0], year = new Date(+top).getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
    return `${date(+top, { month: 'long', year })} is your biggest month so far, at ${fmt(most)}`;
  }
  const before = sum(R.filter(r => keep(r, true) && r.t >= S.from - len && r.t < S.from), val), now = sum(F, val);
  if (!before || S.range === 'custom') return `${fmt(now)} ${span()}`;
  if (S.range === 1) return `${fmt(now)} so far today, against ${fmt(before)} for all of yesterday`;
  const k = now / before;
  return k > 1.05 ? `${what} is up ${k >= 2 ? times(k) : Math.round((k - 1) * 100) + '%'} on the ${S.range} days before`
    : k < .95 ? `${what} is down ${Math.round((1 - k) * 100)}% on the ${S.range} days before` : `${what} is steady against the ${S.range} days before`;
}

function reign() {
  const rows = R.filter(r => keep(r, true) && val(r) > 0), box = $('reign');
  const week = r => addDays(r.day, -r.dow);
  if (!rows.length) { $('reignTitle').textContent = 'No models to show'; return box.replaceChildren(); }
  const weeks = [];
  for (let t = week(rows[0]); t <= Date.now(); t = addDays(t, 7)) weeks.push(t);
  const at = new Map(weeks.map((t, i) => [t, i])), tot = weeks.map(() => 0), M = {};
  for (const r of rows) {
    const i = at.get(week(r)), m = M[r.model] ??= { v: weeks.map(() => 0), sum: 0, first: r.t, last: r.t };
    m.v[i] += val(r); m.sum += val(r); m.last = r.t; tot[i] += val(r);
  }
  const lead = weeks.map((_, i) => Object.keys(M).reduce((a, k) => M[k].v[i] > (a ? M[a].v[i] : 0) ? k : a, null));
  const names = Object.keys(M).sort((a, b) => M[b].sum - M[a].sum).slice(0, 12).sort((a, b) => M[a].first - M[b].first);
  const now = [...lead].reverse().find(Boolean);
  let reigned = 0;
  for (let i = lead.length - 1; i >= 0 && (lead[i] === now || !lead[i]); i--) reigned += lead[i] ? 1 : 0;
  $('reignTitle').textContent = `${now} leads${reigned > 1 ? `, ${reigned} weeks running` : ' this week'}`;
  const n = weeks.length, months = el('div', { className: 'months' });
  let prev = -1, lastX = -9;
  weeks.forEach((t, i) => {
    const end = t + 6 * DAY, m = new Date(end).getMonth(), x = i / n * 100;
    if (m !== prev && x - lastX > 7) { months.append(el('span', { style: `left:${x}%` }, date(end, { month: 'short' }))); lastX = x; }
    prev = m;
  });
  box.replaceChildren(months, ...names.map(k => {
    const m = M[k], c = hue('tool', D.modelTool[k]);
    const s = svg('svg', { viewBox: `0 0 ${n} 36`, preserveAspectRatio: 'none', 'aria-hidden': 'true' }, svg('path', { d: `M0 35.5H${n}`, style: 'stroke:var(--line)' }));
    m.v.forEach((v, i) => {
      if (v) s.append(svg('rect', { x: i + .06, width: .88, y: 35 - 34 * v / tot[i], height: 34 * v / tot[i], style: `fill:${c};opacity:${lead[i] === k ? 1 : .38}` }));
    });
    const b = el('button', { type: 'button' }, el('span', {}, el('b', {}, k), el('span', { className: 'quiet' }, `${date(m.first)} to ${Date.now() - m.last < 3 * DAY ? 'now' : date(m.last)}`)), s, el('em', {}, fmt(m.sum)));
    s.onpointermove = ev => {
      const r = s.getBoundingClientRect(), i = Math.min(n - 1, Math.max(0, Math.floor((ev.clientX - r.left) / r.width * n)));
      tip(ev, 'Week of ' + date(weeks[i]), [[c, k, fmt(m.v[i])], [null, 'Share of the week', tot[i] ? Math.round(m.v[i] / tot[i] * 100) + '%' : 'none']]);
    };
    s.onpointerleave = untip;
    b.onclick = () => focusOn('model', k, k);
    return b;
  }));
}

// Each plan is counted from the first use in range to the end of the range, by the day.
function plans() {
  return ORDER.filter(t => F.some(r => r.tool === t)).map(t => {
    const mine = F.filter(r => r.tool === t), price = S.plans[t] || 0;
    const days = Math.max(1, Math.round((Math.min(S.to, addDays(midnight(Date.now()), 1)) - mine[0].day) / DAY));
    return { t, worth: sum(mine, r => r.cost), price, paid: price * days / 30.44 };
  });
}
function pay() {
  const box = $('pay');
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  const list = plans(), set = list.filter(p => p.paid), paid = sum(set, p => p.paid), worth = sum(set, p => p.worth);
  $('payTitle').textContent = !set.length ? 'Is the subscription worth it?' : worth >= paid ? `Your subscriptions have paid off ${times(worth / paid)} over` : `Your subscriptions are ${Math.round(worth / paid * 100)}% paid off`;
  box.replaceChildren(el('p', { className: 'sub' }, set.length ? `About ${money(paid)} in plan fees bought ${money(worth)} of usage at API prices, ${span()}.`
    : 'Enter what you pay each month and see how many times over you have earned it back. Prices are not saved, and clear when you close the window.'),
  ...list.map(p => {
    const input = el('input', { type: 'number', min: 0, step: 1, value: p.price || '', placeholder: '0', autocomplete: 'off', id: 'plan-' + p.t });
    input.onchange = () => {
      S.plans[p.t] = Math.max(0, +input.value || 0);
      input.blur();
      pay();
    };
    return el('div', { className: 'plan' }, el('label', { htmlFor: 'plan-' + p.t }, toolName(p.t), el('span', { className: 'quiet' }, `  worth ${money(p.worth)}`)),
      el('span', {}, '$ ', input, ' a month'), el('b', {}, p.paid ? times(p.worth / p.paid) : ''));
  }));
}

let whatSeen = false;        // repricing everything takes seconds, so wait until it is on screen
new IntersectionObserver((e, o) => { if (e.some(x => x.isIntersecting)) { whatSeen = true; o.disconnect(); if (D) whatif(); } }, { rootMargin: '300px' }).observe($('what'));
async function whatif() {
  if (!whatSeen) return;
  const sel = $('what'), used = {};
  for (const r of R) if (D.models[r.raw][2]) used[r.model] ??= D.models[r.raw][0];
  const names = D.rank.model.filter(m => used[m]);
  if (sel.children.length !== names.length) {
    const old = sel.value;
    sel.replaceChildren(...names.map(m => el('option', { value: used[m] }, m)));
    sel.value = old || used[names[Math.min(1, names.length - 1)]];
  }
  // The whole history is repriced once per model; live updates only redo the last two days.
  const id = sel.value, version = D.version, have = S.whatif;
  if (have.id !== id || have.version !== version) {
    if (whatif.asking === id) return;                       // already on its way, and it redraws when it lands
    whatif.asking = id;
    const recent = have.id === id;
    if (!recent) $('whatOut').classList.add('busy');
    let got;
    try { got = await api('/api/whatif?model=' + encodeURIComponent(id) + (recent ? '&since=1' : '')); } catch (e) { return fail(e); } finally { if (whatif.asking === id) whatif.asking = null; }
    if (sel.value !== id) return;
    S.whatif = { id, version, cost: recent ? Object.assign(have.cost, got) : got };
  }
  $('whatOut').classList.remove('busy');
  const w = S.whatif.cost, rows = F.filter(r => D.models[r.raw][2]), was = sum(rows, r => r.cost);
  const would = sum(rows, r => w[`${r.t / 36e5}_${r.root}_${r.raw}_${r.effort || ''}`] || 0), max = Math.max(was, would, .01), name = sel.selectedOptions[0].textContent;
  $('whatTitle').textContent = would > was * 1.02 ? `All on ${name}, the bill would be ${times(would / (was || 1))} as high` : would < was * .98 ? `All on ${name}, you'd knock ${Math.round((1 - would / was) * 100)}% off the bill` : `All on ${name}, the bill would barely move`;
  $('whatOut').replaceChildren(bars([['What you actually used', was, 'var(--c7)'], ['Everything on ' + name, would, 'var(--hot)']], max, money),
    el('p', { className: 'quiet', style: 'margin-top:12px' }, 'Same tokens, different price list. A different model would really have used more or fewer tokens.'));
}
$('what').onchange = whatif;

const bars = (list, max, f) => el('div', { className: 'bars' }, ...list.map(([name, v, c, note]) =>
  el('div', { className: 'bar' }, el('p', {}, el('span', {}, name, note ? el('span', { className: 'quiet' }, '  ' + note) : null), el('b', {}, f(v))), el('div', { style: `width:${v / max * 100}%;background:${c}` }))));

const best = (m, f = x => x) => Object.entries(m).reduce((a, [k, v]) => f(v) > (a ? f(a[1]) : 0) ? [k, v] : a, null);
const tally = (rows, k, v) => { const o = {}; for (const r of rows) { const q = typeof k === 'string' ? r[k] : k(r); o[q] = (o[q] || 0) + v(r); } return o; };

function slots(from, to) { return D.slots.filter(s => !S.off.has(s[1]) && s[0] * 6e5 >= from && s[0] * 6e5 < to); }
// ---- reasoning levels, one model at a time: comparing levels across models would mix up their prices
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
function efforts() {
  const M = {}, rank = e => { const i = LEVELS.indexOf(e); return i < 0 ? LEVELS.length : i; };
  for (const r of F) {
    if (!r.effort || !D.models[r.raw][2]) continue;
    const g = (M[r.model] ??= {})[r.effort] ??= { calls: 0, cost: 0, think: 0, out: 0 };
    for (const k in g) g[k] += r[k];
  }
  const calls = m => sum(Object.values(M[m]), g => g.calls), names = Object.keys(M).sort((a, b) => (Object.keys(M[b]).length > 1) - (Object.keys(M[a]).length > 1) || calls(b) - calls(a));
  $('effortBox').hidden = !names.length;
  if (!names.length) return;
  const sel = $('effortModel'), old = sel.value;
  if (sel.dataset.names !== names.join()) { sel.dataset.names = names.join(); sel.replaceChildren(...names.map(m => el('option', { value: m }, m))); }
  sel.value = names.includes(old) ? old : names[0];
  const list = Object.entries(M[sel.value]).sort((a, b) => rank(a[0]) - rank(b[0])), per = g => g.cost / g.calls, max = Math.max(...list.map(([, g]) => per(g)), 1e-9);
  const sure = list.filter(([e, g]) => g.calls >= 50 && LEVELS.includes(e)), [a, b] = [sure[0], sure.at(-1)];
  const x = a && a !== b ? per(b[1]) / per(a[1]) : 0;
  $('effortTitle').textContent = !x ? `${sel.value} by reasoning level` : x > 1.05 ? `${sel.value}: a call on ${b[0]} costs ${times(x)} as much as on ${a[0]}` : x < .95 ? `${sel.value}: a call on ${b[0]} costs ${Math.round((1 - x) * 100)}% less than on ${a[0]}` : `${sel.value}: a call on ${b[0]} costs about the same as on ${a[0]}`;
  const cents = v => v < 1 ? (v * 100).toFixed(1) + '¢' : money(v);
  $('efforts').replaceChildren(el('thead', {}, el('tr', {}, ...['Level', 'Cost per call', 'Thinking per call', 'Output per call', 'Calls', 'Total cost'].map(h => el('th', {}, h)))),
    el('tbody', {}, ...list.map(([e, g]) => el('tr', {}, el('td', {}, e, g.calls < 50 ? el('span', { className: 'quiet' }, '  few calls') : ''),
      el('td', {}, el('span', { className: 'level' }, el('u', { style: `width:${per(g) / max * 100}%` })), el('span', { className: 'cents-each' }, cents(per(g)))),
      ...[count(g.think / g.calls), count(g.out / g.calls), count(g.calls), money(g.cost)].map(t => el('td', {}, t))))));
}
$('effortModel').onchange = efforts;

function records() {
  const out = [], add = (big, name, note) => out.push(el('div', {}, el('b', {}, big), el('span', {}, name), el('small', {}, note)));
  const day = best(tally(F, 'day', val)), hour = best(tally(F, 't', val)), ride = best(tally(F, 'root', val));
  if (!day) return $('records').replaceChildren(el('p', { className: 'quiet' }, 'Nothing recorded for this selection.'));
  add(fmt(day[1]), 'Biggest day', date(+day[0], { weekday: 'long', day: 'numeric', month: 'long' }));
  add(fmt(hour[1]), 'Fastest hour', new Date(+hour[0]).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  const th = D.threads[ride[0]];
  add(fmt(ride[1]), S.measure === 'cost' ? 'Priciest session' : 'Longest session', `${th[2] || 'Untitled'}, ${toolName(th[0])}`);
  if (!S.focus) {
    const at = {};
    for (const s of slots(S.from, S.to)) at[s[0]] = (at[s[0]] || 0) + s[2];
    const p = best(at), hours = Object.keys(at).length / 6;
    if (p) add(plural(p[1], 'agent'), 'Most running at once', new Date(p[0] * 6e5).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ', within 10 minutes');
    if (hours) add(money(sum(F, r => r.cost) / hours), 'Average working hour', `${Math.round(hours).toLocaleString('en-US')} hours with something running`);
  }
  const days = [...new Set(F.map(r => r.day))].sort((a, b) => a - b);
  let run = 0, top = 0, end = 0;
  days.forEach((d, i) => { run = i && addDays(days[i - 1], 1) === d ? run + 1 : 1; if (run > top) { top = run; end = d; } });
  add(plural(top, 'day'), 'Longest streak', top > 1 ? `${date(addDays(end, 1 - top))} to ${date(end)}` : date(end));
  const wrote = sum(F, r => r.out), novels = wrote * .75 / 9e4;
  add(novels >= 1 ? plural(Math.round(novels), 'novel') : 'Under one novel', 'Written for you', `${count(wrote)} output tokens, thinking included`);
  const saved = sum(F, r => r.saved);
  add(money(saved), 'Knocked off by caching', 'compared with paying full input price every time');
  $('records').replaceChildren(...out);
}

function rhythm() {
  const g = tally(F, r => r.dow * 24 + r.hod, val), max = Math.max(...Object.values(g), 0), names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const kids = [el('span')];
  for (let h = 0; h < 24; h++) kids.push(el('span', { style: h % 6 ? '' : 'width:0' }, h % 6 ? '' : String(h).padStart(2, '0')));
  names.forEach((n, d) => {
    kids.push(el('span', {}, n));
    for (let h = 0; h < 24; h++) {
      const v = g[d * 24 + h] || 0, c = el('i', { style: v ? `background:color-mix(in oklab,var(--hot) ${Math.round(5 + 95 * v / max)}%,#1a1917)` : '' });
      c.onpointermove = ev => tip(ev, `${n}, ${String(h).padStart(2, '0')}:00 to ${String((h + 1) % 24).padStart(2, '0')}:00`, [[null, S.measure === 'cost' ? 'Cost' : 'Tokens', fmt(v)]]);
      c.onpointerleave = untip;
      kids.push(c);
    }
  });
  const h = best(tally(F, 'hod', val)), night = sum(F.filter(r => r.hod < 6), val) / (sum(F, val) || 1);
  $('rhythmTitle').textContent = !h ? 'When you work' : `Your peak hour is ${String(h[0]).padStart(2, '0')}:00${night > .15 ? `, and ${Math.round(night * 100)}% happens after midnight` : ''}`;
  $('rhythm').replaceChildren(el('div', { className: 'heat' }, ...kids));
}

function split() {
  const c = S.measure === 'cost', parts = [
    ['Cache reads', c ? 'cRead' : 'read', 'context it already had'], ['Cache writes', c ? 'cWrite' : 'write', 'context saved for later'],
    ['Fresh input', c ? 'cIn' : 'fresh', 'new text it read'], ['Output', c ? 'cOut' : 'out', 'what it wrote, thinking included']]
    .map(([n, k, note]) => [n, sum(F, r => r[k]), 'var(--hot)', note]), total = sum(parts, p => p[1]), top = [...parts].sort((a, b) => b[1] - a[1])[0];
  $('cacheTitle').textContent = total ? `${top[0]} ${top[0] === 'Output' || top[0] === 'Fresh input' ? 'is' : 'are'} ${Math.round(top[1] / total * 100)}% of ${c ? 'the bill' : 'your tokens'}` : 'Where the money goes';
  $('split').replaceChildren(bars(parts, Math.max(...parts.map(p => p[1]), .01), fmt));
}

function table() {
  const key = { sessions: 'root', project: 'project', model: 'model', day: 'day' }[S.tab], G = new Map();
  for (const r of F) {
    let g = G.get(r[key]);
    if (!g) G.set(r[key], g = { key: r[key], tool: r.tool, tools: new Set(), roots: new Set(), models: {}, cost: 0, tokens: 0, out: 0, calls: 0, first: r.t, last: r.t, priced: false });
    g.tools.add(r.tool); g.roots.add(r.root); g.models[r.model] = (g.models[r.model] || 0) + r.tokens; g.priced ||= !!D.models[r.raw][2];
    g.cost += r.cost; g.tokens += r.tokens; g.out += r.out; g.calls += r.calls; g.last = r.t;
  }
  let list = [...G.values()].map(g => {
    const th = D.threads[g.key];
    g.name = S.tab === 'sessions' ? th[2] || `Untitled, ${date(g.first)}` : S.tab === 'day' ? date(g.key, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : g.key;
    g.project = S.tab === 'sessions' ? th[1] : null; g.agents = S.tab === 'sessions' ? th[3] : g.roots.size;
    return g;
  });
  if (S.find) { const q = S.find.toLowerCase(); list = list.filter(g => [g.name, g.project, ...Object.keys(g.models), ...[...g.tools].map(toolName)].join(' ').toLowerCase().includes(q)); }
  list.sort((a, b) => (S.sort === 'name' ? b.name.localeCompare(a.name) : b[S.sort] - a[S.sort]) * (S.desc ? 1 : -1));
  const cols = [['name', { sessions: 'Session', project: 'Project', model: 'Model', day: 'Day' }[S.tab]], ['cost', 'API cost'], ['tokens', 'Tokens'], ['out', 'Output'], ['calls', 'Calls'],
    ['agents', S.tab === 'sessions' ? 'Agents' : 'Sessions'], ['last', 'Last used']];
  const head = el('tr', {}, ...cols.map(([k, n]) => {
    const b = el('button', { type: 'button' }, n + (S.sort === k ? (S.desc ? ' ↓' : ' ↑') : '')), h = el('th', { scope: 'col' }, b);
    if (S.sort === k) h.setAttribute('aria-sort', S.desc ? 'descending' : 'ascending');
    b.onclick = () => { S.desc = S.sort === k ? !S.desc : true; S.sort = k; table(); };
    return h;
  }));
  const body = el('tbody', {}, ...list.slice(0, S.shown).map(g => {
    const dots = [...g.tools].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).map(t => el('i', { style: 'background:' + hue('tool', t), title: toolName(t) }));
    const sub = S.tab === 'sessions' ? `${toolName(g.tool)}, ${g.project}, mostly ${best(g.models)[0]}` : S.tab === 'project' ? `mostly ${best(g.models)[0]}` : S.tab === 'day' ? '' : [...g.tools].map(toolName).join(', ');
    const tr = el('tr', { tabIndex: 0, title: 'Show only this' }, el('td', {}, ...dots, g.name, el('div', { className: 'quiet' }, sub)),
      ...[g.priced ? money(g.cost) : 'no price', count(g.tokens), count(g.out), count(g.calls), count(g.agents), date(g.last)].map(t => el('td', {}, t)));
    tr.onclick = () => {
      if (S.tab === 'day') { go({ range: 'custom', from: g.key, to: addDays(g.key, 1) }); $('controls').scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth' }); } else focusOn(key, g.key, g.name.length > 34 ? g.name.slice(0, 33) + '…' : g.name);
    };
    tr.onkeydown = ev => { if (ev.key === 'Enter') tr.click(); };
    return tr;
  }));
  $('table').replaceChildren(el('thead', {}, head), body);
  $('more').hidden = list.length <= S.shown;
}
$('more').onclick = () => { S.shown += 50; table(); };
$('find').oninput = ev => { S.find = ev.target.value; S.shown = 25; table(); };

// ---------------------------------------------------------------- live meter
function now() {
  const mine = running.filter(c => !S.off.has(c.tool)), rate = sum(mine, c => c.perHour), agents = sum(mine, c => c.agents);
  const record = Math.max(.01, ...Object.values(tally(R.filter(r => !S.off.has(r.tool)), 't', r => r.cost)));
  glide($('rate'), rate, money);
  $('rate').title = 'Average over the last 10 minutes';
  $('rateNote').textContent = mine.length ? `, ${plural(agents, 'agent')} running` : '';
  Road.set(mine.map(c => ({ id: String(c.id), tool: c.tool, n: c.agents, rate: c.perHour })), live.state !== 'live' || !rate ? 0 : .3 + .7 * Math.min(1, Math.sqrt(rate / record)));
  if (!mine.length) return $('lanes').replaceChildren(el('p', { className: 'quiet' }, 'Nothing is running right now. Start an agent and its lights appear here.'));
  $('lanes').replaceChildren(...mine.slice(0, 4).map(c => {
    const e = el('div', { className: 'lane' }, el('p', {}, el('i', { style: 'color:' + (Road.colour?.(String(c.id)) || hue('tool', c.tool)) }), c.title || c.project),
      el('b', {}, money(c.perHour)), el('small', {}, `an hour, ${plural(c.agents, 'agent')}`));
    e.title = `${toolName(c.tool)}, mostly ${modelName(D.models[c.model]?.[0] || 'unknown model')}, in ${c.project}`;
    e.onpointerenter = () => Road.focus(String(c.id));
    e.onpointerleave = () => Road.focus(null);
    return e;
  }), ...(mine.length > 4 ? [el('div', { className: 'lane' }, el('p', { className: 'quiet' }, `and ${mine.length - 4} more`))] : []));
}

// Whether what you see is current is never left to guesswork: live, paused or stopped.
const live = { state: 'start', read: 0 };
function status(state) {
  if (state) live.state = state;
  const on = live.state === 'live', ago = Math.round((Date.now() - live.read) / 1000), b = $('live');
  document.body.classList.toggle('paused', !on);
  b.setAttribute('aria-checked', String(on));
  b.lastChild.textContent = { live: 'Live', paused: 'Paused', stopped: 'Stopped', start: 'Starting' }[live.state];
  $('sync').hidden = on || live.state === 'start';
  $('syncNote').textContent = live.state === 'stopped' ? 'The engine is not running. Close this window and open Meterhead again.'
    : !live.read ? '' : on ? (ago < 2 ? 'Updated just now' : `Updated ${ago}s ago`) : 'Last updated ' + new Date(live.read).toLocaleTimeString('en-GB');
}
setInterval(() => status(), 1000);

let timer = 0, busy = null;
// Reads whatever is new in the logs. Resolves to the dollars added since the last reading.
function tick(scan) {
  clearTimeout(timer);
  return busy ||= (async () => {
    let added = 0;
    await null;                                             // so `busy` is set before it can be cleared
    try {
      if (replaying) return 0;
      const l = await api('/api/live' + (scan ? '?scan=1' : ''));
      running = l.cabs;
      $('unread').hidden = !l.unread;
      $('unread').textContent = `${plural(l.unread, 'log file')} can't be read, so this total is too low. A tool may have changed its format: check for a new version of Meterhead.`;
      live.read = Date.now();
      status(S.settings.live ? 'live' : 'paused');
      if (!D || l.version !== D.version) {
        const before = sum(R, r => r.cost), known = !!D;
        ingest(await api('/api/data' + (D ? '?since=1' : '')));
        if (S.range !== 'custom') setRange(S.range);
        render(known);
        const after = sum(R, r => r.cost);
        if (known) added = after - before;
        if (known && Math.floor(after / 1000) > Math.floor(before / 1000)) toast(`You just passed ${money(Math.floor(after / 1000) * 1000)}`);
      } else now();
    } catch (e) { fail(e); added = null; } finally {
      busy = null;
      if ((S.settings.live || live.state === 'stopped') && !document.hidden) timer = setTimeout(() => tick(S.settings.live), 5000);
    }
    return added;
  })();
}
function fail(e) {
  console.error(e);
  if (e instanceof TypeError || e.name === 'TimeoutError') { status('stopped'); if (D) now(); } else toast('Problem: ' + e.message);
}
function toast(text) {
  const t = $('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, 5000);
}
$('live').onclick = async () => {
  if (live.state === 'stopped') return $('sync').onclick();
  S.settings.live = !S.settings.live;
  status(S.settings.live ? 'live' : 'paused');
  if (D) now();
  if (S.settings.live) tick(true); else clearTimeout(timer);
  await api('/api/settings', { live: S.settings.live }).catch(fail);
};
$('sync').onclick = async () => {
  const b = $('sync');
  b.disabled = true; b.textContent = 'Reading…';
  const [added] = await Promise.all([tick(true), new Promise(r => setTimeout(r, 400))]);
  b.disabled = false; b.textContent = 'Sync now';
  toast(added === null ? 'Meterhead has stopped. Close this window and open it again.' : added >= .005 ? `${money(added)} added since the last reading` : 'Up to date, nothing new');
};
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.settings.live) tick(true); });
setInterval(() => fetch('/api/status').then(() => { if (live.state === 'stopped') tick(false); }, fail), 45000);      // tells the server the window is still open

// ---------------------------------------------------------------- replay
// The whole history in 18 seconds. The road carries as many lights as you had agents that day.
$('replay').onclick = () => {
  if (replaying) { replaying = 'stop'; return; }
  if (S.range !== 'all' || S.focus) go({ range: 'all', focus: null });
  S.view = 'sum'; render();
  if (!F.length) return;
  replaying = true;
  document.body.classList.add('replaying');
  meter.shape = '';                                       // smaller digits leave room for the road and the chart
  growth();
  const g = chart.geo, b = buckets(), n = b.start.length, cum = new Array(n).fill(0), cost = new Array(n).fill(0), lead = b.start.map(() => ({})), crowd = b.start.map(() => ({}));
  for (const r of F) {
    const i = b.index(r);
    if (i === undefined) continue;
    cum[i] += val(r); cost[i] += r.cost; lead[i][r.model] = (lead[i][r.model] || 0) + val(r);
  }
  for (const [slot, tool, agents] of slots(S.from, S.to)) {
    const t = slot * 6e5, day = midnight(t), i = b.index({ t, day, dow: (new Date(t).getDay() + 6) % 7 });
    if (i !== undefined) crowd[i][tool] = Math.max(crowd[i][tool] || 0, agents);
  }
  for (let i = 1; i < n; i++) cum[i] += cum[i - 1];
  $('replay').textContent = 'Stop';
  const ms = calm.matches ? 1 : 18000, t0 = performance.now(), most = Math.max(...cost, .01);
  let driver = '', since = -99, shown = -1;
  scrollTo({ top: 0, behavior: calm.matches ? 'auto' : 'smooth' });
  const frame = t => {
    const f = Math.max(0, Math.min(1, (t - t0) / ms)), p = f * n, i = Math.min(n - 1, Math.floor(p)), prev = i ? cum[i - 1] : 0;
    if (replaying === 'stop' || f >= 1) {
      replaying = false;
      document.body.classList.remove('replaying');
      $('replay').textContent = 'Replay my history';
      meter.shape = '';
      arrive();
      return S.settings.live && tick(true);
    }
    g.clip.setAttribute('width', g.x(0) + (g.W - g.x(0) - 10) * f);
    odometer(prev + (cum[i] - prev) * (p - i), S.measure === 'cost', 0);
    if (i !== shown) {
      shown = i;
      const top = best(lead[i]);
      if (top && top[0] !== driver && i - since > n / 40) { driver = top[0]; since = i; }
      $('lead').textContent = date(b.start[i], { day: 'numeric', month: 'long', year: 'numeric' }) + (driver ? `, mostly ${driver}` : '');
      Road.set(Object.entries(crowd[i]).map(([tool, k]) => ({ id: 'replay-' + tool, tool, n: k, rate: 1 })), cost[i] ? .3 + .7 * Math.sqrt(cost[i] / most) : 0);
    }
    requestAnimationFrame(frame);
  };
  controls();
  requestAnimationFrame(frame);
};

// ---------------------------------------------------------------- receipt and settings
$('receiptBtn').onclick = () => {
  const m = {}, cost = sum(F, r => r.cost), p = plans().filter(x => x.paid), paid = sum(p, x => x.paid);
  for (const r of F) { const q = m[r.model] ??= [0, 0, 0]; q[0] += r.cost; q[1] += r.tokens; q[2] += r.calls; }
  const all = Object.entries(m).sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1]), top = all.slice(0, 7), rest = all.slice(7);
  if (rest.length) top.push([plural(rest.length, 'other model'), rest.reduce((a, [, q]) => a.map((x, i) => x + q[i]), [0, 0, 0])]);
  const cents = v => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const worth = sum(p, x => x.worth);
  drawReceipt({
    period: `${date(S.from, { day: 'numeric', month: 'short', year: 'numeric' })} to ${date(Math.min(S.to - 1, Date.now()), { day: 'numeric', month: 'short', year: 'numeric' })}`,
    sub: `${plural(new Set(F.map(r => r.root)).size, 'session')}, ${count(sum(F, r => r.tokens))} tokens`,
    lines: top.map(([k, q]) => [k, `${count(q[1])} tokens, ${count(q[2])} calls`, cents(q[0])]), total: cents(cost),
    extra: [['Caching already took off', cents(sum(F, r => r.saved))], ...(paid ? [['Plan fees for those tools', cents(paid)]] : [])],
    verdict: paid ? (worth >= paid ? `FLAT RATE WINS, ${times(worth / paid)} OVER` : 'THE METER WOULD BE CHEAPER') : 'PAID: FLAT RATE', seed: Math.round(cost * 100) + 7 });
  $('receipt').showModal();
};
$('savePng').onclick = () => $('paper').toBlob(b => {
  const a = el('a', { href: URL.createObjectURL(b), download: 'meterhead-receipt.png' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();

async function about() {
  let a;
  try { a = await api('/api/about'); } catch (e) { return fail(e); }
  const none = [...new Set(R.filter(r => !D.models[r.raw][2]).map(r => r.model))];
  const li = (...x) => el('li', {}, ...x), get = el('button', { type: 'button' }, 'Refresh prices'), auto = el('input', { type: 'checkbox', id: 'auto', checked: a.settings.autoPrices, style: 'min-height:0' });
  get.onclick = async () => {
    get.disabled = true; get.textContent = 'Fetching…';
    try { const n = await api('/api/prices', {}); toast(`${n.models} model prices loaded`); await tick(false); await about(); } catch (e) { get.disabled = false; get.textContent = 'Could not fetch prices. Try again'; }
  };
  auto.onchange = () => api('/api/settings', { autoPrices: auto.checked }).catch(fail);
  const errs = Object.entries(a.errors);
  $('aboutBody').replaceChildren(...[
    el('h2', {}, 'Prices'),
    el('p', {}, `Public API list prices from models.dev, saved ${date(a.pricesDate * 1000, { day: 'numeric', month: 'long', year: 'numeric' })}. New models get their price from here.`),
    el('p', { style: 'display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:10px 0' }, get, el('label', { htmlFor: 'auto', style: 'display:flex;gap:7px;align-items:center' }, auto, 'Refresh by itself once a week')),
    none.length ? el('p', {}, `No public price, counted as $0: ${none.join(', ')}.`) : null,
    el('p', { className: 'quiet' }, 'To set a price yourself, see README.md.'),
    el('h2', {}, 'What is being read'),
    el('ul', {}, ...ORDER.filter(t => a.tools[t]).map(t => li(`${toolName(t)}: ${date(a.tools[t][1] * 1000)} to ${date(a.tools[t][2] * 1000)}`))),
    el('p', { className: 'quiet' }, 'History starts at the oldest log still on this computer. Once Meterhead has read a log, its numbers stay even if the tool deletes the log.'),
    a.grokMissing ? el('p', { className: 'quiet' }, `${a.grokMissing} Grok turns recorded no token count, so they are missing here.`) : null,
    el('p', { className: 'quiet' }, 'Chat websites and apps such as claude.ai and ChatGPT keep no token counts on this computer, so they cannot be included.'),
    errs.length ? el('p', {}, `Could not read ${plural(errs.length, 'file')}. First: ${errs[0][0]} (${errs[0][1]})`) : null,
    el('h2', {}, 'How it is counted'),
    el('ul', {}, li('Each model call is counted once, even when a tool logs it several times or copies it into a forked session.'),
      li('Cost is split into fresh input, cache reads, cache writes and output, with long-prompt rates where a provider charges them.'),
      li('Grok reports its own cost for most turns, and that figure is used when present.'),
      li('Free OpenCode models are priced as their paid version. Past usage is valued at today\'s prices.'),
      li('Codex priority speed is priced at the standard rate.'),
      li('A few older Codex calls survive only as copies in a forked session, so they carry the time of the fork.')),
    el('h2', {}, 'Space'),
    el('p', {}, `Meterhead takes ${(a.bytes / 1e6).toFixed(0)} MB in total. It keeps numbers, folder names and session titles, never your conversations. (Codex names an untitled session after its opening words.)`),
    el('code', {}, a.folder)].filter(Boolean));
}
$('aboutBtn').onclick = async () => { await about(); if (!$('about').open) $('about').showModal(); };

// ---------------------------------------------------------------- start
let wide = 0;
const sized = new ResizeObserver(() => { const w = $('growth').clientWidth; if (D && w !== wide && !replaying) { wide = w; growth(); } });
sized.observe($('growth'));
addEventListener('resize', fitMeter);
(async () => {
  paintMeter(0); status('start');
  for (;;) {
    const s = await api('/api/status').catch(() => null);
    if (s?.error) return fail(Error(s.error));
    if (s?.ready) break;
    $('lead').textContent = s?.progress ? `Reading your logs for the first time: ${Math.round(s.progress[0] * 100)}% of ${s.progress[1].toLocaleString('en-US')} files` : 'Starting…';
    await new Promise(r => setTimeout(r, 400));
  }
  S.settings = (await api('/api/about')).settings;
  try { ingest(await api('/api/data')); running = (await api('/api/live')).cabs; } catch (e) { return fail(e); }
  live.read = Date.now();
  status(S.settings.live ? 'live' : 'paused');
  arrive(); tick(S.settings.live);
})();
