"""Reads usage numbers out of each AI tool's own logs into one small SQLite file.

Only counts, timestamps, model names, folder names and session titles are kept.
Prompts, replies and credentials are never stored. The logs are opened read-only.

Every source yields events:
  (key, unix_time, thread, model, input, cache_read, cache_write, cache_write_1h,
   output, reasoning, calls, flags, searches, reported_cost)
`input` never includes cached tokens; `output` always includes reasoning.
"""
import glob, hashlib, json, os, re, sqlite3, time
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime
from pathlib import Path

try:
    from compression import zstd
except ImportError:          # Python < 3.14
    zstd = None

HOME = os.path.expanduser('~')
CLAUDE = os.environ.get('CLAUDE_CONFIG_DIR') or HOME + '/.claude'
CODEX = os.environ.get('CODEX_HOME') or HOME + '/.codex'
HERMES = os.environ.get('HERMES_HOME') or (os.environ.get('LOCALAPPDATA', '') + '/hermes' if os.name == 'nt' else HOME + '/.hermes')
DB = Path(__file__).parent / 'data' / 'meterhead.db'
FAST, US = 1, 2
VERSION = 2     # raise this after changing how a log is read: every log is read again, nothing is lost

SCHEMA = """
CREATE TABLE IF NOT EXISTS event(
  id INTEGER PRIMARY KEY, t INT, th INT, m INT, i INT, cr INT, cw INT, cw1 INT,
  o INT, r INT, n INT, x INT, w INT, v REAL, e TEXT);
CREATE INDEX IF NOT EXISTS event_t ON event(t);
CREATE TABLE IF NOT EXISTS model(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS thread(
  id INTEGER PRIMARY KEY, tool TEXT, ext TEXT, root TEXT, sub INT, cwd TEXT, title TEXT,
  UNIQUE(tool, ext));
CREATE TABLE IF NOT EXISTS file(path TEXT PRIMARY KEY, size INT, mtime REAL, off INT, state TEXT);
CREATE TABLE IF NOT EXISTS note(k TEXT PRIMARY KEY, v TEXT);
"""


def long(p):
    """Claude Code folder names can push paths past Windows' 260 character limit."""
    p = os.path.abspath(p)
    return '\\\\?\\' + p if os.name == 'nt' and not p.startswith('\\\\') else p


def key(*parts):
    h = hashlib.blake2b('|'.join(map(str, parts)).encode(), digest_size=8).digest()
    return int.from_bytes(h, 'big') >> 1


def ts(s):
    return int(datetime.fromisoformat(s).timestamp())


def walk(root, exts):
    stack = [long(root)]
    while stack:
        try:
            with os.scandir(stack.pop()) as it:
                for e in it:
                    if e.is_dir(follow_symlinks=False):
                        stack.append(e.path)
                    elif e.name.endswith(exts):
                        s = e.stat()
                        yield e.path, s.st_size, s.st_mtime
        except OSError:
            pass


def lines(path, off):
    """Complete lines from byte `off`; yields (line, offset after it)."""
    if path.endswith('.zst'):
        if zstd is None:
            raise RuntimeError('Compressed Codex logs need Python 3.14 or newer')
        with zstd.open(path, 'rb') as f:
            for l in f:
                yield l, 0
        return
    with open(path, 'rb') as f:
        f.seek(off)
        for l in f:
            if not l.endswith(b'\n'):
                break               # still being written; pick it up next time
            off += len(l)
            yield l, off


def loads(l):
    try:
        return json.loads(l)
    except ValueError:
        return None


# Quick looks at a raw line, so only useful ones are parsed. They accept any spacing and any field
# order. Text inside a message can't match by accident: its quotes are escaped.
def has_type(*names):
    return re.compile(rb'"type"\s*:\s*"(' + '|'.join(names).encode() + rb')"')


TOKENS = re.compile(rb'"(?:input|output)_?tokens"\s*:\s*[1-9]', re.I)
UNREAD = 8      # this many lines with token counts in a row, none of them understood: the format has changed


# ---------------------------------------------------------------- Claude Code

CLAUDE_LINE = has_type('assistant', 'user', 'custom-title', 'ai-title')



