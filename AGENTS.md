# AGENTS.md

Guidance for AI agents and tools reading or editing this repository.

## What this project is

A minimal TypeScript/ESM agent harness. Natural-language input drives an LLM that may call tools
— search, fetch, render, crawl, download, file read/write, shell, todo — and whose behaviour
switches by configuration-driven role files. Conceptual reasoning lives in `docs/architecture.md`;
this file only states rules an editor must obey.

## Commands

```sh
pnpm install          # first time
pnpm dsh              # interactive REPL from source, no build
pnpm dsh prompt "…"   # one-shot task
pnpm dsh prune        # batch cleanup of stale sessions (preview by default; --apply deletes)
pnpm dsh doctor       # read-only self-check: egress, backends, deps, ledger (spends no tokens)
pnpm typecheck        # tsc --noEmit over src; run before claiming done
pnpm typecheck:all    # same gate over test/
pnpm build            # tsc emit to dist/
pnpm test             # vitest run
```

The root `./dsh` wrapper resolves its own location and runs `src/main.ts` with the project-local
runner, so it needs no build and does not change the caller's working directory. It also exports
`network.proxy` from `config.json` as proxy env vars before starting Node — Node reads those only
at process bootstrap, so bypassing the wrapper (`node dist/main.js`) leaves the runtime's built-in
fetch direct; the headless browser and yt-dlp still get the proxy because the assembly layer passes
it explicitly. Some media tools need binaries on PATH, and dynamic-page rendering needs a browser
install; both report what is missing instead of failing silently.

## Repository layout

```
src/types/                      type contracts only, no runtime code
src/utils/                      pure helpers, plus the single stdout/stderr gate
src/implementations/session/    conversation window and message factory
src/implementations/llm/        dialect providers (openai-chat / anthropic / gemini),
                                text-tool-protocol decorator, factory, failover router, scripted
src/implementations/tools/      tools by domain: web/, download/, fs/, agent/, support/
src/implementations/cache/      on-disk response cache
src/core/agent-loop/            orchestration, window compaction, send-time fold projection
src/preset/                     tool registry, plugins, role loading
src/plugin/                     external plugin loading and the plugin API surface
src/config/                     user config schema and loader
src/cli/                        argument parsing, terminal presentation, subcommand handlers
                                (trace browsing, cache stats, prune batch cleanup)
src/panel/                      local web panel: domain data files behind an `api.ts` barrel,
                                templates, routes, HTML sanitising
src/bench/                      evaluation adapter (Harness Bench): headless run, platform trace
                                export, output inventory, result-block emission
src/app/                        runtime assembly, session naming, turn recording
src/trace/                      append-only history writer and reader
src/governance/                 batch cleanup: what counts as expired / stray / unlisted (audit)
                                and how it is removed (apply); shared by the CLI and the panel
src/observability/              offline context review: metrics over trace records, shared by
                                `dsh trace review` and the panel timeline
src/main.ts                     thin entry: parse, load config, dispatch
plugins/                        external plugins (opt-in via `pluginDirs`); each subdirectory is one
                                plugin, and it may import only from `src/plugin/sdk.js`
test/                           vitest files, committed, covered by typecheck:all; grouped by
                                topic into subdirectories (core/ llm/ tools/ config/ trace/
                                governance/ panel/ bench/ regression/ misc/), imports use ../../src/
```

`tools/index.ts` exports tool classes and their argument types. Cross-cutting guards are reached
by their deep path on purpose, so that importing the barrel never pulls a guard into a place that
could bypass it.

## Hard boundaries

- `core/agent-loop` speaks only in contracts: `LLMProvider`, `Tool` and `AgentEvent` come from
  `types`, and the window contract with its message factory comes from `implementations/session`.
  It must never import a concrete provider, a tool implementation, or the cache. It reports facts
  through `onEvent` and writes no stream itself.
- `src/observability` reads recorded history and nothing else: no loop, no provider, no tool, no clock.
  Every presentation surface takes its labels and numbers from this one module instead of recomputing a
  percentage, because three readings of one log are three stories.
