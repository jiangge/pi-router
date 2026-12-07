# Changelog

All notable changes to pi-router will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.1] - 2026-12-07

### Fixed

- Health probe failures no longer permanently occupy the circuit breaker half-open trial slot: a failed probe now releases the slot so later requests can retry.
- `healthProbe.timeoutMs` now actually bounds how long a probe can wait, and concurrent probes for the same target are single-flighted.

## [0.7.0] - 2026-12-05

> **Upgrade note:** quota cooldowns are on by default. Set `"quota": { "enabled": false }` in `pi-router.json` to opt out (quota-class failures then use the alias cooldown and count toward the circuit breaker and health exactly as before). Inspect cooldowns with `/router quota` and lift one early with `/router quota clear <scope>` or `/router quota clear all` (every pi process sees the clear).

### Added

- README: virtual model groups listed under Features.
- Quota-aware, account-scoped cooldowns (#13). A provider quota rejection now cools down the whole account (`account:<label>` or `account:provider:<provider>`), a Claude model family (`…/family:opus|sonnet`) or a single model (`model:<provider>#<model>`) until the provider-reported reset, instead of every router alias paying its own fixed 300 s cooldown. Resets come from `anthropic-ratelimit-unified-*` headers observed through a per-call `onResponse` wrapper (pi-claude-bridge and native Anthropic), Codex's relative `Try again in ~N min` hint, or `Retry-After` (model scope, with `failoverBudget.respectRetryAfter`). Cooldowns are shared across aliases, router sessions and processes (interactive pi and pi-proxy-gateway) through `<agentDir>/pi-router/quota-cooldowns.json` and survive restarts.
- At the reset a single probe request is admitted per scope (others keep using the fallback), and sticky / affinity / group / auto pins that were displaced by the quota return to the configured preference at the next request boundary.
- Optional top-level `quota` config block: `enabled`, `providers.<id>.account` (shared label, e.g. `claude-bridge` and `anthropic` on one subscription), `providers.<id>.scope` (`account` | `model`), `allowOverage` (default `true`), `maxResetMs` (default 8 days). Strictly validated; an invalid block disables quota cooldowns without disabling routing.
- `/router quota` lists quota scopes (window, source, absolute local reset time, blocked routes); `/router quota clear <scope|all>` lifts them early, together with the affected alias cooldowns. `/router explain` gains a "Quota Cooldowns" section and shows failure `retryAt` as local ISO time with zone; final errors name the reset time or "probe in progress" when every route is quota-blocked.

### Changed

- pi-claude-bridge `Claude quota exceeded` and Codex / Claude Code usage-limit messages are classified as `quota-exhausted` (previously `rate-limit` / `unknown`). Without reset metadata the existing alias-scoped fixed cooldown is kept, except that a bridge message naming its window, or a Codex usage-limit code, applies that fixed cooldown at the account/family scope.
- A quota-exhausted failure that an active quota scope now covers no longer counts toward the circuit breaker or route health (a half-open probe slot is released instead), so a route comes back promptly at its reset. Every other failure counts as before, including quota-class failures with `quota.enabled=false` and failures without reset metadata (OpenAI `insufficient_quota`).
- An alias cooldown set by a quota failure never outlives the quota scope's reset.
- `/router reset` (all) also clears quota cooldowns; `/router reset <model>` drops that model's quota displacement and clears the quota scopes that block its routes (shared scopes, so every alias on them and every process sees the clear). `/router reset auto` leaves quota scopes alone.
- Health probes and AI summary model selection skip quota-blocked accounts.
- A plain `Retry-After` model cooldown needs no single-flight probe once it has passed.
- Quota store I/O errors (e.g. Windows `EPERM`/`EBUSY` on rename, `ENOSPC`, a read-only or permission-denied config dir) never fail a request: the store keeps the operation in memory and retries it later (at most 256 queued operations, coalesced per scope), and routing fails open. While another process holds the lock an expiry probe falls back (on Windows, `EPERM`/`EBUSY` creating the lock file counts as a held lock and is retried until the lock timeout); while the store cannot be written at all the probe is still sent under a process-local lease, so an expired quota is never blocked indefinitely.

### Fixed

- Numeric `Retry-After` values were never parsed as seconds: the regex matched a literal backslash and the value fell through to `Date.parse`, which reads `"3600"` as the year 3600 and produced a 24 h cooldown. Pure numbers are now seconds; HTTP-dates and `retry-after-ms` are supported.
- Streaming failures now recover `Retry-After` from the provider response (stream error events carry no headers). Only the latest HTTP response counts (a 429 the SDK retried successfully is cleared by the later success), and the recovered value applies only when the failure itself is a rate limit (429 status or rate-limit text); timeouts, connection errors and overloads keep their normal cooldowns.

### Internal

- Test-only hooks for the quota suites are exposed as a single `__internalQuotaTestHooks` export marked `@internal`; it is stripped from the published type declarations (`stripInternal` is now on) and is not part of the public API. The existing `__test*` exports are unchanged.

### Known limitations

- The first in-flight request that hits a rejection still fails over; in function-calling turns the bridge may hold a post-response rejection until the next call (at most one failed continuation per account).
- Codex's default WebSocket transport never calls `onResponse`, so Codex resets are best-effort from the error text. pi-ai's WebSocket error text (`Codex error: The usage limit has been reached`) carries no code or reset; it is recognised only with the `Codex error:` prefix and applies the fixed cooldown at the account scope. The same sentence from other providers is not a quota signal, and any other WebSocket wording falls back to the alias cooldown.
- `/router quota clear` lifts shared quota scopes in every process, but only clears the current process's in-memory alias cooldowns.
- Quota store mutations (rejections, expiry probes, clears) wait synchronously for the store's file lock on the main thread, for at most 150 ms; normal requests never take the lock.
- Quota operations that could not be written yet are lost if the process exits before the store is writable again; while the store is unwritable, single-flight expiry probes hold only within one process.
- On Windows the quota file's POSIX modes (0600/0700) have no effect.
- `max(until)` per scope never shortens an entry early; use `/router quota clear`. Resets beyond `maxResetMs` are truncated.
- A displaced pin in a session that only sends tool continuations is kept until the next user message (30-minute safety release).

## [0.6.2] - 2026-11-15

### Changed

- Raise the per-group member limit from 256 to 1024, so one catch-all group can span a large local model registry without splitting.

### Compatibility

- Verified with Pi `1.5.2`: the full test suite (16 files, 235 tests), `typecheck`, `typecheck:pi` against the installed host, and `build` all pass.

## [0.6.1] - 2026-11-10

### Documentation

- Use generic placeholder provider names in the named-groups example and READMEs.

## [0.6.0] - 2026-11-10

### Added

- Named router groups: a group is an ordered list of `router/<model>` references published as `router/<group>` (for example `router/plan`). Selecting a group tries its members in configuration order, each reusing that member route's channel failover, circuit breaking, pricing, and quota policies; a group never escapes to a member's `fallbackModels`, another group, or the full auto pool. Groups support session/turn affinity, bounded attempt and time budgets, conservative shared-capability admission for heterogeneous tool histories, and load-time validation (exact member ids, no nesting, no `router/auto` members, reserved names rejected). `/router reset <group>` clears only the group's pin. The shipped example `examples/router-groups.config.json` defines `plan`, `execute`, and `review` groups.
- Magpie borrowing: opt-in trusted route pricing with stable economic sorting, scoped affinity recovery with shared failover budgets, and provider allowance snapshots with conditional quota policies (see `MAGPIE-POLICIES.md`).

### Compatibility

- Verified with Pi `1.5.1`: the full test suite (16 files, 234 tests), `typecheck`, `typecheck:pi` against the installed host, and `build` all pass.

## [0.5.9] - 2026-10-18

### Compatibility

- Verified with Pi `1.3.0` without runtime code changes: extension loading, `/router` registration, model discovery, routed requests, and channel failover work through Pi 1.3.0's `ModelRuntime` and bundled `pi-ai`; the full test suite passes against the installed host.
- Added `npm run typecheck:pi`, which resolves the host's Pi packages and type-checks the extension against their real declarations. Plain `npm run typecheck` treats the host-provided peers as `any`, so it cannot detect Pi API changes.
- Updated the release workflow to test and type-check against Pi `1.3.0` instead of `0.87.1`.
- Bounded the Pi peer dependency range with `<2.0.0` while keeping the `0.84.4` floor.
- Isolated tests from the developer's real Pi agent directory so `auth.json`, `models.json`, and lock files cannot change test results.

## [0.5.8] - 2026-10-17

### Fixed

- Preserved parent arguments when completing nested `/router config` and `/router reset` commands.

### Tests

- Added end-to-end autocomplete regression coverage for nested commands, aliases, reset targets, cursor positioning, and unmatched prefixes.

## [0.5.7] - 2026-10-03

### Fixed

- Enforced single-flight half-open circuit recovery so only one probe request can test a recovering route at a time.
- Applied the same cooldown and circuit-breaker admission rules to primary, auto, and fallback routes, including route-key isolation for same-provider upstream variants.
- Kept committed-stream failures from being recorded as healthy terminal successes while preserving the no-failover-after-commit safety boundary.
- Scoped configuration lifecycle and registry-derived model-map caches to the active router session, and keyed process-level file caches by both path and mtime.
- Replaced broad failure substring matching with structured failure classification for auth, transient auth, network, timeout, rate-limit, provider, abort, and unknown failures.
- Made `pi-router.json` replacement atomic using a same-directory temporary file and rename.
- Implemented `capabilityFirst` ordering using the actual upstream model targeted by each route, preserving config order for unknown or tied models.

### Changed

- Introduced a shared route execution engine used by normal routing, `router/auto`, and model fallback.
- Extracted stream relay/commit handling, circuit breaking, failure classification, and atomic file writes into focused core modules.
- Updated architecture and README documentation to match the current runtime behavior and route-key state model.

### Tests

- Expanded regression coverage for half-open concurrency, fallback admission, shared route execution, committed-stream failures, session cache isolation, failure classification, atomic config writes, and capability-first ordering.

## [0.5.6] - 2026-10-01

### Compatibility

- Verified with Pi `0.99.2` without code changes: typecheck, all tests, and extension loading pass.

### Documentation

- Listed specific-model routing (`router/your-model-id`) under README Features.
- Documented the `router/auto` naming overlap with Pi 0.99+ native virtual models: depending on load order, another extension's virtual `router/auto` either fails to register or hides pi-router's model.

### Tests

- Isolated the config-order wizard test from the developer's real Pi `auth.json`, which previously changed the expected channel classification and failed locally while passing in CI.

## [0.5.5] - 2026-09-24

### Fixed

- Adapt routed provider requests to Pi 0.86+ transcript contexts: apply cache hints to the leading system message and preserve system instructions when transferring or truncating context across models.

### Release

- Publish tagged releases to npm using GitHub Actions OIDC trusted publishing with provenance.

## [0.5.4] - 2026-09-05

### Fixed

- **Default router startup model**: expose configured `router/*` models during startup discovery so `defaultProvider: "router"` and `defaultModel: "auto"` resolve before `session_start`, including provisional mirror metadata for providers whose model catalogs are registered dynamically at runtime.
- **Session lifecycle isolation**: bind provider streams, authentication registries, footer state, route snapshots, listeners, and routing-adapter ownership to the originating extension/session instance. Interleaved shutdown can no longer clear another active session's state.
- **Duplicate discovery safety**: coordinate startup registration through Pi's runtime-local extension event bus, preventing a late duplicate factory evaluation from replacing either the active stream handler or its model catalog without process-global ownership state.

### Tests

- Added lifecycle coverage for startup registration, runtime-only provider startup, late duplicate catalog protection, authenticated routing after interleaved `AgentSession` teardown, and routing-adapter ownership. Added Pi `0.84.4` `ModelRuntime` integration tests for pre-session model selection and pending provider registration behavior.

## [0.5.3] - 2026-09-03

### Fixed

- **Transient request authentication**: treat empty compatibility-facade auth containers as unresolved on current registries, retry model-aware authentication once before consulting Pi's provider-auth path, preserve valid ambient and explicit request authentication, and fail closed instead of dispatching without resolved credentials.
- **Duplicate extension isolation**: register the `router` provider and routing adapter only from `session_start`, so later bootstrap/headless evaluations cannot replace the authenticated session instance. Keep authenticated registry state when partial footer events omit it, identify module instances in debug output, and report the package version dynamically.

### Tests

- Added regression coverage for transient registry failures, empty compatibility results, ambient credentials, explicit request credentials, request-scoped credential resolution, registry replacement during async lookup, authless and legacy registry behavior, provider-dispatch prevention, duplicate extension lifecycle behavior, footer context guards, and Windows test executable discovery.

## [0.5.2] - 2026-09-01

### Fixed

- **Reload-safe provider lifecycle**: unregister stale `router` providers and routing adapters during session shutdown, then replace the bootstrap provider with the current extension instance at session start. This keeps `streamSimple`, the authenticated model registry, and router state in the same module instance after `/reload` without process-global session state.
- **Session reference cleanup**: release model registry, UI, session manager, footer, route snapshot, and listener references when a session shuts down.

### Tests

- Added reload lifecycle coverage for provider replacement/removal, routing adapter replacement, stale registry cleanup, and authentication through the replacement session registry.

## [0.5.1] - 2026-08-30

### Changed

- Hardened host provider authentication fallback, cooldown classification, capability merging, and credential-safe diagnostics.
- Preserved Pi host runtime ownership and verified npm packaging against Pi `0.84.4`.
- **Pi host-provided runtime**: removed all Pi core packages from local development dependencies so npm no longer installs duplicate Pi runtime packages or creates a project-level `node_modules/.bin/pi`; Pi supplies `pi-coding-agent`, `pi-ai`, and `pi-tui` through its extension loader, and `getAgentDir()` therefore always comes from the running Pi. The three core packages remain optional peer dependencies for compatibility metadata only.
- **Provider auth fallback**: retry host provider authentication after a transient registry lookup failure, preserving OAuth/API-key credentials, provider-scoped environment values, model endpoints, and explicit request keys.
- **Capability-safe routing**: union `reasoning` across route chains and suppress reasoning options when a selected fallback provider does not support them.
- **Safe diagnostics**: redact credential-like values from console/file debug logs and expose sanitized errors in router diagnostics and health-probe results.
- **Agent directory consistency**: make the configuration wizard use Pi's host-provided `getAgentDir()` as well.

### Tests

- Added regression coverage for host auth fallback, OAuth-style endpoint/env propagation, mixed reasoning routes, cooldown classification, log redaction, package manifest rules, and non-reasoning provider dispatch.
- Revalidated type checking, the full test suite, and production builds against pi `0.84.4`.

## [0.5.0] - 2026-08-04

### Changed

- **Pi 0.83 compatibility**: aligned development and peer dependencies with pi `0.83.0`, switched legacy `pi-ai` imports to the supported `compat`/`providers/all` entry points, and changed TypeScript module resolution to `bundler` for package exports.
- **Runtime provider dispatch**: route upstream requests through pi's effective provider registry when available, preserving provider-owned authentication and streaming implementations.
- **Agent directory alignment**: follow pi's `PI_CODING_AGENT_DIR` setting instead of assuming `~/.pi/agent`.
- **Session resource lifecycle**: defer auto-sync and health-probe timers until `session_start` and clean them up on `session_shutdown`.
- **Node.js requirement**: raised the supported runtime to Node.js `22.19+`, matching pi `0.83`.

### Tests

- Added regression coverage for pi runtime provider dispatch and custom agent directories.

## [0.4.3] - 2026-07-01

### Changed

- **Health probe prompt length**: Default `probeMessage` changed from `"ping"` (4
  chars) to `"Red, green, yellow — just tell me which color you like best."` (52
  chars). A runtime guard now enforces >10 character minimum — some third-party
  channels reject very short messages as liveness probes. If the configured value
  is missing or ≤10 chars, pi-router automatically falls back to the safe
  default.

## [0.4.1] - 2026-06-19

### Added

- **Auth-only builtin sync**: `/router sync` now imports builtin models for authenticated providers found only in `auth.json`, while still respecting explicit `models: []` provider disables in `models.json`.
- **Config multi-select editing**: `/router config order` now supports selecting multiple models, channels, or custom model/channel pairs with `Space`, range selection with `Shift+Up/Down`, select-all with `a`, grouped movement with `Enter`, and confirmed deletion with `Delete`.

### Fixed

- **Deprecated model filtering**: Deprecated models are silently filtered from sync candidates, configurable model discovery, model maps, and health probe scheduling. The filter covers structured deprecation fields and model IDs/names containing `deprecated`.
- **Custom route persistence**: Custom strategy saves now rebuild `models`, `customOrder`, and `customRoutes` from the remaining model/channel pairs so deleted pairs do not leave stale config entries.

### Tests

- Expanded regression coverage to 81 passing tests, including auth-only sync, deprecated filtering, health probe scheduling, and multi-select config editing.

## [0.4.0] - 2026-06-18

### Added

- **Canonical router model aliases**: `pi-router.json` models now support `aliases`, `modelByChannel`, and optional `routes`, allowing one router-facing model ID to group provider-specific upstream model names without editing `models.json`.
- **Alias-aware routing**: failover, auto mode, custom/customRoutes order, fallback models, mirror model registration, health probes, and `/router sync` now resolve the real upstream model ID before calling providers.
- **Same-provider variant routes**: config/order UI can sort duplicate provider routes independently and labels variants as `channel (upstreamModel)` without writing labels into config.
- **Generic routing-provider protocol**: pi-router registers `Symbol.for("pi.routing.registry.v1")` snapshots for active/candidate routes and consumes `Symbol.for("pi.cache.hints.v1")` cache hints for optimized system prompts, prompt cache keys, and cache retention.

### Fixed

- `/router sync` now folds configured aliases into canonical model groups and writes `modelByChannel` entries when upstream IDs differ from the canonical router ID.
- Upstream assistant message metadata (`provider`, `model` / `responseModel`, `api`, `usage`) remains untouched so cache stats stay attributed to the real provider/model.

### Tests

- Expanded router regression coverage to 77 passing tests, including canonical DeepSeek alias routing, duplicate same-provider variant routes, config/order preservation, and protocol/cache-hint forwarding.

## [0.3.2] - 2026-06-14

### Fixed

- **Explicit model precedence**: `provider.models` entries now correctly override provider-level `headers` and `compat` defaults instead of being overwritten by them during model expansion.
- **Explicit provider disable**: Providers declared in `models.json` with `models: []` now stay disabled even when the same provider appears in `auth.json`.

### Tests

- Expanded router regression coverage to 64 passing tests.
- Added behavior tests for config wizard keyboard flows, ordering editors, channel ordering, cooldown/failover behavior, fallback summary transfer, and committed-stream failover safety.

## [0.3.1] - 2026-06-14

### Fixed

- **Config preservation**: `saveConfig()` now preserves advanced fields (`auto`, `request`, `footer`, `stickyRecords`, `intent`) when writing JSON-safe comments, preventing manual options and sticky routing state from being dropped during config saves.
- **Footer options**: Clarified that `footer.rightAlignRoute` defaults to enabled and implemented `footer.statusLine=false` for suppressing the built-in status-line fallback when footer replacement is disabled.

### Documentation

- Documented `request` and `footer` global options in English and Chinese READMEs.
- Generated `pi-router.README.md` now explains `auto`, `request`, and footer defaults for manual config editing.

## [0.3.0] - 2026-06-14

### Fixed

#### Critical Performance Issues
- **Hot path optimization**: Cache modelMap to avoid O(n) rebuild on every streaming request (100-500x speedup)
- **File system optimization**: Consolidate and cache provider ID loading with mtime checks
- **Algorithm optimization**: Use Set for O(1) lookups instead of O(n²) array filtering in channel merging

#### Critical Correctness Issues
- **Config mutation bug**: Replace in-place mutation with immutable config snapshots to prevent stale references
- **Format validation**: Validate custom order format before split('@') to prevent undefined channel names
- **Config preservation**: Preserve configured models even when channels are temporarily unavailable
- **Error visibility**: Surface modelOverrides errors to users (console.warn vs debugLog), with smart detection for OAuth providers

#### Behavior Fixes
- **Provider disabling**: Respect explicit `models:[]` to disable provider (no unintended builtin fallback)
- **Type safety**: Safer getBuiltinPiAiModels handling with explicit type checks
- **Failover order**: Use first *configured* channel not first *available* to preserve user's failover order

#### Code Quality Improvements
- **Code deduplication**: Extract mergeModelProps() helper to eliminate 4x duplication of header/compat merge logic
- **Single responsibility**: Consolidate loadAuthProviderIds() and loadModelsJsonProviderIds() into single loadProviderIds()
- **False positive warnings**: Suppress warnings for OAuth providers (like kiro) that don't have builtin models

### Changed
- Version bumped from 0.3.0-alpha.1 to 0.3.0 (stable release)

### Technical Details
See [CODE_REVIEW_FIXES.md](./CODE_REVIEW_FIXES.md) for detailed analysis of all 15 bug fixes.

### Performance Impact
- Streaming requests: ~1-5ms → ~0.01ms overhead (100-500x improvement)
- Config operations: ~0.5-2ms → ~0.01ms when cached
- Channel filtering: O(n²) → O(n) with Set-based lookups

## [Unreleased] - 2026-06-13

### Added

#### Auto Router Mode (`router/auto`)
- **Virtual model `router/auto`**: Full automatic routing through all configured models and channels
- **channelFirst strategy**: Try all channels of model A, then all channels of model B, etc.
- **custom strategy** (renamed from modelFirst): Fully customizable order for all model@channel pairs
  - Uses `customOrder` array in config file for explicit ordering
  - Config wizard provides flat list editor for drag-and-drop reordering
  - Initial order generated from the discovered model/channel list and then saved explicitly in `customOrder`
- **Persistent sticky routing**: Remember the last successful model@channel across restarts
  - On success: update sticky record (debounced 5s file write)
  - On failure: clear sticky, fall back to normal strategy
  - `/router sticky` command to view/clear sticky records
- **Footer status**: Show active channel via `setStatus` (e.g., `via anthropic`)
- **Model select event**: Clear footer status when switching away from router models

#### Configuration Wizard Enhancements
- **Three editor modes**: 
  - channelFirst: Two-tier editor (model order + channel order per model)
  - custom: Flat editor (all model@channel pairs in one customizable list)
- **Flat order editor** (`FlatOrderEditor`): New component for custom strategy
  - Shows all model@channel combinations in a flat list
  - Support arbitrary position swapping
  - Viewport scrolling for long lists
- **Better error reporting**: Detailed failure summary when all channels exhausted
- **Footer status updates**: Show active channel immediately when attempting, not just on success

#### Interactive Menus and Tab Completion
- **Interactive main menu**: `/router` without args opens SelectList with all subcommands
- **Interactive config submenu**: `/router config` without args opens wizard/order/show/reset menu
- **Two-level tab completion**: First level (9 subcommands), second level (config sub-commands)
- **Trailing space detection**: Proper handling of `"config "` vs `"config"` for tab trigger

#### New Commands
- `/router sticky` — View current sticky routing records
- `/router sticky clear` — Clear all sticky records (re-route from beginning)
- `/router sticky clear <modelId>` — Clear specific model's sticky record

#### Interactive Configuration Wizard
- **Configuration wizard command**: `/router config wizard` - 6-step guided setup
- **Smart channel classification**: Auto-detect OAuth, free/self-hosted, and aggregator channels
  - Scan auth.json for OAuth providers
  - Check baseUrl for local addresses (localhost, 192.168.x.x, etc.)
  - Match official domains (api.anthropic.com, api.openai.com, etc.)
  - Default to aggregator for third-party platforms
- **Intelligent channel sorting**: Auto-sort by latency, capability, or cost
  - Latency priority: aggregator > OAuth > local
  - Capability priority: OAuth > aggregator > self-hosted
  - Cost priority: self-hosted > aggregator > OAuth
- **Interactive channel order adjustment**: 
  - Browse mode: navigate with arrow keys
  - Enter to select channel for moving
  - Arrow keys to move selected channel
  - Enter again to confirm position
  - Tab to switch between models
- **Configuration commands**:
  - `/router config wizard` (or `/router config w`) - Run setup wizard
  - `/router config order` (or `/router config o`) - Adjust existing model/channel order
  - `/router config show` (or `/router config s`) - Display current configuration
  - `/router config reset` (or `/router config r`) - Reset to defaults
- **Shortcut support**: Type command prefixes (w, o, s, r) for quick access
- **Auto-discovery**: Automatically find multi-channel models from models.json
- **Smart defaults**: Intelligent default values for advanced settings

#### Configuration Features
- Wizard steps:
  1. Routing strategy (channelFirst / custom)
  2. Sort strategy (latency / capabilityFirst / cost / manual)
  3. Auto-sync (enable / disable)
  4. Health probe (10min interval / disabled)
  5. Sticky mode (enable / disable)
  6. Channel order adjustment (interactive editor)
- Channel classification based on:
  - auth.json entries (OAuth authentication)
  - baseUrl patterns (local vs remote)
  - Official domain matching
- Real-time channel scoring and sorting
- User-adjustable channel order with visual feedback
- Completion summary with configuration preview

### Performance

#### Startup Optimization (40-80% faster)
- **Smart File Hash Caching**: Cache file hashes based on mtime, avoiding redundant SHA-256 calculations
- **Eliminated Redundant Model Loading**: Load models.json only once during initialization
- **Conditional Hash Calculation**: Only calculate file hash when autoSync is enabled
- **Deferred Health Probes**: Start health probes 1 second after initialization to avoid blocking startup
- **Optimized needsModelData Logic**: Include hasConfiguredModels to reduce redundant checks

#### Performance Improvements by Scenario
- Cold cache (first start): ~40% faster (50-80ms → 30-50ms)
- Hot cache (subsequent starts): ~80% faster (50-80ms → 5-15ms)
- With autoSync disabled: ~80% faster (30-50ms → 5-10ms)
- With healthProbe disabled: ~75% faster (40-60ms → 5-15ms)

#### Technical Details
- `fileHashCache`: Map-based cache with mtime tracking
- File I/O reduction: 50% fewer models.json reads
- Hash calculation (hot): 95% faster (full read → stat only)
- Non-blocking initialization: Health probes deferred by 1s

See [PERFORMANCE_OPTIMIZATION.md](PERFORMANCE_OPTIMIZATION.md) for detailed analysis.

---

## [0.3.0-alpha] - 2026-06-12

### Added

#### Per-Channel Pricing
- Base model pricing from official providers
- Channel pricing multipliers for different providers
- Free pricing for self-hosted channels (for example, local/self-hosted providers)
- Cost-based channel sorting (prefer free/cheap channels)
- Real cost estimation for routing decisions
- `/router pricing` command to view pricing breakdown

#### Enhanced Cost Optimization
- getChannelPricing(): Effective pricing per model@channel
- estimateRequestCost(): Calculate costs with cache tokens
- sortChannelsByCost(): Intelligent cost-based sorting
- Cost tracking in routing decisions

### Channel Types
- Official providers (1.0x): anthropic, openai, google
- Third-party aggregators (1.05x-1.1x): openrouter, together, fireworks
- Self-hosted (0.0x free): local, self-hosted
- Custom channels (configurable)

### Technical Details
- CHANNEL_PRICING_MULTIPLIERS configuration
- Weighted cost calculation (typical usage pattern)
- Cost field in RoutingDecision type
- Transparent cost visibility

---

## [0.2.0-alpha] - 2026-06-12

### Added

#### Real AI Summary Generation
- Connect to actual AI model via streamSimple for context summaries
- Use configured summary model (cheap models recommended)
- Stream response and collect text_delta events
- Estimate token usage based on response length
- Graceful fallback on errors

#### Background Health Probes
- Periodic lightweight requests to check channel availability
- Configurable interval (default: 5 minutes)
- Configurable timeout (default: 10 seconds)
- Simple probe message (default: "ping")
- Automatic probe scheduling for all channels
- Proactive circuit breaker recovery detection
- `/router probes` command to view probe results

### Configuration
- Added `healthProbe` configuration section:
  - `enabled`: Enable/disable probes
  - `intervalMs`: Probe interval in milliseconds
  - `timeoutMs`: Probe timeout in milliseconds
  - `probeMessage`: Custom probe message

### Technical Details
- Real AI API integration via pi-ai streamSimple
- Event-driven probe execution with async/await
- Automatic timer management and cleanup
- Integration with circuit breaker and health monitoring

---

## [0.1.0-alpha] - 2026-06-12

### Added

#### Core Routing
- Multi-level failover system (L1 channel + L2 model)
- Custom `streamSimple` handler for transparent interception
- Provider registration with mirror models (`router/{model-id}`)
- Real provider forwarding via `@earendil-works/pi-ai`
- Async failover stream with seamless channel switching

#### Channel Failover
- Same model, different providers (Provider-A → Provider-B → Provider-C)
- Stream-level error catching and failover
- Cooldown mechanism (60s default, configurable)
- Sticky mode for cache preservation
- Circuit breaker with fast-fail (5 failures → 2min cooldown)

#### Model Fallback
- Cross-model failover with context transfer
- Three transfer modes: none / full / summary
- AI-generated conversation summaries (default target ~2000 tokens, only when needed)
- Context sanitization for compatibility
- Fallback chain support (primary → fallback1 → fallback2 → ...)

#### Smart Routing
- Multiple sort strategies:
  - `config`: Use config file order
  - `latency`: Sort by measured time-to-first-token
  - `cost`: Sort by provider pricing (placeholder)
  - `capabilityFirst`: Prefer higher-capability providers
- Sticky-first priority (cache optimization)
- Per-model and global strategy configuration

#### Reliability Features
- **Circuit Breaker**: Open after 5 consecutive failures, test recovery after 2 minutes
- **Health Monitoring**: Track channel health, mark unhealthy after 3+ failures
- **Latency Tracking**: Record time-to-first-token, keep last 10 measurements
- **Cooldown System**: Prevent retry storms with configurable delay
- **Failure Recording**: Track last failures per channel with timestamps

#### Observability
- **Decision Logger**: Record every routing decision with latency and fallback info
- **Performance Metrics**: Average latency per channel, sample counts
- **Circuit States**: Open/half-open/closed visibility
- **Health Dashboard**: Channel health status with consecutive failure counts

#### Commands
- `/router status` - Show configuration and active models
- `/router list` - List all available router models with channels
- `/router explain` - Show failures, latency, health, circuit breakers
- `/router decisions` - Show last 20 routing decisions
- `/router sync` - Check for model changes in models.json
- `/router sync accept` - Apply detected changes
- `/router diff` - Preview config differences

#### Configuration
- JSON-based config at `~/.pi/agent/pi-router.json`
- Auto-discovery mode (sync from models.json)
- Per-model and global settings
- Context transfer strategy configuration
- Custom summary prompts
- Cooldown and threshold configuration

#### Documentation
- Comprehensive ARCHITECTURE.md with diagrams
- User-friendly README.md with examples
- Step-by-step INSTALL.md guide
- Inline code documentation

#### Build System
- TypeScript compilation to ES2022
- Declaration files for type checking
- Source maps for debugging
- Watch mode for development

### Technical Details
- Dependencies: `@earendil-works/pi-ai@^0.79.1`
- Peer dependencies: `@earendil-works/pi-coding-agent@>=0.79.0`
- Target: ES2022, Node.js 18+
- Size: ~51KB compiled (index.js)

### Known Limitations
- AI summary generation is placeholder (not connected to real API)
- Per-channel pricing not implemented (uses model-level pricing)
- Background health probes not implemented (passive health tracking only)
- No automated tests yet
- Strict TypeScript mode disabled for MVP

---

## [Unreleased] - v0.2.0

### Planned Features
- [ ] Background health probes for proactive recovery detection
- [ ] Per-channel pricing with real cost data
- [ ] Real AI summary generation using cheap models
- [ ] Decision analytics and pattern detection
- [ ] Inline fallback mode (show both responses)
- [ ] Config presets (reliability / cost / speed)
- [ ] Unit tests for core logic
- [ ] Integration tests for failover flows
- [ ] Re-enable strict TypeScript mode
- [ ] Performance benchmarks
- [ ] Prometheus metrics export (optional)

### Potential Improvements
- [ ] Retry with exponential backoff
- [ ] Request deduplication
- [ ] Response caching layer
- [ ] Multi-model parallel racing (fastest wins)
- [ ] Load balancing across channels
- [ ] Priority queues for different request types
- [ ] Webhook notifications on failures
- [ ] Dashboard web UI
- [ ] CLI tool for configuration management

---

## Version History Summary

- **v0.1.0-alpha** (2026-06-12): Initial release with full channel/model failover stack
- **v0.2.0** (planned): Background probes, tests, strict types, analytics

---

## Git Commit History

### Session 1: Foundation (10 commits)
1. Initial setup with config structure
2. Provider registration with mirror models
3. Auto-discovery from models.json
4. Multi-channel model grouping
5. Context sanitization for model switching
6. channel failover with real provider forwarding
7. model fallback with context transfer
8. Smart channel sorting (latency/cost/capability)
9. Circuit breaker and decision logger
10. Latency tracking and health monitoring
11. Documentation and build setup

See git log for detailed commit messages.