def _agent(o, name):
    root = o.get('sessionId') or name
    return f"{root}/{o.get('agentId') or name}" if o.get('isSidechain') or o.get('agentId') else root


def claude(path, off, st):
    ev, th, over = {}, {}, {}       # over: has this agent finished its turn?
    odd = (st or {}).get('odd', 0)
    name = os.path.basename(path)[:-6]
    for l, off in lines(path, off):
        odd += bool(TOKENS.search(l))
        o = loads(l) if CLAUDE_LINE.search(l) else None
        if not isinstance(o, dict):
            continue
        if o.get('type') in ('custom-title', 'ai-title'):
            if o.get('sessionId'):
                t = o.get('customTitle') or o.get('aiTitle')
                th[o['sessionId']] = (o['sessionId'], 0, th.get(o['sessionId'], (0, 0, None))[2], t)
            continue
        if o.get('type') == 'user':
            if not o.get('isMeta'):
                c = (o.get('message') or {}).get('content')
                c = c if isinstance(c, str) else next((p.get('text') or '' for p in c or [] if p.get('type') == 'text'), '')
                if not c.startswith(('<command-', '<local-command')):
                    over[_agent(o, name)] = c.startswith('[Request interrupted')
            continue
        if o.get('type') != 'assistant':
            continue
        m = o.get('message') or {}
        u, mid = m.get('usage'), m.get('id')
        if not u or not mid or m.get('model') in (None, '<synthetic>'):
            continue
        odd = 0
        root = o.get('sessionId') or name
        sub = bool(o.get('isSidechain') or o.get('agentId'))
        ext = _agent(o, name)
        over[ext] = m.get('stop_reason') not in (None, 'tool_use', 'pause_turn')
        if ext not in th or th[ext][2] is None:
            th[ext] = (root, int(sub), o.get('cwd'), th.get(ext, (0, 0, 0, None))[3])
        cc = u.get('cache_creation') or {}
        cw, c1 = u.get('cache_creation_input_tokens') or 0, cc.get('ephemeral_1h_input_tokens') or 0
        x = (FAST if u.get('speed') == 'fast' else 0) | (US if u.get('inference_geo') == 'us' else 0)
        row = [key('claude', mid), ts(o['timestamp']), ext, m['model'], u.get('input_tokens') or 0,
               u.get('cache_read_input_tokens') or 0, max(cw - c1, 0), c1, u.get('output_tokens') or 0,
               (u.get('output_tokens_details') or {}).get('thinking_tokens') or 0, 1, x,
               (u.get('server_tool_use') or {}).get('web_search_requests') or 0, None, o.get('perTurnEffort') or o.get('effort')]
        old = ev.get(mid)
        if old:                     # one reply is logged several times while it streams
            for k in (4, 5, 6, 7, 8, 9, 12):
                old[k] = max(old[k], row[k])
        else:
            ev[mid] = row
    return list(ev.values()), th, off, {'over': over, 'odd': odd}


# ---------------------------------------------------------------------- Codex

CODEX_LINE = has_type('session_meta', 'turn_context', 'token_usage_record', 'token_count', 'task_started', 'task_complete',
                      'turn_aborted')