- `src/governance/audit` decides what is stale and never deletes or prints; `src/governance/apply` deletes
  and never decides. Deletion scope must not be re-derived in the CLI or the panel: it was written twice
  once, drifted, and the drift made the panel's "clear everything" delete live sessions' todo sidecars.
- Only `implementations/llm` may reference HTTP, credentials, or vendor payload shape. Failover may
  remember a failed backend for a short cooldown so the next turn does not burn a doomed request first;
  that state stays inside the router and never enters the bytes sent to a model. Model-list
  discovery is exposed as `probeModels`, which reports failure as a value instead of throwing;
  adapters pick the fallback order and never parse the wire themselves. Endpoint URLs are composed
  structurally, so a configured base URL may carry a query string (gateways route on it) while the
  request path stays in the path.
- Only `utils/logger` may write to stdout or stderr. stdout carries the answer and nothing else;
  stderr carries every diagnostic. That single split is what makes redirecting output to a file
  produce a clean document. `writeAnswerSync` is the stdout gate for a process that exits right
  after emitting a machine-readable block: the block must be on the wire before the exit call.
- Network calls whose target comes from the model go through the shared redirect-following fetcher
  that validates every hop. Whether site rules are obeyed is a user configuration value and must
  never become a model-visible parameter. The value's type lives in `types` so that `config` and
  `tools` both depend downward instead of on each other.
- Output placement goes through the layout helper and the manifest writer. A tool never invents
  its own directory scheme.
- Boilerplate shared by tools has one source each: argument validation, truncation notice, byte
  formatting, size check before read. Do not reimplement any of them inline.
- Validate at process boundaries — model arguments, wire JSON, config and role files — and trust
  static types inside the process. Never add runtime checks for values the compiler guarantees.
- The web panel binds to the loopback interface only, and it checks where a request came from:
  the host must be loopback, because DNS rebinding would otherwise hand an external domain this
  origin; and non-GET requests must be same-origin, because any page open in this machine's
  browser could otherwise drive the panel's write endpoints — run a task and spend quota, delete
  a session, rewrite a secrets file.
- Panel file access is whitelisted on the resolved path, never on the first segment of the raw
  string: a path that starts inside a permitted directory can still land in the project root after
  normalisation. Cache keys pass one shape validator owned by the cache module; its path builder
  rejects malformed keys itself, so routes and module cannot drift apart. Model-authored markdown
  reaches a page only through the sanitising renderer, and pages ship a content security policy.
  The panel calls the same history, manifest and cache functions the CLI uses; it never
  re-implements them.
- Fold projection is a pure, deterministic send-time view. Storage keeps full tool results, the
  stub never rewrites history, and a stub must not contain a clock or a random value, because
  cross-process replays have to be byte-identical for provider prefix caching to survive.
  How early a result folds comes from one retention table keyed by tool name: refetchable results
  fold at the normal window, costly refetches double it, unrecoverable ones never fold, and an
  error result doubles the window again while its stub keeps both ends of the text. Register every
  tool in that table — a test asserts full registry coverage; unregistered names fall back to a
  conservative level whose hint refuses to promise a refetch.

## Conventions

- ESM throughout. Relative imports carry a `.js` extension.
- `verbatimModuleSyntax` is on, so type-only imports must use `import type`.
- Strict flags are on: index access yields `T | undefined`, optional properties are set by
  conditional spread rather than assigned `undefined`, overrides are explicit, caught values are
  `unknown`, every code path returns (`noImplicitReturns` — an implicit `undefined` from a switch
  that gained a new case is how a page ends up printing the literal word), and switch cases do not
  fall through.
- Avoid the non-null assertion; prefer control-flow narrowing.
- Switch a closed union on its discriminant and end with a default or an assertion.
- Files end with exactly one trailing newline.
- Layering direction, the single output gate, the resolved-path whitelist and the sanitising rule
  are asserted by `test/misc/architecture.test.ts`. Relax a rule there only together with this file.

## Code organization

A reader learns what a file depends on and produces from its top, before reading
its body. These rules apply to every module under `src/`.

