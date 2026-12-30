# AGENTS.md — guidance for contributors (humans and LLM agents)

> Read this before writing code. It lists the principles that do not bend and
> the conventions every change must follow.

## What pi-shunt is

A Pi extension that keeps large file reads and boilerplate generation out of the
main model's context. A `tool_call` hook blocks whole-file reads over a line
limit and points the model to two tools: `bulk_read` delegates a focused question
over one or more files to a worker model and returns only a bullet answer;
`code_write` delegates code generation from a spec plus a reference file and
writes the result straight to disk.

## Principles that do not bend

1. **The main context stays small.** Files and generated code travel to the
   worker model and never enter the main model's context unless the caller asks
   for generated code (no `target`).
2. **Fail-open gate.** When no worker model can be resolved, when the extension
   is disabled or when a file is not text, the gate must let the tool call pass.
   A broken gate must not block work.
3. **Targeted reads always pass.** `read` with `offset` or `limit`, pipes,
   redirects, `grep`, `rg`, `git`, `head -n`, `tail -n` and small files are
   never blocked.
4. **No extra credentials or servers.** Worker calls go through Pi's
   `ctx.modelRegistry`; the extension never reads or stores API keys and never
   calls the network directly.
5. **Public repository hygiene.** English only in code, comments, docs, tests
   and commits. No maintainer or operator data: no home paths, hostnames, IPs,
   domains, credentials or personal model names in fixtures or examples.
6. **Small dependencies.** Runtime imports are only Pi host packages (`typebox`
   and type-only imports from `@earendil-works/pi-coding-agent`) plus Node
   built-ins.
7. **Tests belong with the rule.** Every non-trivial behaviour has a test named
   after what it protects: gate rules, line counting, corpus building, fence
   stripping, worker errors and timeouts, tool behaviour and `/shunt` control.

## Repository layout

```
src/config.ts       env and .pi/shunt.json configuration, model spec parsing
src/gate.ts         pure read/bash gate rules and command parser
src/files.ts        line counting, text detection, corpus building and XML wrap
src/text.ts         fence stripping, line count, token estimate
src/worker.ts       worker call through Pi model registry, prompts, user text
src/stats.ts        per-process counters and savings summary
src/extension.ts    hook, tools, /shunt command wiring
src/index.ts        Pi package entry point
tests/              node --test suites using native TypeScript type stripping
```

## Conventions

- **Commits:** short imperative English messages with a Conventional Commit
  prefix (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`). No AI or
  tool co-author trailers.
- **Branches and PRs:** work goes on a branch (`feat/...`, `fix/...`) and enters
  through a pull request. Never push directly to the default branch.
- **Indentation:** tabs for TypeScript, JSON and markdown code blocks. Keep the
  existing style of each file.
- **Error messages:** start with `pi-shunt:` when the message reaches the model,
  and say what to do next (for example `use bulk_read` or `use read with
  offset/limit`).
- **Self-check before committing:**

```bash
npm run typecheck
npm test
```