def codex(path, off, st):
    """New logs carry `token_usage_record` with a unique response id. Older ones only
    have running `token_count` totals, which get repeated and copied into forks, so
    those are identified by their totals and counted once."""
    ev, th = [], {}
    st = st or {'id': None, 'root': None, 'model': 'unknown', 'first': None, 'rec': False}
    for l, off in lines(path, off):
        found = CODEX_LINE.search(l)
        if found and st['rec'] and found[1] == b'token_count':
            continue                # repeats what the usage records already said
        st['odd'] = st.get('odd', 0) + bool(TOKENS.search(l))
        if not found:
            continue
        o = loads(l)
        p = o.get('payload') if isinstance(o, dict) else None
        if not isinstance(p, dict):
            continue
        kind = p.get('type') if o.get('type') == 'event_msg' else o.get('type')
        if kind == 'session_meta':
            if st['id']:
                continue            # later metas are copied from the parent session
            src = p.get('source')
            sub = (src or {}).get('subagent') if isinstance(src, dict) else None
            spawn = sub.get('thread_spawn') if isinstance(sub, dict) else None
            st['id'] = p.get('id')
            st['root'] = (p.get('session_id') or p.get('parent_thread_id')
                          or (spawn or {}).get('parent_thread_id') or p.get('id'))
            th[st['id']] = (st['root'], int(bool(sub)), p.get('cwd'), None)
        elif kind in ('task_started', 'task_complete', 'turn_aborted') and st['id']:
            st['over'] = {st['id']: kind != 'task_started'}
        elif kind == 'turn_context':
            st['model'] = p.get('model') or st['model']
            st['first'] = st['first'] or p.get('model')
            st['effort'] = p.get('effort')
        elif kind == 'token_usage_record':
            if not st['id']:
                continue
            st['rec'] = True
            u = p.get('usage')
            if u:
                st['odd'] = 0
                ev.append(_codex_row(key('codex', p.get('response_id')), o, st, u))
        elif kind == 'token_count' and not st['rec']:
            info = p.get('info')
            if not info or not st['id']:
                continue
            a, u = info.get('total_token_usage') or {}, info.get('last_token_usage') or {}
            if not u.get('total_tokens') and not u.get('input_tokens'):
                continue
            k = key('codex-total', a.get('input_tokens'), a.get('output_tokens'), u.get('input_tokens'),
                    u.get('cached_input_tokens'), u.get('output_tokens'))
            st['odd'] = 0
            ev.append(_codex_row(k, o, st, u))
    for e in ev:                    # calls logged before the first model name in the file
        if e[3] == 'unknown':
            e[3] = st['first'] or 'unknown'
    return ev, th, off, st


def _codex_row(k, o, st, u):
    c, w = u.get('cached_input_tokens') or 0, u.get('cache_write_input_tokens') or 0
    return [k, ts(o['timestamp']), st['id'], st['model'], max((u.get('input_tokens') or 0) - c - w, 0), c, w, 0,
            u.get('output_tokens') or 0, u.get('reasoning_output_tokens') or 0, 1, 0, 0, None, st.get('effort')]


# ----------------------------------------------------------------------- Grok

def grok(path, off, st):
    """One usage total per turn, with xAI's own cost figure on most of them.
    (1 tick = $0.0000000001: checked against the published price list.)"""
    ev, folder = [], os.path.dirname(path)
    sid = os.path.basename(folder)
    st = st or {'missing': 0}
    for l, off in lines(path, off):
        if b'turn_completed' not in l:
            continue
        o = loads(l)
        u = ((o or {}).get('params') or {}).get('update') or {}
        if u.get('sessionUpdate') != 'turn_completed':
            continue
        if not u.get('usage'):
            st['missing'] += 1
            continue
        for model, a in (u['usage'].get('modelUsage') or {}).items():
            c, tick = a.get('cachedReadTokens') or 0, a.get('costUsdTicks')
            ev.append([key('grok', sid, u.get('prompt_id'), model), int(o['timestamp']), sid, model,
                       max((a.get('inputTokens') or 0) - c, 0), c, 0, 0, a.get('outputTokens') or 0,
                       a.get('reasoningTokens') or 0, a.get('modelCalls') or 1, 0, 0,
                       tick / 1e10 if tick is not None else None])
    try:
        with open(os.path.join(folder, 'summary.json'), encoding='utf8') as f:
            s = json.load(f)
        cwd, title = (s.get('info') or {}).get('cwd'), s.get('generated_title') or s.get('session_summary')
    except (OSError, ValueError):
        cwd = title = None
    th = {sid: (sid, 0, cwd, title)}
    try:
        for d in os.scandir(os.path.join(folder, 'subagents')):
            th[d.name] = (sid, 1, None, None)
    except OSError:
        pass
    return ev, th, off, st


# --------------------------------------------------------------- Antigravity

def _varint(b, i):
    r = s = 0
    while True:
        c = b[i]
        i += 1
        r |= (c & 127) << s
        if c < 128:
            return r, i
        s += 7


def proto(b):
    """Last value of each field in a protobuf message, without needing its schema."""
    i, out = 0, {}
    while i < len(b):
        tag, i = _varint(b, i)
        kind = tag & 7
        if kind == 0:
            v, i = _varint(b, i)
        elif kind == 2:
            n, i = _varint(b, i)
            v, i = b[i:i + n], i + n
        elif kind in (1, 5):
            n = 8 if kind == 1 else 4
            v, i = b[i:i + n], i + n
        else:
            break
        out[tag >> 3] = v
    return out