1. **Contracts open the file, declared as types only.** The first declarations in
a file are its public contracts: named interfaces and type aliases. A dependency
shape is never written as an inline object type in a parameter list; give it a
name.
2. **Declare from the inside out.** Value types and discriminated unions come
first because they depend on nothing. Aggregated context types shared by several
components (`ToolContext`, `MountContext`, `LoopLedger`) come next. Component
input contracts (`XxxOptions`, `LoadConfigOverrides`) follow, since they build on
the earlier groups. Component output contracts (`AgentRunResult`, `XxxResult`)
and class declarations come last.
3. **Hold what this layer reads; forward what it passes on.** A constructor
parameter that a method of this layer reads becomes a `private readonly` field.
A parameter only handed to a lower layer stays a local parameter and is not
promoted to a field. The exception is a lower layer constructed lazily: then
this layer holds the parameter until that construction happens.
4. **Aggregate what travels together.** When three or more parameters are always
passed together to the same target, define one semantic type for the group and
hold a single field. Type that field with `Pick<Source, …>` or a named interface
rather than redeclaring the same group in several layers.
5. **Configuration defaults are interpreted once, in the config layer.** A
default that comes from configuration is declared exactly once: `schema.ts`
carries it for file-shaped values (the loader normalizes omitted blocks to
empty objects and consumes the parsed result), and the loader carries it for
values no schema field holds. A component contract carries no `?? default`
fallback for such a value: absence is an assembly error and surfaces at
assembly time. Internal tuning constants that no configuration field controls
may still default in the component, as named constants at the top of the file.

## Invariants

- The conversation window is append-only, and a tool message must carry its call id.
- History files are append-only for the program. Renaming appends a title event and the last one
  wins; deleting a session is a user command, not a program rewrite, and removes the window's
  sidecar while leaving produced files alone.
- Session titles are persisted when the session is created. A display name computed at read time
  would shift when other sessions are deleted, which breaks lookup by name.
- Fold watermarks ride on the run record purely as audit data; recovery recomputes them.
- Tool instances are long-lived and hold no per-call business state. Cross-call performance
  state is allowed — rule caches, pacing timestamps — and must be documented. Per-call mutable
  input lives inside `execute`.
- Registering a tool returns a disposer; mounting and unmounting are symmetric.
- A tool failure is fed back to the model as a tool message rather than thrown. A provider failure
  ends the run with an error reason.
- Deadlines and cancellation are enforced by the loop, never trusted to tools: an overrun call is
  abandoned and the loop continues, a cancelled run ends with the cancelled reason. Either way,
  every assistant tool-call that entered the window receives its matching tool message before the
  run ends — orphan calls would poison replay. Timeout and cancellation texts carry no clock or
  random values, so fold determinism and byte-identical replays hold for them too. Long-running
  tools may declare `Tool.timeoutMs`, which overrides the config fallback, including when set to
  zero (unlimited). A declaration must cover the chain it budgets: every request hop — including a
  warm-up hop that does not consume a retry slot and the slow first request that triggered it —
  summed (triangular) backoff sleeps, rule fetches ahead of the work, and any politeness wait;
  such waits must be bounded, cancellation-aware, and refused when longer than the bound — never
  slept through the declaration, never skipped in favour of speed. A run may clamp even that declaration with `toolTimeoutCapMs`, and a run with a
  finite horizon supplies `remainingWorkMs`: a tool deadline never exceeds the time left, and a call
  cut short by that horizon is reported as cancellation rather than as an ordinary tool failure.
  Whichever race is won, the facts stay true — a call that returned keeps its real result, and the
  horizon stops the *next* turn, so call/result pairing and byte-identical replay still hold. The loop
  also hands each call its absolute deadline (`ToolContext.deadlineAtMs`): a tool able to return partial
  work must wrap up before that instant, because being abandoned throws away what it already fetched
  instead of delivering it.
- Whether several calls in one assistant message may run at the same time is declared by the tool
  (`Tool.concurrency`) and never inferred by the loop; serial is the default and only read-only calls
  with no per-call state qualify. A parallel group runs in capped batches, and its results are appended
  — its events emitted — strictly in call order, so replay stays byte-identical. A result that was
  produced is never rewritten as cancelled.
