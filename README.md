<div align="center">

<h1>Meterhead</h1>

**What would your AI tools cost if you paid for every token?**<br>
A live meter for Claude Code, Codex, Antigravity, OpenCode, Grok and Hermes.

<a href="docs/demo.mp4"><img src="docs/demo.webp" alt="Meterhead: a rolling dollar total above a night road where every pair of lights is a running agent, followed by charts and a replay of the whole history" width="100%"></a>

[Watch the full video](docs/demo.mp4) · [Get started](#get-started) · [How it counts](#how-it-counts)

<sub>The video uses invented demo data.</sub>

</div>

## What you get

- **The meter.** Everything you have used, at public API prices, rolling up as your agents work.
- **The road.** Every pair of lights is one running agent. The more its session costs an hour, the faster it drives.
- **Dollars an hour, right now**, for each session and all of them together.
- **Your history** by tool, model and project. Drag to zoom, press Esc to go back, or replay it all from day one.
- **What each reasoning level costs.** Low against max, for the same model: cost, thinking and output per call.
- **Is the subscription worth it?** Type in what you pay and see how many times over you have earned it back.
- **What if** one model had done all the work, what caching saved you, your records, and a receipt to share.

It needs Python and nothing else: no packages, no account, no build step. Your usage never leaves your computer.

## Get started

You need [Python 3.12 or newer](https://www.python.org/downloads/). Python 3.14 can also read the logs Codex has compressed.

```
git clone https://github.com/dlowzzxx/meterhead.git
cd meterhead
python app.py
```

On a Mac, use `python3 app.py`. Or skip the terminal:

| | Start it | |
|---|---|---|
| **Windows** | Double-click `Meterhead.cmd` | `python win.py` adds a desktop shortcut |
| **Mac** | Double-click `Meterhead.command` | If macOS blocks a downloaded copy, use the terminal instead |

Meterhead opens in its own window if you have Chrome or Edge (or Brave on a Mac), otherwise in your browser.
It stops by itself about four minutes after you close it.

The first start reads all your logs, which can take a minute. After that it only reads what is new.

> [!NOTE]
> Meterhead is used daily on Windows. Mac support is new: if something looks wrong, please open an issue.

## Your data stays yours

- It only reads the logs your tools already keep. It never changes them.
- It stores token counts, folder names and session titles in `data/`, not your conversations. Codex names an untitled session after its opening words, so those can appear as a title.
- The page is served to your own computer only, and other websites are refused.
- The only download is the public price list from [models.dev](https://models.dev).

Tools delete old logs, but Meterhead keeps the numbers it has already read. Open it now and then, and don't delete `data/meterhead.db`.

## Which tools count

| Tool | Counted? |
|---|---|
| Claude Code, Codex, OpenCode, Hermes, Antigravity, Grok | Yes |
| Apps that run the real Claude Code or Codex underneath, such as T3 Code | Usually, as Claude Code or Codex, because those still write their normal logs |
| Tools that call the models themselves and keep their own logs | Not yet. [Add yours](#add-a-tool) |
| Chat websites and cloud sessions | No. They keep no token counts on your computer |

Subscription or API key makes no difference. If you moved a tool's folder with `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `HERMES_HOME`, Meterhead follows it.

## How it counts

- Each model call counts once, even when a tool logs it several times or copies it into a forked session.
- Fresh input, cache reads, cache writes and output are priced separately, with long-prompt rates where a provider has them.
- Thinking is billed as output, so higher reasoning levels show up in the cost. The level itself comes from Claude Code, Codex and OpenCode logs.
- Past usage is valued at today's prices. It is an estimate, not a bill.
- Claude Code and Codex sessions stop showing as running when their turn ends. The other tools drop off three minutes after their last call.

**New models** show up by themselves, and prices refresh weekly. A model with no public price still has its tokens counted, at $0. To set a price yourself, create `data/my-prices.json` with dollars per million tokens for input, output, cache read and cache write, then restart:

```json
{ "my-model": [2, 10, 0.1, 2.5] }
```

## Add a tool

Each tool is one short reader function in [`scan.py`](scan.py). Write yours, list it in `LOGS` or `DBS`, and give it a name in [`web/`](web). If a tool changes its log format, fix its reader and raise `VERSION`.

Check your work with `python tests/test_meterhead.py` while Meterhead is closed. It uses invented logs, never yours.

## License

[MIT](LICENSE). Meterhead is an independent project, not affiliated with the companies whose tools it reads.
