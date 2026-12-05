# pi-router

Intelligent routing layer for pi (coding agent) with multi-level failover and observability.

[![CI](https://github.com/jiangge/pi-router/actions/workflows/ci.yml/badge.svg)](https://github.com/jiangge/pi-router/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/pi-router)](https://www.npmjs.com/package/pi-router) [![npm downloads](https://img.shields.io/npm/dm/pi-router)](https://www.npmjs.com/package/pi-router) [![license](https://img.shields.io/npm/l/pi-router)](./LICENSE)

English | [简体中文](./README.zh-CN.md)

## Table of Contents

- [Features](#features)
- [Quick Start](#quick-start)
- [Commands](#commands)
- [How It Works](#how-it-works)
- [Configuration Reference](#configuration-reference)
- [Performance](#performance)
- [Uninstall](#uninstall)
- [Architecture](#architecture)
- [Further Reading](#further-reading)
- [License](#license)

## Features

- **Auto Router mode** — select `router/auto` and let pi-router handle all routing automatically
- **Specific model with routing** — select `router/your-model-id` to route one configured model across its channels, with failover, circuit breaker, sticky routing, and optional `fallbackModels`
- **Virtual model groups** — define named groups such as `router/plan`, `router/execute`, `router/review` that appear in `/model` and fail over across member models in order, with optional per-member thinking effort (see [Named router groups](#named-router-groups))
- Channel failover for the same model across different providers
- Model fallback with context transfer
- Smart routing by latency, capability, cost, or manual order
- Circuit breaker and cooldown protection
- **Quota-aware cooldowns** — a provider quota rejection (Claude 5h/7d windows, Codex usage limits) cools down the whole account or model family until the provider-reported reset, shared by every alias and every pi process, then returns to your preferred order
- **Persistent sticky routing** — remembers the last successful channel across restarts
- Decision logging, latency tracking, and health monitoring
- Footer status showing the active provider channel
- Interactive menus and tab completion for all commands
- Interactive configuration wizard
- Fast startup with lazy loading and caching

## Named router groups

`groups` adds entries such as `router/plan`, `router/execute`, and `router/review` alongside ordinary router models in `/model`. The complete example includes planning, execution, and review groups; the review group is for code review tasks and uses `example/codex-auto-review` and `example/gpt-6.1-sol` as members.

```json
{"groups":[{"id":"plan","members":["router/example/claude-opus-5-5","router/gpt-6-astra"]}]}
```

Members must **exactly** match existing `models[].id` after `router/`; no short-name resolution, direct providers, nested groups, `router/auto`, or opaque magpie `group/`/`auto/` leaves.

### Optional per-member thinking effort

Groups may now use either the original string member format or an object with a `model` reference and a `thinking` level. Both can be mixed freely. Existing configurations without member-specific thinking are unaffected.

```json
{
  "models": [
    { "id": "sol", "channels": ["openai-codex"], "modelByChannel": { "openai-codex": "YOUR_SOL_ID" } },
    { "id": "opus", "channels": ["anthropic"], "modelByChannel": { "anthropic": "YOUR_OPUS_ID" } },
    { "id": "terra", "channels": ["openai-codex"], "modelByChannel": { "openai-codex": "YOUR_TERRA_ID" } }
  ],
  "groups": [
    {
      "id": "coding-high",
      "members": [
        { "model": "router/sol", "thinking": "xhigh" },
        { "model": "router/opus", "thinking": "high" },
        { "model": "router/terra", "thinking": "max" }
      ]
    },
    {
      "id": "coding-low",
      "members": [
        { "model": "router/sol", "thinking": "medium" },
        "router/terra"
      ]
    }
  ]
}
```

Select `router/coding-high` or `router/coding-low` as the Pi model. The group names are ordinary virtual model IDs, **not** Pi's `:high` thinking suffix. Each object member's optional `thinking` overrides the incoming Pi request's native `reasoning` value **only when that member is attempted**. Supported levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. The chosen value is passed unchanged through Pi's upstream provider adapter, which performs model-specific translation. A missing override inherits the ordinary Pi-selected level. No custom token budget or provider-specific effort mapping is introduced.

For the configured effort to work, the underlying provider/model must support that Pi thinking level. Non-reasoning models cannot be used with a non-`off` effort; incompatible candidates are skipped by the existing group capability checks. `max` may not be available on some Pi/model versions. The group's published thinking selector remains conservative and is not a per-member override: set thinking on the member itself for reliable cross-model performance pools.

Groups can also be created and edited interactively, without editing JSON: run `/router config wizard` and use **Step 7: Model Groups** to add groups, order their members, and set optional per-member thinking.

Group ids must be unique (lowercase letter followed by up to 63 lowercase letters/digits/`_`/`-`) and cannot collide with ordinary model ids or `auto`. Limits: 128 groups, 1024 members per group.

Groups exhaust each member's channels before moving to the next configured member, reuse channel economics/health, and **ignore member fallbackModels**. They never escape into auto or other groups. A successful member/route is pinned per group/session, independently of direct-model sticky state. Default affinity is `session, returnToPreferred=false`; use `turn, returnToPreferred=true` to recover configured order on the next user turn, not between tools. `/router reset plan` clears only that group's pin. Session navigation and changes to group/model definitions clear pins; nothing is persisted globally.

One group request has a shared default budget of **4 attempts / 120000 ms**, configurable with `failoverBudget` on a group; global limits cap each dimension. Skipped candidates do not consume attempts. Cancellation, budget exhaustion and post-commit errors stop the chain. No model switch is allowed after text/thinking/tool output is committed.

Groups advertise conservative common known capabilities, then check every actual route even when economic policy is off. Missing capability metadata prevents publication/admission; no provisional group defaults are invented. Context is not summarized or truncated. Paired tool history and foreign reasoning use known host adapter conversions; unknown custom APIs with foreign tool/thinking history are rejected. Oversized context requires explicit Pi compaction. Catalog zero costs are placeholders, not free-price assertions. Changes to selectable entries require `/reload` (request-time config edits are validated; invalid edits retain the last good config).

See [complete example](./examples/router-groups.config.json). Its upstream ids use the full provider/model format (provider names are placeholders - substitute your own registered providers and models); they were not probed for availability, quality, tools or price. Configure matching real providers and explicit member models before using it. Full/order wizards and saves preserve groups; sync retains referenced offline models and skips reserved group-name imports.

## Quick Start

### 1. Install

```bash
# From npm (after publication)
pi install npm:pi-router

# Or from GitHub
pi install git:github.com/jiangge/pi-router

# Or from local directory (for development)
pi install /path/to/pi-router
```

See [INSTALL.md](INSTALL.md) for detailed installation options. The current development version targets pi `0.84.4+` through Pi `1.x` (verified with `1.3.0`) and Node.js `22.19+`. Pi core packages are supplied by the running host; pi-router does not install duplicate `pi-coding-agent`, `pi-ai`, or `pi-tui` packages, and therefore does not create a project-local `node_modules/.bin/pi`.

### 2. Configure

Recommended: run the interactive wizard.

```bash
/router config wizard
```

The wizard walks through:

1. Routing strategy (`channelFirst` / `custom`)
2. Sort strategy (`latency` / `capabilityFirst` / `cost` / `manual`)
   - `capabilityFirst` ranks by the actual upstream model configured for each route; unknown or tied models keep their configured order.
3. Auto-sync (`enable` recommended / `disable`)
4. Health probe (`disabled` recommended / `10 minutes`)
5. Sticky mode (`enable` / `disable`)
6. Optional channel order adjustment

**Channel Classification**: The wizard automatically classifies channels into three categories:

- 🔵 **OAuth** (Official) - Official API endpoints from AI providers (e.g., `api.anthropic.com`, `api.deepseek.com`)
- 🟡 **Aggregator** (Third-party) - Third-party aggregation services
- 🟢 **Free** (Local) - Local deployments and free services

Classification is based on:
- `auth.json` OAuth markers (`type: "oauth"`)
- Official domain whitelist (40+ providers including Anthropic, OpenAI, Google, DeepSeek, Qwen, GLM, Kimi, and more)
- Local URL detection (`localhost`, `127.0.0.1`)

Configuration is stored at the same agent directory used by pi:

```text
~/.pi/agent/pi-router.json
```

If `PI_CODING_AGENT_DIR` is set, pi-router reads and writes `models.json`, `auth.json`, and `pi-router.json` under that directory instead.

Advanced users can edit the file directly. A companion file is also generated:

```text
~/.pi/agent/pi-router.README.md
```

A reference example is available at [examples/router.config.json](examples/router.config.json).

### 3. Use

In pi, select the Auto Router model:

```text
/model router/auto
```

This routes all requests through pi-router automatically, using your configured strategy and model chain.

You can also select a specific model with routing:

```text
/model router/your-model-id
```

pi-router will then:

- try channels in order (based on strategy)
- fail over on errors
- apply circuit breaker and cooldown rules
- optionally fall back to another model
- record health and latency information
- display the active channel in the footer (e.g., `via anthropic`)
- remember the last successful route for next time (sticky mode)

Note: pi `0.99+` adds native virtual models (`pi.registerVirtualModel()`), and Pi's documentation example registers `router/auto`, the same ID pi-router uses. If both are loaded, either that extension fails to register ("conflicts with a physical model") or pi-router's `router/auto` is hidden, depending on load order. Give your own virtual models a different provider, such as `my-router/auto`. The bundled `jev-router` example uses `jev/auto` and does not conflict.

## Commands

Run `/router` without arguments to open an interactive menu, or use tab completion.

### Configuration

```text
/router config wizard    # Interactive configuration wizard
/router config order     # Adjust existing model/channel order only
/router config show      # Show current configuration
/router config reset     # Reset to default configuration
```

Shortcuts:

```text
/router config w         # = wizard
/router config o         # = order
/router config s         # = show
/router config r         # = reset
```

### Monitoring

```text
/router status           # Show config summary
/router list             # List configured router models
/router explain          # Show failures, latency, health, circuits, quota cooldowns
/router quota            # Show provider quota cooldowns (scope, window, source, reset time)
/router quota clear <s>  # Lift one quota scope early (or `all`); also clears its alias cooldowns in this process
/router decisions        # Show recent routing decisions
/router probes           # Show background health probe results
/router pricing          # Show per-channel pricing breakdown
```

### Sticky Routing

```text
/router sticky           # Show current sticky routing records
/router sticky clear     # Clear all sticky records (re-route from beginning)
/router sticky clear <m> # Clear sticky record for a specific model
/router reset            # Reset routing pointer to chain index 0 (sticky + active channel + cooldowns + circuits + failures + quota cooldowns)
/router reset auto       # Same, scoped to the auto chain (quota cooldowns are kept)
/router reset <m>        # Same, scoped to one model (persists across /reload); also lifts the quota scopes blocking that model
```

### Management

```text
/router sync             # Check models.json and auth-only builtin changes
/router sync accept      # Apply detected model changes
/router diff             # Preview config differences
```

`/router sync` syncs providers and models explicitly declared in `models.json`,
plus builtin models for authenticated providers that appear only in `auth.json`.
Providers explicitly declared with `models: []` stay disabled. Deprecated models
are filtered silently.

## How It Works

### Auto Router (`router/auto`)

When you select `router/auto`, pi-router manages the full model chain:

```text
User Request: router/auto
    ↓
Check sticky record → found "model-X@channel-Y"?
    ↓ yes                    ↓ no
Try sticky first         Follow strategy order
    ↓ fail                   ↓
Clear sticky, fall back to strategy order
    ↓
channelFirst: Model-A[ch1,ch2,ch3] → Model-B[ch1,ch2] → ...
custom:       explicit model@channel order from customOrder
    ↓
On success: update sticky record, stream response
    ↓
Footer shows: via <channel-name>
```

### Same model, different providers

Example:

```text
Try channels: Provider-A -> Provider-B -> Provider-C
```

Typical flow:

```text
User Request: router/example-model
    ↓
Router intercepts
    ↓
Try Provider-A -> Provider-B -> Provider-C
- check cooldown
- check circuit breaker
- forward to real provider
- on error: record failure, try next
    ↓
If all channels fail, try fallback model
    ↓
Stream events back to user
```

### Sticky Mode

Sticky mode remembers the last successful route and tries it first on next request:

```text
Request 1: Provider-A succeeds → sticky = Provider-A
Request 2: Provider-A tried first → succeeds
Request 3: Provider-A fails → clear sticky, try Provider-B → succeeds → sticky = Provider-B
Request 4: Provider-B tried first
...
(Persists across pi restarts)
```

Use `/router sticky clear` to reset and re-route from the beginning.

### Circuit Breaker

```text
Failures: 0 -> 1 -> 2 -> 3 -> 4 -> 5 (open)
    ↓
Block requests for a cooldown window
    ↓
Half-open: allow a test request
    ↓
Success -> closed
Failure -> open again
```

### Quota Cooldowns

> **Upgrading:** quota cooldowns are **on by default**. To opt out, set
> `"quota": { "enabled": false }` in `pi-router.json` (routing then behaves as
> before: quota-class failures use the alias cooldown and count toward the
> circuit breaker and health). To lift a cooldown you think is wrong, run
> `/router quota` to see it and `/router quota clear <scope>` (or
> `/router quota clear all`) to remove it in every pi process.

Provider quotas belong to an account or a model family, not to a router alias.
When `router/expert`, `router/heavy` and `router/normal` all prefer the same
Claude subscription, one quota rejection now cools down all of them at once,
for exactly as long as the provider says:

```text
expert → claude-bridge: "Claude quota exceeded — rate limit (seven_day)"
         + anthropic-ratelimit-unified-status: rejected, reset: <7d reset>
    ↓ records scope account:provider:claude-bridge until <reset + 30s>
heavy / normal → skip claude-bridge (skipped: quota) → openai-codex directly
    ↓ provider reset passes
next request → one probe to Claude (others keep using Codex meanwhile)
    ↓ probe streams content → scope cleared, pins return to Claude
```

- **Where the reset comes from.** pi-router wraps each upstream call's
  `onResponse` and reads `anthropic-ratelimit-unified-*` headers (rebuilt by
  pi-claude-bridge from Claude Code rate-limit events, or sent by the native
  Anthropic API). It uses the rejected window's `reset`, extended to any other
  full plan window (5h reset but 7d still full blocks until the 7d reset).
  Codex's relative `Try again in ~N min` text is also used. A plain HTTP 429 +
  `Retry-After` becomes a model-scoped cooldown when
  `failoverBudget.respectRetryAfter` is on. Only the latest response counts
  (a 429 the SDK retried successfully is forgotten), and only a failure that is
  itself a rate limit (429 / rate-limit text) uses it: a timeout or connection
  error keeps its normal short cooldown. The bridge's absolute
  `resets 10:00:00` text has no date or zone and is never parsed.
- **Scopes.** `account:<label>` (a configured label) or
  `account:provider:<provider>` for 5h / 7d / overage windows;
  `<account>/family:opus|sonnet` for the per-family weekly windows (Sonnet
  keeps working when only the Opus weekly cap is hit); `model:<provider>#<model>`
  for single-model limits.
- **No metadata?** Existing behaviour is kept: the configured fixed cooldown on
  the failing alias. When the error text names the claim (bridge) or carries a
  Codex usage-limit code, that fixed cooldown is applied at the account /
  family scope instead.
- **Shared and persistent.** Cooldowns live in
  `<agentDir>/pi-router/quota-cooldowns.json` (mode 0600 in a 0700 directory,
  written under a lock file), so interactive pi, pi-proxy-gateway and restarts
  all see them. On Windows the POSIX modes are ignored and the file inherits
  the profile directory's permissions.
- **Fails open.** A quota store error never fails a request.
  - If the quota file cannot be written (a read-only or permission-denied
    directory, a full disk, or Windows `EPERM`/`EBUSY` while another process
    or a virus scanner holds it open; Windows renames are retried briefly),
    cooldowns are kept in memory for this process and written once the file is
    writable again. At most 256 operations are queued (one per scope where
    possible); anything still queued is lost when the process exits.
  - While another process holds the lock, an expiry probe counts as "probe in
    progress" and the fallback is used; the lock holder's probe decides. On
    Windows, `EPERM`/`EBUSY` while creating the lock file (an old lock still
    being deleted) is treated the same way and retried until the lock timeout.
  - While the store cannot be written at all, the expiry probe is still sent,
    with a lease kept in memory: only one request per scope probes in this
    process, but other processes do not see the lease, so each may send its
    own probe. An expired quota is never blocked indefinitely.
  - After a lock or write failure the store waits about a second before using
    the file again. When the lock was busy, expiry probes use the fallback
    during that second, so an expired account is retried at most about once
    per second while another process holds the lock.
- **Preference restored at the reset.** Sticky, affinity, group and auto pins
  that moved to the fallback because of a quota remember the scope. Once it is
  no longer active they are dropped at the next request boundary — a new user
  turn, or a request whose last message is the user's (gateway requests), never
  in the middle of a tool loop (with a 30-minute safety release for very long
  autonomous loops).
- A plain `Retry-After` cooldown is a transient rate limit: once it passes the
  model is used again directly, without the single-probe step.
- A quota failure that an active quota scope now covers does not count toward
  the circuit breaker or route health (the route returns at the reset). Any
  other failure counts as before, including quota-class errors with
  `quota.enabled=false` and errors without reset metadata such as OpenAI
  `insufficient_quota` (it keeps the alias cooldown and opens the circuit after
  repeated failures).
- `/router reset` (all) clears every quota scope; `/router reset <model>`
  clears the quota scopes that block that model's routes. Scopes are shared, so
  this lifts them for every alias on the same account/family and in every pi
  process. `/router reset auto` leaves quota scopes alone.
- Health probes and summary generation skip quota-blocked accounts.

Configure it with the optional top-level `quota` block (all fields optional):

```json
"quota": {
  "enabled": true,
  "providers": {
    "claude-bridge": { "account": "claude-main" },
    "anthropic": { "account": "claude-main" },
    "openai-codex": { "scope": "account" }
  },
  "allowOverage": true,
  "maxResetMs": 691200000
}
```

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Turn quota cooldowns off entirely with `false` |
| `providers.<id>.account` | provider id | Shared label: providers on the same subscription (e.g. `claude-bridge` and native `anthropic`) share one cooldown |
| `providers.<id>.scope` | `account` | `model` forces model-scoped cooldowns for that provider |
| `allowOverage` | `true` | A rejected window still served from Extra Usage records no cooldown. Set `false` to fail over instead of spending Extra Usage |
| `maxResetMs` | 8 days | Upper bound for a provider reset (plain `Retry-After` stays capped at 24h) |

The block is validated strictly; an invalid block is reported and quota
cooldowns are disabled, but routing keeps working.

`/router quota` and the "Quota Cooldowns" section of `/router explain` show each
scope with its window, source (`bridge-unified-headers`, `anthropic-429`,
`retry-after`, `codex-text`, `fixed`), absolute reset in local time with zone,
when it was recorded, and which routes it blocks. When every route is
quota-blocked, the error names the reset time (or "reset passed, probe in
progress").

**Known limitations**

- The first in-flight request that hits the rejection still fails over (it is
  only known after the provider answers). In function-calling turns the bridge
  may hold a post-response rejection until the next call, costing at most one
  failed continuation per account.
- Codex uses WebSocket transport by default, which never calls `onResponse`;
  Codex resets are therefore best-effort from the error text (`x-codex-*`
  headers are not used yet). On WebSocket, pi-ai reports the server message
  (`Codex error: The usage limit has been reached`) without its code or reset
  time; this exact `Codex error:` text is recognised and blocks the account
  for the configured fixed cooldown. The same sentence from any other provider
  is not treated as a quota, and any other WebSocket wording falls back to the
  alias cooldown.
- Per-scope `max(until)` never shortens an entry early; a reset that turns out
  to be too long (8-day clamp, unexpected claim) is lifted with
  `/router quota clear <scope>`.
- A displaced pin in a session that only ever sends tool continuations is kept
  until the next user message (or the 30-minute safety release).
- Resets beyond `maxResetMs` (e.g. monthly overage limits) are truncated: one
  extra attempt every 8 days.
- Unknown claim names are treated as account-wide (logged once).
- `/router quota clear` lifts the shared quota scope in every process, but the
  per-alias cooldowns it also removes live in memory, so only the current
  process's are cleared; other processes keep theirs for at most
  `failover.cooldownMs`.
- Quota store writes take a file lock with a short synchronous wait (at most
  150 ms) on the main thread. This happens only when quota state changes
  (a quota rejection, an expiry probe, a clear or reset), never on a normal
  request, but under contention between processes it can briefly stall the
  TUI or other streams.

### Context Transfer

When switching models:

1. `summary` mode: summarize the conversation
2. sanitize incompatible context fields if needed
3. forward the adapted context to the fallback model

## Configuration Reference

### Main File

```text
~/.pi/agent/pi-router.json
```

### Typical Configuration

```json
{
  "strategy": "channelFirst",
  "sortBy": "latency",
  "autoSync": true,
  "sticky": true,
  "healthProbe": {
    "enabled": false
  },
  "models": [
    {
      "id": "example-model",
      "channels": ["Provider-A", "Provider-B", "Provider-C"]
    }
  ]
}
```

### Global Options

```json
{
  "strategy": "channelFirst",
  "auto": true,
  "sortBy": "latency",
  "autoSync": true,
  "sticky": true,
  "request": {
    "timeoutMs": 120000,
    "maxRetries": 0,
    "maxRetryDelayMs": 1000,
    "maxTokens": 32768
  },
  "footer": {
    "rightAlignRoute": true,
    "statusLine": true
  },
  "contextTransfer": "summary",
  "summaryModel": "optional-summary-model",
  "summaryPrompt": "optional custom prompt",
  "summaryMaxTokens": 2000,
  "failover": {
    "cooldownMs": 60000
  },
  "healthProbe": {
    "enabled": false,
    "intervalMs": 600000,
    "timeoutMs": 10000,
    "probeMessage": "Red, green, yellow — just tell me which color you like best."
  }
}
```

Background feature defaults:

- `autoSync` defaults to `true`. It only checks local `models.json`/`auth.json` changes and prompts you to sync; it does not run health probes or call model providers.
- `healthProbe.enabled` defaults to `false` and is the only switch for background health checks. If set to `true`, pi-router periodically sends the configured `probeMessage` to real upstream models (for example every `intervalMs` milliseconds). These are real API calls and may create extra usage/costs.
- `healthProbe.probeMessage` must be longer than 10 characters. Some third-party channels reject very short messages (e.g. `"ping"`) as liveness probes. If your configured value is missing or too short, pi-router falls back to a safe default automatically.
- `debug: true` appends routing decisions, per-attempt latencies and sanitized upstream errors to `router-<date>.log` inside `logDir` (default `~/pi-data/pi-router/logs`). Use it to diagnose unexpected failovers (a "healthy" model being switched away, all-routes-exhausted errors). Credential-like values are redacted before file or console logging. Alternatively set the `PI_ROUTER_DEBUG=1` environment variable for console output. `/router explain` shows the effective debug status and log directory.

Footer defaults:

- `footer.rightAlignRoute` defaults to `true`: while router status is active, pi-router replaces pi's footer so route status can be right-aligned
- set `footer.rightAlignRoute` to `false` to keep pi's built-in footer layout
- `footer.statusLine` defaults to `true`: when the replacement footer is disabled, pi-router still shows a short built-in status item
- set `footer.statusLine` to `false` to suppress that fallback status item

### Summary AI Behavior

Default behavior:

- `summaryModel` is not required
- if the current context still fits inside the selected target model's context window, pi-router skips summary generation and forwards the full context
- when a summary is needed and `summaryModel` is unset, pi-router first uses the target model for summary generation
- if AI summary generation fails, pi-router falls back to a plain text non-AI summary path
- `summaryMaxTokens` defaults to `2000`

Optional dedicated summary AI configuration:

```json
{
  "contextTransfer": "summary",
  "summaryModel": "cheap-summary-model",
  "summaryPrompt": "Summarize the conversation for model handoff.",
  "summaryMaxTokens": 2000
}
```

`summaryModel` supports either:

- `model-id`
- `model-id@provider`

### Per-Model Options

```json
{
  "id": "example-model",
  "aliases": ["Example-Model", "proxy/example-model"],
  "channels": ["Provider-A", "Provider-B"],
  "modelByChannel": {
    "Provider-B": "proxy/example-model"
  },
  "sticky": true,
  "sortBy": "latency",
  "contextTransfer": "summary",
  "fallbackModels": [
    {
      "id": "fallback-model",
      "channels": ["Provider-A", "Provider-B"]
    }
  ],
  "failover": {
    "cooldownMs": 30000
  }
}
```

Alias fields let one router-facing canonical model group provider-specific upstream model IDs without editing `models.json`:

- `id` is the canonical `router/<id>` model selected in Pi
- `aliases` lists upstream model IDs considered equivalent for sync/grouping
- `modelByChannel[channel]` is the exact upstream model ID to send to that provider when it differs from `id`
- if no `modelByChannel` entry exists, pi-router tries `id` and then aliases for that channel

If the same provider exposes both the canonical upstream ID and a variant ID, use `routes` so both entries can be sorted independently:

```json
{
  "id": "example-model",
  "aliases": ["proxy/example-model"],
  "routes": [
    { "channel": "Provider-B" },
    { "channel": "Provider-B", "model": "proxy/example-model" }
  ]
}
```

The config/order UI displays the second entry as `Provider-B (proxy/example-model)` but saves the structured route, not the display label. Custom strategy also supports `customRoutes` for these duplicate-provider route entries.

pi-router also exposes active routes through the optional `Symbol.for("pi.routing.registry.v1")` protocol and reads optional cache hints from `Symbol.for("pi.cache.hints.v1")`. This keeps integrations with cache/status extensions protocol-based while preserving true upstream assistant message metadata for cache statistics.

### Manual Editing

You can edit `~/.pi/agent/pi-router.json` directly.

After editing:

```text
/reload
```

or restart pi.

## Performance

pi-router is optimized for fast startup with minimal overhead.

### Startup Optimization

- smart file hash caching
- lazy loading of `models.json`
- deferred health probe startup
- reduced duplicate file I/O

### Typical Improvement

| Scenario | Before | After | Improvement |
|----------|--------|-------|-------------|
| Hot cache | ~50-80ms | ~5-15ms | ~80% |
| Cold cache | ~50-80ms | ~30-50ms | ~40% |
| autoSync disabled | ~30-50ms | ~5-10ms | ~80% |
| healthProbe disabled | ~40-60ms | ~5-15ms | ~75% |

See [PERFORMANCE_OPTIMIZATION.md](PERFORMANCE_OPTIMIZATION.md) for details.

## Uninstall

```bash
# npm install
pi remove npm:pi-router

# git install
pi remove git:github.com/jiangge/pi-router

# local install
pi remove /path/to/pi-router
```

Configuration files are not removed automatically.

```bash
rm -f ~/.pi/agent/pi-router.json ~/.pi/agent/pi-router.README.md
```

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for detailed design documentation.

## Further Reading

- [INSTALL.md](./INSTALL.md)
- [TESTING.md](./TESTING.md)
- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [CHANGELOG.md](./CHANGELOG.md)

## License

MIT

## Credits

Built with the [pi coding agent](https://github.com/pi-agi/pi-coding-agent) extension API.