- Ask "did cancellation happen" through `utils/abort.js`, never by reading `signal.aborted` inline: the
  checker narrows that to permanently-false past an await, which is exactly how a cancel check
  becomes dead code; this repo hit it three times before the single helper existed.
- Long local scans (recursive file search) are cooperative with cancellation for the same reason
  network tools are: they are the slowest thing a cancelled turn can still be doing. A traversal
  tool also needs its own entry cap and its own `timeoutMs`, because the result-count limit does not
  bound the case that costs the most — finding nothing.
- Cache and manifest failures degrade to diagnostics and never abort the primary operation.
- A fetched response is either consumed or discarded, never abandoned. The body is a connection held
  out of the pool, so an unread, uncancelled response leaks a socket per skipped page — invisible on
  one fetch, fatal across a crawl. `discardBody` is the single discard point and the failure branches
  of every fetching tool must reach it; `test/tools/response-body.test.ts` asserts the behaviour and
  `test/misc/architecture.test.ts` guards the shape (no ad-hoc `.body?.cancel()`, and any module that calls
  `safeFetch` also imports a way to finish the body).
- A tool whose work is synchronous CPU (binary document parsing, large scans) must cap its input at
  the entry point, because no deadline or abort can interrupt it once it starts — the event loop is
  the only place those signals get delivered. Gate before the work begins (size, page range, an
  explicit opt-in to pay the cost), and make the refusal name the cheaper path; a runtime budget is
  not a substitute for this.
- A projection sent to an external validator is sized by that validator's limits, not by what the
  local record can hold. Truncate fields with an honest note about the original length and shrink a
  whole projection level by level when it overflows — never drop rows, never reorder, never silently
  omit. The local copy keeps the generous version; the two audiences have different constraints.
- Any tool that touches the filesystem takes its base directory from the mount context
  (`MountContext.root`, injectable via `buildRuntime({ root })`) rather than calling
  `projectRoot()` itself. The `options.root ?? projectRoot()` fallback in tool constructors is
  for direct instantiation in tests and CLI commands only; assembly must always inject `root`.
  A plugin-style tool that resolves its own root silently writes into the real repository during
  tests — this actually happened: a memory entry landed in the repo root and then poisoned the
  next run's injected index.
- Site session state (visitor cookies, referer trail) is memory-only: never seeded from the user's
  credential file, never persisted to disk, and cookie values never reach tool output, traces, or
  logs (diagnostics report counts only). It adds no pacing of its own — request intervals stay under
  the robots policy switch.
- Treat a configured proxy as an intentional egress identity, but weigh that against the cost of a dead
  proxy: the bench adapter pre-checks the proxy endpoint once, and by default degrades to direct with a
  stderr warning naming the real-IP exposure before any target traffic, recording the choice in its local
  mirror. `fail` is the opt-in for anyone who needs the identity guarantee more than the run. Either way
  the switch is never silent, and target DNS or response failures alone never justify it—only the proxy
  endpoint itself being unreachable does.
- Bench budgets must leave platform headroom for measured process startup and separate time for
  one answer-only model request and submission I/O. Do not let a search-phase request consume
  the final-answer window.
- Adapter shells (cli, panel, bench) re-shape behaviour for their audience; they never relax a
  gate to make an audience happy. Specifically the bench adapter must not loosen robots, SSRF,
  the credential denylist or path fences to pass platform validation, must not fork kernel logic
  into `src/bench/`, and must keep every platform-contract detail (result markers, trace line
  shape, exit-code semantics) resident in that one directory. Partial delivery beats nothing:
  a run that finished — even cancelled or failed — still writes the trace, emits the result block
  and exits 0; only a process-level failure that leaves no block to emit exits non-zero.

## Definition of done

1. `pnpm typecheck` passes, and `pnpm typecheck:all` too if tests changed.
2. `pnpm test` is green. Run it twice when the change touches timing or cleanup logic.
3. Every changed module's `README.md` is updated, and `docs/architecture.md` when a concept moved.
4. Public APIs keep their contract comments.
5. Each fixed bug leaves one regression assertion in `test/`.

