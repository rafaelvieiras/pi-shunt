# pi-shunt

A Pi extension that keeps large file reads out of your main model's context.

A coding agent reads five files to answer one question. It dumps a whole file into context and pays for those tokens on every later turn. Most of that work is I/O, not reasoning. `pi-shunt` sends the I/O to a worker model and returns only a short answer.

The idea comes from [Spotify's shunt plugin](https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90). This equivalent is native to the [Pi coding agent](https://github.com/earendil-works/pi): it uses Pi's `tool_call` hook and Pi's model registry, so it needs no server and no extra credentials.

## Features

- **Hard gate** — a `tool_call` hook blocks `read` above a line limit (350 by default) and blocks `cat`/`head`/`tail`/`less`/`more` on large files.
- **`bulk_read` tool** — sends one focused question plus the files to the worker model and returns structured bullets only. The files never enter the main context.
- **`code_write` tool** — sends a spec plus a reference file to the worker, strips markdown fences, and writes the result straight to disk. The generated code never enters the main context.
- **Targeted reads always pass** — `read` with `offset`/`limit`, `grep`, `rg`, piped commands (`cat file | grep x`) and small files are never blocked.
- **Session control** — `/shunt on|off|status` toggles the gate and shows a token report.
- **Fail-open** — when no worker model can be resolved, the gate stays out of the way.

## Install

```bash
pi install git:github.com/rafaelvieiras/pi-shunt
```

Or load it for one session:

```bash
pi -e /path/to/pi-shunt
```

## Configure

Set environment variables in your shell profile, or create `.pi/shunt.json` in the project root (environment variables win). Pi asks for project trust before it reads project-local config.

| Variable | Default | Purpose |
|---|---|---|
| `SHUNT_MODEL` | active model | Worker model, as `provider/modelId` or a bare model id |
| `SHUNT_PROVIDER` | from `SHUNT_MODEL` | Provider for a bare model id |
| `SHUNT_MIN_LINES` | `350` | Line count above which the gate blocks a whole-file read |
| `SHUNT_TIMEOUT_SECONDS` | `60` | Limit for one worker call |
| `SHUNT_MAX_CORPUS_BYTES` | `2097152` | Maximum bytes sent in one worker call |
| `SHUNT_TEMPERATURE` | `0.2` | Worker sampling temperature |
| `SHUNT_DISABLED` | unset | Set to `1` to turn the extension off |

Example with 9router:

```json
{
	"model": "9router/ocg/deepseek-v4.1-flash"
}
```

Or:

```bash
export SHUNT_MODEL=9router/ocg/deepseek-v4.1-flash
export SHUNT_MIN_LINES=350
```

When `SHUNT_MODEL` is unset, the worker uses the active model. The files still stay out of the main context, so the token savings remain.

## How it works

```
main model ── read big.ts ──▶ tool_call hook ── block ──▶ reason: use bulk_read
main model ── bulk_read(question, paths) ──▶ worker model (Pi model registry)
                                              │
main model ◀── bullets only ◀─────────────────┘  files never enter main context

main model ── code_write(spec, reference, target) ──▶ worker model
                                                       └─▶ file written to disk
main model ◀── "Wrote N lines to target" ◀─────────────┘
```

Three pieces, from hard gate to soft hint:

1. **Hook** (`tool_call`): blocks whole-file reads over the limit and plain file-dump bash commands. Targeted reads pass. The block reason names the file and tells the model to call `bulk_read` or to use `offset`/`limit`.
2. **Tools**: `bulk_read` and `code_write`. The model calls a tool with named arguments. The extension builds the request, calls the worker, removes markdown fences and reports usage.
3. **Prompts**: tool descriptions and guidelines tell the model when to use each tool. The hook still enforces the rule when the model ignores the hint.

Every delegation is one shot and nothing is stored server-side. Re-sending a file on a follow-up is cheap for the main context, because the corpus goes to the worker and never enters the main context.

### Tools

`bulk_read`

```json
{
	"question": "What does Service.java do?",
	"paths": ["src/Service.java", "src/Handler.java"]
}
```

Use it for questions about one or more large files. The answer is a bullet list, not the file content.

`code_write`

```json
{
	"spec": "Write tests for UserService",
	"reference": "tests/OrderTest.java",
	"target": "tests/UserTest.java"
}
```

Use it for tests, config stubs, type stubs and boilerplate that follow an existing pattern. The reference file is required. When `target` is set, the code goes to disk and only a short confirmation returns. Without `target`, the generated code is returned to the caller. On an existing target, the extension asks for confirmation when a UI is available.

### `/shunt` command

- `/shunt off` — disable the gate for this session.
- `/shunt on` — enable the gate again.
- `/shunt status` — show the worker model, the line limit and counters: blocked reads, blocked bash, `bulk_read` calls, `code_write` calls, estimated corpus tokens, answer tokens, saved context tokens and worker usage.

## What does not get delegated

- **Editing and debugging** — the worker summary can lack exact line numbers or miss a thread-safety bug. Confirm exact lines with `read` and `offset`/`limit` or `grep` before editing. Debugging, architectural decisions and safety-critical code stay on the main model.
- **Small files** — below the line limit, delegation overhead is larger than the savings. The threshold defaults to 350 lines.
- **Non-text files** — images, PDFs, archives and other binary files pass through the gate untouched.
- **Piped and targeted commands** — `cat file | grep x`, `head -n 20 file`, `rg`, `git` and other bounded reads pass through.

## Limits

- **Line numbers in answers are approximate.** Use targeted reads before editing.
- **Answer quality follows the worker model.** A small worker can miss details.
- **Each call is a round trip.** Default timeout is 60 seconds; large generations can hit it.
- **The worker model must be available through Pi.** The extension uses `ctx.modelRegistry`, so the provider must be authenticated in Pi.
- **Worker tokens are real tokens.** The savings are in the main model's context window and in the repeated cost of every later turn, not in a free worker.

## Measure baseline and results

`scripts/measure.ts` reads Pi session logs and reports token usage, tool calls, gate candidates, context carry and `bulk_read`/`code_write` events. It can also cross-check against the 9router SQLite database over ssh.

```bash
node scripts/measure.ts --days 14 \
  --provider 9router --model ocg/deepseek-v4.1-flash

# Server-side cross-check (optional):
node scripts/measure.ts --days 14 \
  --provider 9router --model ocg/deepseek-v4.1-flash \
  --9router-ssh root@host --9router-db /path/to/data.sqlite \
  --9router-provider opencode-go --9router-model deepseek-v4.1-flash \
  --json report.json
```

Gate candidates are whole-file `read` calls and plain file-dump bash commands whose result has more than `--min-lines` lines (default 350). Context carry estimates `tokens × later turns in the session`. The savings estimate assumes a worker answer of about 13% of the corpus (measured in the smoke test).

## Development

```bash
npm ci
npm run typecheck
npm test
```

Tests use the Node 24 test runner with native TypeScript type stripping. No build step.

## Credit

Design, prompts and hook rules follow [Spotify's shunt plugin](https://github.com/spotify/portal-ai-plugins) (Apache-2.0), described in [Portal by Spotify cut my Claude Code token usage by 90%](https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90). This repository is an independent Pi-native implementation.

## License

MIT
