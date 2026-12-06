# AGENTS.md

Guidance for AI agents (and tools) reading or editing this repository.

## What this project is

A minimal TypeScript/ESM agent harness. Natural-language input drives an LLM
(DeepSeek / ModelScope, failover router) that may call tools (search, fetch,
render, crawl, download, file read/write, shell, todo), with config-driven
role switching ("presets").

## Commands

```sh
pnpm install          # install deps (first time)
pnpm dsh              # run source directly via tsx (interactive REPL)
pnpm dsh prompt "…"   # one-shot task
pnpm typecheck        # tsc --noEmit over src (run before claiming done)
pnpm typecheck:all    # tsc also over test/ (tsconfig.test.json)
pnpm build            # tsc emit → dist/ (rootDir src)
pnpm test             # vitest
```

The root `./dsh` wrapper resolves its own location and runs src/main.ts with
the project-local tsx; node comes from PATH. No build step required.
External binaries on demand: `yt-dlp` + `ffmpeg` (media-download), Chromium via
`pnpm exec playwright install chromium` (web-render).

## Repository layout

```
src/types/                 type contract only, no runtime code
                           (message/tool/llm/context/crawl-policy/cache-shape)
src/utils/                 pure helpers + the single stdout/stderr gate (logger)
                           + markdown render / truncate / format / cookies /
                           sleep / arguments / usage / jsonc / project-root / display
src/implementations/session/   Session (append-only) + createMessage
src/implementations/llm/       OpenAI-compatible base + factory + router + scripted
src/implementations/tools/     tools, grouped by domain:
                                 web/      fetch, render, crawl, site-crawl, search, html-cleaner
                                 download/ file-download, media-download, bulk-fetch
                                 fs/       read, write, list, search-file, input-read,
                                           document-read, file-info
                                 agent/    shell, todo-write
                                 support/  shared guards (safe-fetch, robots, path-safety,
                                           private-ip, output-layout, manifest, tool-args, read-cap)
                               barrel index.ts exports tool classes + Args/Options only;
                               guards are imported by deep path
src/implementations/cache/     ResponseCache (disk cache with ETag revalidation)
src/core/agent-loop/           orchestration: run / runStream + compact + fold (send-time
                               projection: stale tool results → deterministic stubs)
src/preset/                    ToolRegistry + plugins + loadPreset
src/config/                    user config schema + loader
src/cli/                       parse-args / help / banner / repl / answer / preview / trace / cache / turn-view
src/panel/                     local work panel (dsh panel): api.ts (data assembly) +
                               views.ts (SSR templates) + server.ts (node:http routes) +
                               sanitize.ts (markdown → safe HTML); binds 127.0.0.1 and its
                               file route is gated on the resolved path
src/app/                       runtime assembly (buildRuntime) + session naming (title) + turn recording
src/trace/                     recorder (meta/run/compact JSONL) + reader (replay + target resolution)
src/shims/                   ambient .d.ts for untyped deps (mammoth)
src/main.ts                    thin entry: parse → config → build → dispatch
test/                      vitest files (committed; covered by typecheck:all)
```

## Hard boundaries

- `core/agent-loop` speaks only in contracts: `LLMProvider` / `Tool` / `AgentEvent` come from
  `types`, and the session contract plus `createMessage` from `implementations/session`
  (which owns the append-only Session). It must never import a concrete provider, a tool
  implementation, or the cache. It emits facts via `onEvent` and writes no streams itself.
- Only `implementations/llm` may reference HTTP, auth, or vendor payload shape.
- Only `utils/logger` may write to stdout/stderr. stdout = answer only;
  stderr = all diagnostics. This is what makes `> report.md` correct.
- Network calls with model-controlled URLs go through `tools/support/safe-fetch`
  (per-hop SSRF) or provider-side fixed endpoints; robots policy is decided by
  config (`crawl.robots`), never by a model-visible parameter. The policy value
  type lives in `types/crawl.ts` so config and tools depend downward, not on
  each other.
- Output file placement goes through `tools/support/output-layout` +
  `tools/support/manifest`; tools never invent their own directory scheme.
- Cross-tool boilerplate has a single source: arg validation via
  `tools/support/tool-args`, truncation notice via `utils/truncate`, byte
  formatting via `utils/format`, stat-before-read via `tools/support/read-cap`.
