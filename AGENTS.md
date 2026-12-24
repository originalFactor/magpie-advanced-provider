# Repository Guidelines

## Project Overview

`magpie-advanced-provider` (formerly `magpie-autocompact`) is a native Magpie Provider plugin for multi-provider configuration and transparent conversation compaction. It supports OpenAI Responses, Chat Completions, and Anthropic Messages, with balance lookup, scheduled provider check-ins (built-in presets, custom code, Telegram accounts), takeover routing across providers, and a configuration page served by a separate local service. The production runtime is Magpie's Bun host, which loads the TypeScript sources directly; there is no compile step.

## Architecture & Data Flow

`src/autocompact.provider.ts` exports one distinct function per Magpie provider slot (up to 64); each delegates to `providerSlot` in `src/lib/provider-plugin.ts`. The plugin merges `global`, ordered `templates`, and keyed `providers`, validates configurations, registers provider/auth hooks, and lazily creates each provider's transport.

The configuration page and internal API run in a separate service process (`src/service.ts` → `src/lib/page-service.ts`, `service-api.ts`, `service-config.ts`), listening on `127.0.0.1:37461` by default. Plugin hosts hold leases on an auto-started service and reuse it across reloads; `service-contract.ts` defines the service protocol version. `page-relay.ts` forwards Magpie's per-load page port to the stable service port. Business options live in `$XDG_CONFIG_HOME/advanced-provider/options.json`, not in Magpie plugin options.

Requests pass through the provider auth loader, which checks the configured API origin/path and adds configured credentials before dispatching to `src/lib/session-transport.ts`. The transport handles protocol-specific inference, streaming, durable session IDs, fallback/retry routing (`upstream-fallback.ts`), optional Responses WebSocket upstreams (`upstream-websocket.ts`), and compaction. Compaction planning is protocol-independent and conservative: it avoids unsafe history cuts, opaque/encrypted content, and broken tool-call/result pairs. Responses compaction tries native methods, then summary, then pack; Chat and Anthropic use summary then pack. Session state is scoped to provider/upstream identity and committed only after terminal successful responses.

With `global.takeoverRouting.enabled`, a single `advanced-provider` provider is registered and `takeover-router.ts` routes each request across ordered provider/account/key candidates, using `protocol-translate.ts` for cross-protocol request, response, and stream conversion. It buffers upstream SSE until a terminal event before committing and responding.

Check-ins run in the service: `src/lib/checkin/` holds the scheduler, executor, status persistence, preset registry, and the preset SDK (`sdk.ts`, with NewAPI and Sub2API helpers). Presets live in `presets/<id>/` (`preset.json` plus `index.ts`) and are discovered at service start. `src/lib/telegram/` implements Telegram login and account actions. `request-history.ts` stores request statistics and failure records in `node:sqlite`.

## Design Principles

- Prefer direct statements over defensive wording. Document actual behavior, required inputs, and real limits; do not hedge with "does not mean", "not guaranteed", "may not", or similar disclaimers.
- Assume internal callers pass valid, already-normalized data. Validate only at real boundaries: user configuration, host input, upstream HTTP responses, and durable state read from disk.
- Reject redundant checks. Each invariant has one validation owner; later layers consume the normalized result instead of re-checking the same condition.
- Reject redundant tests. Test observable behavior and distinct failure modes; do not duplicate coverage from another layer, or assert source text, wiring, or implementation details.
- Use hashing only for stable identity, fixed-length keys, or state isolation. Do not hash values just to compare them, re-validate them, or add another indirection when the raw value is available.

## Key Directories

- `src/lib/`: provider configuration/registration, protocol transports and translation, compaction, upstream fallback/retry, takeover routing, balance, page service, request history, and durable state.
- `src/lib/checkin/`, `src/lib/telegram/`: check-in scheduling/execution/SDK and Telegram integration.
- `presets/`: built-in check-in presets, one directory per preset ID.
- `src/page/editor/`: Vue 3 + shadcn-vue + Tailwind + vue-echarts configuration UI source (see its `README.md` for a file map); `src/page/*.ts`: classic page scripts (`logic`, `checkin-cron`, `service-bridge`).
- `page/`: boot page, HTML, committed `style.css`, Telegram config, and the offline catalog snapshot. `page/editor/` is build output and is gitignored.
- `src/test/`: unit and regression tests grouped by feature, plus shared helpers (`runtime-fixture.ts`, `page-dom.ts`, `page-shim.ts`); `test/fixtures/` contains external modules.
- `src/scripts/`: page build, build-dependency stripping, real-host integration tests, a manual live compaction probe, and the catalog updater.
- `docs/`: development and custom check-in documentation (Chinese).
- `examples/`: canonical commented options examples and a custom check-in module.

## Development Commands

Node.js 22.13+ is required for development and tests. The repository uses pnpm (`pnpm-lock.yaml`; there is no `package-lock.json`). Node runs the TypeScript sources with `--experimental-strip-types`, and Bun loads them natively, so nothing is emitted.

```sh
pnpm install --frozen-lockfile                # requires sibling ../wafer-ts; pnpm-workspace.yaml links it
pnpm run typecheck                            # tsc for plugin+presets, tests+page scripts, and editor
pnpm test                                     # run all node:test suites
node --experimental-strip-types --test src/test/compaction.test.ts   # single suite
pnpm run build:page                           # build page/editor/ + manifest.json and compile page/style.css
pnpm run service                              # run the page service in the foreground (Bun)
pnpm run service -- --stop                    # stop the current user's service
pnpm run test:integration                     # requires installed Magpie CLI
pnpm run test:integration -- --fallback-only  # also --checkin-only, --balance-only, --images-only,
                                              # --multi-only, --sessions-only, --browser-only, --lifecycle-only
pnpm run update:catalog                       # refresh page/catalog.js
pnpm run strip:page-build-deps                # release packaging only; edits package.json
```