def ro(path):
    c = sqlite3.connect(Path(path).as_uri() + '?mode=ro', uri=True, timeout=5)
    c.execute('PRAGMA query_only=1')
    return c


def antigravity(path):
    sid, ev = Path(path).stem, []
    c = ro(path)
    try:
        when = {}
        for idx, md in c.execute('SELECT idx, metadata FROM steps'):
            try:
                when[idx] = proto(proto(md)[1])[1]
            except (KeyError, IndexError, TypeError):
                pass
        rows, names, last = [], {}, None
        for idx, data in c.execute('SELECT idx, data FROM gen_metadata ORDER BY idx'):
            try:
                top = proto(data)
                g = proto(top[1])
                u = proto(g[4])
            except (KeyError, IndexError, TypeError):
                continue
            steps, j, b = [], 0, top.get(2, b'')
            while isinstance(b, bytes) and j < len(b):
                v, j = _varint(b, j)
                steps.append(v)
            t = next((when[s] for s in steps if s in when), last)
            last = t or last
            if g.get(19):
                names[u.get(1)] = g[19].decode()
            rows.append((idx, t, u, g.get(21, b'').decode()))
        first = next((r[1] for r in rows if r[1]), None)
        for idx, t, u, label in rows:
            if t or first:
                ev.append([key('antigravity', sid, idx), t or first, sid, names.get(u.get(1)) or label or 'unknown',
                           u.get(2, 0), u.get(5, 0), u.get(4, 0), 0, u.get(3, 0), u.get(9, 0), 1, 0, 0, None])
    finally:
        c.close()
    title = cwd = None
    try:
        s = ro(Path(path).parent.parent / 'conversation_summaries.db')
        r = s.execute('SELECT title, workspace_uris, parent_conversation_id FROM conversation_summaries '
                      'WHERE conversation_id=?', (sid,)).fetchone()
        s.close()
        if r:
            title, uris, parent = r
            if 'file://' in uris:
                from urllib.parse import unquote
                cwd = unquote(uris.split('file://')[1].split('"')[0].split(',')[0]).lstrip('/')
            return ev, {sid: (parent or sid, int(bool(parent)), cwd, title)}
    except sqlite3.Error:
        pass
    return ev, {sid: (sid, 0, cwd, title)}


# ---------------------------------------------------------- OpenCode, Hermes

def opencode(path):
    c, ev, th = ro(path), [], {}
    try:
        for sid, parent, cwd, title in c.execute('SELECT id, parent_id, directory, title FROM session'):
            th[sid] = (parent or sid, int(bool(parent)), cwd, title)
        q = """SELECT id, session_id, time_created, json_extract(data,'$.modelID'),
          json_extract(data,'$.tokens.input'), json_extract(data,'$.tokens.cache.read'),
          json_extract(data,'$.tokens.cache.write'), json_extract(data,'$.tokens.output'),
          json_extract(data,'$.tokens.reasoning'), json_extract(data,'$.cost'), json_extract(data,'$.variant')
          FROM message WHERE json_extract(data,'$.role')='assistant'"""
        for mid, sid, t, m, i, cr, cw, o, r, cost, effort in c.execute(q):
            if (i or 0) + (cr or 0) + (o or 0) + (r or 0):
                ev.append([key('opencode', mid), t // 1000, sid, m or 'unknown', i or 0, cr or 0, cw or 0, 0,
                           (o or 0) + (r or 0), r or 0, 1, 0, 0, cost or None, effort])
    finally:
        c.close()
    return ev, th


def hermes(path):
    c, ev, th = ro(path), [], {}
    try:
        for sid, m, parent, cwd, title, t, n, i, o, cr, cw, r, cost in c.execute(
                'SELECT id, model, parent_session_id, cwd, title, started_at, api_call_count, input_tokens, '
                'output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, actual_cost_usd FROM sessions'):
            th[sid] = (parent or sid, int(bool(parent)), cwd, title)
            if (i or 0) + (o or 0) + (cr or 0):
                name = os.path.basename((m or 'unknown').replace('\\', '/')).removesuffix('.gguf')
                ev.append([key('hermes', sid), int(t), sid, name, i or 0, cr or 0, cw or 0, 0, o or 0, r or 0,
                           n or 1, 0, 0, cost or None])
    finally:
        c.close()
    return ev, th