## Verification scope (smallest gate that can see the change)

The scarce resource is tool calls, not test time — the whole suite runs in under a minute. So
**batch every check into one script run** instead of spreading it across calls, and scope the
tests rather than always running everything.

- **Every change:** `tsc -p tsconfig.test.json --noEmit`. It covers src and test, costs seconds,
  and is the only gate that sees cross-file signature breakage.
- **Leaf change** (one tool's internals, one view function): that gate plus its own test file.
- **Shared-surface change** (`types/`, `utils/`, `config/`, `preset/`, `core/`,
  `implementations/tools/support/`, `panel/api.ts`): the full suite once. Those modules are
  imported everywhere, and the guards that matter — RETENTION coverage, registry mount/unmount
  symmetry, config shape, panel field rules — live in other test files.
- **Twice** only for async, child-process, browser or abort-race changes; repeating a
deterministic data edit tells nothing new.
- **Before staging, in the same script:** build, no leftover `.tmp-*`, per-file line endings,
  `git diff --cached --check`.

Never call a shared-surface change done on a leaf-scoped run.

## Command execution on this host

The outer shell is PowerShell, and it mangles quotes, `$` and heredocs inside `bash -c "…"`.
**Any command containing quotes, variables, loops or a heredoc goes into a file**: write
`.tmp-<name>.sh`, then run `wsl -d Ubuntu -e bash /root/projects/my-harness/.tmp-<name>.sh`.
Inline one-liners are for a single bare command with no quoting. Scratch `.ts` probes must run
under tsx — `node --experimental-strip-types` cannot resolve this project's `.js`-suffixed ESM
imports. Independent tool calls go out in parallel rather than one per turn.

## Documentation style

An agent writing or editing prose in this repository follows the same rules the existing documents
follow, because a document that reads like a diff of annotations is not a document.

- Write sentences. Parentheses carry only three things: the original wording of a translated term,
  a short identifier, and a brief value range. An explanation long enough to be a clause belongs in
  the sentence, not in brackets.
- Keep the prose to at most one bracket pair per line. Tables and route listings may stay compact;
  they are reference cards, not reading matter.
- Architecture documentation states concepts and trade-offs. It names no third-party library,
  shows no command line, and cites no measurement from a particular run — those belong to
  `README.md`, to the module cards, and to `docs/measurements.md`.
- Do not hard-code counts that rot on the next commit: number of branches, tools, or tests. Name
  the categories instead.
- Prefer explaining why a thing is that way once, in the right document, over restating it in four.

## Comment convention

Comments and documentation describe the current contract, not how the code got here. Use the
following rules for every comment, JSDoc block and prose paragraph.

- Explain what a thing is, what it guarantees, and why the design is that way. State the
  invariant or trade-off in the present tense. A comment may cite the **origin of a contract-relevant
  constraint** (what failure a rule exists to prevent), but only in present tense and without dates,
  version numbers, or incident details; narrative chronology of earlier implementations belongs in
  commit messages, not in code.
- Prefer declarative sentences over parenthetical asides. At most one bracket pair per line; an
  explanation long enough to be a clause belongs in the sentence.
- Define a term in plain words at its first use. Every public interface field carries a JSDoc line
  stating its meaning; a short trailing note is acceptable only when the name is already clear.
- Use one vocabulary across comments, docs and diagnostics. Name concepts by their contract terms,
  not by metaphors or case-specific phrasing. Do not hard-code counts that change with later commits.
- Formal, precise wording. Compact one-line bodies when the work is short.

## Extension point: adding a tool plugin

A plugin is a module exporting the plugin contract, registered through the registry, which returns
a disposer so that mounting and unmounting stay symmetric. Plugins outside the repository are loaded
from the directories named in `config.pluginDirs` (empty means none are loaded: that list is the
trust switch, since plugins run with the framework's full permissions and are not sandboxed). Each
first-level subdirectory is one plugin; a plugin may import only the declared plugin entry point,
never framework internals. Keep the plugin, registry and disposer signatures stable so internal
refactors do not silently break third-party plugins.
