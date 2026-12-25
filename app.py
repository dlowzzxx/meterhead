"""Meterhead: a running meter for your AI tools. Run it and a window opens.

Everything stays on this computer. The server only answers this machine, and it quits
by itself a few minutes after the window is closed.
"""
import gzip, json, os, subprocess, sys, threading, time, traceback, webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import prices, scan

HERE, PORT = Path(__file__).parent, 8737
WEB = {'/': ('index.html', 'text/html'), '/app.js': ('app.js', 'text/javascript'),
       '/draw.js': ('draw.js', 'text/javascript'), '/road.js': ('road.js', 'text/javascript'), '/style.css': ('style.css', 'text/css'),
       '/icon.svg': ('icon.svg', 'image/svg+xml')}
SETTINGS = HERE / 'data' / 'settings.json'
CACHE = HERE / 'data' / 'summary.gz'      # hourly totals up to a few days ago, so opening is quick
DEFAULTS = {'live': True, 'autoPrices': True}
QUIET = 180                     # tools whose logs don't mark the end of a turn count as running this long
SLOT = 600                      # "running at once" is counted in 10 minute slots


class Meter:
    def __init__(self):
        self.lock = threading.RLock()
        self.db = scan.connect()
        self.scanner = scan.Scanner(self.db)
        self.prices = prices.Prices()
        self.version, self.base, self.cut = int(time.time()), None, 0
        self.priced_try, self.seen, self.ready, self.error = 0, time.time(), False, None
        self.whats, self.what_lock, self.mid = {}, threading.Lock(), None
        self.load_cache()

    def price_key(self):
        return [self.prices.date, prices.MINE.stat().st_mtime if prices.MINE.exists() else 0, scan.VERSION]

    def load_cache(self):
        try:
            c = json.loads(gzip.decompress(CACHE.read_bytes()))
            if c['key'] == self.price_key() and time.time() - c['cut'] < 8 * 86400:
                self.cut, self.base = c['cut'], c['base']
        except (OSError, ValueError, KeyError, EOFError):
            pass

    def forget(self):
        self.base = self.mid = None
        self.whats = {}
        CACHE.unlink(missing_ok=True)

    def settings(self, change=None):
        try:
            saved = json.loads(SETTINGS.read_text())
            s = {k: saved.get(k, v) for k, v in DEFAULTS.items()}
        except (OSError, ValueError):
            s = dict(DEFAULTS)
        if change:
            s.update({k: v for k, v in change.items() if k in DEFAULTS})
            SETTINGS.write_text(json.dumps(s))
        return s

    def update(self):
        with self.lock:
            low = self.scanner.scan()
            if low is not None:
                self.version += 1
                if low < self.cut:
                    self.forget()
                elif self.mid and low < self.mid[0][1]:
                    self.mid = None
            self.ready = True
            return low

    def recent(self):
        """rows() since `cut`. Only the last hour or two is counted again on each live update."""
        key = self.cut, (int(time.time()) // 3600 - 1) * 3600
        if not self.mid or self.mid[0] != key:
            self.mid = key, self.rows(*key)
        old, new = self.mid[1], self.rows(key[1])
        return old[0] + new[0], old[1] + new[1]

    def rows(self, since, until=1 << 40):
        """Hour x session x model x reasoning level totals, and which agents ran in each 10 minute slot."""
        names = {i: n for i, n in self.db.execute('SELECT id,name FROM model')}
        rate = {i: self.prices.find(n)[0] for i, n in names.items()}
        roots, tool = self.roots()
        cube, slots = {}, {}
        for t, th, m, i, cr, cw, cw1, o, r, n, x, w, v, e in self.db.execute(
                'SELECT t,th,m,i,cr,cw,cw1,o,r,n,x,w,v,e FROM event WHERE t>=? AND t<?', (since, until)):
            k = (t // 3600, roots[th], m, e)
            c = cube.get(k)
            if c is None:
                c = cube[k] = [0, 0, 0, 0, 0, 0, 0., 0., 0., 0., 0.]
            c[0] += n; c[1] += i; c[2] += cr; c[3] += cw + cw1; c[4] += o; c[5] += r
            if rate[m]:
                p = prices.cost(rate[m], i, cr, cw, cw1, o, n, x, w)
                f = v / (sum(p[:4]) or 1) if v is not None else 1        # the tool's own cost figure wins
                c[6] += p[0] * f; c[7] += p[1] * f; c[8] += p[2] * f; c[9] += p[3] * f; c[10] += p[4] * f
            else:
                c[9] += v or 0
            slots.setdefault((t // SLOT, tool[th]), set()).add(th)
        return ([[*k[:3], *c[:6], *(round(z, 5) for z in c[6:]), k[3]] for k, c in cube.items()],
                [[s, t, len(a)] for (s, t), a in slots.items()])

    def roots(self, db=None):
        ids, out, tool = {}, {}, {}
        rows = (db or self.db).execute('SELECT id,tool,ext,root FROM thread').fetchall()
        parent = {(t, e): (t, r) for _, t, e, r in rows}
        for i, t, e, _ in rows:
            ids[t, e] = i
        for i, t, e, _ in rows:
            k = (t, e)
            for _ in range(8):
                up = parent.get(k)
                if not up or up == k or up not in ids:
                    break
                k = up
            out[i], tool[i] = ids[k], t
        return out, tool

    def data(self, since=0):
        with self.lock:
            if since and self.base:
                rows, slots = self.recent()
                part = True
            else:
                if not self.base:
                    self.cut = (int(time.time()) // 86400 - 1) * 86400
                    self.base = self.rows(0, self.cut)
                    CACHE.write_bytes(gzip.compress(json.dumps(
                        {'key': self.price_key(), 'cut': self.cut, 'base': self.base}).encode(), 3))
                rows, slots = self.rows(self.cut)
                rows, slots, part = self.base[0] + rows, self.base[1] + slots, False
            used = {r[1] for r in rows}
            case, same = {}, str.lower if os.name == 'nt' else str     # "OSS" and "oss" are one folder on Windows only
            roots = self.roots()[0]
            agents = {}
            for r in roots.values():
                agents[r] = agents.get(r, 0) + 1
            models = {}
            for i, n in self.db.execute('SELECT id,name FROM model'):
                rate, as_ = self.prices.find(n)
                models[i] = [n, as_, rate[:4] if rate else None]
            return {'version': self.version, 'cut': self.cut // 3600 if part else 0, 'rows': rows, 'slots': slots,
                    'models': models, 'pricesDate': self.prices.date,
                    'threads': {i: [t, case.setdefault(same(folder(c)), folder(c)), ti, agents[i]] for i, t, c, ti in
                                self.db.execute('SELECT id,tool,cwd,title FROM thread') if i in used}}

    def live(self, scan_now):
        if scan_now:
            self.update()
        with self.lock:
            now = time.time()
            rate = {i: self.prices.find(n)[0] for i, n in self.db.execute('SELECT id,name FROM model')}
            roots, tool = self.roots()
            cabs = {}
            for t, th, m, i, cr, cw, cw1, o, n, x, w, v in self.db.execute(
                    'SELECT t,th,m,i,cr,cw,cw1,o,n,x,w,v FROM event WHERE t>=?', (now - SLOT,)):
                c = cabs.setdefault(roots[th], {'id': roots[th], 'tool': tool[th], 'cost': 0, 'tokens': 0, 'last': 0,
                                                'agents': set(), 'model': m})
                c['cost'] += v if v is not None else sum(prices.cost(rate[m], i, cr, cw, cw1, o, n, x, w)[:4]) if rate[m] else 0
                c['tokens'] += i + cr + cw + cw1 + o
                c['agents'].add(th)
                if t >= c['last']:
                    c['last'], c['model'] = t, m
            ext = dict(self.db.execute('SELECT id,ext FROM thread'))
            for k, c in list(cabs.items()):       # only agents that are still working
                if c['tool'] in ('claude', 'codex'):
                    c['agents'] = {a for a in c['agents'] if not self.scanner.over.get(ext[a])}
                elif now - c['last'] > QUIET:
                    c['agents'] = ()
                if not c['agents']:
                    del cabs[k]
            for c in cabs.values():
                c['agents'] = len(c['agents'])
                c['perHour'] = c['cost'] * 3600 / SLOT
                cwd, title = self.db.execute('SELECT cwd,title FROM thread WHERE id=?', (c['id'],)).fetchone()
                c['project'], c['title'] = folder(cwd), title
            unread = self.db.execute("SELECT COUNT(*) FROM file WHERE json_extract(state,'$.odd')>=?", (scan.UNREAD,)).fetchone()[0]
            errors = self.db.execute("SELECT v FROM note WHERE k='errors'").fetchone()
            unread += len(json.loads(errors[0])) if errors else 0
            return {'version': self.version, 'unread': unread, 'cabs': sorted(cabs.values(), key=lambda c: -c['cost']), 'now': now}

    def whatif(self, model, recent=False):
        """Every row's cost had `model` handled the same tokens. Same order as rows() keys."""
        rate = self.prices.find(model)[0]
        if not rate:
            return {}
        # This takes seconds, so it reads through its own connection and never holds up the live meter.
        # Everything before `cut` is worked out once per model and then kept.
        with self.what_lock:
            whats, cut, db = self.whats, self.cut, scan.ro(scan.DB)
            try:
                roots = self.roots(db)[0]

                def add(since, until):
                    out = {}
                    # Long prompts cost more, so they are added up apart from the short ones.
                    tier = ''.join(f',(i+cr+cw+cw1)*1.0/MAX(n,1)>{int(size[0])}' for size in rate[4:])
                    for h, th, m, e, *a in db.execute(
                            'SELECT t/3600,th,m,e,SUM(i),SUM(cr),SUM(cw),SUM(cw1),SUM(o),SUM(n),0,SUM(w) FROM event '
                            f'WHERE t>=? AND t<? GROUP BY t/3600,th,m,e{tier}', (since, until)):
                        k = f'{h}_{roots[th]}_{m}_{e or ""}'
                        out[k] = out.get(k, 0) + sum(prices.cost(rate, *a)[:4])
                    return {k: round(v, 5) for k, v in out.items()}
                fresh = add(cut, 1 << 40)
                if recent:
                    return fresh
                if (model, cut) not in whats:
                    whats[model, cut] = add(0, cut)
                return {**whats[model, cut], **fresh}
            finally:
                db.close()

    def refresh_prices(self):
        n = prices.refresh()
        with self.lock:
            self.prices = prices.Prices()
            self.forget()
            self.version += 1
        return n

    def about(self):
        with self.lock:
            note = dict(self.db.execute('SELECT k,v FROM note'))
            tools = {r[0]: r[1:] for r in self.db.execute(
                'SELECT tool,COUNT(*),MIN(t),MAX(t) FROM event JOIN thread ON thread.id=th GROUP BY 1')}
            missing = sum((json.loads(s) or {}).get('missing', 0) for s, in self.db.execute(
                "SELECT state FROM file WHERE state LIKE '%missing%'"))
        size = sum(f.stat().st_size for f in HERE.rglob('*') if f.is_file())
        return {'tools': tools, 'errors': json.loads(note.get('errors', '{}')), 'scanned': int(note.get('scanned', 0)),
                'bytes': size, 'pricesDate': self.prices.date, 'grokMissing': missing, 'folder': str(HERE)}


def folder(cwd):
    if not cwd:
        return 'Unknown folder'
    parts = [p for p in cwd.replace('\\', '/').split('/') if p]
    for mark in ('.claude', '.codex', 'worktrees'):     # a worktree belongs to its project
        if mark in parts[2:]:
            k = parts.index(mark, 2)
            if mark == '.codex' and 'worktrees' in parts:
                return parts[-1]
            parts = parts[:k] or parts
    if 'scratch-workspaces' in parts or parts[-1].startswith('scratch-20'):
        return 'Scratch sessions'
    if len(parts) == 3 and parts[1].lower() == 'users' or len(parts) == 2 and parts[0] in ('Users', 'home'):
        return 'Home folder'
    return parts[-1]


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def handle(self):
        try:
            super().handle()
        except ConnectionError:              # the window closed mid-request
            pass

    def log_message(self, *a):
        pass

    def reply(self, body, kind='application/json', code=200):
        if not isinstance(body, bytes):
            body = json.dumps(body, separators=(',', ':')).encode()
        self.send_response(code)
        if len(body) > 2000:
            body = gzip.compress(body, 3)
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Content-Type', kind + '; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:")
        self.end_headers()
        self.wfile.write(body)

    def allowed(self, write=False):
        """Only this app's own page may talk to the server."""
        if self.headers.get('Host') not in (f'127.0.0.1:{PORT}', f'localhost:{PORT}'):
            return False
        if self.headers.get('Sec-Fetch-Site', 'none') not in ('same-origin', 'none'):
            return False
        return not write or self.headers.get('X-Meterhead') == '1'

    def handle_one(self, fn):
        try:
            fn()
        except (ConnectionError, TimeoutError):
            pass
        except Exception as e:
            traceback.print_exc()
            self.reply({'error': str(e)}, code=500)

    def do_GET(self):
        self.handle_one(self.get)

    def do_POST(self):
        self.handle_one(self.post)

    def get(self):
        if not self.allowed():
            return self.reply({'error': 'forbidden'}, code=403)
        M.seen = time.time()
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path in WEB:
            f, kind = WEB[u.path]
            return self.reply((HERE / 'web' / f).read_bytes(), kind)
        if u.path == '/api/status':
            p = M.scanner.progress
            return self.reply({'app': 'meterhead', 'ready': M.ready, 'progress': p, 'error': M.error})
        if not M.ready:
            return self.reply({'error': 'still reading your logs'}, code=503)
        if u.path == '/api/data':
            return self.reply(M.data(int(q.get('since', 0))))
        if u.path == '/api/live':
            return self.reply(M.live(q.get('scan') == '1'))
        if u.path == '/api/whatif':
            return self.reply(M.whatif(q.get('model', ''), 'since' in q))
        if u.path == '/api/about':
            return self.reply({**M.about(), 'settings': M.settings()})
        self.reply({'error': 'not found'}, code=404)

    def post(self):
        if not self.allowed(True):
            return self.reply({'error': 'forbidden'}, code=403)
        M.seen = time.time()
        body = self.rfile.read(min(int(self.headers.get('Content-Length') or 0), 100_000))
        if self.path == '/api/settings':
            return self.reply(M.settings(json.loads(body)))
        if self.path == '/api/prices':
            return self.reply({'models': M.refresh_prices()})
        self.reply({'error': 'not found'}, code=404)


def start():
    try:
        M.update()
    except Exception as e:
        M.error = f'{type(e).__name__}: {e}'
        traceback.print_exc()
        return
    if M.settings()['autoPrices'] and time.time() - M.prices.date > 7 * 86400:
        try:
            M.refresh_prices()
        except Exception as e:
            print('Price refresh failed, keeping the saved list:', e)


def quit_when_closed(server):
    while time.time() - M.seen < 240 or M.scanner.progress:
        time.sleep(10)
    server.shutdown()


def window():
    url = f'http://127.0.0.1:{PORT}/'
    if sys.platform == 'darwin':
        for name in ('Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'):
            if any((Path(r) / f'{name}.app').exists() for r in ('/Applications', Path.home() / 'Applications')):
                return subprocess.Popen(['open', '-na', name, '--args', f'--app={url}', '--window-size=1360,940'])
        return webbrowser.open(url)
    roots = [os.environ.get(k, '') for k in ('ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA')]
    for exe in ('Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'):
        for r in roots:
            if r and (Path(r) / exe).exists():
                return subprocess.Popen([str(Path(r) / exe), f'--app={url}', '--window-size=1360,940'])
    webbrowser.open(url)


def already_running():
    import urllib.request
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/status', timeout=2) as r:
            return json.load(r).get('app') == 'meterhead'
    except Exception:
        return False


if __name__ == '__main__':
    show = '--no-window' not in sys.argv
    (HERE / 'data').mkdir(exist_ok=True)
    if sys.stdout is None:                       # started without a console
        sys.stdout = sys.stderr = open(HERE / 'data' / 'log.txt', 'w', encoding='utf8', buffering=1)
    if already_running():
        if show:
            window()
        sys.exit()
    M = Meter()
    server = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    server.daemon_threads = True
    threading.Thread(target=start, daemon=True).start()
    if show:
        threading.Thread(target=quit_when_closed, args=(server,), daemon=True).start()
        if os.name == 'nt':
            import win
            threading.Thread(target=win.watch, daemon=True).start()
        window()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    M.db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    M.db.close()
