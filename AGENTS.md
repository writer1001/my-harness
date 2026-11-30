# AGENTS.md

Guidance for AI agents (and tools) reading or editing this repository.

## What this project is

A minimal TypeScript/ESM agent harness. Natural-language input drives an LLM
(DeepSeek) that may call tools (web search, web fetch, file read/write), with
config-driven role switching ("presets").

## Commands

```sh
pnpm install          # install deps (first time)
pnpm dsh              # run source directly via tsx (interactive REPL)
pnpm dsh prompt "…"   # one-shot task
pnpm typecheck        # tsc --noEmit (run before claiming done)
pnpm build            # tsc emit → dist/ (rootDir src)
pnpm test             # vitest
```

The root `./dsh` wrapper uses project-local node + tsx, does not change the
caller's working directory, and needs no build.

## Repository layout

```
src/types/                 type contract only, no runtime code
src/utils/                 pure helpers + the single stdout/stderr gate (logger)
src/implementations/session/   Session (append-only) + createMessage
src/implementations/llm/       DeepSeekProvider (only module that knows HTTP/wire)
src/implementations/tools/     tools (fetch / file-read / file-write / search)
src/core/agent-loop/           orchestration: run (blocking) + runStream (streaming)
src/preset/                    ToolRegistry + plugins + loadPreset
src/config/                    user config schema + loader (file → env → default)
src/cli/                       parse-args / help / banner / trace
src/trace/                     recorder (JSONL) + reader
src/main.ts                    dependency assembly + dispatch
```

## Hard boundaries

- `core/agent-loop` depends only on interfaces (`LLMProvider`, `Session`, `Tool`);
  never import a concrete provider or tool.
- Only `implementations/llm` may reference HTTP, auth, or vendor payload shape.
- Only `utils/logger` may write to stdout/stderr. stdout = answer only;
  stderr = all diagnostics. This is what makes `> report.md` correct.
- Validate at boundaries (model args, wire JSON, config/preset files) with Zod;
  trust types inside the process. Do not add runtime validation for values the
  static types already guarantee.

## Conventions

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
- `Tool` instances are long-lived and must hold no per-call state.
- `ToolRegistry.register` returns a disposer; mount/unmount are symmetric.
- A tool failure is fed back to the model as a `tool` message, not thrown;
  an LLM failure ends the run with `finishReason: 'error'`.

## Definition of done

1. `pnpm typecheck` passes.
2. Any changed module's `README.md` and `architecture.md` are updated.
3. Public APIs keep their JSDoc contract comments.

## Extension point: adding a tool plugin (loading not yet implemented)

A plugin is a module exporting a `ToolPlugin`. Register via `ToolRegistry.register`,
which returns a disposer; mount/unmount are symmetric. External plugin loading is
intentionally deferred — keep `ToolPlugin` / `ToolRegistry` / `Disposer` signatures
stable for future activation.

## Comment convention

- Explain WHY (problem solved, design intent); never restate what the code says.
- Define a term in plain words at first use.
- Formal, precise wording; compact one-line code where the body is short.