# ------------------------------------------------------------------- Sources

LOGS = {   # append-only text logs: read from where we stopped last time
    'claude': (claude, [CLAUDE + '/projects', HOME + '/.config/claude/projects'], ('.jsonl',)),
    'codex': (codex, [CODEX + '/sessions', CODEX + '/archived_sessions'], ('.jsonl', '.jsonl.zst')),
    'grok': (grok, [HOME + '/.grok/sessions'], ('updates.jsonl',)),
}
DBS = {    # databases: re-read when the file (or its write-ahead log) changes
    'antigravity': (antigravity, HOME + '/.gemini/antigravity/conversations/*.db'),
    'opencode': (opencode, HOME + '/.local/share/opencode/opencode.db'),
    'hermes': (hermes, HERMES + '/state.db'),
}


def job(a):
    tool, path, off, st = a
    try:
        if tool in LOGS:
            return (a, *LOGS[tool][0](path, off, st), None)
        return (a, *DBS[tool][0](path), 0, None, None)
    except Exception as e:           # one unreadable file must not stop the rest
        return a, [], {}, off, st, f'{type(e).__name__}: {e}'


def connect():
    DB.parent.mkdir(exist_ok=True)
    c = sqlite3.connect(DB, check_same_thread=False, timeout=30)
    c.executescript('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=1048576;' + SCHEMA)
    if 'e' not in [r[1] for r in c.execute('PRAGMA table_info(event)')]:
        c.execute('ALTER TABLE event ADD COLUMN e TEXT')
    if c.execute('PRAGMA user_version').fetchone()[0] < VERSION:
        c.execute('DELETE FROM file')
        c.execute(f'PRAGMA user_version={VERSION}')
        c.commit()
    return c