- Validate at boundaries (model args, wire JSON, config/preset files) with Zod;
  trust types inside the process. Do not add runtime validation for values the
  static types already guarantee.
- Panel binds 127.0.0.1 only, and every request is checked twice: `Host` must be loopback
  (DNS rebinding would otherwise hand an external domain this origin), and non-GET requests
  carrying `Origin`/`Referer`/`Sec-Fetch-Site` must be same-origin — without that, any web page
  open in this machine's browser could drive the panel's write endpoints (run = spend quota,
  remove = delete files, config = rewrite secrets).
- Its file route enforces `withinRoot(project root)` **and** a top-level directory whitelist
  (output/input/docs/profiles), evaluated on the **resolved** path — never on the first segment
  of the raw string: `output/../config.json` starts in a whitelisted directory but lands in the
  project root, so reading secrets and deleting them would both pass a prefix-only check.
  Cache keys are shape-validated before any path join; model-authored markdown is rendered only
  through `panel/sanitize` (raw HTML escaped, link protocols whitelisted) and pages ship a CSP.
  Panel never re-implements data logic: it calls the same trace/manifest/cache functions the CLI uses.
- Fold projection (`toolFreshTurns`) is a pure, deterministic send-time view:
  Session and Trace keep full tool results; the stub never touches history and
  must not contain clock/random values (cross-process replays must be byte-identical
  so provider prefix caching survives `continue`).

## Conventions

- Layering direction, the single stdout/stderr gate, the panel's resolved-path whitelist and
  the "markdown only via sanitize" rule are asserted by `test/architecture.test.ts`;
  relax a rule there only together with this file.
- ESM everywhere (`"type": "module"`); relative imports use `.js` extensions.
- `verbatimModuleSyntax` is on: type-only imports must use `import type`.
- Strict flags are on (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noImplicitOverride`, `useUnknownInCatchVariables`). Index access yields
  `T | undefined`; optional properties use conditional spread
  `...(x !== undefined ? { x } : {})` instead of assigning `undefined`.
- Avoid the non-null assertion `!`; prefer control-flow narrowing.
- Closed unions are switched on their discriminant and end in a default/assert;
  mergeable unions fall through a documented default.
- Files end with exactly one trailing newline.

## Invariants

- `Session` is append-only; tool messages must carry `toolCallId`.
- `Session` is append-only; tool messages must carry `toolCallId`.
- Trace files are append-only **for the program**: events (meta/run/compact) are never
  rewritten in place. Renaming appends a `meta` event (last one wins); user-initiated
  `dsh trace remove` deleting whole session files (+ todo sidecar in `traces/todo/`,
  never output/) is maintenance, not a rewrite. Default titles (`session_N`) are
  assigned once at the first run and persisted — display names must never be
  computed at read time. Fold watermarks ride on run records (`folded: toolCallId[]`).
- `Tool` instances are long-lived and hold no per-call *business* state
  (never cache an AbortSignal or request-scoped data across calls). Cross-call
  performance state is allowed and must be documented: robots/DNS caches,
  crawl-delay pacing timestamps, response-cache GC. Per-call mutable inputs
  (queues, visited sets) live inside `execute`.
- `ToolRegistry.register` returns a disposer; mount/unmount are symmetric.
- A tool failure is fed back to the model as a `tool` message, not thrown;
  an LLM failure ends the run with `finishReason: 'error'`.
- Cache/manifest failures degrade to diagnostics and never abort the primary
  operation (download, crawl).

## Definition of done

1. `pnpm typecheck` passes; if tests changed, `pnpm typecheck:all` too.
2. `pnpm test` green (run twice when the change touches timing/cleanup logic).
3. Any changed module's `README.md` and `architecture.md` are updated.
4. Public APIs keep their JSDoc contract comments.
5. Every fixed bug leaves one regression assertion behind in test/.

## Extension point: adding a tool plugin (loading not yet implemented)

A plugin is a module exporting a `ToolPlugin`. Register via `ToolRegistry.register`,
which returns a disposer; mount/unmount are symmetric. External plugin loading is
intentionally deferred — keep `ToolPlugin` / `ToolRegistry` / `Disposer` signatures
stable for future activation.

## Comment convention

- Explain WHY (problem solved, design intent); never restate what the code says.
- Define a term in plain words at first use.
- Formal, precise wording; compact one-line code where the body is short.