For manual host testing, install the working tree with `magpie plugin add "$PWD"` (PowerShell) and reload the plugin after source changes; a manually started service must be stopped and restarted. The live probe in `src/scripts/probe-compaction.ts` requires an explicit `--live` flag and can make paid upstream API calls; it is not a routine test. CI (`.github/workflows/build-deploy.yml`) checks out and builds `wafer-ts` at the pinned commit, links it as the sibling `../wafer-ts`, then runs install, typecheck, test, `build:page`, `strip:page-build-deps`, and `npm pack`. Push `wafer-ts` before this repository so the pinned commit exists. `package.json` declares `wafer-ts` as the v0.2.0 GitHub Release tarball so Bun installs resolve it from GitHub; pnpm replaces that specifier with the sibling source through the workspace override.

## Code Conventions & Common Patterns

Use TypeScript ES modules with explicit `.ts` local imports, two-space indentation, double quotes, and semicolons. Use only erasable type syntax (`erasableSyntaxOnly`, `verbatimModuleSyntax`): no enums, namespaces, or constructor parameter properties, and use `import type` for type-only imports. Use camelCase identifiers, kebab-case module filenames, and `*.test.ts` tests. User-facing messages are written in Chinese. Keep protocol-specific wire handling in existing transport, translation, and compaction layers rather than duplicating shared logic.

The configuration UI uses Vue 3 render functions (no SFCs) with shadcn-vue `new-york-v4` recipes under `src/page/editor/components/ui/` and Tailwind CSS theme tokens in `src/page/editor/styles.css`. The editor is bundled as a classic-script IIFE, not `type="module"`, because Magpie loads the page in a sandboxed opaque-origin iframe. Keep `src/page/*.ts` compatible with classic script tags. The page service uses a prebuilt `page/editor/` when its source hash matches and otherwise builds at runtime (`Bun.build` on Bun, `esbuild` on Node). After changing editor styles, run `pnpm run build:page` and commit the regenerated `page/style.css`; do not commit `page/editor/`. Editor build dependencies are listed in `dependencies` for source installs; update `stripPageBuildDependencies` in `src/lib/page-build.ts` when adding one.

Prefer injected `fetchImpl` or controlled `globalThis.fetch` in tests; assert request order, URLs, headers, and bodies. Use temporary state directories and local mock servers for persistence/streaming coverage; page tests use `happy-dom`. Preserve provider and credential isolation, secret redaction, conservative history handling, tool-call boundaries, and commit-on-terminal-success semantics.

## Important Files

- `src/autocompact.provider.ts`: package entry point and Magpie provider exports.
- `src/service.ts`: page service CLI (`--port=`, `--managed`, `--stop`).
- `src/lib/provider-plugin.ts`: provider configuration merge, validation, and hook registration.
- `src/lib/provider-config.ts`: protocol, endpoint, credential, retry, and state-directory configuration.
- `src/lib/provider-runtime.ts`: resolved configurations, model discovery, and pool accounts shared by plugin and service.
- `src/lib/session-transport.ts`: request routing, streaming, sessions, and compaction orchestration.
- `src/lib/core.ts` / `src/lib/session-compaction.ts`: safe history planning and compaction strategy orchestration.
- `src/lib/session-store.ts`: durable state, private file writes, and cross-process session locks.
- `src/lib/takeover-router.ts` / `src/lib/takeover-config.ts`: takeover routing.
- `src/lib/page-service.ts` / `src/lib/service-api.ts` / `src/lib/service-contract.ts`: page service, internal API, and service protocol version.
- `src/lib/page-build.ts`: prebuilt/runtime page bundling and the page build dependency list.
- `src/lib/checkin/sdk.ts`: public check-in preset SDK.
- `src/page/editor/styles.css`: Tailwind CSS v4 + shadcn-vue theme source; `pnpm run build:page` regenerates `page/style.css`.
- `examples/options.jsonc`: canonical JSONC configuration; keep it, `README.md`, and `docs/development.md` aligned with user-visible option changes. JSONC must be converted to strict JSON before importing.
- `docs/checkin.md`: custom check-in and preset authoring reference.
- `package.json`: package metadata, published `files`, page service port, and npm scripts.
- `pnpm-workspace.yaml`: pnpm overrides linking the sibling `wafer-ts` checkout for local and CI installs, plus allowed dependency build scripts; `package.json` keeps the GitHub Release tarball URL for Bun and npm installs.

## Runtime/Tooling Preferences

The package is ES-module-only (`"type": "module"`). Use Node.js 22.13+ for local tests and scripts; Magpie loads the plugin in its Bun runtime, and `pnpm run service` requires Bun. Run `pnpm install --frozen-lockfile` after cloning or when the lockfile changes. Configuration UI catalog data is an offline snapshot; update it with `pnpm run update:catalog`, not by manually editing generated catalog contents. Bump the service protocol version in `service-contract.ts` when the plugin–service contract changes.

## Testing & QA

Tests use Node's built-in `node:test` and `node:assert/strict`; there is no coverage threshold. Add behavior-focused regression tests in the feature's existing suite (for example `takeover-routing.test.ts`, `websocket.test.ts`, `checkin-<preset>.test.ts`). Suites commonly cover protocol variants, streaming/non-streaming behavior, fallback and retry order, persistence/restart, concurrency, failure recovery, and credential isolation.

Run `pnpm test` and `pnpm run typecheck` for routine changes. Integration tests launch a real Magpie/Bun host with loopback mock upstreams and isolated temporary HOME/XDG state; use them when changing host registration, service lifecycle, or transport behavior. Never use real credentials in fixtures. Update README, `docs/`, and config examples for user-visible configuration changes.