class Scanner:
    def __init__(self, db):
        self.db = db
        self.progress = None
        self.models = {n: i for i, n in db.execute('SELECT id, name FROM model')}
        self.over = {}              # agent: True once its turn has ended
        for s, in db.execute("SELECT state FROM file WHERE state LIKE '%\"over\"%'"):
            self.over.update(json.loads(s)['over'])
        self.threads = {(t, e): i for i, t, e in db.execute('SELECT id, tool, ext FROM thread')}

    def pending(self):
        seen = {p: (s, m, o, st) for p, s, m, o, st in self.db.execute('SELECT * FROM file')}
        todo = []
        for tool, (_, roots, exts) in LOGS.items():
            for root in roots:
                for path, size, mtime in walk(root, exts):
                    old = seen.get(path)
                    if old and old[0] == size and (old[1] == mtime or path.endswith('.zst')):
                        continue
                    grew = old and size >= old[0]
                    todo.append(((tool, path, old[2] if grew else 0, json.loads(old[3] or 'null') if grew else None),
                                 size, mtime, size - (old[2] if grew else 0)))
        for tool, (_, pattern) in DBS.items():
            for path in glob.glob(pattern):
                size, mtime = 0, 0
                for f in (path, path + '-wal'):
                    try:
                        s = os.stat(f)
                        size, mtime = size + s.st_size, max(mtime, s.st_mtime)
                    except OSError:
                        pass
                old = seen.get(path)
                if not old or old[0] != size or old[1] != mtime:
                    todo.append(((tool, path, 0, None), size, mtime, size // 20))
        todo.sort(key=lambda x: x[2])          # oldest first, so originals win over forked copies
        return todo

    def scan(self):
        """Returns the earliest timestamp touched, or None if nothing changed."""
        todo = self.pending()
        if not todo:
            return None
        meta = {t[0][1]: t[1:3] for t in todo}
        total, done, low = sum(t[3] for t in todo) or 1, 0, None
        weight = {t[0][1]: t[3] for t in todo}
        self.progress = [0, len(todo)]
        errors = {}

        def take(results):
            nonlocal done, low
            for k, (a, ev, th, off, st, err) in enumerate(results):
                if err:
                    errors[a[1]] = err       # not recorded as read, so it is retried
                else:
                    t = self.store(a[0], ev, th)
                    low = min(low, t) if low and t else (t or low)
                    self.over.update((st or {}).get('over') or {})
                    self.db.execute('INSERT OR REPLACE INTO file VALUES(?,?,?,?,?)',
                                    (a[1], *meta[a[1]], off, json.dumps(st) if st else None))
                done += weight[a[1]]
                self.progress = [done / total, len(todo)]
                if k % 100 == 99:
                    self.db.commit()

        jobs = [t[0] for t in todo]
        if total > 150e6 and len(jobs) > 4:
            with ProcessPoolExecutor(min(6, max(1, (os.cpu_count() or 2) - 2))) as ex:
                take(ex.map(job, jobs, chunksize=4))
        else:
            take(map(job, jobs))
        self.titles()
        self.db.execute("INSERT OR REPLACE INTO note VALUES('errors',?)", (json.dumps(errors),))
        self.db.execute("INSERT OR REPLACE INTO note VALUES('scanned',?)", (str(int(time.time())),))
        self.db.commit()
        self.progress = None
        return low

    def store(self, tool, ev, th):
        ids = self.threads
        for ext, (root, sub, cwd, title) in th.items():
            if (tool, ext) not in ids:
                ids[tool, ext] = self.db.execute('INSERT INTO thread(tool,ext,root,sub,cwd,title) VALUES(?,?,?,?,?,?)',
                                                 (tool, ext, root, sub, cwd, title)).lastrowid
            else:
                self.db.execute('UPDATE thread SET root=CASE WHEN ?=1 THEN ? ELSE root END, sub=MAX(sub,?), '
                                'cwd=COALESCE(cwd,?), title=COALESCE(?,title) WHERE id=?',
                                (sub, root, sub, cwd, title, ids[tool, ext]))
        rows = []
        for e in ev:
            if e[3] not in self.models:
                self.models[e[3]] = self.db.execute('INSERT INTO model(name) VALUES(?)', (e[3],)).lastrowid
            rows.append((e[0], e[1], ids[tool, e[2]], self.models[e[3]], *e[4:14], e[14] if len(e) > 14 else None))
        self.db.executemany(
            'INSERT INTO event(id,t,th,m,i,cr,cw,cw1,o,r,n,x,w,v,e) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET '
            # A fork re-logs its parent's calls with new times, so the earliest copy is the real one.
            'th=CASE WHEN excluded.t<t THEN excluded.th ELSE th END, m=CASE WHEN excluded.t<t THEN excluded.m ELSE m END, '
            't=MIN(t,excluded.t), i=MAX(i,excluded.i), cr=MAX(cr,excluded.cr), cw=MAX(cw,excluded.cw), cw1=MAX(cw1,excluded.cw1), '
            'o=MAX(o,excluded.o), r=MAX(r,excluded.r), n=MAX(n,excluded.n), w=MAX(w,excluded.w), '
            'v=COALESCE(excluded.v,v), e=COALESCE(excluded.e,e)', rows)
        return min((r[1] for r in rows), default=None)

    def titles(self):
        """Codex keeps thread titles apart from its logs."""
        for p in glob.glob(CODEX + '/state_*.sqlite'):
            try:
                c = ro(p)
                got = c.execute("SELECT COALESCE(name,title), id FROM threads WHERE COALESCE(name,title,'')<>''").fetchall()
                c.close()
                self.db.executemany("UPDATE thread SET title=? WHERE tool='codex' AND ext=? AND title IS NOT ?",
                                    [(t, i, t) for t, i in ((' '.join(t.split())[:60], i) for t, i in got)])
            except sqlite3.Error:
                pass


if __name__ == '__main__':
    t0 = time.time()
    db = connect()
    print('earliest change', Scanner(db).scan(), f'{time.time() - t0:.1f}s')
    print(db.execute("SELECT v FROM note WHERE k='errors'").fetchone())
    for r in db.execute('SELECT tool, COUNT(*), SUM(i+cr+cw+cw1+o), SUM(o), date(MIN(t),"unixepoch"), date(MAX(t),"unixepoch") '
                        'FROM event JOIN thread ON thread.id=th GROUP BY 1'):
        print(r)
