# Repository Guidelines

## Project Overview

This is a native Magpie Provider plugin for multi-provider configuration and transparent conversation compaction. It supports OpenAI Responses, Chat Completions, and Anthropic Messages, with optional balance lookup and provider check-ins. The production runtime is Magpie's Bun host.

## Architecture & Data Flow

`autocompact.provider.js` exports one distinct function per Magpie provider slot (up to 64); each delegates to `providerSlot` in `lib/provider-plugin.js`. The plugin merges `global`, ordered `templates`, and keyed `providers`, validates configurations, registers provider/auth hooks, and lazily creates each provider's transport.

Requests pass through the provider auth loader, which checks the configured API origin/path and adds configured credentials before dispatching to `lib/session-transport.js`. The transport handles protocol-specific inference, streaming, durable session IDs, fallback routing, and compaction. Compaction planning is protocol-independent and conservative: it avoids unsafe history cuts, opaque/encrypted content, and broken tool-call/result pairs. Responses compaction tries native methods, then summary, then pack; Chat and Anthropic use summary then pack. Session state is scoped to provider/upstream identity and committed only after terminal successful responses.

## Key Directories

- `lib/`: provider configuration/registration, protocol transports, compaction, upstream fallback, balance/check-in hooks, and durable state.
- `page/`: Magpie configuration UI and its offline catalog snapshot.
- `test/`: unit and regression tests grouped by feature.
- `scripts/`: real-host integration tests, a manual live compaction probe, and catalog updater.
- `examples/`: canonical commented options examples.

## Development Commands

Node.js 22.13+ is required for development and tests. There are no npm runtime dependencies, build step, lint script, or formatter configured.

```sh
npm test                                      # all node:test suites
node --test test/compaction.test.js            # focused suite
npm run test:integration                      # requires installed Magpie CLI
npm run test:integration -- --fallback-only   # focused integration mode
npm run test:integration -- --checkin-only    # focused integration mode
npm run update:catalog                        # refresh page/catalog.js
```

Install for manual host testing with `magpie plugin add "$PWD"` (PowerShell). The live probe in `scripts/probe-compaction.mjs` requires an explicit `--live` flag and can make paid upstream API calls; it is not a routine test.

## Code Conventions & Common Patterns

Use JavaScript ES modules with explicit `.js` local imports, two-space indentation, double quotes, and semicolons. Use camelCase identifiers, kebab-case module filenames, and `*.test.js` tests. Keep protocol-specific wire handling in existing transport/compaction layers rather than duplicating shared logic.

Prefer injected `fetchImpl` or controlled `globalThis.fetch` in tests; assert request order, URLs, headers, and bodies. Use temporary state directories and local mock servers for persistence/streaming coverage. Preserve provider and credential isolation, secret redaction, conservative history handling, tool-call boundaries, and commit-on-terminal-success semantics.

## Important Files

- `autocompact.provider.js`: package entry point and Magpie provider exports.
- `lib/provider-plugin.js`: provider configuration merge, validation, and hook registration.
- `lib/provider-config.js`: protocol, endpoint, credential, and state-directory configuration.
- `lib/session-transport.js`: request routing, streaming, sessions, and compaction orchestration.
- `lib/core.js` / `lib/session-compaction.js`: safe history planning and compaction strategy orchestration.
- `lib/session-store.js`: durable state and cross-process session locks.
- `examples/options.jsonc`: canonical JSONC configuration; keep it and `README.md` aligned with user-visible option changes. JSONC must be converted to strict JSON before importing into Magpie.
- `package.json`: package metadata and available npm scripts.

## Runtime/Tooling Preferences

The package is ES-module-only (`"type": "module"`). Use Node.js 22.13+ for local tests and scripts; Magpie loads the plugin in its Bun runtime. npm runs the declared scripts; no install/build step is needed. Configuration UI catalog data is an offline snapshot; update it with `npm run update:catalog`, not by manually editing generated catalog contents.

## Testing & QA

Tests use Node's built-in `node:test` and `node:assert/strict`; there is no coverage threshold. Add behavior-focused regression tests in the feature's existing suite. Suites commonly cover protocol variants, streaming/non-streaming behavior, fallback order, persistence/restart, concurrency, failure recovery, and credential isolation.

Run `npm test` for unit tests. Integration tests launch a real Magpie/Bun host with loopback mock upstreams and isolated temporary HOME/XDG state; use them when changing host registration or transport behavior. Never use real credentials in fixtures. Update README/config examples for user-visible configuration changes.
