"""Public API list prices (USD per million tokens), from models.dev.

rates.json is a snapshot, so the app works offline. "Refresh prices" downloads the
current list; nothing about you or your usage is sent. To price something yourself,
add it to data/my-prices.json:  {"model-name": [input, output, cache_read, cache_write]}
"""
import json, re, time, urllib.request
from pathlib import Path

HERE = Path(__file__).parent
SNAP, MINE = HERE / 'rates.json', HERE / 'data' / 'my-prices.json'
URL = 'https://models.dev/api.json'
FIRST = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'mistral', 'moonshotai', 'alibaba', 'zai', 'minimax',
         'opencode', 'openrouter']
EFFORT = r'-(none|minimal|low|medium|high|xhigh|max|thinking|control)$'


def refresh():
    req = urllib.request.Request(URL, headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(req, timeout=60) as r:
        d = json.load(r)
    out = {}
    for p in FIRST + sorted(set(d) - set(FIRST)):
        for name, m in (d.get(p) or {}).get('models', {}).items():
            c, k = m.get('cost') or {}, name.split('/')[-1].lower()
            if k in out or not c.get('input') or not c.get('output'):
                continue
            if p not in FIRST and not re.search(r'muse|nemotron|inkling|llama|qwen|gemma|phi|command', k):
                continue
            row = [c['input'], c['output'], c.get('cache_read', c['input']), c.get('cache_write', c['input'])]
            for t in c.get('tiers') or []:
                if (t.get('tier') or {}).get('type') == 'context':
                    row.append([t['tier']['size'], t['input'], t['output'], t.get('cache_read', t['input']),
                                t.get('cache_write', t['input'])])
            out[k] = row
    if len(out) < 100 or not any(k.startswith('claude') for k in out):
        raise ValueError('the price list looked incomplete, so the old one was kept')
    tmp = SNAP.with_suffix('.tmp')
    tmp.write_text(json.dumps({'date': int(time.time()), 'rates': out}, separators=(',', ':')))
    tmp.replace(SNAP)
    return len(out)


class Prices:
    def __init__(self):
        d = json.loads(SNAP.read_text())
        self.date, self.rates = d['date'], d['rates']
        try:
            self.rates.update({k.lower(): v for k, v in json.loads(MINE.read_text()).items()})
        except FileNotFoundError:
            pass
        except (ValueError, AttributeError) as e:
            print('data/my-prices.json ignored:', e)
        self.memo = {}

    def find(self, model):
        """(rate row, name it was priced as) or (None, None)."""
        if model not in self.memo:
            k, hit = model.lower().split('/')[-1].split(':')[0], None
            for _ in range(6):
                if k in self.rates:
                    hit = k
                    break
                n = re.sub(r'(-contributor)?-free$|-build$|[-@]20\d{6}$|-20\d\d-\d\d-\d\d$', '', k)
                n = re.sub(EFFORT, '', n) if n == k else n
                if n == k:
                    break
                k = n
            self.memo[model] = (self.rates[hit], hit) if hit else (None, None)
        return self.memo[model]


def cost(rate, i, cr, cw, cw1, o, n, x, w):
    """(input, cache read, cache write, output, saved by cache) in dollars."""
    ri, ro, rcr, rcw = rate[:4]
    if len(rate) > 4:
        prompt = (i + cr + cw + cw1) / (n or 1)
        for size, *tier in rate[4:]:
            if prompt > size:
                ri, ro, rcr, rcw = tier
    k = 1e-6 * (2 if x & 1 else 1) * (1.1 if x & 2 else 1)
    a, b, c = i * ri * k, cr * rcr * k, (cw * rcw + cw1 * 2 * ri) * k
    return a, b, c, o * ro * k + w * .01, (cr + cw + cw1) * ri * k - b - c


if __name__ == '__main__':
    print(refresh(), 'models priced')
