"""Starts the real app on invented logs in a throwaway home folder. Run: python tests/test_meterhead.py"""
import datetime, gzip, json, os, shutil, subprocess, sys, tempfile, time, unittest, urllib.error, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
URL = 'http://127.0.0.1:8737'


def write(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in rows), encoding='utf8')


def when(ago):
    return datetime.datetime.fromtimestamp(time.time() - ago, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def claude(sid, reply, ago, stop):
    return {'type': 'assistant', 'sessionId': sid, 'cwd': '/Users/demo/code/app', 'timestamp': when(ago), 'effort': 'high', 'message': {
        'id': reply, 'model': 'claude-opus-5', 'stop_reason': stop,
        'usage': {'input_tokens': 100, 'cache_read_input_tokens': 1000, 'output_tokens': 10}}}


def get(path, **headers):
    with urllib.request.urlopen(urllib.request.Request(URL + path, headers=headers), timeout=10) as r:
        body = r.read()
    return json.loads(gzip.decompress(body) if body[:2] == b'\x1f\x8b' else body)


class Meterhead(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        cls.addClassCleanup(shutil.rmtree, cls.tmp, ignore_errors=True)
        app, home = cls.tmp / 'app', cls.tmp / 'home'
        app.mkdir()
        for f in ('app.py', 'scan.py', 'prices.py', 'win.py', 'rates.json'):
            shutil.copy(ROOT / f, app)
        shutil.copytree(ROOT / 'web', app / 'web')
        # One reply logged twice while streaming, a working session, a finished one, and Codex.
        write(home / '.claude/projects/a/busy.jsonl', [claude('busy', 'm1', 60, 'tool_use')] * 2 + [claude('busy', 'm2', 30, 'tool_use')])
        write(home / '.claude/projects/a/done.jsonl', [claude('done', 'm3', 30, 'end_turn')])
        usage = {'input_tokens': 500, 'cached_input_tokens': 200, 'output_tokens': 20}
        write(home / '.codex/sessions/2026/rollout-x.jsonl', [
            {'timestamp': when(50), 'type': 'session_meta', 'payload': {'id': 'cx', 'cwd': '/Users/demo/code/app'}},
            {'timestamp': when(50), 'type': 'turn_context', 'payload': {'model': 'gpt-5', 'effort': 'low'}},
            {'timestamp': when(40), 'type': 'token_usage_record', 'payload': {'response_id': 'r1', 'usage': usage}}])
        env = {**os.environ, 'HOME': str(home), 'USERPROFILE': str(home), 'HERMES_HOME': str(home / 'hermes')}
        env.pop('CLAUDE_CONFIG_DIR', None), env.pop('CODEX_HOME', None)
        cls.app = subprocess.Popen([sys.executable, 'app.py', '--no-window'], cwd=app, env=env)
        cls.addClassCleanup(cls.app.wait)
        cls.addClassCleanup(cls.app.terminate)
        for _ in range(100):
            try:
                if get('/api/status')['ready']:
                    return
            except OSError:
                pass
            time.sleep(.2)
        raise RuntimeError('Meterhead did not start')

    def test_every_call_is_counted_once(self):
        tools = get('/api/about')['tools']
        self.assertEqual({t: v[0] for t, v in tools.items()}, {'claude': 3, 'codex': 1})
        self.assertEqual(get('/api/about')['errors'], {})
        self.assertEqual(sum(sum(r[4:8]) for r in get('/api/data')['rows']), 3 * 1110 + 520)

    def test_reasoning_level_is_kept(self):
        self.assertEqual({r[14] for r in get('/api/data')['rows']}, {'high', 'low'})

    def test_finished_sessions_are_not_running(self):
        self.assertEqual(sorted(c['tool'] for c in get('/api/live?scan=1')['cabs']), ['claude', 'codex'])

    def test_other_sites_are_refused(self):
        with self.assertRaises(urllib.error.HTTPError) as e:
            get('/api/data', Host='example.com')
        self.assertEqual(e.exception.code, 403)


if __name__ == '__main__':
    unittest.main()
