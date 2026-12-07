/**
 * pi-router
 * Intelligent routing layer for pi coding agent
 *
 * Routes channels (same model, different providers) with optional fallback models.
 * Real model identity end-to-end — zero protocol coupling with pi-cache-optimizer.
 */

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, Text, truncateToWidth, visibleWidth, type SelectItem } from "@earendil-works/pi-tui";
import { getBuiltinModels as getBuiltinPiAiModels } from "@earendil-works/pi-ai/providers/all";
import { streamSimple, createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { Model, Api, Context, SimpleStreamOptions, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "url";
import { runConfigOrderWizard, runConfigWizard } from "./config-wizard-flow.js";
import {
  getModelRouteEntries,
  getRouteDisplayLabel,
  getRouteSignature,
  makeRouteKey,
  serializeRouteEntriesForConfig,
  type RouterCustomRouteConfig,
  type RouterRouteConfig,
  type RouterRouteEntry,
} from "./router-routes.js";
import { resolveLogDir, routerDebugLog, setRouterDebugState } from "./logger.js";
import {
  canAttemptCircuit,
  recordCircuitResult,
  releaseCircuitProbe,
  type CircuitBreaker,
} from "./reliability/circuit-breaker.js";
import {
  createLinkedAbortController,
  abortProviderStream,
  getRouterTimeoutMs as resolveRouterTimeoutMs,
  getStreamEventFailure,
  isAbortError,
  isAbortSignalAborted,
  registerProviderStreamAborter,
  relayProviderStream as relayStream,
  type RelayProviderStreamResult,
} from "./core/stream-relay.js";
import {
  executeRouteAttempt as executeRouteAttemptCore,
  type ExecuteRouteAttemptParams as CoreExecuteRouteAttemptParams,
  type RouteAttemptExecutionResult,
} from "./core/route-executor.js";
import { getFailureCooldownMs } from "./core/failure-classifier.js";
import { atomicWriteFileSync } from "./core/atomic-file.js";
import { resolveQuotaSettings, type QuotaConfig, type QuotaSettings } from "./core/quota-config.js";
import {
  __resetQuotaStoresForTest,
  applicableScopes,
  createQuotaStash,
  findQuotaBlock,
  formatLocalTime,
  getQuotaStore,
  observeQuotaResponse,
  planQuotaFailure,
  type QuotaBlock,
  type QuotaCooldownStore,
  type QuotaResponseStash,
} from "./core/quota-cooldown.js";

const ROUTER_API = "pi-router" as Api;
const ROUTER_DUMMY_API_KEY = "router";
const DEFAULT_ROUTER_TIMEOUT_MS = Number(process.env.PI_ROUTER_TIMEOUT_MS || 120000);
const DEFAULT_ROUTER_MAX_TOKENS = Number(process.env.PI_ROUTER_MAX_TOKENS || 32768);
const PI_ROUTING_REGISTRY = Symbol.for("pi.routing.registry.v1");
const PI_CACHE_HINTS = Symbol.for("pi.cache.hints.v1");

// A module-local nonce identifies which evaluated extension copy emitted a
// line without sharing ownership or authentication state through globalThis.
const INSTANCE_TAG = `pid${process.pid}#${crypto.randomBytes(4).toString("hex")}`;

function debugLog(...args: unknown[]): void {
  // Console when PI_ROUTER_DEBUG=1; file under logDir when config.debug=true.
  if (typeof args[0] === "string") {
    args[0] = args[0].replace(/^\[pi-router\]/, `[pi-router ${INSTANCE_TAG}]`);
  } else {
    args = [`[pi-router ${INSTANCE_TAG}]`, ...args];
  }
  routerDebugLog(...args);
}

// Read from source/package root or from the parent of dist/. Keep this
// diagnostic independent of any process-global instance registry.
function resolveRouterVersion(): string {
  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    for (const packagePath of [
      path.join(moduleDir, "package.json"),
      path.join(moduleDir, "..", "package.json"),
    ]) {
      if (!fs.existsSync(packagePath)) continue;
      const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8")) as { name?: string; version?: string };
      if (pkg.name === "pi-router" && pkg.version) return pkg.version;
    }
  } catch {
    // Keep startup diagnostic best-effort; extension loading must not depend on it.
  }
  return "unknown";
}

type PiModel = {
  id: string;
  name: string;
  provider: string;
  api: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  contextWindow?: number;
  maxTokens?: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    tiers?: Array<{
      inputTokensAbove: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }>;
  };
  input?: string[];
  deprecated?: boolean;
  status?: string;
  state?: string;
  lifecycle?: string;
};

type PiRouteSnapshot = {
  virtualProvider: string;
  virtualModelId: string;
  provider: string;
  modelId: string;
  api?: string;
  canonicalModelId?: string;
  routeLabel?: string;
  status?: "planned" | "trying" | "selected" | "success" | "failed";
  sessionIdHash?: string;
  requestId?: string;
  timestamp: number;
};

type PiRouterAdapterV1 = {
  virtualProvider: string;
  resolveActiveRoute: (
    virtualModelId: string,
    hint?: { sessionIdHash?: string; requestId?: string }
  ) => PiRouteSnapshot | undefined;
  resolveCandidateRoutes?: (virtualModelId: string) => PiRouteSnapshot[];
  subscribe?: (listener: (event: PiRouteSnapshot) => void) => () => void;
};

type PiRoutingRegistryV1 = {
  version: 1;
  registerRouter: (adapter: PiRouterAdapterV1) => () => void;
  getRouter: (virtualProvider: string) => PiRouterAdapterV1 | undefined;
};

type PiCacheHintsV1 = {
  version: 1;
  getHints: (input: {
    sessionIdHash?: string;
    // Transitional alias used by early integrations; new code should prefer sessionIdHash.
    sessionId?: string;
    virtualProvider?: string;
    virtualModelId?: string;
    upstreamProvider?: string;
    upstreamModelId?: string;
    api?: string;
  }) => {
    systemPrompt?: string;
    promptCacheKey?: string;
    cacheRetention?: "long";
  } | undefined;
};

import { orderEconomicRoutes, routeIncompatibility, type RoutingPolicy, type RouteMetadata } from './core/routing-policy.js';
import { AllowanceStore, orderAllowanceRoutes, type AllowanceConfig } from './core/allowance.js';
import { OpenRouterAllowanceAdapter } from './core/openrouter-allowance.js';
import { RouteAffinity, type AffinityConfig } from './core/affinity.js';
import { FailoverBudget, type FailoverBudgetConfig } from './core/failover-budget.js';
import { classifyFailure, type FailureClassification } from './core/failure-classifier.js';

import { validateGroups, groupBudget, groupMemberRef, groupMemberThinking, type RouterGroupConfig, type GroupThinkingLevel } from './core/group-config.js';
import { commonGroupCapabilities, groupContextIncompatibility } from './core/group-context.js';

type RouterConfig = {
  groups?: RouterGroupConfig[];
  /** Quota-aware, account-scoped cooldowns from provider reset metadata (issue #13). */
  quota?: QuotaConfig;
  allowance?: AllowanceConfig;
  routingPolicy?: RoutingPolicy;
  routeMetadata?: Record<string, RouteMetadata>;
  strategy?: "channelFirst" | "custom";
  auto?: boolean;
  sortBy?: "manual" | "capabilityFirst" | "costFirst" | "latency" | "cost";
  request?: {
    timeoutMs?: number;
    maxRetries?: number;
    maxRetryDelayMs?: number;
    maxTokens?: number;
  };
  models?: RouterModelConfig[];
  /** Optional startup metadata for providers whose catalogs only exist at runtime. */
  provisionalModels?: Record<string, Partial<PiModel>>;
  /**
   * Legacy/global alias map kept for migration compatibility. Prefer per-model
   * `models[].aliases` so each canonical router model owns its upstream IDs.
   */
  modelAliases?: Record<string, string[]>;
  customOrder?: string[];  // For custom strategy: array of "modelId@channel" strings
  customRoutes?: RouterCustomRouteConfig[];  // For duplicate provider/model-variant routes in custom strategy
  failoverBudget?: FailoverBudgetConfig;
  affinity?: AffinityConfig;
  failover?: {
    on?: string[];
    cooldownMs?: number;
  };
  sticky?: boolean;
  stickyRecords?: Record<string, StickyRecord>;  // Persistent sticky state per model
  intent?: "suggest" | "auto" | "off";
  logDir?: string | null;
  /** Append routing/failure diagnostics to logDir when true. */
  debug?: boolean;
  autoSync?: boolean;  // Auto-detect local models.json/auth.json changes and prompt user; does not run health probes
  lastSyncHash?: string;  // Hash of models.json at last sync
  contextTransfer?: "none" | "summary" | "full";  // Context transfer strategy on model switch
  summaryModel?: string;  // Optional dedicated summary model id or id@provider; default uses target model
  summaryPrompt?: string;  // Optional custom summary prompt template
  summaryMaxTokens?: number;  // Target upper bound for AI summary size; default 2000
  healthProbe?: {
    enabled?: boolean;
    intervalMs?: number;
    timeoutMs?: number;
    probeMessage?: string;
  };
  footer?: {
    /**
     * Default true. When the replacement footer is disabled, keep route status
     * on pi's built-in extension status line. Set false to suppress that
     * fallback status item.
     */
    statusLine?: boolean;
    /**
     * Default true. pi-router replaces pi's built-in footer while router
     * status is active so the route can be right-aligned with other extension
     * statuses. Set false to keep pi's built-in footer layout.
     */
    rightAlignRoute?: boolean;
  };
};

type StickyRecord = {
  modelId: string;  // Actual routed model ID
  channel: string;  // Actual routed channel
  /** Distinguishes same-provider routes with different upstream model names. */
  routeKey?: string;
  /** Exact upstream model id for this route when it differs from modelId. */
  upstreamModelId?: string;
  successCount: number;  // Consecutive success count
  lastSuccess: number;  // Timestamp of last success
  lastUpdate: number;  // Timestamp of last update
  /** Quota scope that displaced this pin from a preferred route; dropped once the scope is inactive. */
  displacedBy?: string;
};

type RouterModelConfig = {
  id: string;
  channels: string[];
  /** Optional route list; needed when the same provider appears with multiple upstream model IDs. */
  routes?: RouterRouteConfig[];
  sortBy?: "config" | "latency" | "cost";
  failover?: {
    on?: string[];
    cooldownMs?: number;
  };
  fallbackModels?: Array<{
    id: string;
    channels: string[];
    /** Optional route list for duplicate provider/model-variant fallback routes. */
    routes?: RouterRouteConfig[];
    /** Upstream model IDs considered equivalent to this fallback id. */
    aliases?: string[];
    /** Per-channel upstream model id when it differs from the canonical id. */
    modelByChannel?: Record<string, string>;
  }>;
  /** Upstream model IDs considered equivalent to this canonical router id. */
  aliases?: string[];
  /** Per-channel upstream model id when it differs from the canonical id. */
  modelByChannel?: Record<string, string>;
  fallbackMode?: "switch" | "inline";
  sticky?: boolean;
  contextTransfer?: "none" | "summary" | "full";  // Override global setting per model
};

/**
 * Context transfer strategies
 */
type ContextTransferStrategy = "none" | "summary" | "full";

/**
 * Default summary prompt template
 */
const DEFAULT_SUMMARY_PROMPT = `You are switching from one AI model to another mid-conversation. Please provide a concise but useful summary of the conversation so far, focusing on:

1. User's main goal/task
2. Key decisions made
3. Current progress/status
4. Important context the next model needs

Format the result as a natural continuation prompt.`;

/**
 * Summary generation result
 */
type SummaryResult = {
  success: boolean;
  summary?: string;
  error?: string;
  tokensUsed?: number;
};

/**
 * Built-in capability scores (0-100)
 * Used for capabilityFirst sorting by the actual upstream model targeted by a route.
 */
const CAPABILITY_SCORES: Record<string, number> = {
  // Claude family
  "claude-opus-4-8": 95,
  "claude-sonnet-4-6": 85,
  "claude-haiku-4-5": 75,
  "claude-sonnet-3-5": 82,
  "claude-opus-3": 88,
  
  // OpenAI GPT family
  "gpt-5.5": 98,
  "gpt-5": 96,
  "gpt-4o": 90,
  "gpt-4-turbo": 88,
  "gpt-4": 85,
  "gpt-3.5-turbo": 70,
  
  // Google Gemini family
  "gemini-3-pro": 90,
  "gemini-2-flash": 82,
  "gemini-2-pro": 88,
  "gemini-1.5-pro": 85,
  "gemini-1.5-flash": 78,
  
  // DeepSeek
  "deepseek-v3": 87,
  "deepseek-r1": 89,
  
  // Default fallback
  "default": 50,
};

/**
 * Reference pricing (USD per 1M tokens)
 * Used when models.json cost is 0/missing
 * Format: { input, output, cacheRead, cacheWrite }
 */
const REFERENCE_PRICING: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  // Claude (Anthropic official)
  "claude-opus-4-8": { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5": { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  
  // GPT (OpenAI official)
  "gpt-5.5": { input: 20, output: 80, cacheRead: 2, cacheWrite: 25 },
  "gpt-5": { input: 15, output: 60, cacheRead: 1.5, cacheWrite: 18.75 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.125 },
  "gpt-4-turbo": { input: 10, output: 30, cacheRead: 1, cacheWrite: 12.5 },
  
  // Gemini (Google official)
  "gemini-3-pro": { input: 3.5, output: 10.5, cacheRead: 0.35, cacheWrite: 4.375 },
  "gemini-2-pro": { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.125 },
  "gemini-2-flash": { input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0.25 },
  "gemini-1.5-pro": { input: 1.25, output: 5, cacheRead: 0.125, cacheWrite: 1.5625 },
  
  // DeepSeek
  "deepseek-v3": { input: 0.27, output: 1.1, cacheRead: 0.027, cacheWrite: 0.3375 },
  "deepseek-r1": { input: 0.55, output: 2.19, cacheRead: 0.055, cacheWrite: 0.6875 },
};

/**
 * Channel pricing multipliers (v0.3.0)
 * Different channels may have different pricing for the same model
 */
const CHANNEL_PRICING_MULTIPLIERS: Record<string, number> = {
  // Official providers (1.0x = reference pricing)
  "anthropic": 1.0,
  "openai": 1.0,
  "google": 1.0,
  
  // Third-party aggregators (may add markup)
  "openrouter": 1.1,     // 10% markup
  "together": 1.05,      // 5% markup
  "fireworks": 1.08,     // 8% markup
  
  // Self-hosted / LAN (0.0x = free infrastructure cost)
  "lan": 0.0,            // Free (your own infrastructure)
  "local": 0.0,          // Free (local deployment)
  "self-hosted": 0.0,    // Free (your servers)
  
  // Custom channels (default: assume same as official)
  "n1-claude": 1.0,      // Your custom Claude channel
  "run-claude": 1.0,     // Your custom Claude channel
};

/**
 * Get effective pricing for a specific model@channel
 */
function getChannelPricing(
  modelId: string,
  channel: string
): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
  const basePricing = REFERENCE_PRICING[modelId];
  if (!basePricing) {
    return null;
  }
  
  const multiplier = CHANNEL_PRICING_MULTIPLIERS[channel] ?? 1.0;
  
  return {
    input: basePricing.input * multiplier,
    output: basePricing.output * multiplier,
    cacheRead: basePricing.cacheRead * multiplier,
    cacheWrite: basePricing.cacheWrite * multiplier,
  };
}

/**
 * Calculate cost for a request (estimated)
 */
function estimateRequestCost(
  modelId: string,
  channel: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0
): number {
  const pricing = getChannelPricing(modelId, channel);
  if (!pricing) {
    return Infinity; // Unknown is never free.
  }
  
  const cost =
    (inputTokens / 1_000_000) * pricing.input +
    (outputTokens / 1_000_000) * pricing.output +
    (cacheReadTokens / 1_000_000) * pricing.cacheRead +
    (cacheWriteTokens / 1_000_000) * pricing.cacheWrite;
  
  return cost;
}

/**
 * Diff types for models.json changes
 */
type ModelDiff = {
  added: Array<{ id: string; channels: string[]; aliases?: string[]; modelByChannel?: Record<string, string>; routes?: RouterRouteConfig[] }>;
  removed: Array<{ id: string; channels: string[] }>;
  modified: Array<{
    id: string;
    channelsAdded: string[];
    channelsRemoved: string[];
    propsChanged: string[];  // e.g., ["cost", "contextWindow"]
  }>;
};

let piConfigDirOverride: string | null = null;

/**
 * Get pi config directory
 */
function getPiConfigDir(): string {
  // Keep pi-router aligned with pi when PI_CODING_AGENT_DIR points to a
  // non-default agent directory. Tests can still inject an isolated path.
  return piConfigDirOverride || getAgentDir();
}

/**
 * Get models.json path
 */
function getModelsJsonPath(): string {
  return path.join(getPiConfigDir(), "models.json");
}

function getExplicitlyDisabledProviders(): Set<string> {
  const modelsPath = getModelsJsonPath();
  if (!fs.existsSync(modelsPath)) return new Set();

  try {
    const data = JSON.parse(fs.readFileSync(modelsPath, "utf-8")) as {
      providers?: Record<string, { models?: unknown }>;
    };
    return new Set(
      Object.entries(data.providers || {})
        .filter(([, provider]) => Array.isArray(provider?.models) && provider.models.length === 0)
        .map(([providerName]) => providerName),
    );
  } catch {
    return new Set();
  }
}

function filterExplicitlyDisabledProviders(models: PiModel[]): PiModel[] {
  const disabledProviders = getExplicitlyDisabledProviders();
  return models.filter(model => !disabledProviders.has(model.provider));
}

// Cache for provider IDs to avoid repeated file system access
let providerIdsCache: {
  authProviders: string[];
  modelsProviders: string[];
  paths: { auth: string; models: string };
  mtimeMs: { auth: number | null; models: number | null };
} | null = null;

/**
 * Load provider IDs from both auth.json and models.json with caching
 * FIX #9, #13: Consolidate synchronous file reads and cache results
 */
function loadProviderIds(forceRefresh = false): { authProviders: string[]; modelsProviders: string[] } {
  const authPath = path.join(getPiConfigDir(), "auth.json");
  const modelsPath = getModelsJsonPath();

  const authMtime = getFileMtimeMs(authPath);
  const modelsMtime = getFileMtimeMs(modelsPath);

  // Return cached if mtimes haven't changed
  if (!forceRefresh &&
      providerIdsCache &&
      providerIdsCache.paths.auth === authPath &&
      providerIdsCache.paths.models === modelsPath &&
      providerIdsCache.mtimeMs.auth === authMtime &&
      providerIdsCache.mtimeMs.models === modelsMtime) {
    return {
      authProviders: providerIdsCache.authProviders,
      modelsProviders: providerIdsCache.modelsProviders
    };
  }

  let authProviders: string[] = [];
  let modelsProviders: string[] = [];

  // Load auth.json
  if (fs.existsSync(authPath)) {
    try {
      const auth = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, unknown>;
      authProviders = Object.keys(auth);
    } catch {
      authProviders = [];
    }
  }

  // Load models.json
  if (fs.existsSync(modelsPath)) {
    try {
      const modelsJson = JSON.parse(fs.readFileSync(modelsPath, "utf-8")) as { providers?: Record<string, unknown> };
      modelsProviders = Object.keys(modelsJson.providers || {});
    } catch {
      modelsProviders = [];
    }
  }

  // Update cache
  providerIdsCache = {
    authProviders,
    modelsProviders,
    paths: { auth: authPath, models: modelsPath },
    mtimeMs: { auth: authMtime, models: modelsMtime }
  };

  return { authProviders, modelsProviders };
}

function normalizeModelForProvider(model: PiModel): PiModel {
  return {
    ...model,
    maxTokens: Math.min(model.maxTokens || DEFAULT_ROUTER_MAX_TOKENS, DEFAULT_ROUTER_MAX_TOKENS),
  };
}

const DEPRECATED_MODEL_STATES = new Set(["deprecated", "retired", "sunset", "disabled"]);

function textMarksDeprecated(value: unknown): boolean {
  return typeof value === "string" && value.toLowerCase().includes("deprecated");
}

function isDeprecatedModel(model: Partial<PiModel> | undefined): boolean {
  if (!model) return false;
  if ((model as any).deprecated === true) return true;
  const status = typeof (model as any).status === "string" ? (model as any).status.toLowerCase() : undefined;
  const state = typeof (model as any).state === "string" ? (model as any).state.toLowerCase() : undefined;
  const lifecycle = typeof (model as any).lifecycle === "string" ? (model as any).lifecycle.toLowerCase() : undefined;
  return (
    (!!status && DEPRECATED_MODEL_STATES.has(status)) ||
    (!!state && DEPRECATED_MODEL_STATES.has(state)) ||
    (!!lifecycle && DEPRECATED_MODEL_STATES.has(lifecycle)) ||
    textMarksDeprecated(model.id) ||
    textMarksDeprecated(model.name)
  );
}

function isDeprecatedModelId(id: unknown): boolean {
  return textMarksDeprecated(id);
}

/**
 * Merge headers and compat from multiple sources with correct precedence
 * FIX #11: Extract duplicated merge logic into shared helper
 * Precedence: override > provider > builtin (later spread wins)
 */
function mergeModelProps(
  builtin: { headers?: Record<string, string>; compat?: Record<string, unknown> },
  provider: { headers?: Record<string, string>; compat?: Record<string, unknown> },
  override: { headers?: Record<string, string>; compat?: Record<string, unknown> } = {}
): { headers?: Record<string, string>; compat?: Record<string, unknown> } {
  const headers = builtin.headers || provider.headers || override.headers
    ? { ...(builtin.headers || {}), ...(provider.headers || {}), ...(override.headers || {}) }
    : undefined;
  const compat = builtin.compat || provider.compat || override.compat
    ? { ...(builtin.compat || {}), ...(provider.compat || {}), ...(override.compat || {}) }
    : undefined;
  return { headers, compat };
}

/**
 * Expand provider models from models.json or modelOverrides with builtin fallback
 * FIX #7: Better error handling for getBuiltinPiAiModels cast
 * FIX #8: Warn user when modelOverrides entry has no builtin model
 * FIX #13: Respect explicit models:[] to disable provider (no builtin fallback)
 */
function expandProviderModels(providerName: string, provider: any): PiModel[] {
  const expanded: PiModel[] = [];
  let builtinModels: PiModel[] = [];

  // Try to get builtin models with safer error handling
  try {
    const getBuiltin = getBuiltinPiAiModels as any;
    if (typeof getBuiltin === 'function') {
      const result = getBuiltin(providerName);
      builtinModels = Array.isArray(result) ? result : [];
    }
  } catch (err) {
    debugLog(`[pi-router] Failed to get builtin models for ${providerName}:`, err);
    builtinModels = [];
  }

  // Process explicit models array
  if (Array.isArray(provider.models)) {
    // FIX #13: If models array is explicitly set (even if empty), don't use builtin fallback
    // This allows users to disable a provider by setting models:[]
    for (const model of provider.models) {
      const merged = mergeModelProps(
        {},
        { headers: provider.headers, compat: provider.compat },
        { headers: model.headers, compat: model.compat }
      );

      expanded.push(normalizeModelForProvider({
        ...model,
        provider: providerName,
        api: model.api || provider.api || "unknown",
        baseUrl: model.baseUrl || provider.baseUrl,
        headers: merged.headers,
        compat: merged.compat,
      }));
    }

    // Early return - don't fall through to builtin fallback when models array is explicit
    if (provider.models.length === 0) {
      debugLog(`[pi-router] Provider ${providerName} has explicit empty models array, skipping builtin fallback`);
    }

    // Process modelOverrides for explicit models array
    if (provider.modelOverrides && typeof provider.modelOverrides === "object") {
      for (const [modelId, overrideData] of Object.entries(provider.modelOverrides)) {
        if (expanded.some(model => model.id === modelId)) {
          continue;
        }

        const builtinModel = builtinModels.find(model => model.id === modelId);
        if (!builtinModel) {
          // FIX #6: Only warn if this provider actually has builtin models but this ID is missing
          // OAuth providers like 'kiro' have no builtin models, so missing is expected
          if (builtinModels.length > 0) {
            console.warn(`[pi-router] Warning: modelOverrides entry '${providerName}.${modelId}' has no builtin model to extend. Check that the model ID is correct.`);
            debugLog(`[pi-router] Available builtin models for ${providerName}:`, builtinModels.map(m => m.id));
          } else {
            debugLog(`[pi-router] Skipping modelOverrides entry '${providerName}.${modelId}': no builtin models available (OAuth provider)`);
          }
          continue;
        }

        const override = overrideData as Partial<PiModel>;
        const merged = mergeModelProps(
          { headers: builtinModel.headers, compat: builtinModel.compat },
          { headers: provider.headers, compat: provider.compat },
          { headers: override.headers, compat: override.compat }
        );

        expanded.push(normalizeModelForProvider({
          ...builtinModel,
          ...override,
          id: modelId,
          provider: providerName,
          api: override.api || provider.api || builtinModel.api || "unknown",
          baseUrl: override.baseUrl || provider.baseUrl || builtinModel.baseUrl,
          headers: merged.headers,
          compat: merged.compat,
        }));
      }
    }

    return expanded;
  }

  // Process modelOverrides-only providers (like openai-codex)
  if (provider.modelOverrides && typeof provider.modelOverrides === "object") {
    for (const [modelId, overrideData] of Object.entries(provider.modelOverrides)) {
      const builtinModel = builtinModels.find(model => model.id === modelId);
      if (!builtinModel) {
        // FIX #6: Only warn if this provider actually has builtin models but this ID is missing
        // OAuth providers like 'kiro' have no builtin models, so missing is expected
        if (builtinModels.length > 0) {
          console.warn(`[pi-router] Warning: modelOverrides entry '${providerName}.${modelId}' has no builtin model to extend. Check that the model ID is correct.`);
          debugLog(`[pi-router] Available builtin models for ${providerName}:`, builtinModels.map(m => m.id));
        } else {
          debugLog(`[pi-router] Skipping modelOverrides entry '${providerName}.${modelId}': no builtin models available (OAuth provider)`);
        }
        continue;
      }

      const override = overrideData as Partial<PiModel>;
      const merged = mergeModelProps(
        { headers: builtinModel.headers, compat: builtinModel.compat },
        { headers: provider.headers, compat: provider.compat },
        { headers: override.headers, compat: override.compat }
      );

      expanded.push(normalizeModelForProvider({
        ...builtinModel,
        ...override,
        id: modelId,
        provider: providerName,
        api: override.api || provider.api || builtinModel.api || "unknown",
        baseUrl: override.baseUrl || provider.baseUrl || builtinModel.baseUrl,
        headers: merged.headers,
        compat: merged.compat,
      }));
    }
  }

  // Only use builtin fallback if no explicit models array was provided
  if (expanded.length === 0 && builtinModels.length > 0 && !Array.isArray(provider.models)) {
    for (const builtinModel of builtinModels) {
      const merged = mergeModelProps({ headers: builtinModel.headers, compat: builtinModel.compat }, { headers: provider.headers, compat: provider.compat });

      expanded.push(normalizeModelForProvider({
        ...builtinModel,
        provider: providerName,
        api: provider.api || builtinModel.api || "unknown",
        baseUrl: provider.baseUrl || builtinModel.baseUrl,
        headers: merged.headers,
        compat: merged.compat,
      }));
    }
  }

  return expanded;
}

function modelsFromRegistry(modelRegistry: any): PiModel[] | undefined {
  const getter = typeof modelRegistry?.getAvailable === "function"
    ? () => modelRegistry.getAvailable()
    : typeof modelRegistry?.getAll === "function"
      ? () => modelRegistry.getAll()
      : undefined;

  if (!getter) {
    return undefined;
  }

  try {
    const models = getter() as Array<any>;
    const normalizedModels = models.map((model) => normalizeModelForProvider({
      id: model.id,
      name: model.name,
      provider: model.provider,
      api: model.api,
      baseUrl: model.baseUrl,
      headers: model.headers,
      compat: model.compat,
      reasoning: model.reasoning,
      thinkingLevelMap: model.thinkingLevelMap,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      cost: model.cost,
      input: model.input,
      deprecated: model.deprecated,
      status: model.status,
      state: model.state,
      lifecycle: model.lifecycle,
    }));
    return filterExplicitlyDisabledProviders(normalizedModels);
  } catch (err) {
    debugLog("[pi-router] Failed to read models from model registry:", err);
    return undefined;
  }
}

function getEffectiveModels(modelRegistry?: any): PiModel[] {
  const runtimeModels = modelsFromRegistry(modelRegistry);
  if (!runtimeModels) return loadModelsJson();
  // Never route a router mirror back through itself. This matters when the
  // session registry already contains the provisional startup provider.
  return runtimeModels.filter(model => model.provider !== "router" && model.api !== ROUTER_API);
}

function filterConfigurableModels(models: PiModel[], allowedProviders: Set<string>): PiModel[] {
  return models.filter((model) =>
    model.provider !== "router" &&
    model.api !== ROUTER_API &&
    allowedProviders.has(model.provider) &&
    !isDeprecatedModel(model)
  );
}

function mergeModelSources(primary: PiModel[], secondary: PiModel[]): PiModel[] {
  const merged = new Map<string, PiModel>();
  for (const model of [...primary, ...secondary]) {
    const key = `${model.id}@${model.provider}`;
    if (!merged.has(key)) merged.set(key, model);
  }
  return Array.from(merged.values());
}

function getConfigurableModels(modelRegistry?: any, forceRefresh = false): PiModel[] {
  const { authProviders, modelsProviders } = loadProviderIds(forceRefresh);
  const diskModels = loadModelsJson(forceRefresh);
  const registryModels = modelsFromRegistry(modelRegistry) || [];
  const allowedProviders = new Set<string>([
    ...authProviders,
    ...modelsProviders,
    ...registryModels.map(model => model.provider),
  ]);

  // Keep models.json as the authoritative source for duplicate IDs, but add
  // authenticated/dynamic models contributed by pi 0.83 provider runtimes.
  return filterConfigurableModels(
    mergeModelSources(diskModels, registryModels),
    allowedProviders,
  );
}

function buildModelMap(models: PiModel[]): Map<string, PiModel> {
  const modelMap = new Map<string, PiModel>();
  for (const model of models) {
    if (model.provider === "router" || model.api === ROUTER_API || isDeprecatedModel(model)) {
      continue;
    }
    modelMap.set(`${model.id}@${model.provider}`, model);
  }
  return modelMap;
}

/**
 * Get pi-router config path
 */
function getRouterConfigPath(): string {
  return path.join(getPiConfigDir(), "pi-router.json");
}

/**
 * Calculate SHA256 hash of file content (optimized with mtime caching)
 */
let fileHashCache = new Map<string, { hash: string; mtime: number }>();

// Auto-sync state (module-level to be accessible from registerRouterProvider)
/**
 * Check for models.json changes (auto-sync)
 * Called on first use or after 30s as fallback
 */
function checkAutoSyncOnce(): void {
  const state = getRouterState();
  const autoSyncConfig = state.autoSyncConfig;
  if (state.autoSyncChecked || !autoSyncConfig) return;
  state.autoSyncChecked = true;

  if (autoSyncConfig.autoSync !== false && autoSyncConfig.lastSyncHash) {
    debugLog("[pi-router] Checking for models.json changes...");

    const models = getSyncModels();
    const modelsJsonHash = calculateSyncSourceHash();

    if (autoSyncConfig.lastSyncHash !== modelsJsonHash) {
      const diff = detectModelChanges(autoSyncConfig, models);
      const hasChanges = diff.added.length > 0 || diff.removed.length > 0 || diff.modified.length > 0;

      if (hasChanges) {
        debugLog("[pi-router] Detected models.json changes:");
        debugLog(`  Added: ${diff.added.length}, Removed: ${diff.removed.length}, Modified: ${diff.modified.length}`);
        debugLog("[pi-router] Run '/router sync' to review and update config");
      }
    }
  }
}

function calculateFileHash(filePath: string, forceRefresh = false): string {
  if (!fs.existsSync(filePath)) return "";
  
  try {
    const stats = fs.statSync(filePath);
    const mtime = stats.mtimeMs;
    
    // Check cache - if file hasn't changed, return cached hash
    const cached = fileHashCache.get(filePath);
    if (!forceRefresh && cached && cached.mtime === mtime) {
      return cached.hash;
    }
    
    // Calculate hash only if file changed
    const content = fs.readFileSync(filePath, "utf-8");
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    
    // Update cache
    fileHashCache.set(filePath, { hash, mtime });
    return hash;
  } catch (err) {
    console.warn("[pi-router] Failed to calculate file hash:", err);
    return "";
  }
}

function calculateSyncSourceHash(forceRefresh = false): string {
  const modelsHash = calculateFileHash(getModelsJsonPath(), forceRefresh);
  const authHash = calculateFileHash(path.join(getPiConfigDir(), "auth.json"), forceRefresh);
  return crypto
    .createHash("sha256")
    .update(`models:${modelsHash}\nauth:${authHash}`)
    .digest("hex");
}

// Cache for loaded models to avoid re-parsing on every call
let modelsCache: PiModel[] | null = null;
let modelsCacheTimestamp = 0;
let modelsCacheModelsMtime: number | null = null;
let modelsCacheAuthMtime: number | null = null;
let modelsCacheModelsPath: string | null = null;
let modelsCacheAuthPath: string | null = null;
const CACHE_TTL = 60000; // 1 minute cache

/**
 * Load models from models.json (with caching)
 */
function loadModelsJson(forceRefresh = false): PiModel[] {
  const now = Date.now();
  const modelsPath = getModelsJsonPath();
  const authPath = path.join(getPiConfigDir(), "auth.json");
  const modelsMtime = getFileMtimeMs(modelsPath);
  const authMtime = getFileMtimeMs(authPath);

  if (
    !forceRefresh &&
    modelsCache &&
    modelsCacheModelsPath === modelsPath &&
    modelsCacheAuthPath === authPath &&
    modelsCacheModelsMtime === modelsMtime &&
    modelsCacheAuthMtime === authMtime &&
    (now - modelsCacheTimestamp < CACHE_TTL)
  ) {
    return modelsCache;
  }
  
  if (!fs.existsSync(modelsPath)) {
    console.warn("[pi-router] models.json not found:", modelsPath);
    return [];
  }
  
  try {
    const content = fs.readFileSync(modelsPath, "utf-8");
    const data = JSON.parse(content);
    
    // models.json structure: { providers: { providerName: { models?: [...], modelOverrides?: {...} } } }
    if (!data.providers || typeof data.providers !== "object") {
      console.warn("[pi-router] Invalid models.json structure (no providers)");
      return [];
    }
    
    const allModels: PiModel[] = [];
    
    const configuredProviderNames = new Set(Object.keys(data.providers));
    for (const [providerName, providerData] of Object.entries(data.providers)) {
      const provider = providerData as any;
      allModels.push(...expandProviderModels(providerName, provider));
    }

    const { authProviders } = loadProviderIds();
    for (const providerName of authProviders) {
      // Auth-only discovery should only fill in providers absent from models.json.
      // If a provider is explicitly present with models: [], that is an intentional
      // user-level disable and must not be undone by auth.json.
      if (configuredProviderNames.has(providerName) || allModels.some(model => model.provider === providerName)) {
        continue;
      }
      allModels.push(...expandProviderModels(providerName, {}));
    }
    
    const visibleModels = allModels.filter(model => !isDeprecatedModel(model));

    // Update cache
    modelsCache = visibleModels;
    modelsCacheTimestamp = now;
    modelsCacheModelsPath = modelsPath;
    modelsCacheAuthPath = authPath;
    modelsCacheModelsMtime = modelsMtime;
    modelsCacheAuthMtime = authMtime;
    
    return visibleModels;
  } catch (err) {
    console.error("[pi-router] Failed to load models.json:", err);
    return [];
  }
}

function loadExplicitModelsJson(): PiModel[] {
  const modelsPath = getModelsJsonPath();

  if (!fs.existsSync(modelsPath)) {
    return [];
  }

  try {
    const content = fs.readFileSync(modelsPath, "utf-8");
    const data = JSON.parse(content);

    if (!data.providers || typeof data.providers !== "object") {
      return [];
    }

    const explicitModels: PiModel[] = [];
    for (const [providerName, providerData] of Object.entries(data.providers)) {
      explicitModels.push(...expandProviderModels(providerName, providerData as any));
    }

    return explicitModels;
  } catch (err) {
    console.error("[pi-router] Failed to load explicit models.json entries:", err);
    return [];
  }
}

/**
 * Group models by id (collect all channels for same model)
 */
function groupModelsByChannels(models: PiModel[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  
  for (const model of models) {
    if (!groups.has(model.id)) {
      groups.set(model.id, []);
    }
    groups.get(model.id)!.push(model.provider);
  }
  
  return groups;
}

type ResolvedModelRoute = {
  canonicalId: string;
  upstreamId: string;
  channel: string;
  routeKey: string;
  routeLabel: string;
  routeEntry: RouterRouteEntry;
  model: PiModel;
};

type ModelAliasGroup = {
  channels: string[];
  aliases: string[];
  modelByChannel: Record<string, string>;
  routes: RouterRouteConfig[];
};

function normalizeModelAliasId(id: string): string {
  return id.trim().toLowerCase();
}

function addModelAlias(aliases: string[], alias: unknown, canonicalId: string): void {
  if (typeof alias !== "string") return;
  const trimmed = alias.trim();
  if (!trimmed || trimmed === canonicalId) return;
  if (!aliases.includes(trimmed)) aliases.push(trimmed);
}

function getModelConfigAliases(modelConfig: Pick<RouterModelConfig, "id" | "aliases" | "modelByChannel">): string[] {
  const aliases: string[] = [];
  for (const alias of modelConfig.aliases || []) {
    addModelAlias(aliases, alias, modelConfig.id);
  }
  for (const alias of Object.values(modelConfig.modelByChannel || {})) {
    addModelAlias(aliases, alias, modelConfig.id);
  }
  return aliases;
}

function buildModelAliasLookup(config?: RouterConfig): Map<string, string> {
  const lookup = new Map<string, string>();

  for (const modelConfig of config?.models || []) {
    lookup.set(normalizeModelAliasId(modelConfig.id), modelConfig.id);
    for (const alias of getModelConfigAliases(modelConfig)) {
      lookup.set(normalizeModelAliasId(alias), modelConfig.id);
    }
    for (const fallback of modelConfig.fallbackModels || []) {
      lookup.set(normalizeModelAliasId(fallback.id), fallback.id);
      for (const alias of getModelConfigAliases(fallback)) {
        lookup.set(normalizeModelAliasId(alias), fallback.id);
      }
    }
  }

  // Legacy compatibility for configs that adopted the earlier draft shape.
  for (const [canonicalId, aliases] of Object.entries(config?.modelAliases || {})) {
    lookup.set(normalizeModelAliasId(canonicalId), canonicalId);
    for (const alias of aliases || []) {
      if (typeof alias === "string" && alias.trim().length > 0) {
        lookup.set(normalizeModelAliasId(alias), canonicalId);
      }
    }
  }

  return lookup;
}

function resolveCanonicalModelId(modelId: string, config?: RouterConfig): string {
  return buildModelAliasLookup(config).get(normalizeModelAliasId(modelId)) || modelId;
}

function getCandidateUpstreamModelIds(modelConfig: Pick<RouterModelConfig, "id" | "aliases" | "modelByChannel" | "routes">, channel: string): string[] {
  const candidates: string[] = [];
  const addCandidate = (id: unknown) => {
    if (typeof id !== "string") return;
    const trimmed = id.trim();
    if (!trimmed || candidates.includes(trimmed)) return;
    candidates.push(trimmed);
  };

  for (const route of getModelRouteEntries(modelConfig)) {
    if (route.channel === channel) addCandidate(route.upstreamModelId);
  }
  addCandidate(modelConfig.modelByChannel?.[channel]);
  addCandidate(modelConfig.id);
  for (const alias of modelConfig.aliases || []) addCandidate(alias);
  for (const alias of Object.values(modelConfig.modelByChannel || {})) addCandidate(alias);

  return candidates;
}

function getUpstreamModelId(modelConfig: Pick<RouterModelConfig, "id" | "aliases" | "modelByChannel" | "routes">, channel: string): string {
  return getCandidateUpstreamModelIds(modelConfig, channel)[0] || modelConfig.id;
}

function resolveConfiguredRouteByEntry(
  modelConfig: RouterModelConfig,
  routeEntry: RouterRouteEntry,
  modelMap: Map<string, PiModel>
): ResolvedModelRoute | undefined {
  const candidates: string[] = [];
  const addCandidate = (id: unknown) => {
    if (typeof id !== "string") return;
    const trimmed = id.trim();
    if (!trimmed || candidates.includes(trimmed)) return;
    candidates.push(trimmed);
  };
  addCandidate(routeEntry.upstreamModelId);
  // Legacy/simple routes without an explicit model can still fall back through aliases.
  if (!routeEntry.explicitModel) {
    for (const alias of getCandidateUpstreamModelIds(modelConfig, routeEntry.channel)) addCandidate(alias);
  }

  for (const upstreamId of candidates) {
    const targetModel = modelMap.get(`${upstreamId}@${routeEntry.channel}`);
    if (targetModel) {
      const resolvedEntry: RouterRouteEntry = {
        ...routeEntry,
        upstreamModelId: targetModel.id,
        routeKey: makeRouteKey(routeEntry.channel, targetModel.id, modelConfig.id),
      };
      resolvedEntry.label = getRouteDisplayLabel(resolvedEntry);
      return {
        canonicalId: modelConfig.id,
        upstreamId: targetModel.id,
        channel: routeEntry.channel,
        routeKey: resolvedEntry.routeKey,
        routeLabel: resolvedEntry.label,
        routeEntry: resolvedEntry,
        model: targetModel,
      };
    }
  }

  return undefined;
}

function resolveConfiguredRoute(
  modelConfig: RouterModelConfig,
  channel: string,
  modelMap: Map<string, PiModel>
): ResolvedModelRoute | undefined {
  const routeEntries = getModelRouteEntries(modelConfig).filter(route => route.channel === channel);
  for (const routeEntry of routeEntries) {
    const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, modelMap);
    if (route) return route;
  }

  // Fallback for ad-hoc customOrder items not present in routes/channels.
  const fallbackEntry: RouterRouteEntry = {
    modelId: modelConfig.id,
    channel,
    upstreamModelId: modelConfig.modelByChannel?.[channel] || modelConfig.id,
    routeKey: makeRouteKey(channel, modelConfig.modelByChannel?.[channel], modelConfig.id),
    label: channel,
    explicitModel: !!modelConfig.modelByChannel?.[channel],
  };
  fallbackEntry.label = getRouteDisplayLabel(fallbackEntry);
  return resolveConfiguredRouteByEntry(modelConfig, fallbackEntry, modelMap);
}

function resolveConfiguredRouteByKey(
  modelConfig: RouterModelConfig,
  routeKey: string,
  modelMap: Map<string, PiModel>
): ResolvedModelRoute | undefined {
  const route = getModelRouteEntries(modelConfig).find(entry => entry.routeKey === routeKey || entry.channel === routeKey);
  return route ? resolveConfiguredRouteByEntry(modelConfig, route, modelMap) : resolveConfiguredRoute(modelConfig, routeKey, modelMap);
}

function getConfiguredModel(
  modelConfig: RouterModelConfig,
  channel: string,
  modelMap: Map<string, PiModel>
): PiModel | undefined {
  return resolveConfiguredRoute(modelConfig, channel, modelMap)?.model;
}

function createEmptyAliasGroup(): ModelAliasGroup {
  return { channels: [], aliases: [], modelByChannel: {}, routes: [] };
}

function groupModelsByChannelsWithAliases(
  models: PiModel[],
  config?: RouterConfig
): Map<string, ModelAliasGroup> {
  const groups = new Map<string, ModelAliasGroup>();

  for (const model of models) {
    const canonicalId = resolveCanonicalModelId(model.id, config);
    if (!groups.has(canonicalId)) {
      groups.set(canonicalId, createEmptyAliasGroup());
    }

    const group = groups.get(canonicalId)!;
    if (!group.channels.includes(model.provider)) {
      group.channels.push(model.provider);
    }
    const route: RouterRouteConfig = {
      channel: model.provider,
      ...(model.id !== canonicalId ? { model: model.id } : {}),
    };
    const routeSignature = `${route.channel}\u0000${route.model || canonicalId}`;
    if (!group.routes.some(existing => `${existing.channel}\u0000${existing.model || canonicalId}` === routeSignature)) {
      group.routes.push(route);
    }
    if (model.id !== canonicalId) {
      if (!group.modelByChannel[model.provider]) {
        group.modelByChannel[model.provider] = model.id;
      }
      addModelAlias(group.aliases, model.id, canonicalId);
    }
  }

  return groups;
}

function createRouterModelConfigFromGroup(
  id: string,
  group: ModelAliasGroup
): RouterModelConfig {
  const serialized = serializeRouteEntriesForConfig(
    id,
    group.routes.map(route => ({ channel: route.channel, upstreamModelId: route.model || id }))
  );
  return {
    id,
    ...(group.aliases.length > 0 ? { aliases: group.aliases } : {}),
    channels: serialized.channels,
    ...(serialized.modelByChannel ? { modelByChannel: serialized.modelByChannel } : {}),
    ...(serialized.routes ? { routes: serialized.routes } : {}),
  };
}

/**
 * Detect changes between current models.json and config
 */
function detectModelChanges(config: RouterConfig, currentModels: PiModel[]): ModelDiff {
  const currentGroups = groupModelsByChannelsWithAliases(currentModels, config);
  const configModels = config.models || [];
  
  const diff: ModelDiff = {
    added: [],
    removed: [],
    modified: [],
  };
  
  // Check for added models
  for (const [modelId, group] of currentGroups.entries()) {
    const configModel = configModels.find(m => m.id === modelId);
    if (!configModel) {
      diff.added.push({
        id: modelId,
        channels: group.channels,
        ...(group.aliases.length > 0 ? { aliases: group.aliases } : {}),
        ...(Object.keys(group.modelByChannel).length > 0 ? { modelByChannel: group.modelByChannel } : {}),
        ...(group.routes.length > group.channels.length ? { routes: group.routes } : {}),
      });
    }
  }
  
  // Check for removed/modified models
  for (const configModel of configModels) {
    const currentGroup = currentGroups.get(configModel.id);
    
    if (!currentGroup) {
      diff.removed.push({ id: configModel.id, channels: configModel.channels });
    } else {
      const channelsAdded = currentGroup.channels.filter(c => !configModel.channels.includes(c));
      const channelsRemoved = configModel.channels.filter(c => !currentGroup.channels.includes(c));
      const missingAliases = currentGroup.aliases.filter(alias => !(configModel.aliases || []).includes(alias));
      const serializedGroup = serializeRouteEntriesForConfig(
        configModel.id,
        currentGroup.routes.map(route => ({ channel: route.channel, upstreamModelId: route.model || configModel.id }))
      );
      const routesChanged = !routesEqual(getModelRouteEntries(configModel), getModelRouteEntries({
        id: configModel.id,
        channels: serializedGroup.channels,
        modelByChannel: serializedGroup.modelByChannel,
        routes: serializedGroup.routes,
      }));
      const modelByChannelChanged = !serializedGroup.routes && !recordsEqual(configModel.modelByChannel, serializedGroup.modelByChannel);
      const propsChanged = [
        ...(missingAliases.length > 0 ? ["aliases"] : []),
        ...(routesChanged && serializedGroup.routes ? ["routes"] : []),
        ...(modelByChannelChanged ? ["modelByChannel"] : []),
      ];
      
      if (channelsAdded.length > 0 || channelsRemoved.length > 0 || propsChanged.length > 0) {
        diff.modified.push({
          id: configModel.id,
          channelsAdded,
          channelsRemoved,
          propsChanged,
        });
      }
    }
  }
  
  return diff;
}

function getSyncModels(modelRegistry = getRouterState().currentModelRegistry): PiModel[] {
  const explicitModels = loadExplicitModelsJson();
  const { authProviders, modelsProviders } = loadProviderIds(true);
  const configuredProviders = new Set(modelsProviders);
  const authOnlyModels = authProviders.flatMap((providerName) =>
    configuredProviders.has(providerName) ? [] : expandProviderModels(providerName, {})
  );
  const diskModels = filterConfigurableModels(
    [...explicitModels, ...authOnlyModels],
    new Set([...modelsProviders, ...authProviders]),
  );
  const runtimeModels = modelRegistry ? modelsFromRegistry(modelRegistry) : undefined;
  const allowedProviders = new Set([
    ...modelsProviders,
    ...authProviders,
    ...(runtimeModels || []).map(model => model.provider),
  ]);

  return filterConfigurableModels(
    mergeModelSources(diskModels, runtimeModels || []),
    allowedProviders,
  );
}

function normalizeRecord(record: Record<string, string> | undefined): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const key of Object.keys(record || {}).sort()) {
    const value = record?.[key];
    if (typeof value === "string") normalized[key] = value;
  }
  return normalized;
}

function normalizeStringList(values: string[] | undefined): string[] {
  return Array.from(new Set((values || []).filter(value => typeof value === "string" && value.length > 0))).sort();
}

function aliasesEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  return JSON.stringify(normalizeStringList(a)) === JSON.stringify(normalizeStringList(b));
}

function recordsEqual(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  return JSON.stringify(normalizeRecord(a)) === JSON.stringify(normalizeRecord(b));
}

function routesEqual(a: RouterRouteEntry[], b: RouterRouteEntry[]): boolean {
  const normalize = (routes: RouterRouteEntry[]) => routes
    .map(route => ({ channel: route.channel, upstreamModelId: route.upstreamModelId || route.modelId }))
    .sort((left, right) => left.channel.localeCompare(right.channel) || left.upstreamModelId.localeCompare(right.upstreamModelId));
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function getFileMtimeMs(filePath: string): number | null {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).mtimeMs : null;
  } catch {
    return null;
  }
}

function setCurrentRouterConfig(config: RouterConfig): RouterConfig {
  const state = getRouterState();
  if (JSON.stringify([state.currentRouterConfig?.groups, state.currentRouterConfig?.models]) !== JSON.stringify([config.groups, config.models])) {
    state.affinity.clear();
  }
  state.currentRouterConfig = config;
  state.autoSyncConfig = config;
  setRouterDebugState(config);
  getRouterState().customFooterEnabled = config.footer?.rightAlignRoute !== false;
  getRouterState().footerStatusLineEnabled = config.footer?.statusLine !== false;
  return config;
}

function getCurrentRouterConfig(): RouterConfig {
  return getRouterState().currentRouterConfig || setCurrentRouterConfig(loadConfig());
}

function refreshConfigFromDisk(config?: RouterConfig): RouterConfig {
  const configPath = getRouterConfigPath();
  const mtimeMs = getFileMtimeMs(configPath);
  const state = getRouterState();
  const currentConfig = state.currentRouterConfig || config || loadConfig();
  if (state.configFileMtimeMs === mtimeMs) {
    return currentConfig;
  }

  const freshConfig = loadConfig();
  state.configFileMtimeMs = mtimeMs;
  debugLog("[pi-router] Reloaded config from disk");
  return setCurrentRouterConfig(freshConfig);
}

/**
 * Load config from pi's configured agent directory
 */
function loadConfig(): RouterConfig {
  const configPath = getRouterConfigPath();
  
  if (!fs.existsSync(configPath)) {
    debugLog("[pi-router] No config found. Auto-discovery disabled by default.");
    debugLog(`[pi-router] Create ${configPath} to configure models.`);
    debugLog("[pi-router] See examples/router.config.json for reference.");
    return {
      strategy: "channelFirst",
      auto: false,  // Disabled to avoid slow startup on every launch
      autoSync: true,
      healthProbe: { enabled: false },
      models: [],
    };
  }
  
  try {
    const content = fs.readFileSync(configPath, "utf-8");
    const config = JSON.parse(content) as RouterConfig;
    validateGroups(config);
    // A bad quota block must not disable routing: notify and run with quotas off.
    const quotaCheck = resolveQuotaSettings(config.quota);
    if (quotaCheck.error) {
      console.error("[pi-router] Invalid quota configuration; quota cooldowns disabled:", quotaCheck.error);
      getRouterState().currentUi?.notify?.(`Invalid pi-router quota configuration (quota cooldowns disabled): ${quotaCheck.error}`, 'warning');
    }
    return {
      strategy: "channelFirst",
      auto: true,
      // Default on: only checks local models.json/auth.json changes; health probes remain controlled by healthProbe.enabled.
      autoSync: true,
      ...config,
    };
  } catch (err) {
    console.error("[pi-router] Failed to load config:", err);
    getRouterState().currentUi?.notify?.(`Invalid pi-router configuration: ${String(err)}`, 'error');
    if (getRouterState().currentRouterConfig) return getRouterState().currentRouterConfig!;
    return {
      strategy: "channelFirst",
      auto: false,
      autoSync: true,
      healthProbe: { enabled: false },
      models: [],
    };
  }
}

/**
 * Save config to pi's configured agent directory
 */
function saveConfig(config: RouterConfig): void {
  const configPath = getRouterConfigPath();
  const configDir = path.dirname(configPath);
  
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  
  validateGroups(config);
  // Non-throwing (saveConfig also runs from the sticky timer): an invalid quota
  // block is preserved as written and simply leaves quota cooldowns disabled.
  const quotaError = resolveQuotaSettings(config.quota).error;
  if (quotaError) debugLog(`[pi-router] Saving config with invalid quota block (quota cooldowns disabled): ${quotaError}`);
  try {
    atomicWriteFileSync(configPath, JSON.stringify(addConfigComments(config), null, 2), "utf8");
    writeConfigReadme(configPath);
    getRouterState().configFileMtimeMs = getFileMtimeMs(configPath);
    setCurrentRouterConfig(config);
    debugLog("[pi-router] Config saved:", configPath);
  } catch (err) {
    console.error("[pi-router] Failed to save config:", err);
  }
}

/**
 * Add JSON-safe comment keys for users who edit pi-router.json manually.
 */
function addConfigComments(config: RouterConfig): Record<string, unknown> {
  return {
    _comment_1: "Pi-Router 配置文件。可手动编辑；也可运行 /router config wizard 重新生成。",
    _comment_2: `配置文件路径: ${getRouterConfigPath()}；修改后运行 /reload 或重启 pi 生效。`,
    _comment_strategy: "路由策略: channelFirst(通道优先) / custom(自定义顺序)",
    ...(config.allowance ? { allowance: config.allowance } : {}),
    ...(config.routingPolicy ? { routingPolicy: config.routingPolicy } : {}),
    ...(config.routeMetadata ? { routeMetadata: config.routeMetadata } : {}),
    ...(config.affinity ? { affinity: config.affinity } : {}),
    ...(config.failoverBudget ? { failoverBudget: config.failoverBudget } : {}),
    ...(config.quota !== undefined ? {
      _comment_quota: "配额冷却(默认开启): providers.<provider>.account 让共用同一订阅的 provider 共享冷却；scope=model 改为按模型冷却；allowOverage=false 时 Extra Usage 也触发冷却；maxResetMs 为重置时间上限(默认 8 天)。状态见 /router quota",
      quota: config.quota,
    } : {}),
    strategy: config.strategy ?? "channelFirst",
    _comment_auto: "是否注册 router/auto 并在无 models 时自动发现多通道模型",
    auto: config.auto ?? true,
    _comment_sortBy: "排序策略: latency(延迟) / capabilityFirst(能力) / cost(成本) / manual(手动)",
    sortBy: config.sortBy ?? "latency",
    _comment_autoSync: "自动同步(默认 true): true=检查 models.json/auth.json 变化并提示同步；false=手动维护 models；不会触发健康探测",
    autoSync: config.autoSync ?? true,
    lastSyncHash: config.lastSyncHash,
    _comment_healthProbe: "健康探测(默认关闭): enabled=true 时会每 intervalMs 毫秒向真实模型发送 probeMessage(需>10字符，部分第三方渠道禁止短消息测活)，请求会产生额外用量/费用；false=不发起后台模型调用",
    healthProbe: config.healthProbe ?? { enabled: false },
    _comment_sticky: "粘性模式: true=优先复用上次成功通道，提高缓存命中率",
    sticky: config.sticky ?? true,
    ...(config.stickyRecords && Object.keys(config.stickyRecords).length > 0
      ? { _comment_stickyRecords: "运行时粘性路由记录，由 pi-router 自动维护", stickyRecords: config.stickyRecords }
      : {}),
    _comment_models: "模型配置: id 是 router/<id> 的 canonical 名；aliases/modelByChannel 可把不同上游模型名归并到同一模型；channels 从左到右依次尝试；fallbackModels 为模型级降级链",
    models: config.models ?? [],
    ...(config.groups ? { groups: config.groups } : {}),
    _comment_customOrder: "自定义顺序(仅 custom 策略): model@channel 二元组数组，按此顺序尝试；customRoutes 用于区分同 provider 的模型名变种",
    ...(config.customOrder ? { customOrder: config.customOrder } : {}),
    ...(config.customRoutes ? { customRoutes: config.customRoutes } : {}),
    ...(config.request ? { _comment_request: "请求控制: timeoutMs / maxRetries / maxRetryDelayMs / maxTokens", request: config.request } : {}),
    _comment_footer: "底部状态栏: rightAlignRoute 默认 true(替换 footer 并右对齐路由状态)；statusLine 默认 true(禁用替换时仍显示简短状态)",
    footer: config.footer ?? { rightAlignRoute: true, statusLine: true },
    ...(config.intent ? { intent: config.intent } : {}),
    _comment_advanced: "高级配置，通常不需要手动修改",
    failover: config.failover ?? {
      on: ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND"],
      cooldownMs: 60000,
    },
    contextTransfer: config.contextTransfer ?? "summary",
    summaryModel: config.summaryModel,
    summaryPrompt: config.summaryPrompt,
    summaryMaxTokens: config.summaryMaxTokens ?? 2000,
    _comment_debug: "调试模式: true=把路由尝试/失败详情(上游错误会先脱敏)追加写入 logDir 下的 router-<日期>.log；也可用环境变量 PI_ROUTER_DEBUG=1 输出到控制台。修改后运行 /reload 生效",
    debug: config.debug ?? false,
    _comment_logDir: "调试日志目录，默认 ~/pi-data/pi-router/logs；仅在 debug: true 时写入",
    logDir: config.logDir ?? null,
  };
}

/**
 * Write a companion README for terminal users who edit pi-router.json directly.
 */
function writeConfigReadme(configPath: string): void {
  const readmePath = configPath.replace(/\.json$/, ".README.md");
  const content = `# Pi-Router 配置说明

配置文件: \`${configPath}\`

## 推荐方式

运行交互式向导：

\`\`\`bash
/router config wizard
\`\`\`

快捷命令：

- \`/router config w\`：运行完整向导
- \`/router config order\`：仅调整现有模型/渠道顺序
- \`/router config s\`：显示当前配置
- \`/router config r\`：重置配置

## 手动编辑

你也可以直接编辑 \`pi-router.json\`。修改后运行 \`/reload\` 或重启 pi 生效。

### 关键字段

- \`strategy\`: \`channelFirst\` 或 \`custom\`
- \`auto\`: 是否注册 \`router/auto\` 并支持首次自动发现
- \`sortBy\`: \`latency\` / \`capabilityFirst\` / \`cost\` / \`manual\`
- \`autoSync\`: 是否检查 models.json/auth.json 变化并提示同步（默认 true；不会触发健康探测）
- \`healthProbe.enabled\`: 是否启用健康探测（默认 false；启用后会定时真实调用模型，可能产生额外费用）
- \`sticky\`: 是否优先复用上次成功通道
- \`request\`: 请求超时、重试与 maxTokens 控制
- \`footer.rightAlignRoute\`: 默认 true；设为 false 可保留 pi 内置 footer
- \`footer.statusLine\`: 默认 true；仅在禁用替换 footer 时控制简短状态项
- \`summaryMaxTokens\`: AI 摘要目标上限（默认 2000）
- \`models[].channels\`: 通道尝试顺序，从左到右
- \`quota\`: 配额冷却（默认开启）。\`providers.<id>.account\` 共享账号标签，\`scope: "model"\` 按模型冷却，\`allowOverage\`、\`maxResetMs\`；查看/解除用 \`/router quota\` 与 \`/router quota clear <scope>\`

## 通道分类规则

配置向导会自动扫描 auth.json 与 models.json：

1. auth.json 中 type=oauth 的渠道视为 OAuth 官方渠道
2. baseUrl 是 localhost/内网地址的渠道视为本地/自建
3. baseUrl 匹配官方域名的渠道视为官方渠道
4. 其他渠道默认视为第三方平台
`;
  fs.writeFileSync(readmePath, content, "utf-8");
}

/**
 * Match config subcommand with shortcuts
 */
function matchConfigSubcommand(input: string): string | null {
  const commands = ["wizard", "order", "show", "reset"];
  const aliases: Record<string, string> = {
    "w": "wizard",
    "wiz": "wizard",
    "o": "order",
    "ord": "order",
    "reorder": "order",
    "s": "show",
    "sh": "show",
    "r": "reset",
    "res": "reset"
  };
  
  // Check alias
  if (aliases[input]) return aliases[input];
  
  // Exact match
  if (commands.includes(input)) return input;
  
  // Prefix match
  const matches = commands.filter(cmd => cmd.startsWith(input));
  if (matches.length === 1) return matches[0];
  
  return null;
}

/**
 * Show current configuration
 */


function maybeNotifyHealthProbeCost(ctx: any, config: RouterConfig): void {
  if (config.healthProbe?.enabled !== true) {
    getRouterState().healthProbeCostWarningShown = false;
    return;
  }
  if (getRouterState().healthProbeCostWarningShown || typeof ctx?.ui?.notify !== "function") {
    return;
  }

  getRouterState().healthProbeCostWarningShown = true;
  const intervalMs = config.healthProbe.intervalMs || 5 * 60 * 1000;
  const intervalSeconds = Math.floor(intervalMs / 1000);
  ctx.ui.notify(
    "健康探测已启用\n\n" +
    `pi-router 会每 ${intervalSeconds} 秒向已配置的真实模型发送一次探测消息。` +
    "这些是真实 API 调用，可能产生额外用量/费用。\n\n" +
    `如需关闭，请将 ${getRouterConfigPath()} 中的 healthProbe.enabled 设为 false，然后运行 /reload。`,
    "warning"
  );
}

function showCurrentConfig(ctx: any, config: RouterConfig): void {
  const lines: string[] = [];
  
  lines.push("╔═══════════════════════════════════════════════════════════╗");
  lines.push("║           Pi-Router 当前配置                              ║");
  lines.push("╚═══════════════════════════════════════════════════════════╝");
  lines.push("");
  lines.push("【用户配置】");
  lines.push("");
  lines.push(`  路由策略: ${config.strategy || "channelFirst"}`);
  lines.push(`  排序策略: ${config.sortBy || "latency"}`);
  lines.push(`  自动同步: ${config.autoSync !== false ? "启用" : "禁用"}`);
  lines.push(`  健康探测: ${config.healthProbe?.enabled === true ? "启用" : "禁用"}`);
  if (config.healthProbe?.enabled === true) {
    const intervalMs = config.healthProbe.intervalMs || 5 * 60 * 1000;
    lines.push(`    ⚠ 启用后会每 ${Math.floor(intervalMs / 1000)} 秒真实调用模型，可能产生额外用量/费用。`);
  }
  lines.push(`  粘性模式: ${config.sticky !== false ? "启用" : "禁用"}`);
  lines.push("");
  lines.push("【智能默认值】（可手动编辑配置文件修改）");
  lines.push("");
  lines.push("  故障转移:");
  lines.push(`    • 触发条件: ${config.failover?.on?.join(", ") || "ECONNREFUSED, ETIMEDOUT, ENOTFOUND"}`);
  lines.push(`    • 冷却时间: ${config.failover?.cooldownMs || 60000}ms`);
  lines.push("");
  lines.push(`  上下文传输: ${config.contextTransfer || "summary"}`);
  lines.push(`  摘要模型: ${config.summaryModel || "默认使用切换后的目标模型"}`);
  lines.push(`  摘要上限: ${config.summaryMaxTokens || 2000} tokens`);
  lines.push("");
  lines.push(`【配置的模型】(${config.models?.length || 0} 个)`);
  lines.push("");
  
  if (config.models && config.models.length > 0) {
    config.models.forEach(m => {
      lines.push(`  ${m.id}`);
      lines.push(`    通道: ${getModelRouteEntries(m).map(route => route.label).join(" → ")}`);
      if (m.fallbackModels && m.fallbackModels.length > 0) {
        lines.push(`    降级: ${m.fallbackModels.map(f => f.id).join(" → ")}`);
      }
    });
  } else {
    lines.push("  未配置模型");
  }
  
  lines.push("");
  lines.push("  auto 模式会按上面的模型顺序依次尝试；某个模型成功后就不会继续往后尝试。");
  lines.push("");
  lines.push(`配置文件: ${getRouterConfigPath()}`);
  lines.push("");
  lines.push("运行 /router config order 调整现有模型/渠道顺序");
  lines.push("运行 /router config wizard 重新跑完整配置向导");
  lines.push("运行 /reload 应用配置更改");
  
  ctx.ui.notify(lines.join("\n"), "info");
}

/**
 * Show config help
 */
/**
 * Confirm reset configuration
 */
async function confirmReset(ctx: any): Promise<boolean> {
  const items: SelectItem[] = [
    {
      value: "cancel",
      label: "取消",
      description: "保留当前配置"
    },
    {
      value: "reset",
      label: "确认重置",
      description: "恢复默认配置，需要重新运行配置向导"
    }
  ];

  const result = await ctx.ui.custom((tui: any, theme: any, _kb: any, done: any) => {
    const container = new Container();
    container.addChild(new Text(theme.fg("warning", theme.bold("确认重置 Pi-Router 配置？")), 1, 1));
    container.addChild(new Text(theme.fg("dim", `此操作会覆盖 ${getRouterConfigPath()}。`), 1, 0));

    const selectList = new SelectList(items, items.length, {
      selectedPrefix: (t: string) => theme.fg("accent", t),
      selectedText: (t: string) => theme.fg("accent", t),
      description: (t: string) => theme.fg("muted", t),
      scrollInfo: (t: string) => theme.fg("dim", t),
      noMatch: (t: string) => theme.fg("warning", t),
    });
    selectList.onSelect = (item) => done(item.value);
    selectList.onCancel = () => done("cancel");
    container.addChild(selectList);
    container.addChild(new Text(theme.fg("dim", "↑↓ 选择 • enter 确认 • esc 取消"), 1, 0));

    return {
      render: (w: number) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => { selectList.handleInput?.(data); tui.requestRender(); }
    };
  });

  return result === "reset";
}

/**
 * Reset configuration to defaults
 */
function resetConfig(): RouterConfig {
  const defaultConfig: RouterConfig = {
    strategy: "channelFirst",
    sortBy: "latency",
    autoSync: true,
    sticky: true,
    healthProbe: { enabled: false },
    models: [],
    failover: {
      on: ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND"],
      cooldownMs: 60000
    },
    contextTransfer: "summary",
    summaryMaxTokens: 2000
  };
  
  saveConfig(defaultConfig);
  debugLog("[pi-router] Config reset to defaults");
  return getCurrentRouterConfig();
}

/**
 * Show interactive router menu (when /router is called without args)
 */
async function showRouterMenu(ctx: any, config: RouterConfig): Promise<void> {
  const items: SelectItem[] = [
    { value: "config", label: "config", description: "Configuration management" },
    { value: "status", label: "status", description: "Show router status" },
    { value: "list", label: "list", description: "List configured models" },
    { value: "explain", label: "explain", description: "Show failures, latency, health" },
    { value: "quota", label: "quota", description: "Show/clear provider quota cooldowns" },
    { value: "decisions", label: "decisions", description: "Show recent routing decisions" },
    { value: "probes", label: "probes", description: "Show background health probes" },
    { value: "pricing", label: "pricing", description: "Show per-channel pricing" },
    { value: "sync", label: "sync", description: "Check models.json changes" },
    { value: "diff", label: "diff", description: "Preview config differences" },
    { value: "sticky", label: "sticky", description: "View/clear sticky routing records" },
  ];

  const result = await ctx.ui.custom((tui: any, theme: any, _kb: any, done: any) => {
    const container = new Container();
    container.addChild(new Text(theme.fg("accent", theme.bold("\u2554 Pi-Router (v0.4.0)")), 1, 1));
    container.addChild(new Text(theme.fg("dim", "\u2500".repeat(40)), 1, 0));

    const selectList = new SelectList(items, items.length, {
      selectedPrefix: (txt: string) => theme.fg("accent", txt),
      selectedText: (txt: string) => theme.fg("accent", txt),
      description: (txt: string) => theme.fg("muted", txt),
      scrollInfo: (txt: string) => theme.fg("dim", txt),
      noMatch: (txt: string) => theme.fg("warning", txt),
    });
    selectList.onSelect = (item) => done(item.value);
    selectList.onCancel = () => done(null);
    container.addChild(selectList);
    container.addChild(new Text(theme.fg("dim", "\u2191\u2193 select \u2022 enter confirm \u2022 esc cancel"), 1, 0));

    return {
      render: (w: number) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => { selectList.handleInput?.(data); tui.requestRender(); }
    };
  });

  if (!result) return;

  // Recursively call the router handler with the selected subcommand
  const handlerRef = routerHandlerRef;
  if (handlerRef) {
    await handlerRef(result, ctx);
  }
}

/**
 * Show interactive config submenu (when /router config is called without args)
 */
async function showConfigMenu(ctx: any, config: RouterConfig): Promise<void> {
  const items: SelectItem[] = [
    { value: "wizard", label: "wizard", description: "Interactive full configuration wizard" },
    { value: "order", label: "order", description: "Adjust existing model/channel order only" },
    { value: "show", label: "show", description: "Show current configuration" },
    { value: "reset", label: "reset", description: "Reset to default configuration" },
  ];

  const result = await ctx.ui.custom((tui: any, theme: any, _kb: any, done: any) => {
    const container = new Container();
    container.addChild(new Text(theme.fg("accent", theme.bold("\u2554 Config")), 1, 1));
    container.addChild(new Text(theme.fg("dim", "\u2500".repeat(40)), 1, 0));

    const selectList = new SelectList(items, items.length, {
      selectedPrefix: (txt: string) => theme.fg("accent", txt),
      selectedText: (txt: string) => theme.fg("accent", txt),
      description: (txt: string) => theme.fg("muted", txt),
      scrollInfo: (txt: string) => theme.fg("dim", txt),
      noMatch: (txt: string) => theme.fg("warning", txt),
    });
    selectList.onSelect = (item) => done(item.value);
    selectList.onCancel = () => done(null);
    container.addChild(selectList);
    container.addChild(new Text(theme.fg("dim", "\u2191\u2193 select \u2022 enter confirm \u2022 esc cancel"), 1, 0));

    return {
      render: (w: number) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => { selectList.handleInput?.(data); tui.requestRender(); }
    };
  });

  if (!result) return;

  switch (result) {
    case "wizard":
      await runConfigWizard(
        ctx,
        () => getConfigurableModels(ctx.modelRegistry, true),
        groupModelsByChannels,
        saveConfig,
        () => calculateSyncSourceHash(true),
        getModelsJsonPath,
        config,
      );
      break;
    case "order":
      await runConfigOrderWizard(
        ctx,
        config,
        () => getConfigurableModels(ctx.modelRegistry, true),
        saveConfig,
      );
      break;
    case "show":
      showCurrentConfig(ctx, config);
      break;
    case "reset": {
      const confirmed = await confirmReset(ctx);
      if (confirmed) {
        resetConfig();
        ctx.ui.notify("Config reset to defaults\n\nRun /router config wizard to reconfigure", "info");
      }
      break;
    }
  }
}

/**
 * Update footer status to show the active channel (real provider).
 *
 * This writes to the active UI immediately when available. Relying only on
 * turn_start misses mid-turn route changes and can leave the footer blank until
 * the next user turn.
 */
function getCurrentSessionHash(): string | undefined {
  return getRouterState().currentSessionHash;
}

function hashRouteSessionId(sessionId: unknown): string | undefined {
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  return crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

function getSessionHashFromManager(sessionManager: any): string | undefined {
  try {
    return hashRouteSessionId(sessionManager?.getSessionId?.());
  } catch {
    return undefined;
  }
}

function getRouteSnapshotKey(virtualModelId: string, sessionIdHash?: string): string {
  return `${sessionIdHash || "global"}:${virtualModelId}`;
}

function publishRouteSnapshot(snapshot: PiRouteSnapshot): void {
  getRouterState().activeRouteSnapshots.set(getRouteSnapshotKey(snapshot.virtualModelId, snapshot.sessionIdHash), snapshot);
  getRouterState().activeRouteSnapshots.set(getRouteSnapshotKey(snapshot.virtualModelId), snapshot);
  for (const listener of getRouterState().routeListeners) {
    try {
      listener(snapshot);
    } catch (err) {
      debugLog("[pi-router] Route listener failed:", err);
    }
  }
}

function findConfiguredModelById(config: RouterConfig, modelId: string): RouterModelConfig | undefined {
  return config.models?.find(model => model.id === modelId);
}

function buildRouteSnapshot(
  virtualModelId: string,
  canonicalModelId: string,
  upstreamModel: PiModel,
  status: PiRouteSnapshot["status"],
  sessionIdHash?: string,
  timestamp = Date.now()
): PiRouteSnapshot {
  return {
    virtualProvider: "router",
    virtualModelId,
    canonicalModelId,
    provider: upstreamModel.provider,
    modelId: upstreamModel.id,
    api: upstreamModel.api,
    routeLabel: upstreamModel.id === canonicalModelId
      ? `${upstreamModel.provider}/${upstreamModel.id}`
      : `${canonicalModelId} -> ${upstreamModel.provider}/${upstreamModel.id}`,
    status,
    sessionIdHash,
    timestamp,
  };
}

function updateRouteSnapshot(
  virtualModelId: string,
  canonicalModelId: string,
  upstreamModel: PiModel,
  status: PiRouteSnapshot["status"]
): void {
  publishRouteSnapshot(buildRouteSnapshot(
    virtualModelId,
    canonicalModelId,
    upstreamModel,
    status,
    getCurrentSessionHash(),
  ));
}

function ensureRoutingRegistry(): PiRoutingRegistryV1 {
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  const existing = globalRecord[PI_ROUTING_REGISTRY] as PiRoutingRegistryV1 | undefined;
  if (existing?.version === 1 && typeof existing.registerRouter === "function" && typeof existing.getRouter === "function") {
    return existing;
  }

  const adapters = new Map<string, PiRouterAdapterV1>();
  const registry: PiRoutingRegistryV1 = {
    version: 1,
    registerRouter(adapter: PiRouterAdapterV1) {
      adapters.set(adapter.virtualProvider, adapter);
      return () => {
        if (adapters.get(adapter.virtualProvider) === adapter) {
          adapters.delete(adapter.virtualProvider);
        }
      };
    },
    getRouter(virtualProvider: string) {
      return adapters.get(virtualProvider);
    },
  };
  globalRecord[PI_ROUTING_REGISTRY] = registry;
  return registry;
}

function resolveActiveRouteSnapshot(virtualModelId: string, hint?: { sessionIdHash?: string; requestId?: string }): PiRouteSnapshot | undefined {
  const sessionIdHash = hint?.sessionIdHash || getCurrentSessionHash();
  return getRouterState().activeRouteSnapshots.get(getRouteSnapshotKey(virtualModelId, sessionIdHash))
    || getRouterState().activeRouteSnapshots.get(getRouteSnapshotKey(virtualModelId));
}

function resolveCandidateRouteSnapshots(virtualModelId: string): PiRouteSnapshot[] {
  const config = getRouterState().currentRouterConfig;
  if (!config) return [];

  const modelMap = getCachedModelMap(getRouterState().currentModelRegistry);
  const snapshots: PiRouteSnapshot[] = [];
  const appendSnapshot = (routerModelId: string, modelConfig: RouterModelConfig, routeEntry: RouterRouteEntry) => {
    const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, modelMap);
    if (!route) return;
    snapshots.push(buildRouteSnapshot(routerModelId, modelConfig.id, route.model, "planned", undefined, 0));
  };

  if (virtualModelId === "auto") {
    for (const modelConfig of config.models || []) {
      for (const routeEntry of getModelRouteEntries(modelConfig)) {
        appendSnapshot("auto", modelConfig, routeEntry);
      }
    }
    return snapshots;
  }

  const modelConfig = findConfiguredModelById(config, virtualModelId);
  if (!modelConfig) return [];
  for (const routeEntry of getModelRouteEntries(modelConfig)) {
    appendSnapshot(virtualModelId, modelConfig, routeEntry);
  }
  return snapshots;
}

function registerRoutingAdapter(state = getRouterState()): void {
  if (state.unregisterRoutingAdapter) return;

  const registry = ensureRoutingRegistry();
  state.unregisterRoutingAdapter = registry.registerRouter({
    virtualProvider: "router",
    resolveActiveRoute: (virtualModelId, hint) => routerStateStorage.run(
      state,
      () => resolveActiveRouteSnapshot(virtualModelId, hint),
    ),
    resolveCandidateRoutes: (virtualModelId) => routerStateStorage.run(
      state,
      () => resolveCandidateRouteSnapshots(virtualModelId),
    ),
    subscribe(listener) {
      state.routeListeners.add(listener);
      return () => state.routeListeners.delete(listener);
    },
  });
}

function readCacheHints(input: Parameters<PiCacheHintsV1["getHints"]>[0]): ReturnType<PiCacheHintsV1["getHints"]> {
  const service = (globalThis as Record<PropertyKey, unknown>)[PI_CACHE_HINTS] as PiCacheHintsV1 | undefined;
  if (service?.version !== 1 || typeof service.getHints !== "function") return undefined;
  try {
    return service.getHints(input);
  } catch (err) {
    debugLog("[pi-router] Cache hints lookup failed:", err);
    return undefined;
  }
}

function applyCacheHintsToRequest(
  context: Context,
  options: SimpleStreamOptions | undefined,
  model: PiModel,
  virtualModelId?: string
): { context: Context; options: SimpleStreamOptions | undefined } {
  const sessionIdHash = getCurrentSessionHash();
  const resolvedVirtualModelId = virtualModelId || (getRouterState().currentModelProvider === "router" ? getRouterState().currentModel?.id : undefined);
  const baseHintInput = {
    sessionIdHash,
    sessionId: sessionIdHash,
    virtualProvider: "router",
    virtualModelId: resolvedVirtualModelId,
  };
  // Prefer route-exact hints when the cache optimizer already knows the upstream
  // provider/model. On the first router turn, the optimizer may only know the
  // virtual router model during before_agent_start; retry with virtual-only input
  // so the optimized prompt/cache key still reaches the inner upstream request.
  const hints = readCacheHints({
    ...baseHintInput,
    upstreamProvider: model.provider,
    upstreamModelId: model.id,
    api: model.api,
  }) || readCacheHints(baseHintInput);

  if (!hints) return { context, options };

  // Pi 0.86+ passes a transcript: provider adapters read the leading system
  // message, not the legacy context.systemPrompt field. Preserve its sections
  // and tool declarations when replacing only the prompt text.
  const messages = context.messages as any[];
  const leadingSystem = messages[0]?.role === "system" ? messages[0] : undefined;
  const nextContext = hints.systemPrompt && hints.systemPrompt !== leadingSystem?.content
    ? { ...context, messages: leadingSystem
        ? [{ ...leadingSystem, content: hints.systemPrompt }, ...messages.slice(1)]
        : [{ role: "system" as const, content: hints.systemPrompt, timestamp: Date.now() }, ...messages] }
    : context;
  const nextOptions: SimpleStreamOptions | undefined = options ? { ...options } : {};

  if (hints.promptCacheKey && !nextOptions.sessionId) {
    nextOptions.sessionId = hints.promptCacheKey;
  }
  if (hints.cacheRetention && !nextOptions.cacheRetention) {
    nextOptions.cacheRetention = hints.cacheRetention;
  }

  return {
    context: nextContext,
    options: Object.keys(nextOptions).length > 0 ? nextOptions : undefined,
  };
}

function updateFooterStatus(
  modelId: string,
  channel: string,
  actualModelId?: string,
  phase: RouterStatusPhase = "trying",
  attemptedChannels?: string[],
  error?: string,
  api?: string
): void {
  getRouterState().lastStatusUpdate = {
    modelId,
    channel,
    actualModelId,
    api,
    phase,
    attemptedChannels,
    error,
    timestamp: Date.now()
  };

  applyFooterStatus();
}

function formatRouteStatus(theme: any, status: NonNullable<RouterState["lastStatusUpdate"]>): string {
  const fg = (name: string, text: string) => theme?.fg ? theme.fg(name, text) : text;
  const at = fg("accent", "@");
  const channel = fg(status.phase === "failed" || status.phase === "aborted" ? "warning" : "success", status.channel);
  const phase = status.phase === "trying"
    ? fg("dim", "trying ")
    : status.phase === "failed"
      ? fg("warning", "failed ")
      : status.phase === "aborted"
        ? fg("warning", "aborted ")
        : status.phase === "fallback"
          ? fg("warning", "fallback ")
          : "";

  // Footer stays intentionally concise: only the current real model/channel.
  // Full attempted chains remain available in /router debug-footer, /router
  // decisions, and /router explain.
  const target = status.actualModelId
    ? `${status.actualModelId}${at}${channel}`
    : channel;

  return phase + target;
}

function formatFooterStatus(theme: any, status: NonNullable<RouterState["lastStatusUpdate"]>): string {
  const fg = (name: string, text: string) => theme?.fg ? theme.fg(name, text) : text;
  const arrow = fg("accent", "→");

  return fg("dim", `(router) ${status.modelId} ${arrow} `) + formatRouteStatus(theme, status);
}

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function formatCwdForRouterFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = path.resolve(cwd);
  const resolvedHome = path.resolve(home);
  const relativeToHome = path.relative(resolvedHome, resolvedCwd);
  const isInsideHome = relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${path.sep}${relativeToHome}`;
}

function sanitizeFooterStatusText(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

function formatStatsLine(theme: any, width: number): string {
  const sessionManager = getRouterState().currentSessionManager;
  const model = getRouterState().currentModel;
  const getContextUsage = getRouterState().currentGetContextUsage;
  const modelRegistry = getRouterState().currentModelRegistry;

  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCost = 0;
  let latestCacheHitRate: number | undefined;

  for (const entry of sessionManager?.getEntries?.() ?? []) {
    if (entry.type === "message" && entry.message?.role === "assistant") {
      const usage = entry.message.usage;
      if (!usage) continue;
      totalInput += usage.input || 0;
      totalOutput += usage.output || 0;
      totalCacheRead += usage.cacheRead || 0;
      totalCacheWrite += usage.cacheWrite || 0;
      totalCost += usage.cost?.total || 0;
      const latestPromptTokens = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
      latestCacheHitRate = latestPromptTokens > 0 ? ((usage.cacheRead || 0) / latestPromptTokens) * 100 : undefined;
    }
  }

  const contextUsage = getContextUsage?.();
  const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
  const contextPercentValue = contextUsage?.percent ?? 0;
  const contextPercent = contextUsage?.percent !== null && contextUsage?.percent !== undefined
    ? contextPercentValue.toFixed(1)
    : "?";

  const statsParts: string[] = [];
  if (totalInput) statsParts.push(`↑${formatTokens(totalInput)}`);
  if (totalOutput) statsParts.push(`↓${formatTokens(totalOutput)}`);
  if (totalCacheRead) statsParts.push(`R${formatTokens(totalCacheRead)}`);
  if (totalCacheWrite) statsParts.push(`W${formatTokens(totalCacheWrite)}`);
  if ((totalCacheRead > 0 || totalCacheWrite > 0) && latestCacheHitRate !== undefined) {
    statsParts.push(`CH${latestCacheHitRate.toFixed(1)}%`);
  }

  const usingSubscription = model ? !!modelRegistry?.isUsingOAuth?.(model) : false;
  if (totalCost || usingSubscription) {
    statsParts.push(`$${totalCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
  }

  const contextDisplay = contextPercent === "?" ? `?/${formatTokens(contextWindow)}` : `${contextPercent}%/${formatTokens(contextWindow)}`;
  if (contextPercentValue > 90) {
    statsParts.push(theme?.fg ? theme.fg("error", contextDisplay) : contextDisplay);
  } else if (contextPercentValue > 70) {
    statsParts.push(theme?.fg ? theme.fg("warning", contextDisplay) : contextDisplay);
  } else {
    statsParts.push(contextDisplay);
  }

  let statsLeft = statsParts.join(" ");
  if (visibleWidth(statsLeft) > width) {
    statsLeft = truncateToWidth(statsLeft, width, "...");
  }

  return theme?.fg ? theme.fg("dim", statsLeft) : statsLeft;
}

function formatRightAlignedStatusLine(
  theme: any,
  width: number,
  leftStatus: string,
  rightStatus: string
): string | undefined {
  const left = sanitizeFooterStatusText(leftStatus);
  const right = sanitizeFooterStatusText(rightStatus);

  if (!left && !right) return undefined;
  if (!right) return truncateToWidth(left, width, theme?.fg ? theme.fg("dim", "...") : "...");
  if (!left) return " ".repeat(Math.max(0, width - visibleWidth(right))) + truncateToWidth(right, width, "");

  const leftWidth = visibleWidth(left);
  const minPadding = 2;

  // Preserve left-side extension statuses (e.g. cache optimizer). Router status
  // is secondary observability, so truncate it first when space is tight.
  if (leftWidth >= width - minPadding) {
    return truncateToWidth(left, width, theme?.fg ? theme.fg("dim", "...") : "...");
  }

  const availableForRight = width - leftWidth - minPadding;
  const clippedRight = visibleWidth(right) > availableForRight
    ? truncateToWidth(right, availableForRight, theme?.fg ? theme.fg("dim", "...") : "...")
    : right;
  const padding = " ".repeat(Math.max(minPadding, width - leftWidth - visibleWidth(clippedRight)));
  return left + padding + clippedRight;
}

function createRouterFooterComponent(_tui: any, theme: any, footerData: any) {
  const unsubscribe = footerData?.onBranchChange?.(() => _tui?.requestRender?.());

  return {
    dispose() {
      unsubscribe?.();
    },
    invalidate() {},
    render(width: number): string[] {
      const sessionManager = getRouterState().currentSessionManager;
      let pwd = formatCwdForRouterFooter(sessionManager?.getCwd?.() ?? process.cwd(), process.env.HOME || process.env.USERPROFILE);
      const branch = footerData?.getGitBranch?.();
      if (branch) pwd = `${pwd} (${branch})`;
      const sessionName = sessionManager?.getSessionName?.();
      if (sessionName) pwd = `${pwd} • ${sessionName}`;

      const statsLeft = formatStatsLine(theme, width);
      const model = getRouterState().currentModel;

      let modelText = model?.id || "no-model";
      if (model?.reasoning) {
        const thinkingLevel = getRouterState().currentThinkingLevel || "off";
        modelText = thinkingLevel === "off" ? `${modelText} • thinking off` : `${modelText} • ${thinkingLevel}`;
      }
      const modelPrefix = model?.provider ? `(${model.provider}) ${modelText}` : modelText;
      const rightText = modelPrefix;
      const rightWidth = visibleWidth(rightText);
      const statsLeftWidth = visibleWidth(statsLeft);

      let modelLine: string;
      if (statsLeftWidth + 2 + rightWidth <= width) {
        modelLine = statsLeft + " ".repeat(width - statsLeftWidth - rightWidth) + rightText;
      } else {
        const availableForRight = width - statsLeftWidth - 2;
        if (availableForRight > 0) {
          const truncatedRight = truncateToWidth(rightText, availableForRight, "");
          modelLine = statsLeft + " ".repeat(Math.max(0, width - statsLeftWidth - visibleWidth(truncatedRight))) + truncatedRight;
        } else {
          modelLine = statsLeft;
        }
      }

      const lines = [
        truncateToWidth(theme?.fg ? theme.fg("dim", pwd) : pwd, width, theme?.fg ? theme.fg("dim", "...") : "..."),
        truncateToWidth(modelLine, width, ""),
      ];

      const extensionStatuses = footerData?.getExtensionStatuses?.();
      if (extensionStatuses?.size > 0) {
        const statusEntries = Array.from(extensionStatuses.entries())
          .sort(([a], [b]) => String(a).localeCompare(String(b)));
        const leftStatuses = statusEntries
          .filter(([key]) => key !== "pi-router" && key !== "pi-router-right")
          .map(([, text]) => String(text))
          .join(" ");
        const rightAlignedRouterStatus = statusEntries.find(([key]) => key === "pi-router-right")?.[1];
        const statusLine = formatRightAlignedStatusLine(
          theme,
          width,
          leftStatuses,
          rightAlignedRouterStatus ? String(rightAlignedRouterStatus) : ""
        );
        if (statusLine) {
          lines.push(statusLine);
        }
      }

      return lines;
    },
  };
}

function refreshFooterContext(ctx: any, thinkingLevel?: string): void {
  getRouterState().currentUi = ctx.ui;
  getRouterState().currentTheme = ctx.ui?.theme;
  getRouterState().currentModel = ctx.model;
  getRouterState().currentModelProvider = ctx.model?.provider;
  getRouterState().currentThinkingLevel = thinkingLevel;
  // Footer-driving events may carry only part of the live session context.
  // Update each optional session field only when present so a partial context
  // cannot erase the authenticated registry captured by session_start.
  if (ctx.sessionManager) {
    getRouterState().currentSessionManager = ctx.sessionManager;
    getRouterState().currentSessionHash = getSessionHashFromManager(ctx.sessionManager);
  }
  if (typeof ctx.getContextUsage === "function") {
    getRouterState().currentGetContextUsage = () => ctx.getContextUsage();
  }
  if (ctx.modelRegistry) {
    getRouterState().currentModelRegistry = ctx.modelRegistry;
  }
}

function ensureRouterFooterInstalled(): void {
  const ui = getRouterState().currentUi;
  if (!ui?.setFooter || getRouterState().customFooterInstalled || !getRouterState().customFooterEnabled) {
    return;
  }

  ui.setFooter(createRouterFooterComponent);
  getRouterState().customFooterInstalled = true;
  debugLog("[pi-router] ensureRouterFooterInstalled: custom footer installed");
  ui.setStatus?.("pi-router", undefined);
  ui.setStatus?.("pi-router-right", undefined);
}

function restoreDefaultFooter(): void {
  const ui = getRouterState().currentUi;
  if (!ui?.setFooter || !getRouterState().customFooterInstalled) {
    return;
  }

  ui.setFooter(undefined);
  getRouterState().customFooterInstalled = false;
  ui.setStatus?.("pi-router-right", undefined);
}

let lastFooterDecision = "";

function logFooterDecision(decision: string): void {
  // applyFooterStatus runs on every turn_start / message_update / routing
  // phase change; stream transitions only or debug logs flood per chunk.
  if (decision === lastFooterDecision) return;
  lastFooterDecision = decision;
  debugLog(`[pi-router] ${decision}`);
}

function applyFooterStatus(): void {
  const status = getRouterState().lastStatusUpdate;
  const ui = getRouterState().currentUi;

  if (!ui || !status || getRouterState().currentModelProvider !== "router") {
    logFooterDecision(`applyFooterStatus: hide (ui=${ui ? "yes" : "no"}, status=${status ? status.phase : "none"}, provider=${getRouterState().currentModelProvider ?? "(none)"})`);
    restoreDefaultFooter();
    ui?.setStatus?.("pi-router", undefined);
    ui?.setStatus?.("pi-router-right", undefined);
    return;
  }

  // Be conservative: never install the replacement footer unless there is a
  // concrete router status to show. This avoids clobbering other extension
  // footer state during startup/reload.
  if (!status) return;

  ensureRouterFooterInstalled();
  logFooterDecision(`applyFooterStatus: show (${status.phase} -> ${status.channel})`);

  if (getRouterState().customFooterInstalled) {
    ui.setStatus?.("pi-router", undefined);
    ui.setStatus?.("pi-router-right", status ? formatFooterStatus(getRouterState().currentTheme, status) : undefined);
    return;
  }

  if (getRouterState().footerStatusLineEnabled === false) {
    ui.setStatus?.("pi-router", undefined);
    ui.setStatus?.("pi-router-right", undefined);
    return;
  }

  if (ui.setStatus) {
    ui.setStatus("pi-router", formatFooterStatus(getRouterState().currentTheme, status));
    ui.setStatus("pi-router-right", undefined);
  }
}

/**
 * Reference to the router handler for menu re-dispatch
 */
let routerHandlerRef: ((args: string, ctx: any) => Promise<void>) | null = null;

/**
 * Main extension export
 *
 * Performance optimization: Lazy load models.json only when needed
 * Auto-sync check is enabled by default and deferred to the first session (30s after session_start).
 * It only checks local models.json/auth.json changes; health probes are controlled by healthProbe.enabled.
 */
export default function (pi: ExtensionAPI) {
  const sessionState = createRouterState();
  return routerStateStorage.run(sessionState, () => initializeRouterExtension(pi, sessionState));
}

function initializeRouterExtension(pi: ExtensionAPI, sessionState: RouterState) {
  const runWithSessionState = <T>(fn: () => T): T => routerStateStorage.run(sessionState, fn);
  const on = (event: string, handler: (event: any, ctx: any) => Promise<void>) => {
    pi.on(event as any, (eventData: any, ctx: any) => runWithSessionState(() => handler(eventData, ctx)));
  };
  const config = setCurrentRouterConfig(loadConfig());
  getRouterState().configFileMtimeMs = getFileMtimeMs(getRouterConfigPath());

  // Coordinate duplicate evaluations inside this ExtensionRuntime without
  // process-global ownership. The first (active) instance consumes later
  // bootstrap proposals, so a discovery-only registration cannot replace its
  // request handler or catalog. A fresh runtime has a fresh event bus.
  let startupProviderRegistered = false;
  pi.events?.on?.("pi-router:startup-provider", (proposal: { claimed?: boolean; register?: () => void }) => {
    if (proposal?.claimed) return;
    proposal.claimed = true;
    if (startupProviderRegistered || typeof proposal.register !== "function") return;
    startupProviderRegistered = true;
    proposal.register();
  });

  // Check if we have configured models
  const hasConfiguredModels = config.models && config.models.length > 0;

  // Lazy loading: Only load models.json when needed
  let currentModels: PiModel[] | undefined;

  // Optimize: Only load models.json when absolutely necessary at startup
  const needsModelData = (
    // Auto-discovery is enabled and no models configured
    (config.auto && !hasConfiguredModels)
  );

  if (needsModelData) {
    // Load models.json only for auto-discovery
    currentModels = loadModelsJson();

    // Auto-discover models if enabled and no models configured
    if (config.auto && !hasConfiguredModels) {
      const groups = groupModelsByChannelsWithAliases(currentModels, config);
      const autoModels: RouterModelConfig[] = [];

      for (const [modelId, group] of groups.entries()) {
        if (group.channels.length > 1) {
          autoModels.push(createRouterModelConfigFromGroup(modelId, group));
        }
      }

      if (autoModels.length > 0) {
        debugLog(`[pi-router] Auto-discovered ${autoModels.length} multi-channel models`);
        config.models = autoModels;
        const modelsJsonHash = calculateSyncSourceHash();
        config.lastSyncHash = modelsJsonHash;
        saveConfig(config);
        getRouterState().autoSyncChecked = true; // Already checked during auto-discovery
      } else {
        debugLog("[pi-router] No multi-channel models found for auto-discovery");
      }
    }
  }

  // Pi resolves settings.defaultProvider/defaultModel before session_start, so
  // publish the static router model catalog during factory evaluation. This is
  // intentionally discovery-only: Pi merges provider re-registrations, and an
  // omitted streamSimple therefore cannot replace the active session closure
  // if a duplicate extension evaluation arrives later. session_start below
  // binds the request-capable provider to the authenticated session registry.
  if (config.models && config.models.length > 0) {
    if (!currentModels) {
      currentModels = loadModelsJson();
    }
    registerRouterProvider(pi, config, currentModels, { discoveryOnly: true, state: sessionState, allowProvisional: true });
  } else {
    debugLog("[pi-router] No models configured yet. Waiting for session_start auto-discovery or configuration.");
  }

  // Session-scoped resources are started from session_start. Pi can load an
  // extension in invocations that never create a session (for example, model
  // listing), so starting timers in the factory would leak process resources.
  let autoSyncTimer: NodeJS.Timeout | undefined;
  let healthProbeStartupTimer: NodeJS.Timeout | undefined;
  const clearSessionResources = () => runWithSessionState(() => {
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer);
      autoSyncTimer = undefined;
    }
    if (healthProbeStartupTimer) {
      clearTimeout(healthProbeStartupTimer);
      healthProbeStartupTimer = undefined;
    }
    if (getRouterState().stickyPersistTimer) {
      clearTimeout(getRouterState().stickyPersistTimer);
      getRouterState().stickyPersistTimer = null;
    }
    stopHealthProbes();
  });
  const scheduleSessionResources = (currentConfig: RouterConfig) => runWithSessionState(() => {
    clearSessionResources();
    getRouterState().autoSyncChecked = false;

    // This only checks local models.json/auth.json changes. It never calls a
    // provider; real health requests are controlled by healthProbe.enabled.
    autoSyncTimer = setTimeout(() => runWithSessionState(() => {
      autoSyncTimer = undefined;
      checkAutoSyncOnce();
    }), 30000);

    if (currentConfig.healthProbe?.enabled === true) {
      // Delay probes until the session context and model registry are ready.
      healthProbeStartupTimer = setTimeout(() => runWithSessionState(() => {
        healthProbeStartupTimer = undefined;
        startHealthProbes(currentConfig);
      }), 1000);
    }
  });
  debugLog(`[pi-router] Extension loaded (v${resolveRouterVersion()})`);
  debugLog("[pi-router] Strategy:", config.strategy ?? "channelFirst");
  debugLog("[pi-router] Configured models:", config.models?.length ?? 0);
  
  // By default pi-router owns the footer replacement when router status is
  // active. Users can opt out with footer.rightAlignRoute = false if another
  // extension should keep the built-in footer layout.
  getRouterState().customFooterEnabled = config.footer?.rightAlignRoute !== false;
  getRouterState().footerStatusLineEnabled = config.footer?.statusLine !== false;
  const updateFooterContext = (ctx: any) => {
    refreshFooterContext(ctx, typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined);
  };

  // Remember the active UI context so routing code can update the footer during
  // the same turn, not only at the next turn_start.
  on('before_agent_start', async (event) => {
    if (event.messageType === 'user') getRouterState().affinity.beginUserTurn();
  });
  on('session_tree', async () => {
    getRouterState().affinity.clear();
  });
  on('session_switch', async () => { getRouterState().affinity.clear(); });
  on('session_fork', async () => { getRouterState().affinity.clear(); });
  on("session_start", async (_event, ctx) => {
    getRouterState().affinity.clear();
    getRouterState().allowance.close();
    getRouterState().allowance = new AllowanceStore();
    debugLog(`[pi-router] session_start received (modelRegistry=${ctx?.modelRegistry ? "present" : "missing"})`);
    let currentConfig = refreshConfigFromDisk(config);
    fallbackRouterState = sessionState;
    updateFooterContext(ctx);
    registerRoutingAdapter(sessionState);

    // Provider registrations outlive an ExtensionRunner in pi's ModelRuntime.
    // Remove any bootstrap or stale registration before binding this module
    // instance, so its streamSimple closure and lifecycle handlers cannot split
    // across different extension instances after /reload.
    startupProviderRegistered = true;
    pi.unregisterProvider("router");

    // Pi 0.83 may add models through provider-owned dynamic catalogs or other
    // extensions. Read the authenticated runtime registry once the session
    // context is available, and use it for both auto-discovery and mirror
    // registration. The disk-based load above remains the startup fallback.
    const registryModels = modelsFromRegistry(ctx.modelRegistry);
    const registryUpstreamModels = registryModels?.filter(model =>
      model.provider !== "router" && model.api !== ROUTER_API && !isDeprecatedModel(model)
    );

    if ((!currentConfig.models || currentConfig.models.length === 0) && currentConfig.auto && registryUpstreamModels?.length) {
      const groups = groupModelsByChannelsWithAliases(registryUpstreamModels, currentConfig);
      const autoModels: RouterModelConfig[] = [];
      for (const [modelId, group] of groups.entries()) {
        if (group.channels.length > 1) {
          autoModels.push(createRouterModelConfigFromGroup(modelId, group));
        }
      }
      if (autoModels.length > 0) {
        currentConfig.models = autoModels;
        currentConfig.lastSyncHash = calculateSyncSourceHash();
        saveConfig(currentConfig);
        debugLog(`[pi-router] Auto-discovered ${autoModels.length} runtime multi-channel models`);
      }
    }

    if (currentConfig.models?.length) {
      const modelsForRegistration = registryModels && registryUpstreamModels?.length
        ? registryModels
        : (currentModels || loadModelsJson());
      currentModels = modelsForRegistration;
      registerRouterProvider(pi, currentConfig, modelsForRegistration, { state: sessionState, allowProvisional: true });
    }

    scheduleSessionResources(currentConfig);
    maybeNotifyHealthProbeCost(ctx, currentConfig);
    applyFooterStatus();
  });

  on("session_shutdown", async () => {
    getRouterState().allowance.close();
    clearSessionResources();
    restoreDefaultFooter();
    pi.unregisterProvider("router");
    getRouterState().unregisterRoutingAdapter?.();
    getRouterState().unregisterRoutingAdapter = undefined;
    getRouterState().routeListeners.clear();
    getRouterState().activeRouteSnapshots.clear();
    getRouterState().currentUi = undefined;
    getRouterState().currentTheme = undefined;
    getRouterState().currentModel = undefined;
    getRouterState().currentModelProvider = undefined;
    getRouterState().currentThinkingLevel = undefined;
    getRouterState().currentSessionManager = undefined;
    getRouterState().currentSessionHash = undefined;
    getRouterState().currentRouterModelId = undefined;
    getRouterState().currentGetContextUsage = undefined;
    getRouterState().currentModelRegistry = undefined;
  });

  on("turn_start", async (_event, ctx) => {
    updateFooterContext(ctx);
    applyFooterStatus();
  });

  on("message_update", async (_event, ctx) => {
    updateFooterContext(ctx);
    applyFooterStatus();
  });

  on("thinking_level_select", async (event, ctx) => {
    refreshFooterContext(ctx, event.level);
    applyFooterStatus();
  });
  
  // Clear status when switching away from router models
  on("model_select", async (event, ctx) => {
    updateFooterContext(ctx);
    getRouterState().currentModel = event.model;
    getRouterState().currentModelProvider = event.model.provider;
    if (event.model.provider !== "router") {
      restoreDefaultFooter();
      ctx.ui.setStatus("pi-router", undefined);
      ctx.ui.setStatus("pi-router-right", undefined);
    } else {
      applyFooterStatus();
    }
  });
  
  // Register /router command
  pi.registerCommand("router", {
    description: "pi-router operations (config, status, list, explain, quota, decisions, probes, pricing, sync, diff, sticky, reset, debug-footer)",
    getArgumentCompletions: (prefix: string) => runWithSessionState(() => {
      // Handle trailing space: user typed "config " then hit tab
      const hasTrailingSpace = prefix.endsWith(' ');
      const parts = prefix.trim().split(/\s+/).filter(Boolean);
      
      // First level: main subcommands (no input yet, or partial first word)
      if (parts.length === 0 || (parts.length === 1 && !hasTrailingSpace)) {
        const subcommands = [
          { value: "config", label: "config", description: "Configuration management" },
          { value: "status", label: "status", description: "Show router status" },
          { value: "list", label: "list", description: "List configured models" },
          { value: "explain", label: "explain", description: "Show failures, latency, health" },
          { value: "quota", label: "quota", description: "Show/clear provider quota cooldowns" },
          { value: "decisions", label: "decisions", description: "Show recent routing decisions" },
          { value: "probes", label: "probes", description: "Show background health probes" },
          { value: "pricing", label: "pricing", description: "Show per-channel pricing" },
          { value: "sync", label: "sync", description: "Check models.json changes" },
          { value: "diff", label: "diff", description: "Preview config differences" },
          { value: "sticky", label: "sticky", description: "View/clear sticky routing records" },
          { value: "reset", label: "reset", description: "Reset routing pointer to chain index 0" },
          { value: "debug-footer", label: "debug-footer (df)", description: "Debug footer display status" },
        ];
        
        const lowerPrefix = (parts[0] || '').toLowerCase();
        const filtered = subcommands.filter(cmd => cmd.value.startsWith(lowerPrefix));
        
        return filtered.length > 0 ? filtered : null;
      }
      
      // Second level: config subcommands
      // Triggered when: "config " (trailing space, parts[0]=config) or "config w" (parts.length=2)
      const firstCmd = parts[0].toLowerCase();
      if (firstCmd === 'config' || firstCmd === 'c') {
        const configSubcommands = [
          { value: "wizard", label: "wizard (w)", description: "Interactive full configuration wizard" },
          { value: "order", label: "order (o)", description: "Adjust existing model/channel order only" },
          { value: "show", label: "show (s)", description: "Show current configuration" },
          { value: "reset", label: "reset (r)", description: "Reset to default configuration" },
        ];
        
        const secondPart = (parts[1] || '').toLowerCase();
        const filtered = configSubcommands
          .filter(cmd => cmd.value.startsWith(secondPart))
          .map(cmd => ({ ...cmd, value: `${parts[0]} ${cmd.value}` }));
        
        return filtered.length > 0 ? filtered : null;
      }
      
      // Quota: "quota " → clear; "quota clear " → scopes
      if (firstCmd === 'quota') {
        if (parts.length === 1 || (parts.length === 2 && !hasTrailingSpace)) {
          const secondPart = (parts[1] || '').toLowerCase();
          const items = [{ value: "clear", label: "clear", description: "Lift a quota cooldown early" }]
            .filter(cmd => cmd.value.startsWith(secondPart))
            .map(cmd => ({ ...cmd, value: `${parts[0]} ${cmd.value}` }));
          return items.length > 0 ? items : null;
        }
        if (parts[1]?.toLowerCase() === 'clear') {
          const thirdPart = parts[2] || '';
          let scopes: string[] = [];
          try { scopes = getQuotaStore(getQuotaStorePath()).entries().map(entry => entry.scope); } catch { /* ignore */ }
          const items = [
            { value: "all", label: "all", description: "Clear every quota cooldown" },
            ...scopes.map(scope => ({ value: scope, label: scope, description: "Clear this quota scope" })),
          ].filter(cmd => cmd.value.startsWith(thirdPart))
            .map(cmd => ({ ...cmd, value: `${parts[0]} clear ${cmd.value}` }));
          return items.length > 0 ? items : null;
        }
        return null;
      }

      // Second level: reset targets ("reset " / "reset a")
      if (firstCmd === 'reset') {
        const secondPart = (parts[1] || '').toLowerCase();
        const currentConfig = getCurrentRouterConfig();
        const items = [
          { value: "all", label: "all", description: "Reset every model plus the auto chain" },
          { value: "auto", label: "auto", description: "Reset the auto chain" },
          ...(currentConfig.models || []).map(m => ({ value: m.id, label: m.id, description: `Reset router/${m.id}` })),
          ...(currentConfig.groups || []).map(g => ({ value: g.id, label: g.id, description: `Reset group router/${g.id} affinity` })),
        ];
        const filtered = items
          .filter(cmd => cmd.value.toLowerCase().startsWith(secondPart))
          .map(cmd => ({ ...cmd, value: `${parts[0]} ${cmd.value}` }));
        
        return filtered.length > 0 ? filtered : null;
      }
      
      return null;
    }),
    handler: async (args: string, ctx: any) => runWithSessionState(async () => {
      await routerHandler(args, ctx);
    }),
  });
  
  // Store handler reference for menu re-dispatch
  routerHandlerRef = async (args: string, ctx: any) => {
    await routerHandler(args, ctx);
  };
  
  debugLog("[pi-router] /router command registered");

}

/**
 * The provider/id quota scopes are derived from for a configured route entry: the
 * upstream model routing resolves (`route.model.provider` / `.id`), so probes and
 * diagnostics use the same key as routing (L2). Falls back to the entry's channel
 * and configured upstream id only when no model resolves (or resolution throws).
 */
function resolveQuotaModelForEntry(modelConfig: RouterModelConfig, routeEntry: RouterRouteEntry): Pick<PiModel, "provider" | "id"> & { routeKey: string } {
  const fallback = { provider: routeEntry.channel, id: routeEntry.upstreamModelId, routeKey: routeEntry.routeKey };
  return quotaFailOpen("route model lookup", fallback, () => {
    const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, getCachedModelMap(getRouterState().currentModelRegistry));
    return route?.model ? { provider: route.model.provider, id: route.model.id, routeKey: route.routeKey } : fallback;
  });
}

/** Configured routes (alias@routeKey) that a quota scope blocks, keyed as routing keys them (L2). */
function routesInQuotaScope(config: RouterConfig, scope: string): Array<{ modelId: string; routeKey: string }> {
  return routesInQuotaScopes(config, [scope]);
}

function routesInQuotaScopes(config: RouterConfig, scopes: string[]): Array<{ modelId: string; routeKey: string }> {
  const settings = getQuotaSettings(config);
  const routes: Array<{ modelId: string; routeKey: string }> = [];
  for (const model of config.models || []) {
    for (const entry of getModelRouteEntries(model)) {
      const upstream = resolveQuotaModelForEntry(model, entry);
      if (applicableScopes(upstream.provider, upstream.id, settings).some(s => scopes.includes(s))) routes.push({ modelId: model.id, routeKey: upstream.routeKey });
    }
  }
  return routes;
}

/** Lines for `/router quota` and the explain "Quota Cooldowns" section. */
function formatQuotaCooldownLines(config: RouterConfig): string[] {
  const quotaError = config.quota !== undefined ? resolveQuotaSettings(config.quota).error : undefined;
  if (quotaError) return [`  (disabled: invalid quota config: ${quotaError})`];
  const runtime = getQuotaRuntime(config);
  if (!runtime) return ["  (quota cooldowns disabled: quota.enabled=false)"];
  const now = Date.now();
  const entries = runtime.store.entries().sort((a, b) => a.scope.localeCompare(b.scope));
  if (!entries.length) return ["  (none)"];
  const lines: string[] = [];
  for (const entry of entries) {
    const state = runtime.store.scopeState(entry.scope, now, false);
    const status = state.state === "active"
      ? `blocked, ${Math.ceil((state.until - now) / 1000)}s remaining`
      : state.state === "expired" && state.probing
        ? "reset passed, probe in progress"
        : state.state === "expired"
          ? "reset passed, next request probes"
          : "reset passed (no probe needed)";
    lines.push(`  ${entry.scope}: ${status}`);
    lines.push(`    reason: ${entry.reason}${entry.claim ? `; window: ${entry.claim}` : ""}; source: ${entry.source}`);
    lines.push(`    until: ${formatLocalTime(state.state === "absent" ? entry.until : state.until)}; recorded: ${formatLocalTime(entry.recordedAt)}`);
    const routes = routesInQuotaScope(config, entry.scope);
    lines.push(`    blocks: ${routes.length ? routes.map(r => `${r.modelId}@${r.routeKey}`).join(", ") : "(no configured route)"}`);
  }
  return lines;
}

/**
 * `/router quota clear <scope|all>`: tombstones plus the alias cooldowns of routes in that scope (L-6).
 * The tombstones are shared with every process; alias cooldowns are in-memory, so only this
 * process's are removed (others expire on their own, at most `cooldownMs` later).
 */
function clearQuotaScopes(config: RouterConfig, target: string): { scopes: string[]; cooldownsCleared: number } {
  const runtime = getQuotaRuntime(config) ?? { store: getQuotaStore(getQuotaStorePath()), settings: getQuotaSettings(config) };
  const all = runtime.store.entries().map(entry => entry.scope);
  const scopes = target === "all" ? all : all.filter(scope => scope === target);
  if (!scopes.length) return { scopes: [], cooldownsCleared: 0 };
  runtime.store.tombstone(scopes);
  let cooldownsCleared = 0;
  for (const scope of scopes) {
    for (const route of routesInQuotaScope(config, scope)) {
      if (getRouterState().cooldowns.delete(getRouteStateKey(route.modelId, route.routeKey))) cooldownsCleared++;
    }
  }
  return { scopes, cooldownsCleared };
}

/**
 * Router command handler implementation
 */
async function routerHandler(args: string, ctx: any): Promise<void> {
  const config = refreshConfigFromDisk();
  const trimmedArgs = args.trim();
  
  // If no args provided, show interactive menu
  if (!trimmedArgs) {
    await showRouterMenu(ctx, config);
    return;
  }
  
  const parts = trimmedArgs.toLowerCase().split(/\s+/);
  const subcommand = parts[0];
  
  // Config commands with shortcut support
  if (subcommand === "config" || subcommand === "c") {
    const configSubcmd = parts[1];
    
    // If no sub-command, show config menu
    if (!configSubcmd) {
      await showConfigMenu(ctx, config);
      return;
    }
    
    // Match shortcuts
    const matchedSubcmd = matchConfigSubcommand(configSubcmd);
    
    if (matchedSubcmd === "wizard") {
      // Run configuration wizard
      await runConfigWizard(
        ctx,
        () => getConfigurableModels(ctx.modelRegistry, true),
        groupModelsByChannels,
        saveConfig,
        () => calculateSyncSourceHash(true),
        getModelsJsonPath,
        config,
      );
    } else if (matchedSubcmd === "order") {
      await runConfigOrderWizard(
        ctx,
        config,
        () => getConfigurableModels(ctx.modelRegistry, true),
        saveConfig,
      );
    } else if (matchedSubcmd === "show") {
      // Show current configuration
      showCurrentConfig(ctx, config);
    } else if (matchedSubcmd === "reset") {
      // Reset to default configuration
      const confirmed = await confirmReset(ctx);
      if (confirmed) {
        resetConfig();
        ctx.ui.notify("Config reset to defaults\n\nRun /router config wizard to reconfigure", "info");
      }
    } else {
      // Unknown config subcommand, show config menu
      await showConfigMenu(ctx, config);
    }
  } else if (subcommand === "status") {
    const modelCount = config.models?.length ?? 0;
    const strategy = config.strategy ?? "channelFirst";
    ctx.ui.notify(
      `pi-router status\n\n` +
      `Strategy: ${strategy}\n` +
      `Configured models: ${modelCount}\n` +
      `Auto-sync: ${config.autoSync !== false ? "enabled" : "disabled"}`,
      "info"
    );
  } else if (subcommand === "list") {
    const models = config.models || [];
    if (models.length === 0) {
      ctx.ui.notify("No models configured. Run '/router sync' to auto-discover.", "info");
    } else {
      const lines = models.map(m => `  ${m.id}: ${getModelRouteEntries(m).map(route => route.label).join(", ")}`);
      ctx.ui.notify(
        `Configured models (${models.length}):\n\n` + lines.join("\n"),
        "info"
      );
    }
  } else if (subcommand === "explain") {
    // Show failure history and router state
    const lines: string[] = ["Router State:", ""];
    
    // Active channels
    lines.push("Active Channels:");
    if (getRouterState().activeChannels.size === 0) {
      lines.push("  (none)");
    } else {
      for (const [modelId, channel] of getRouterState().activeChannels.entries()) {
        lines.push(`  ${modelId} \u2192 ${channel}`);
      }
    }
    lines.push("");
    
    // Provider quota scopes (shared across aliases and processes)
    lines.push("Quota Cooldowns:");
    lines.push(...formatQuotaCooldownLines(config));
    lines.push("");

    // Cooldowns
    lines.push("Active Cooldowns:");
    const now = Date.now();
    let cooldownCount = 0;
    for (const [key, endTime] of getRouterState().cooldowns.entries()) {
      if (endTime > now) {
        const remainingMs = endTime - now;
        lines.push(`  ${key}: ${Math.ceil(remainingMs / 1000)}s remaining`);
        cooldownCount++;
      }
    }
    if (cooldownCount === 0) {
      lines.push("  (none)");
    }
    lines.push("");
    
    // Recent failures
    lines.push("Recent Failures (last 10):");
    let totalFailures = 0;
    for (const [modelId, failures] of getRouterState().lastFailures.entries()) {
      const recent = failures.slice(-10);
      for (const f of recent) if (f.classification) lines.push(`  ${modelId}@${f.channel}: ${f.classification.kind}; retryable=${f.classification.retryable}; retryAt=${f.classification.retryAt !== undefined ? formatLocalTime(f.classification.retryAt) : 'unknown'}${f.quotaScope ? `; quota scope=${f.quotaScope}` : ''}`);
      totalFailures += recent.length;
      recent.forEach(f => {
        const ago = Math.floor((now - f.timestamp) / 1000);
        lines.push(`  ${modelId}@${f.channel} (${ago}s ago): ${formatUserFacingFailure(f.error)}`);
      });
    }
    if (totalFailures === 0) {
      lines.push("  (none)");
    }
    lines.push("");
    
    // Latency stats
    lines.push("Channel Latency (avg last 10):");
    let latencyCount = 0;
    for (const [key, records] of getLatencyTracker().records.entries()) {
      if (records.length > 0) {
        const avg = records.reduce((sum, r) => sum + r.latencyMs, 0) / records.length;
        lines.push(`  ${key}: ${avg.toFixed(0)}ms (${records.length} samples)`);
        latencyCount++;
      }
    }
    if (latencyCount === 0) {
      lines.push("  (no data yet)");
    }
    lines.push("");
    
    // Health status
    lines.push("Channel Health:");
    let healthCount = 0;
    for (const [key, status] of getHealthChecker().status.entries()) {
      const statusStr = status.healthy ? "healthy" : "unhealthy";
      const failStr = status.consecutiveFailures > 0 ? ` (${status.consecutiveFailures} failures)` : "";
      const ago = Math.floor((now - status.lastCheck) / 1000);
      lines.push(`  ${key}: ${statusStr}${failStr} (checked ${ago}s ago)`);
      healthCount++;
    }
    if (healthCount === 0) {
      lines.push("  (no data yet)");
    }
    lines.push("");
    
    // Circuit breaker status
    lines.push("Circuit Breakers:");
    let circuitCount = 0;
    for (const [key, status] of getCircuitBreaker().circuits.entries()) {
      if (status.state !== "closed") {
        const retryIn = status.nextRetryTime > now ? Math.ceil((status.nextRetryTime - now) / 1000) : 0;
        lines.push(`  ${key}: ${status.state} (${status.failureCount} failures, retry in ${retryIn}s)`);
        circuitCount++;
      }
    }
    if (circuitCount === 0) {
      lines.push("  (all circuits closed)");
    }
    
    // Debug logging status (where the raw diagnostics live)
    lines.push("Debug Logging:");
    lines.push(`  debug: ${config.debug ? "enabled" : "disabled"} (set "debug": true in ${getRouterConfigPath()}, then /reload)`);
    lines.push(`  logDir: ${resolveLogDir(config.logDir)}`);
    if (config.debug) {
      lines.push("  log file: router-<date>.log under logDir (sanitized per-attempt errors + latencies)");
    }
    ctx.ui.notify(lines.join("\n"), "info");
  } else if (subcommand === "quota") {
    const rawParts = trimmedArgs.split(/\s+/);
    if (parts[1] === "clear") {
      const target = rawParts[2];
      if (!target) {
        ctx.ui.notify("Usage: /router quota clear <scope|all>\nRun /router quota to list scopes.", "info");
        return;
      }
      const result = clearQuotaScopes(config, target === "ALL" ? "all" : target);
      ctx.ui.notify(result.scopes.length
        ? `Quota cooldowns cleared: ${result.scopes.join(", ")}\nAlias cooldowns removed (this process only): ${result.cooldownsCleared}`
        : `No quota cooldown matches "${target}". Run /router quota to list scopes.`, "info");
      return;
    }
    const lines = ["Quota Cooldowns:", ...formatQuotaCooldownLines(config), "", `Store: ${getQuotaStorePath()}`,
      "Run '/router quota clear <scope>' (or 'all') to lift one early."];
    ctx.ui.notify(lines.join("\n"), "info");
  } else if (subcommand === "decisions") {
    // Show recent routing decisions
    const decisions = getRecentDecisions(20);
    const lines: string[] = ["Recent Routing Decisions (last 20):", ""];
    
    if (decisions.length === 0) {
      lines.push("  (no decisions yet)");
    } else {
      const now = Date.now();
      decisions.forEach(d => {
        const ago = Math.floor((now - d.timestamp) / 1000);
        const fallbackStr = d.fallbackUsed ? ` -> ${d.fallbackModel}` : "";
        const latencyStr = d.latencyMs ? ` (${d.latencyMs}ms)` : "";
        lines.push(`  ${d.modelId} -> ${d.selectedChannel}${fallbackStr}${latencyStr} (${ago}s ago)`);
        lines.push(`    Strategy: ${d.sortStrategy} | ${d.reason}`);
        if (d.attemptedChannels.length > 1) {
          lines.push(`    Tried: ${d.attemptedChannels.join(" -> ")}`);
        }
      });
    }
    
    ctx.ui.notify(lines.join("\n"), "info");
  } else if (subcommand === "probes") {
    // Show health probe results
    if (!getHealthProber().enabled) {
      ctx.ui.notify("Health probes are disabled (safe default).\n\nIf you enable them, pi-router will periodically send real requests to configured models and may incur extra usage/costs.\n\nTo enable, add to config:\n{\n  \"healthProbe\": {\n    \"enabled\": true,\n    \"intervalMs\": 600000\n  }\n}", "info");
      return;
    }
    
    const probes = getHealthProbeResults();
    const lines: string[] = [
      `Background Health Probes (interval: ${Math.floor(getHealthProber().intervalMs / 1000)}s):`,
      "Note: probes are real model requests and may create extra usage/costs.",
      ""
    ];
    
    if (probes.length === 0) {
      lines.push("  (no probes yet)");
    } else {
      const now = Date.now();
      probes.forEach(p => {
        const ago = Math.floor((now - p.timestamp) / 1000);
        const status = p.success ? "success" : "failed";
        const latencyStr = p.latencyMs ? ` (${p.latencyMs}ms)` : "";
        const errorStr = p.error ? ` - ${formatUserFacingFailure(p.error)}` : "";
        lines.push(`  ${p.channel}: ${status}${latencyStr} (${ago}s ago)${errorStr}`);
      });
    }
    
    ctx.ui.notify(lines.join("\n"), "info");
  } else if (subcommand === "pricing") {
    // Show pricing for all configured models
    const models = config.models || [];
    const lines: string[] = ["Channel Pricing (USD per 1M tokens):", ""];
    
    if (models.length === 0) {
      lines.push("  No models configured.");
    } else {
      for (const model of models) {
        lines.push(`${model.id}:`);
        
        for (const channel of model.channels) {
          const pricing = getChannelPricing(model.id, channel);
          
          if (!pricing) {
            lines.push(`  ${channel}: (no pricing data)`);
          } else if (pricing.input === 0 && pricing.output === 0) {
            lines.push(`  ${channel}: FREE (self-hosted)`);
          } else {
            const multiplier = CHANNEL_PRICING_MULTIPLIERS[channel] ?? 1.0;
            const markupStr = multiplier === 1.0 ? "" : ` (${multiplier}x)`;
            lines.push(`  ${channel}: in=$${pricing.input.toFixed(2)} out=$${pricing.output.toFixed(2)}${markupStr}`);
          }
        }
        
        lines.push("");
      }
      
      lines.push("Example cost (1000 in, 500 out tokens):");
      for (const model of models) {
        lines.push(`${model.id}:`);
        for (const channel of model.channels) {
          const cost = estimateRequestCost(model.id, channel, 1000, 500);
          const costStr = cost === 0 ? "FREE" : `$${cost.toFixed(6)}`;
          lines.push(`  ${channel}: ${costStr}`);
        }
        lines.push("");
      }
    }
    
    ctx.ui.notify(lines.join("\n"), "info");
  } else if (subcommand === "sync") {
    const syncParts = trimmedArgs.split(/\s+/);
    const action = syncParts[1]?.toLowerCase();
    
    if (action === "accept") {
      // Stage edits: a rejected group reference must not mutate the last good config.
      const config = structuredClone(getCurrentRouterConfig());
      // Apply changes
      const currentModels = getSyncModels();
      const diff = detectModelChanges(config, currentModels);
      
      // Remove deleted models
      if (config.models) {
        config.models = config.models.filter(m => 
          config.groups?.some(g => g.members.includes(`router/${m.id}`)) || !diff.removed.some(r => r.id === m.id)
        );
      } else {
        config.models = [];
      }
      
      const currentGroups = groupModelsByChannelsWithAliases(currentModels, config);

      // Add new models
      for (const added of diff.added) {
        if (config.groups?.some(g => g.id === added.id)) {
          ctx.ui.notify(`Sync skipped router/${added.id}: reserved group name`, 'warning');
          continue;
        }
        const group = currentGroups.get(added.id);
        config.models.push(group
          ? createRouterModelConfigFromGroup(added.id, group)
          : { id: added.id, channels: added.channels }
        );
      }
      
      // Update modified models
      for (const modified of diff.modified) {
        const model = config.models.find(m => m.id === modified.id);
        const group = currentGroups.get(modified.id);
        if (model && group) {
          const existingRoutes = getModelRouteEntries(model);
          const groupRoutes = group.routes.map(route => ({
            channel: route.channel,
            upstreamModelId: route.model || model.id,
          }));
          const currentSignatures = new Set(groupRoutes.map(route => `${route.channel}\u0000${route.upstreamModelId}`));
          const mergedRoutes = [
            ...existingRoutes
              .filter(route => currentSignatures.has(`${route.channel}\u0000${route.upstreamModelId}`))
              .map(route => ({ channel: route.channel, upstreamModelId: route.upstreamModelId })),
            ...groupRoutes,
          ];
          const serialized = serializeRouteEntriesForConfig(model.id, mergedRoutes);
          model.channels = serialized.channels;
          if (serialized.modelByChannel) model.modelByChannel = serialized.modelByChannel;
          else delete model.modelByChannel;
          if (serialized.routes) model.routes = serialized.routes;
          else delete model.routes;
          model.aliases = [...new Set([...(model.aliases || []), ...group.aliases])];
          if (model.aliases.length === 0) {
            delete model.aliases;
          }
        }
      }
      
      // Update sync hash
      const modelsJsonHash = calculateSyncSourceHash(true);
      config.lastSyncHash = modelsJsonHash;
      
      saveConfig(config);
      
      ctx.ui.notify(
        `Config updated successfully!\n\n` +
        `Added: ${diff.added.length}\n` +
        `Removed: ${diff.removed.length}\n` +
        `Modified: ${diff.modified.length}\n\n` +
        `Run '/reload' to apply changes`,
        "info"
      );
    } else {
      // Show diff
      const currentModels = getSyncModels();
      const diff = detectModelChanges(config, currentModels);
      const hasChanges = diff.added.length > 0 || diff.removed.length > 0 || diff.modified.length > 0;
      
      if (!hasChanges) {
        ctx.ui.notify("No changes detected in models.json", "info");
      } else {
        const lines: string[] = [];
        
        if (diff.added.length > 0) {
          lines.push(`Added (${diff.added.length}):`);
          diff.added.forEach(m => lines.push(`  + ${m.id}: ${m.channels.join(", ")}`));
          lines.push("");
        }
        
        if (diff.removed.length > 0) {
          lines.push(`Removed (${diff.removed.length}):`);
          diff.removed.forEach(m => lines.push(`  - ${m.id}: ${m.channels.join(", ")}`));
          lines.push("");
        }
        
        if (diff.modified.length > 0) {
          lines.push(`Modified (${diff.modified.length}):`);
          diff.modified.forEach(m => {
            lines.push(`  ~ ${m.id}:`);
            if (m.channelsAdded.length > 0) {
              lines.push(`    + ${m.channelsAdded.join(", ")}`);
            }
            if (m.channelsRemoved.length > 0) {
              lines.push(`    - ${m.channelsRemoved.join(", ")}`);
            }
            if (m.propsChanged.length > 0) {
              lines.push(`    props: ${m.propsChanged.join(", ")}`);
            }
          });
        }
        
        lines.push("");
        lines.push("Run '/router sync accept' to apply changes");
        
        ctx.ui.notify(lines.join("\n"), "info");
      }
    }
  } else if (subcommand === "diff") {
    const currentModels = getSyncModels();
    const currentGroups = groupModelsByChannelsWithAliases(currentModels, config);
    const configModels = config.models || [];
    
    const lines: string[] = ["Config vs models.json:", ""];
    
    lines.push(`Config: ${configModels.length} models`);
    lines.push(`models.json: ${currentGroups.size} unique model IDs`);
    lines.push("");
    lines.push("Run '/router sync' to see detailed changes");
    
    ctx.ui.notify(lines.join("\n"), "info");
  } else if (subcommand === "sticky") {
    const stickyArg = parts[1];
    
    if (stickyArg === "clear") {
      const targetModel = parts[2];
      if (targetModel) {
        // Clear specific model's sticky
        if (config.stickyRecords?.[targetModel]) {
          delete config.stickyRecords[targetModel];
          saveConfig(config);
          ctx.ui.notify(`Sticky record cleared for ${targetModel}`, "info");
        } else {
          ctx.ui.notify(`No sticky record found for ${targetModel}`, "info");
        }
      } else {
        // Clear all sticky records
        config.stickyRecords = {};
        saveConfig(config);
        ctx.ui.notify("All sticky records cleared.\nNext request will route from the beginning.", "info");
      }
    } else {
      // Show sticky status
      const records = config.stickyRecords || {};
      const keys = Object.keys(records);
      
      if (keys.length === 0) {
        ctx.ui.notify("No sticky records.\nRouting will start from the beginning of the chain.", "info");
      } else {
        const lines: string[] = ["Sticky Routing Records:", ""];
        const now = Date.now();
        
        for (const key of keys) {
          const rec = records[key];
          const ago = Math.floor((now - rec.lastSuccess) / 1000);
          lines.push(`  ${key}:`);
          lines.push(`    Route: ${rec.modelId}@${rec.channel}`);
          lines.push(`    Success count: ${rec.successCount}`);
          lines.push(`    Last success: ${ago}s ago`);
          lines.push("");
        }
        
        lines.push("Run '/router sticky clear' to reset all");
        lines.push("Run '/router sticky clear <modelId>' to reset specific");
        
        ctx.ui.notify(lines.join("\n"), "info");
      }
    }
  } else if (subcommand === "reset") {
    // Reset the routing pointer (sticky + active channel + cooldowns +
    // circuits + failure history) so the next request starts at chain
    // index 0. Sticky state is persisted, so this survives /reload.
    const target = parts[1];
    const result = resetRoutingPointer(config, target);
    const lines: string[] = ["Router Pointer Reset:", ""];
    lines.push(`  Scope: ${result.scope}`);
    lines.push(`  Sticky records cleared: ${result.stickyCleared.length > 0 ? result.stickyCleared.join(", ") : "(none)"}`);
    lines.push(`  Active channels cleared: ${result.activeChannelsCleared}`);
    lines.push(`  Cooldowns removed: ${result.cooldownsCleared}`);
    lines.push(`  Health status reset: ${result.healthReset}`);
    lines.push(`  Circuit breakers reset: ${result.circuitsReset}`);
    lines.push(`  Failure history cleared: ${result.failuresCleared} entries`);
    lines.push(`  Quota cooldowns cleared: ${result.quotaCleared}${result.quotaScopesCleared.length ? ` (${result.quotaScopesCleared.join(", ")})` : ""}`);
    if (result.quotaScopesCleared.length && result.scope !== "all") {
      lines.push(`  note: quota scopes are shared; they are lifted for every alias on them and in every pi process`);
    }
    if (target && target !== "all" && target !== "auto" && !(config.models || []).some(m => m.id === target)) {
      lines.push(`  note: "${target}" is not a configured model id. Configured: ${(config.models || []).map(m => m.id).join(", ") || "(none)"}`);
    }
    lines.push("");
    lines.push("Next request will start at chain index 0.");
    ctx.ui.notify(lines.join("\n"), "info");
  } else if (subcommand === "debug-footer" || subcommand === "df") {
    // Debug footer display status
    const status = getRouterState().lastStatusUpdate;
    const lines: string[] = ["Footer Debug Information", "━".repeat(40), ""];

    // Router state
    lines.push("Router State:");
    if (status) {
      lines.push(`  modelId: ${status.modelId}`);
      lines.push(`  channel: ${status.channel}`);
      lines.push(`  actualModelId: ${status.actualModelId || "(none)"}`);
      lines.push(`  phase: ${status.phase}`);
      lines.push(`  attemptedChannels: ${status.attemptedChannels?.join(" -> ") || "(none)"}`);
      if (status.error) {
        lines.push(`  error: ${formatUserFacingFailure(status.error)}`);
      }
      lines.push(`  timestamp: ${new Date(status.timestamp).toISOString()}`);
    } else {
      lines.push("  (no status recorded yet)");
    }
    lines.push("");

    // Current context
    lines.push("Current Context:");
    lines.push(`  model.provider: ${ctx.model?.provider || "(none)"}`);
    lines.push(`  model.id: ${ctx.model?.id || "(none)"}`);
    lines.push("");

    // Extension footer bookkeeping
    lines.push("Footer Bookkeeping:");
    lines.push(`  customFooterInstalled: ${getRouterState().customFooterInstalled ? "yes" : "no"}`);
    lines.push(`  customFooterEnabled: ${getRouterState().customFooterEnabled ? "yes" : "no"}`);
    lines.push(`  footerStatusLineEnabled: ${getRouterState().footerStatusLineEnabled ? "yes" : "no"}`);
    lines.push(`  currentUi: ${getRouterState().currentUi ? (typeof getRouterState().currentUi.setFooter === "function" ? "present (setFooter ok)" : "present (no setFooter)") : "(none)"}`);
    lines.push(`  currentModelProvider: ${getRouterState().currentModelProvider || "(none)"}`);
    lines.push(`  currentSessionManager: ${getRouterState().currentSessionManager ? "present" : "(none)"}`);
    lines.push(`  currentGetContextUsage: ${getRouterState().currentGetContextUsage ? "present" : "(none)"}`);
    lines.push(`  currentModelRegistry: ${getRouterState().currentModelRegistry ? "present" : "(none)"}`);
    lines.push("");

    // Expected footer
    if (status && ctx.model?.provider === "router") {
      lines.push("Expected Footer:");
      lines.push(`  ${formatFooterStatus({ fg: (_name: string, text: string) => text }, status)}`);
      lines.push("");
      lines.push("Status: ✓ Footer should be displayed");
    } else {
      lines.push("Expected Footer:");
      lines.push("  (not displayed)");
      lines.push("");
      if (!status) {
        lines.push("Status: ✗ No routing has occurred yet");
      } else if (ctx.model?.provider !== "router") {
        lines.push("Status: ✗ Current model is not a router model");
        lines.push(`  Current provider: ${ctx.model?.provider}`);
      }
    }

    ctx.ui.notify(lines.join("\n"), "info");
  } else {
    ctx.ui.notify(
      "pi-router v0.4.0\n\n" +
      "Commands:\n" +
      "  /router config    - Configuration management\n" +
      "  /router status    - Show router status\n" +
      "  /router list      - List configured models\n" +
      "  /router explain   - Show failures, latency, health\n" +
      "  /router quota     - Show/clear provider quota cooldowns\n" +
      "  /router decisions - Show recent routing decisions\n" +
      "  /router probes    - Show background health probes\n" +
      "  /router pricing   - Show per-channel pricing\n" +
      "  /router sync      - Check models.json changes\n" +
      "  /router diff      - Preview config differences\n" +
      "  /router sticky    - View/clear sticky routing records\n" +
      "\nTip: Run /router without args to open interactive menu",
      "info"
    );
  }
}

/**
 * Generate context summary for model switching
 * 
 * @param messages - Conversation history
 * @param fromModel - Source model that failed
 * @param toModel - Target fallback model
 * @param summaryModel - Model to use for generating summary (defaults to target model when not configured)
 * @param promptTemplate - Custom summary prompt
 * @param summaryMaxTokens - Target upper bound for summary output size
 */
async function generateContextSummary(
  messages: any[],
  fromModel: PiModel,
  toModel: PiModel,
  summaryModel: PiModel,
  promptTemplate: string,
  summaryMaxTokens: number,
  config?: RouterConfig
): Promise<SummaryResult> {
  // Build conversation context (outside try block so it's accessible in catch)
  const conversationText = messages
    .map((m, idx) => {
      const role = m.role || "unknown";
      const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      return `[${idx + 1}] ${role}: ${content}`;
    })
    .join("\n\n");
  
  const summaryPrompt = `${promptTemplate}

Keep the final summary under approximately ${summaryMaxTokens} tokens unless preserving a critical detail requires less compression.

---

Conversation to summarize:

${conversationText}

---

Provide the summary now:`;
  
  try {
    debugLog("[pi-router] Generating context summary...");
    debugLog(`[pi-router] From: ${fromModel.id}@${fromModel.provider}`);
    debugLog(`[pi-router] To: ${toModel.id}@${toModel.provider}`);
    debugLog(`[pi-router] Using summary model: ${summaryModel.id}@${summaryModel.provider}`);

    const summaryContext: Context = {
      messages: [
        {
          role: "user",
          content: summaryPrompt,
          timestamp: Date.now(),
        },
      ],
    };

    const result = await generateSummaryWithModel(summaryModel, summaryPrompt, summaryMaxTokens, config, summaryContext);
    debugLog(`[pi-router] Summary generated: ${result.summary?.length || 0} chars, ${result.tokensUsed || 0} tokens`);
    return result;
  } catch (err) {
    debugLog("[pi-router] Failed to generate summary with summaryModel:", err);

    const isSameAsTarget = summaryModel.id === toModel.id && summaryModel.provider === toModel.provider;
    if (!isSameAsTarget) {
      debugLog("[pi-router] Trying fallback: use target model for summary...");
      
      // Fallback strategy 1: Try using the target model (toModel) itself
      try {
        const targetModelResult = await generateSummaryWithModel(toModel, summaryPrompt, summaryMaxTokens, config);
        debugLog(`[pi-router] Summary generated with target model: ${targetModelResult.summary?.length || 0} chars`);
        return targetModelResult;
      } catch (fallbackErr) {
        debugLog("[pi-router] Target model also failed:", fallbackErr);
      }
    }

    debugLog("[pi-router] Using simple text-based summary (no AI)...");
    
    // Fallback strategy 2: Simple text-based summary (no AI required)
    const simpleSummary = generateSimpleTextSummary(messages, fromModel, toModel);
    
    return {
      success: false,
      summary: simpleSummary,
      tokensUsed: 0,
      error: String(err),
    };
  }
}

async function collectTextResponseFromModel(
  model: PiModel,
  context: Context,
  maxTokens: number,
  config?: RouterConfig
): Promise<{ text: string; tokensUsed: number }> {
  const requestOptions: SimpleStreamOptions | undefined = maxTokens > 0
    ? { maxTokens }
    : undefined;
  const stream = forwardToProvider(model, context, requestOptions, config, undefined, false);

  let text = "";
  let tokensUsed = 0;

  for await (const event of stream) {
    const failure = getStreamEventFailure(event);
    if (failure) {
      throw new Error(failure);
    }

    if (event.type === "text_delta") {
      text += event.delta;
    } else if (event.type === "text_end" && !text && event.content) {
      text += event.content;
    } else if (event.type === "done") {
      const usage = event.message?.usage;
      tokensUsed = usage?.output ?? usage?.totalTokens ?? Math.ceil(text.length / 4);
    }
  }

  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Summary generation returned empty response");
  }

  return {
    text: trimmed,
    tokensUsed: tokensUsed || Math.ceil(trimmed.length / 4),
  };
}

/**
 * Helper function to generate summary using a specific model
 */
async function generateSummaryWithModel(
  model: PiModel,
  summaryPrompt: string,
  summaryMaxTokens: number,
  config?: RouterConfig,
  summaryContext?: Context,
): Promise<SummaryResult> {
  const context = summaryContext || {
    messages: [
      {
        role: "user",
        content: summaryPrompt,
        timestamp: Date.now(),
      },
    ],
  };

  const result = await collectTextResponseFromModel(model, context, summaryMaxTokens, config);

  return {
    success: true,
    summary: result.text,
    tokensUsed: result.tokensUsed,
  };
}

/**
 * Generate simple text-based summary (no AI required)
 * 
 * This is the ultimate fallback when no AI model is available.
 * Extracts key information from the conversation without using AI.
 */
function estimateContextTokens(context: any): number {
  const systemPrompt = typeof context?.systemPrompt === "string" ? context.systemPrompt :
    context?.messages?.[0]?.role === "system" ? JSON.stringify(context.messages[0].content) : "";
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  const raw = [
    systemPrompt,
    ...messages.map((m: any) => {
      const role = m?.role || "unknown";
      const content = typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");
      return `${role}: ${content}`;
    }),
  ].join("\n\n");

  return Math.ceil(raw.length / 4);
}

function shouldSummarizeForTarget(context: any, targetModel: PiModel): boolean {
  const targetWindow = targetModel.contextWindow || 0;
  if (targetWindow <= 0) {
    return true;
  }
  return estimateContextTokens(context) > targetWindow;
}

function generateSimpleTextSummary(
  messages: any[],
  fromModel: PiModel,
  toModel: PiModel
): string {
  const userMessages = messages.filter(m => m.role === "user");
  const assistantMessages = messages.filter(m => m.role === "assistant");
  
  // Extract last user message (current task)
  const lastUserMessage = userMessages[userMessages.length - 1];
  const lastUserContent = lastUserMessage
    ? (typeof lastUserMessage.content === "string"
        ? lastUserMessage.content
        : JSON.stringify(lastUserMessage.content))
    : "(no user message)";
  
  // Truncate if too long
  const truncatedContent = lastUserContent.length > 500
    ? lastUserContent.substring(0, 500) + "..."
    : lastUserContent;
  
  // Build simple summary
  const lines = [
    "[Context Transfer Summary - Simple Mode]",
    "",
    `Switching from: ${fromModel.id}@${fromModel.provider}`,
    `Switching to: ${toModel.id}@${toModel.provider}`,
    `Conversation: ${messages.length} messages (${userMessages.length} user, ${assistantMessages.length} assistant)`,
    "",
    "Latest user request:",
    truncatedContent,
    "",
    "Note: AI-powered summary unavailable. This is a basic text extraction.",
  ];
  
  return lines.join("\n");
}

/**
 * Sanitize context for model switch
 * 
 * @param context - Original context
 * @param fromModel - Source model
 * @param toModel - Target model
 * @param transferStrategy - How to transfer context
 * @param summary - Generated summary (if strategy is 'summary')
 */
function sanitizeContextForSwitch(
  context: any,
  fromModel: PiModel,
  toModel: PiModel,
  transferStrategy: ContextTransferStrategy,
  summary?: string
): any {
  const sanitized = { ...context };
  
  // Strategy: none - minimal context, just system prompt
  if (transferStrategy === "none") {
    const system = context.messages?.[0]?.role === "system" ? context.messages[0] : undefined;
    sanitized.messages = system ? [system] : [];
    if (summary && system) {
      sanitized.messages = [{ ...system, content: `${typeof system.content === "string" ? system.content : JSON.stringify(system.content)}

[Model switched: ${fromModel.id} → ${toModel.id}]
${summary}` }];
    }
    return sanitized;
  }
  
  // Strategy: summary - replace conversation with summary
  if (transferStrategy === "summary" && summary) {
    sanitized.messages = [
      ...(context.messages?.[0]?.role === "system" ? [context.messages[0]] : []),
      {
        role: "user",
        content: summary,
      },
    ];
    return sanitized;
  }
  
  // Strategy: full - transfer all messages (default)
  // But still need to handle compat differences
  
  // 1. Handle context window constraints
  if (toModel.contextWindow && fromModel.contextWindow) {
    if (toModel.contextWindow < fromModel.contextWindow) {
      // Truncate to fit target model
      const ratio = toModel.contextWindow / fromModel.contextWindow;
      const keepCount = Math.floor((sanitized.messages?.length || 0) * ratio);
      if (sanitized.messages && sanitized.messages.length > keepCount) {
        const system = sanitized.messages[0]?.role === "system" ? sanitized.messages[0] : undefined;
        sanitized.messages = [...(system ? [system] : []), ...sanitized.messages.slice(-Math.max(1, keepCount))];
        debugLog(`[pi-router] Truncated context: ${sanitized.messages.length} messages kept`);
      }
    }
  }
  
  // 2. Handle developer role compatibility
  if (sanitized.messages && !toModel.compat?.supportsDeveloperRole) {
    sanitized.messages = sanitized.messages.map((m: any) => {
      if (m.role === "developer") {
        return { ...m, role: "system" };
      }
      return m;
    });
  }
  
  // 3. Handle reasoning/thinking compatibility
  if (fromModel.reasoning && !toModel.reasoning) {
    // Remove thinking-related fields
    delete sanitized.thinkingLevel;
    delete sanitized.thinkingLevelMap;
  }
  
  return sanitized;
}

/**
 * Router state for tracking active channels and cooldowns
 */
type RouterStatusPhase = "trying" | "success" | "failed" | "fallback" | "aborted";

type RouterState = {
  allowance: AllowanceStore;
  affinity: RouteAffinity;
  budgets: WeakMap<AssistantMessageEventStream, FailoverBudget>;
  activeChannels: Map<string, string>;  // modelId -> current active routeKey
  /** Legacy alias pin -> quota scope that displaced it (lives and dies with activeChannels entries). */
  pinDisplacedBy: Map<string, string>;
  cooldowns: Map<string, number>;  // "modelId@routeKey" -> cooldown end timestamp
  lastFailures: Map<string, { channel: string; error: string; timestamp: number; classification?: FailureClassification; quotaScope?: string }[]>;  // modelId -> failure history
  currentRouterConfig: RouterConfig | null;
  configFileMtimeMs: number | null;
  autoSyncChecked: boolean;
  autoSyncConfig: RouterConfig | null;
  cachedModelMap: Map<string, PiModel> | null;
  cachedModelMapTimestamp: number;
  cachedModelMapRegistryRef: any;
  cachedModelMapModelsMtime: number | null;
  cachedModelMapAuthMtime: number | null;
  currentUi?: any;
  currentTheme?: any;
  currentModel?: any;
  currentModelProvider?: string;
  currentThinkingLevel?: string;
  currentSessionManager?: any;
  currentSessionHash?: string;
  currentRouterModelId?: string;
  currentGetContextUsage?: (() => { tokens: number | null; contextWindow: number; percent: number | null } | undefined);
  currentModelRegistry?: any;
  customFooterInstalled?: boolean;
  customFooterEnabled?: boolean;
  footerStatusLineEnabled?: boolean;
  lastStatusUpdate?: {
    modelId: string;           // router model ID (e.g., "claude-fable-5" or "auto")
    channel: string;           // actual channel used (e.g., "lan")
    actualModelId?: string;    // actual upstream model ID when it differs or auto/fallback mode is active
    api?: string;
    phase: RouterStatusPhase;
    attemptedChannels?: string[];
    error?: string;
    timestamp: number;
  };  // last active routing info
  activeRouteSnapshots: Map<string, PiRouteSnapshot>; // route key -> latest route snapshot
  routeListeners: Set<(event: PiRouteSnapshot) => void>;
  unregisterRoutingAdapter?: () => void;
  stickyPersistTimer: NodeJS.Timeout | null;
  healthProbeCostWarningShown: boolean;
  latencyTracker: LatencyTracker;
  healthChecker: HealthChecker;
  circuitBreaker: CircuitBreaker;
  decisionLogger: DecisionLogger;
  healthProber: {
    enabled: boolean;
    intervalMs: number;
    timeoutMs: number;
    probeMessage: string;
    timers: Map<string, NodeJS.Timeout>;
    initialTimers: Set<NodeJS.Timeout>;
    inFlight: Set<string>;
    lastProbe: Map<string, HealthProbeResult>;
  };
};

function createRouterState(): RouterState {
  return {
    allowance: new AllowanceStore(),
    affinity: new RouteAffinity(),
    budgets: new WeakMap(),
    activeChannels: new Map(),
    pinDisplacedBy: new Map(),
    cooldowns: new Map(),
    lastFailures: new Map(),
    currentRouterConfig: null,
    configFileMtimeMs: null,
    autoSyncChecked: false,
    autoSyncConfig: null,
    cachedModelMap: null,
    cachedModelMapTimestamp: 0,
    cachedModelMapRegistryRef: null,
    cachedModelMapModelsMtime: null,
    cachedModelMapAuthMtime: null,
    activeRouteSnapshots: new Map(),
    routeListeners: new Set(),
    stickyPersistTimer: null,
    healthProbeCostWarningShown: false,
    latencyTracker: { records: new Map(), maxRecords: 10 },
    healthChecker: { status: new Map(), intervalMs: 60000, enabled: false },
    circuitBreaker: { circuits: new Map(), failureThreshold: 5, resetTimeoutMs: 120000, enabled: true },
    decisionLogger: { decisions: [], maxDecisions: 50, enabled: true },
    healthProber: {
      enabled: false,
      intervalMs: 5 * 60 * 1000,
      timeoutMs: 10 * 1000,
      probeMessage: "Red, green, yellow — just tell me which color you like best.",
      timers: new Map(),
      initialTimers: new Set(),
      inFlight: new Set(),
      lastProbe: new Map(),
    },
  };
}

let fallbackRouterState = createRouterState();
const routerStateStorage = new AsyncLocalStorage<RouterState>();

function getRouterState(): RouterState {
  return routerStateStorage.getStore() || fallbackRouterState;
}

// ---------------------------------------------------------------------------
// Quota cooldowns (issue #13): shared, file-backed, account/family/model scoped.
// ---------------------------------------------------------------------------

let quotaStorePathOverride: string | null = null;
const quotaSettingsCache = new WeakMap<object, QuotaSettings>();
/** Per-attempt response stash, keyed by the stream forwardToProvider returns. */
const quotaStashes = new WeakMap<AssistantMessageEventStream, QuotaResponseStash>();

/** Dedicated file: never pi-router.json, whose mtime would force a config reload. */
function getQuotaStorePath(): string {
  return quotaStorePathOverride || path.join(getPiConfigDir(), "pi-router", "quota-cooldowns.json");
}

function getQuotaSettings(config?: RouterConfig | null): QuotaSettings {
  if (!config) return resolveQuotaSettings(undefined).settings;
  let settings = quotaSettingsCache.get(config);
  if (!settings) {
    settings = resolveQuotaSettings(config.quota).settings;
    quotaSettingsCache.set(config, settings);
  }
  return settings;
}

type QuotaRuntime = { store: QuotaCooldownStore; settings: QuotaSettings };

function getQuotaRuntime(config?: RouterConfig | null): QuotaRuntime | undefined {
  const settings = getQuotaSettings(config);
  if (!settings.enabled) return undefined;
  const store = getQuotaStore(getQuotaStorePath(), { log: message => debugLog(`[pi-router] ${message}`) });
  store.setHorizon(settings.maxResetMs);
  return { store, settings };
}

/**
 * Runs a quota-store call and fails open (H1): quota problems must never
 * disable routing, so any error yields `fallback` and is only logged.
 */
function quotaFailOpen<T>(label: string, fallback: T, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    debugLog(`[pi-router] Quota ${label} failed (failing open):`, err);
    return fallback;
  }
}

function getRouteQuotaBlock(config: RouterConfig | null | undefined, model: Pick<PiModel, "provider" | "id">): QuotaBlock | undefined {
  const runtime = quotaFailOpen("runtime lookup", undefined, () => getQuotaRuntime(config));
  if (!runtime) return undefined;
  return quotaFailOpen("block lookup", undefined, () => findQuotaBlock(runtime.store, runtime.settings, model.provider, model.id));
}

/** Safety release for pins in long autonomous tool loops (L4-3). */
const QUOTA_PIN_SAFETY_RELEASE_MS = 30 * 60 * 1000;

/**
 * A displaced pin may be released when its scope is no longer active (expired,
 * tombstoned or GC'd). Without a request boundary it is still released once
 * the scope has been inactive for 30 minutes.
 */
function quotaPinReleaseCheck(config: RouterConfig | null | undefined): (scope: string, boundary: boolean) => boolean {
  const runtime = quotaFailOpen("runtime lookup", undefined, () => getQuotaRuntime(config));
  const now = Date.now();
  return (scope: string, boundary: boolean) => {
    if (!runtime) return true;
    // Failing open here means releasing the pin back to the preferred order.
    return quotaFailOpen("pin release check", true, () => {
      const state = runtime.store.scopeState(scope, now);
      if (state.state === "active") return false;
      if (boundary) return true;
      const inactiveSince = state.state === "expired" ? state.until : (state.clearedAt ?? 0);
      return now - inactiveSince > QUOTA_PIN_SAFETY_RELEASE_MS;
    });
  };
}

/** A request whose last context message is the user's (not a toolResult/system continuation). */
function isNewUserRequest(context: Context | undefined): boolean {
  const messages = context?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return (messages[messages.length - 1] as any)?.role === "user";
}

/**
 * Legacy alias pin with displacement carry-over (R3-H1): a new displacement
 * sets the mark; a success on the same route keeps it; a move clears it.
 */
function setLegacyPin(aliasId: string, routeKey: string, displacedBy?: string): void {
  const state = getRouterState();
  const prior = state.activeChannels.get(aliasId);
  state.activeChannels.set(aliasId, routeKey);
  if (displacedBy) state.pinDisplacedBy.set(aliasId, displacedBy);
  else if (prior !== routeKey) state.pinDisplacedBy.delete(aliasId);
}

function deleteLegacyPin(aliasId: string): boolean {
  const state = getRouterState();
  state.pinDisplacedBy.delete(aliasId);
  return state.activeChannels.delete(aliasId);
}

type QuotaSkip = { label: string; reason: "quota" | "quota-probe"; scope?: string; until?: number };

function describeQuotaSkip(skip: QuotaSkip): string {
  if (skip.reason === "quota-probe") {
    return `${skip.label}: quota reset passed for ${skip.scope ?? "its scope"}; probe in progress`;
  }
  return `${skip.label}: quota cooldown ${skip.scope ?? ""} until ${skip.until ? formatLocalTime(skip.until) : "unknown"}`.replace("  ", " ");
}

function quotaSkipLines(skips: QuotaSkip[]): string[] {
  if (!skips.length) return [];
  return ["Quota-skipped routes:", ...skips.map((skip, i) => `  ${i + 1}. ${describeQuotaSkip(skip)}`)];
}


type ResolvedUpstreamAuth = {
  apiKey?: string;
  headers?: Record<string, string | null>;
  env?: Record<string, string>;
  baseUrl?: string;
};

function hasNonEmptyAuthRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0;
}

function normalizeResolvedUpstreamAuth(auth: any): ResolvedUpstreamAuth {
  const normalized: ResolvedUpstreamAuth = {};
  if (typeof auth?.apiKey === "string" && auth.apiKey.trim().length > 0) {
    normalized.apiKey = auth.apiKey;
  }
  if (hasNonEmptyAuthRecord(auth?.headers)) {
    normalized.headers = { ...auth.headers } as Record<string, string | null>;
  }
  if (hasNonEmptyAuthRecord(auth?.env)) {
    normalized.env = { ...auth.env } as Record<string, string>;
  }
  if (typeof auth?.baseUrl === "string" && auth.baseUrl.trim().length > 0) {
    normalized.baseUrl = auth.baseUrl;
  }
  return normalized;
}

function hasUsableResolvedUpstreamAuth(auth: ResolvedUpstreamAuth): boolean {
  return Object.keys(auth).length > 0;
}

function hasExplicitRequestCredentials(options: SimpleStreamOptions | undefined): boolean {
  if (typeof options?.apiKey === "string" && options.apiKey.trim().length > 0) {
    return true;
  }
  if (!options?.headers) return false;
  return Object.entries(options.headers).some(([name, value]) => {
    if (typeof value !== "string" || value.trim().length === 0) return false;
    const normalizedName = name.toLowerCase();
    return normalizedName === "authorization" || normalizedName === "x-api-key" || normalizedName === "cf-aig-authorization";
  });
}

async function getResolvedRegistryAuth(
  modelRegistry: any,
  model: Model<Api>,
): Promise<{ auth?: ResolvedUpstreamAuth; authless?: true; error?: string }> {
  try {
    const auth = await modelRegistry.getApiKeyAndHeaders(model);
    if (!auth?.ok) {
      return { error: auth?.error || `No API key for provider: ${model.provider}` };
    }
    const resolvedAuth = normalizeResolvedUpstreamAuth(auth);
    return hasUsableResolvedUpstreamAuth(resolvedAuth)
      ? { auth: resolvedAuth }
      : { authless: true };
  } catch (error) {
    return { error: getErrorMessage(error) || `No API key for provider: ${model.provider}` };
  }
}

/**
 * Get or build modelMap with caching
 * FIX #1, #10: Cache modelMap and invalidate on config/registry changes
 */
function getCachedModelMap(modelRegistry?: any): Map<string, PiModel> {
  const state = getRouterState();
  const now = Date.now();
  const modelsMtime = getFileMtimeMs(getModelsJsonPath());
  const authMtime = getFileMtimeMs(path.join(getPiConfigDir(), "auth.json"));

  const shouldRebuild = !state.cachedModelMap ||
    state.cachedModelMapRegistryRef !== modelRegistry ||
    state.cachedModelMapModelsMtime !== modelsMtime ||
    state.cachedModelMapAuthMtime !== authMtime ||
    (now - state.cachedModelMapTimestamp > CACHE_TTL);

  if (shouldRebuild) {
    state.cachedModelMap = buildModelMap(getEffectiveModels(modelRegistry));
    state.cachedModelMapTimestamp = now;
    state.cachedModelMapRegistryRef = modelRegistry;
    state.cachedModelMapModelsMtime = modelsMtime;
    state.cachedModelMapAuthMtime = authMtime;
    debugLog("[pi-router] Rebuilt modelMap cache");
  }

  return state.cachedModelMap;
}

/**
 * FIX #9, #14: Use first configured channel, not first available
 * This preserves user's explicit failover order
 */
function findFirstConfiguredModel(
  configModel: RouterModelConfig,
  modelMap: Map<string, PiModel>
): { channel: string; routeKey: string; model: PiModel; upstreamId: string } | undefined {
  // Try configured routes in order. This preserves duplicate same-provider routes
  // such as `wx-api` and `wx-api (oc/deepseek-v4-flash-free)`.
  for (const routeEntry of getModelRouteEntries(configModel)) {
    const route = resolveConfiguredRouteByEntry(configModel, routeEntry, modelMap);
    if (route) {
      return { channel: route.channel, routeKey: route.routeKey, model: route.model, upstreamId: route.upstreamId };
    }
  }
  return undefined;
}

/**
 * Union thinking capabilities across a set of upstream models.
 *
 * pi only offers xhigh/max in the selector when the current model's
 * thinkingLevelMap explicitly defines those keys, so a router mirror that
 * inherits a single channel's map would hide levels supported by the rest of
 * the failover chain (e.g. first channel has no "max" while a later channel
 * like glm-5.3-flash@zhipu does).
 */
function mergeThinkingLevelMaps(models: PiModel[]): Record<string, string | null> | undefined {
  const merged: Record<string, string | null> = {};
  let found = false;
  for (const model of models) {
    const map = (model as { thinkingLevelMap?: Record<string, string | null> })?.thinkingLevelMap;
    if (!map) continue;
    for (const [level, value] of Object.entries(map)) {
      if (value === null) {
        // Explicit "unsupported" only fills an empty slot; another channel may still support it.
        if (!(level in merged)) merged[level] = null;
      } else if (merged[level] === undefined || merged[level] === null) {
        // A concrete mapping from any channel wins over missing/null entries.
        merged[level] = value;
        found = true;
      }
    }
  }
  return found ? merged : undefined;
}

function mergeReasoningCapabilities(models: PiModel[]): boolean {
  return models.some(model => model.reasoning === true);
}

/**
 * Resolve every reachable route across all configured models once, in user
 * priority order, for whole-chain capability merging.
 */
function collectChainRouteModels(
  configuredModels: RouterModelConfig[],
  modelMap: Map<string, PiModel>
): PiModel[] {
  const models: PiModel[] = [];
  const seen = new Set<string>();
  for (const configModel of configuredModels) {
    for (const routeEntry of getModelRouteEntries(configModel)) {
      const route = resolveConfiguredRouteByEntry(configModel, routeEntry, modelMap);
      if (!route || seen.has(route.routeKey)) continue;
      seen.add(route.routeKey);
      models.push(route.model);
    }
  }
  return models;
}

function createMirrorModels(
  configuredModels: RouterModelConfig[],
  modelMap: Map<string, PiModel>,
  groups: RouterGroupConfig[] = [],
): any[] {
  const mirrorModels: any[] = [];

  // Add the special "router" meta-model (auto mode)
  // FIX #14: Use first configured model (not first available) for defaults
  const firstConfigModel = configuredModels[0];
  const firstConfigured = firstConfigModel ? findFirstConfiguredModel(firstConfigModel, modelMap) : undefined;
  const firstPrimaryModel = firstConfigured?.model;
  
  if (firstPrimaryModel) {
    // The auto meta-model must advertise the union of every chained route's
    // thinking capabilities; inheriting only the first channel would make
    // xhigh/max selectable depending solely on which provider is first.
    const chainRouteModels = collectChainRouteModels(configuredModels, modelMap);
    const autoThinkingLevelMap =
      mergeThinkingLevelMaps(chainRouteModels) ??
      firstPrimaryModel.thinkingLevelMap;
    mirrorModels.push({
      id: "auto",
      name: "Auto Router",
      // Must be the router provider API so pi-ai dispatches to pi-router's
      // custom streamSimple handler. The real upstream API comes from modelMap.
      api: ROUTER_API,
      reasoning: mergeReasoningCapabilities(chainRouteModels),
      input: firstPrimaryModel.input,
      contextWindow: firstPrimaryModel.contextWindow,
      maxTokens: firstPrimaryModel.maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: firstPrimaryModel.compat,
      thinkingLevelMap: autoThinkingLevelMap,
    });
    debugLog(`[pi-router] Registered router/auto (auto mode) with ${configuredModels.length} models in chain`);
  }
  
  for (const configModel of configuredModels) {
    // FIX #14: Use first configured channel for primary model
    const primary = findFirstConfiguredModel(configModel, modelMap);
    const primaryModel = primary?.model;

    if (!primaryModel) {
      console.warn(`[pi-router] No available model found for configured router/${configModel.id}`);
      continue;
    }

    // Canonical mirrors also expose the union of their own channels' levels:
    // an unsupported level downstream still clamps safely at the provider.
    const ownRouteModels = getModelRouteEntries(configModel)
      .map((entry) => resolveConfiguredRouteByEntry(configModel, entry, modelMap))
      .filter((route): route is NonNullable<typeof route> => !!route)
      .map((route) => route.model);
    const modelThinkingLevelMap =
      mergeThinkingLevelMaps(ownRouteModels) ?? primaryModel.thinkingLevelMap;

    // Advertise reasoning when any reachable route supports it, matching the
    // thinking-level union above. The selected provider still owns the final
    // request translation when a fallback route is used.
    const modelReasoning = mergeReasoningCapabilities(ownRouteModels);

    // Create mirror model with router provider
    mirrorModels.push({
      id: configModel.id,
      name: `${primaryModel.name} (router)`,
      // Must be the router provider API so pi-ai dispatches to pi-router's
      // custom streamSimple handler. The real upstream API comes from modelMap.
      api: ROUTER_API,
      reasoning: modelReasoning,
      input: primaryModel.input,
      contextWindow: primaryModel.contextWindow,
      maxTokens: primaryModel.maxTokens,
      cost: primaryModel.cost,
      compat: primaryModel.compat,
      thinkingLevelMap: modelThinkingLevelMap,
    });
    
    debugLog(`[pi-router] Configured router/${configModel.id} with ${configModel.channels.length} channels`);
  }
  
  for (const group of groups) {
    const leaves = group.members.flatMap(member => {
      const model = configuredModels.find(m => m.id === groupMemberRef(member).slice(7));
      return model ? getModelRouteEntries(model).flatMap(entry => {
        const route = resolveConfiguredRouteByEntry(model, entry, modelMap);
        return route ? [route.model] : [];
      }) : [];
    });
    const capabilities = commonGroupCapabilities(leaves);
    if (!capabilities) { debugLog(`[pi-router] Group ${group.id}: no confirmed common capabilities; not publishing`); continue; }
    mirrorModels.push({ id: group.id, name: `${group.name || group.id} (group)`, api: ROUTER_API,
      ...capabilities, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  }
  return mirrorModels;
}

/**
 * Register router provider with mirror entries for configured models
 */
function createProvisionalMirrorModels(
  configuredModels: RouterModelConfig[],
  config: RouterConfig,
  existingModels: PiModel[],
): PiModel[] {
  const existingIds = new Set(existingModels.map(model => model.id));
  const createProvisional = (id: string, displayName: string): PiModel => {
    const metadata = config.provisionalModels?.[id] || {};
    return {
      id,
      name: typeof metadata.name === "string" ? metadata.name : displayName,
      provider: "router",
      api: ROUTER_API,
      reasoning: metadata.reasoning === true,
      input: Array.isArray(metadata.input) && metadata.input.length > 0 ? metadata.input : ["text"],
      contextWindow: typeof metadata.contextWindow === "number" ? metadata.contextWindow : 128000,
      maxTokens: typeof metadata.maxTokens === "number" ? metadata.maxTokens : 8192,
      cost: metadata.cost || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(metadata.compat ? { compat: metadata.compat } : {}),
      ...(metadata.thinkingLevelMap ? { thinkingLevelMap: metadata.thinkingLevelMap } : {}),
    } as PiModel;
  };
  const provisional = configuredModels
    .filter(model => !existingIds.has(model.id))
    .map(model => createProvisional(model.id, `${model.id} (router)`));
  if (!existingIds.has("auto")) {
    provisional.unshift(createProvisional("auto", "Auto Router"));
  }
  return provisional;
}

function registerRouterProvider(
  pi: ExtensionAPI,
  config: RouterConfig,
  allModels: PiModel[],
  options?: { discoveryOnly?: boolean; state?: RouterState; allowProvisional?: boolean },
): void {
  const configuredModels = config.models || [];

  if (configuredModels.length === 0) {
    debugLog("[pi-router] No models configured, skipping provider registration");
    return;
  }

  // Build a map of all available real models by id@provider.
  const modelMap = buildModelMap(allModels);

  validateGroups(config);
  const resolvedMirrorModels = createMirrorModels(configuredModels, modelMap, config.groups);
  const mirrorModels = options?.allowProvisional
    ? [...resolvedMirrorModels, ...createProvisionalMirrorModels(configuredModels, config, resolvedMirrorModels)]
    : resolvedMirrorModels;

  if (mirrorModels.length === 0) {
    console.warn("[pi-router] No valid mirror models created");
    return;
  }
  
  const providerConfig: any = {
    api: ROUTER_API,
    baseUrl: "https://router.internal",  // Dummy URL for custom provider
    apiKey: "router",  // Dummy API key for custom provider
    models: mirrorModels,
  };

  if (!options?.discoveryOnly) {
    const state = options?.state || getRouterState();
    providerConfig.streamSimple = (model: any, context: any, options?: any) => routerStateStorage.run(state, () => {
      // Get the latest config if it changed on disk.
      const currentConfig = refreshConfigFromDisk();

      // Check auto-sync on first use (if not already checked)
      checkAutoSyncOnce();

      return routeRequest(
        model,
        context,
        options,
        currentConfig,
        // FIX #1, #10, #15: Use cached modelMap instead of rebuilding on every request
        getCachedModelMap(state.currentModelRegistry),
      );
    });
  }

  if (options?.discoveryOnly) {
    // A late duplicate factory evaluation must be a no-op once a session-bound
    // provider exists. Omitting streamSimple is insufficient because Pi still
    // replaces explicitly supplied model catalogs when providers are merged.
    const proposal = {
      claimed: false,
      register: () => pi.registerProvider("router", providerConfig),
    };
    if (pi.events?.emit) {
      pi.events.emit("pi-router:startup-provider", proposal);
    } else {
      // Compatibility for older Pi versions without extension event buses.
      proposal.register();
    }
  } else {
    pi.registerProvider("router", providerConfig);
  }
  debugLog(`[pi-router] Registered ${mirrorModels.length} router models${options?.discoveryOnly ? " for startup discovery" : ""}`);
}

/**
 * Auto mode routing: try all configured models in order based on strategy
 * With sticky support: if a previous successful route is recorded, try it first.
 */
function routeAutoMode(
  context: Context,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig,
  modelMap: Map<string, PiModel>
): AssistantMessageEventStream {
  const configuredModels = config.models || [];
  
  if (configuredModels.length === 0) {
    throw new Error("[pi-router] Auto mode requires at least one configured model");
  }
  
  debugLog(`[pi-router] Auto mode: trying ${configuredModels.length} models`);
  
  // A pin displaced by a quota scope returns to the preferred order once that scope is inactive.
  const autoV2 = !!(config.affinity?.mode && config.affinity.mode !== 'legacy');
  const newUserRequest = isNewUserRequest(context);
  const released = quotaPinReleaseCheck(config);
  if (autoV2) {
    if (getRouterState().affinity.releaseIfDisplaced('auto', released, newUserRequest)) debugLog('[pi-router] Auto affinity: quota displacement over; restoring preferred order');
  } else {
    const displacedBy = config.stickyRecords?.auto?.displacedBy;
    if (displacedBy && released(displacedBy, newUserRequest)) {
      debugLog(`[pi-router] Auto sticky: quota scope ${displacedBy} inactive; restoring preferred order`);
      clearStickyRecord('auto', config);
    }
  }

  // Check sticky record first
  const affinity = autoV2
    ? getRouterState().affinity.select('auto', config.affinity, Date.now()) : undefined;
  if (affinity) debugLog(`[pi-router] Auto affinity: ${affinity.reason}`);
  const stickyRecord: StickyRecord | undefined = affinity
    ? (affinity.record && config.sticky !== false ? { ...affinity.record, successCount: 1, lastSuccess: affinity.record.since, lastUpdate: affinity.record.since } : undefined)
    : config.stickyRecords?.["auto"];
  if (stickyRecord && config.sticky !== false) {
    debugLog(`[pi-router] Auto mode: sticky hint ${stickyRecord.modelId}@${stickyRecord.channel}`);
  }
  
  const strategy = config.strategy || "channelFirst";

  if (strategy === "channelFirst") {
    return routeAutoChannelFirst(context, options, config, modelMap, configuredModels, stickyRecord);
  } else if (strategy === "custom") {
    return routeAutoCustom(context, options, config, modelMap, stickyRecord);
  } else {
    // Fallback for unknown strategy
    return routeAutoChannelFirst(context, options, config, modelMap, configuredModels, stickyRecord);
  }
}

/**
 * Check if a channel can be attempted (cooldown + circuit breaker)
 */
function getRouteStateKey(modelId: string, routeKey: string): string {
  return `${modelId}@${routeKey}`;
}

/**
 * Update sticky record on successful route
 */
function updateStickyRecord(routerModelId: string, modelId: string, channel: string, config: RouterConfig, routeKey = channel, upstreamModelId?: string, displacedBy?: string): void {
  if (config.sticky === false || (config.affinity?.mode && config.affinity.mode !== 'legacy')) return;
  
  if (!config.stickyRecords) {
    config.stickyRecords = {};
  }
  
  const existing = config.stickyRecords[routerModelId];
  const now = Date.now();
  
  if (existing && existing.modelId === modelId && existing.channel === channel && (existing.routeKey || existing.channel) === routeKey) {
    // Same route, increment success count
    existing.successCount++;
    existing.lastSuccess = now;
    existing.lastUpdate = now;
    existing.routeKey = routeKey;
    existing.upstreamModelId = upstreamModelId;
    // Same (modelId, routeKey): keep an existing displacement unless this request saw a new one.
    if (displacedBy) existing.displacedBy = displacedBy;
  } else {
    // New route
    config.stickyRecords[routerModelId] = {
      modelId,
      channel,
      routeKey,
      upstreamModelId,
      successCount: 1,
      lastSuccess: now,
      lastUpdate: now,
      ...(displacedBy ? { displacedBy } : {}),
    };
  }
  
  // Debounced save (write at most once every 5 seconds)
  scheduleStickyPersist(config);
}

/**
 * Clear sticky record on failure
 */
function clearStickyRecord(routerModelId: string, config: RouterConfig): void {
  if (config.stickyRecords?.[routerModelId]) {
    delete config.stickyRecords[routerModelId];
    scheduleStickyPersist(config);
  }
}

/**
 * Reset the routing pointer for a dimension back to chain index 0.
 *
 * Scopes:
 * - undefined / "all": every configured model plus the auto meta-model
 * - "auto": the auto chain (its sticky record plus every configured model)
 * - "<modelId>": one router model
 *
 * Clears, scoped to the target: persistent sticky record, in-memory active
 * channel, cooldowns, health status, circuit breakers and failure history,
 * so the next request walks the chain from index 0. Sticky removal is
 * persisted to disk, so the reset survives /reload (in-memory state resets
 * naturally on reload anyway).
 */
function resetRoutingPointer(
  config: RouterConfig,
  target?: string
): {
  scope: string;
  stickyCleared: string[];
  activeChannelsCleared: number;
  cooldownsCleared: number;
  healthReset: number;
  circuitsReset: number;
  failuresCleared: number;
  quotaCleared: number;
  quotaScopesCleared: string[];
} {
  const scope = target && target !== "all" ? target : "all";
  if (config.groups?.some(g => g.id === scope)) {
    getRouterState().affinity.delete(`group:${scope}`);
    return { scope, stickyCleared: [], activeChannelsCleared: 0, cooldownsCleared: 0, healthReset: 0, circuitsReset: 0, failuresCleared: 0, quotaCleared: 0, quotaScopesCleared: [] };
  }
  const models = config.models || [];
  const targetModelIds =
    scope === "all" || scope === "auto"
      ? [...models.map(m => m.id), "auto"]
      : [scope];
  const stickyIds = scope === "all"
    ? Object.keys(config.stickyRecords || {})
    : scope === "auto"
      ? ["auto"]
      : [scope];

  const stickyCleared: string[] = [];
  for (const id of stickyIds) {
    if (config.stickyRecords?.[id]) {
      delete config.stickyRecords[id];
      stickyCleared.push(id);
    }
  }
  if (stickyCleared.length > 0) {
    saveConfig(config);
  }

  let activeChannelsCleared = 0;
  let failuresCleared = 0;
  for (const mid of targetModelIds) {
    // Deleting the pin also drops its quota displacement record.
    if (deleteLegacyPin(mid)) activeChannelsCleared++;
    const failures = getRouterState().lastFailures.get(mid);
    if (failures && failures.length > 0) {
      failuresCleared += failures.length;
      getRouterState().lastFailures.delete(mid);
    }
  }

  const prefixMatch = (key: string) => targetModelIds.some(mid => key.startsWith(`${mid}@`));
  let cooldownsCleared = 0;
  for (const key of Array.from(getRouterState().cooldowns.keys())) {
    if (prefixMatch(key)) {
      getRouterState().cooldowns.delete(key);
      cooldownsCleared++;
    }
  }
  let healthReset = 0;
  for (const key of Array.from(getHealthChecker().status.keys())) {
    if (prefixMatch(key)) {
      getHealthChecker().status.delete(key);
      healthReset++;
    }
  }
  let circuitsReset = 0;
  for (const key of Array.from(getCircuitBreaker().circuits.keys())) {
    if (prefixMatch(key)) {
      getCircuitBreaker().circuits.delete(key);
      circuitsReset++;
    }
  }

  // A full reset also clears provider quota cooldowns (persisted tombstones, every process sees them).
  // `/router reset <model>` clears the quota scopes that block that model's routes (L5), so the
  // reset really sends the next request to chain index 0. Those scopes are account/family/model
  // wide, so they lift for every alias on them and in every process, exactly like
  // `/router quota clear <scope>`. `/router reset auto` leaves quota scopes alone.
  let quotaCleared = 0;
  let quotaScopesCleared: string[] = [];
  const targetModel = scope !== "all" && scope !== "auto" ? models.find(m => m.id === scope) : undefined;
  if (scope === "all" || targetModel) {
    const runtime = quotaFailOpen("runtime lookup", undefined, () => getQuotaRuntime(config));
    if (runtime) {
      quotaScopesCleared = quotaFailOpen("reset", [] as string[], () => {
        const present = runtime.store.entries().map(entry => entry.scope);
        if (!present.length) return [];
        let scopes = present;
        if (targetModel) {
          const blocking = new Set<string>();
          for (const entry of getModelRouteEntries(targetModel)) {
            const upstream = resolveQuotaModelForEntry(targetModel, entry);
            for (const s of applicableScopes(upstream.provider, upstream.id, runtime.settings)) blocking.add(s);
          }
          scopes = present.filter(s => blocking.has(s));
        }
        if (scopes.length > 0) runtime.store.tombstone(scope === "all" ? "all" : scopes);
        return scopes;
      });
      quotaCleared = quotaScopesCleared.length;
    }
  }

  getRouterState().affinity.clear();
  debugLog(`[pi-router] Pointer reset (scope=${scope}): sticky=${stickyCleared.join(",") || "none"}, cooldowns=${cooldownsCleared}, health=${healthReset}, circuits=${circuitsReset}, failures=${failuresCleared}, quota=${quotaCleared}`);

  return { scope, stickyCleared, activeChannelsCleared, cooldownsCleared, healthReset, circuitsReset, failuresCleared, quotaCleared, quotaScopesCleared };
}



function scheduleStickyPersist(config: RouterConfig): void {
  const state = getRouterState();
  if (state.stickyPersistTimer) return;
  state.stickyPersistTimer = setTimeout(() => routerStateStorage.run(state, () => {
    state.stickyPersistTimer = null;
    saveConfig(config);
    debugLog("[pi-router] Sticky records persisted");
  }), 5000);
}

type ExecuteRouteAttemptParams = CoreExecuteRouteAttemptParams<PiModel, RouterModelConfig, RouterConfig> & {
  route: ResolvedModelRoute;
  /** Quota scope that displaced an earlier candidate in this request; stored on the pin on success. */
  displacedBy?: string;
};

/** Bind the reusable route executor to pi-router's session state and metrics. */
function getRequestBudget(stream: AssistantMessageEventStream, config: RouterConfig): FailoverBudget | undefined {
  if (!config.failoverBudget) return undefined;
  let budget = getRouterState().budgets.get(stream);
  if (!budget) {
    const b = config.failoverBudget;
    for (const value of [b.maxAttempts, b.maxTotalWaitMs]) {
      if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new Error('Invalid failover budget: limits must be positive finite numbers');
    }
    budget = new FailoverBudget(b);
    getRouterState().budgets.set(stream, budget);
  }
  return budget;
}

type QuotaProbeLease = { owner: string; scopes: string[]; acquiredAt: number };

async function executeRouteAttempt(params: ExecuteRouteAttemptParams): Promise<RouteAttemptExecutionResult> {
  const budget = getRequestBudget(params.outputStream, params.config);
  const exhausted = budget?.exhausted();
  if (exhausted) {
    debugLog(`[pi-router] ${exhausted}; stopping chain before dispatch`);
    return { status: 'failed', error: exhausted, aborted: true, committed: false };
  }
  let effective = params;
  if (budget && Number.isFinite(budget.remaining())) {
    const remaining = Math.max(1, Math.min(2147483647, budget.remaining()));
    const signal = params.options?.signal
      ? AbortSignal.any([params.options.signal, AbortSignal.timeout(remaining)]) : AbortSignal.timeout(remaining);
    effective = { ...params, options: { ...params.options, signal }, config: {
      ...params.config, request: { ...params.config.request, timeoutMs: Math.min(getRouterTimeoutMs(params.options, params.config) || Infinity, remaining) },
    } };
  }
  if (params.config.routingPolicy?.enabled) {
    const reason = routeIncompatibility(params.route.model, params.context, params.options, estimateContextTokens(params.context));
    if (reason) {
      debugLog(`[pi-router] Skipping ${params.route.routeKey}: ${reason}`);
      return Promise.resolve({ status: 'skipped', reason: 'capability' });
    }
  }

  // Quota state for this attempt. The probe lease is owned here, so alias,
  // auto, group and model-fallback paths all resolve it the same way.
  const quota = quotaFailOpen("runtime lookup", undefined, () => getQuotaRuntime(params.config));
  const quotaSettings = quotaFailOpen("settings lookup", resolveQuotaSettings({ enabled: false }).settings, () => getQuotaSettings(params.config));
  const upstream = params.route.model;
  let lastStream: AssistantMessageEventStream | undefined;
  let lease: QuotaProbeLease | undefined;
  let leaseResolved = false;
  const resolveLease = (commit: boolean) => {
    if (!lease || leaseResolved || !quota) return;
    leaseResolved = true;
    try {
      // clearedAt = acquiredAt: anything recorded during the probe survives (R3-M2, L4-1).
      if (commit) quota.store.tombstone(lease.scopes, lease.acquiredAt, lease.owner);
      else quota.store.release(lease.scopes, lease.owner);
      debugLog(`[pi-router] Quota probe ${commit ? 'committed' : 'released'} for ${lease.scopes.join(', ')}`);
    } catch (err) {
      debugLog('[pi-router] Quota probe resolution failed:', err);
    }
  };

  let result: RouteAttemptExecutionResult;
  try {
    result = await executeRouteAttemptCore<PiModel, RouterModelConfig, RouterConfig>({
      ...effective,
      onAdmitted: () => { budget?.admit(); params.onAdmitted?.(); },
      onCommit: latency => {
        resolveLease(true);
        params.onCommit?.(latency);
      },
      onSuccess: latency => {
        if (params.config.affinity?.mode && params.config.affinity.mode !== 'legacy') {
          getRouterState().affinity.success(params.virtualModelId, params.modelConfig.id, params.route.routeKey,
            params.route.channel, params.config.affinity, Date.now(), params.options?.cacheRetention === 'long' || params.options?.cacheRetention === 'short',
            params.displacedBy);
        }
        params.onSuccess?.(latency);
      },
    }, {
      // H1: both quota deps fail open. A failing lookup admits the route; a failing
      // acquire reports a lost probe, so the core still releases the half-open slot.
      getQuotaBlock: quota ? () => quotaFailOpen("block lookup", undefined, () => {
        const block = findQuotaBlock(quota.store, quota.settings, upstream.provider, upstream.id);
        return block ? { kind: block.kind, scope: block.scope, until: block.until } : undefined;
      }) : undefined,
      tryAcquireQuotaProbe: quota ? () => {
        let scope = '';
        try {
          const owner = `${process.pid}:${crypto.randomUUID()}`;
          const timeoutMs = getRouterTimeoutMs(effective.options, effective.config);
          const leaseMs = Math.min(120000, Math.max(30000, timeoutMs > 0 ? timeoutMs : 120000));
          const scopes = applicableScopes(upstream.provider, upstream.id, quota.settings);
          scope = scopes[0] ?? '';
          const acquired = quota.store.tryAcquire(scopes, owner, leaseMs);
          if (!acquired.ok) {
            const lost = acquired as Extract<typeof acquired, { ok: false }>;
            return { ok: false as const, reason: lost.reason, scope: lost.scope };
          }
          if (acquired.leased.length) {
            lease = { owner, scopes: acquired.leased, acquiredAt: acquired.acquiredAt };
            debugLog(`[pi-router] Quota probe lease acquired for ${acquired.leased.join(', ')}`);
          }
          return { ok: true as const };
        } catch (err) {
          // H1: a route whose scope is expired-unresolved is skipped as a lost probe (the core
          // then releases its half-open slot); any other route is admitted (fail open).
          const expiredScope = quotaFailOpen("probe fallback lookup", undefined, () =>
            applicableScopes(upstream.provider, upstream.id, quota.settings).find(candidate => quota.store.scopeState(candidate).state === 'expired'));
          debugLog(`[pi-router] Quota probe acquire failed (${expiredScope ? `skipping route as a lost probe for ${expiredScope}` : 'admitting route'}):`, err);
          return expiredScope ? { ok: false as const, reason: 'quota-probe' as const, scope: expiredScope || scope } : { ok: true as const };
        }
      } : undefined,
      getCooldownEnd: (stateModelId, routeKey) => getRouterState().cooldowns.get(getRouteStateKey(stateModelId, routeKey)),
      canAttempt: canAttemptChannel,
      forward: (...args) => (lastStream = forwardToProvider(...args)),
      relay: relayProviderStream,
      recordLatency,
      recordFailure: (stateModelId, routeKey, error, config, modelConfig, details) => {
        const classification = details ?? classifyFailure(error);
        const configuredCooldownMs = modelConfig.failover?.cooldownMs || config.failover?.cooldownMs || 60000;
        const plan = quotaFailOpen("failure planning", { records: [] } as ReturnType<typeof planQuotaFailure>, () => planQuotaFailure({
          settings: quotaSettings,
          provider: upstream.provider,
          modelId: upstream.id,
          error,
          details: classification,
          stash: lastStream ? quotaStashes.get(lastStream) : undefined,
          configuredCooldownMs,
          leasedScopes: lease?.scopes,
          respectRetryAfter: config.failoverBudget?.respectRetryAfter,
          log: message => debugLog(`[pi-router] ${message}`),
        }));
        // Streaming failures carry no headers; recover Retry-After from the response stash.
        // planQuotaFailure sets plan.retryAt only when this failure is itself a rate limit (M1).
        const effectiveDetails = plan.retryAt !== undefined && classification.retryAt === undefined
          ? { ...classification, retryAt: plan.retryAt } : details;
        let quotaScope: { scope: string; until: number } | undefined;
        if (quota) {
          for (const record of plan.records) {
            try { quota.store.record(record); } catch (err) { debugLog('[pi-router] Quota record failed:', err); }
          }
          if (classification.kind === 'quota-exhausted') {
            const block = quotaFailOpen("block lookup", undefined, () => findQuotaBlock(quota.store, quota.settings, upstream.provider, upstream.id));
            if (block?.kind === 'active') quotaScope = { scope: block.scope, until: block.until };
          }
        }
        recordFailure(stateModelId, routeKey, error, config, modelConfig, effectiveDetails, quotaScope);
        // L1: only a failure an active quota scope now covers bypasses the circuit and health.
        return quotaScope ? { quotaScope: quotaScope.scope } : undefined;
      },
      updateHealth: updateHealthStatus,
      recordCircuit: recordCircuitOutcome,
      releaseCircuit: releaseCircuitAttempt,
      debugLog: message => debugLog(`[pi-router] ${message}`),
    });
  } finally {
    resolveLease(false);
  }
  if (result.status === 'failed' && !result.aborted && quota) {
    // Providers await onResponse before surfacing the error, so the scope is recorded by now.
    const block = quotaFailOpen("block lookup", undefined, () => findQuotaBlock(quota.store, quota.settings, upstream.provider, upstream.id));
    if (block?.kind === 'active') result = { ...result, quotaScope: block.scope };
  }
  if (budget?.remaining() === 0 && result.status === 'failed') {
    return { ...result, error: 'failover budget: total wait deadline reached', aborted: true };
  }
  return result;
}

/** First quota displacement seen in this request (skip with quota/quota-probe or a quota-scoped failure). */
function quotaDisplacementOf(result: RouteAttemptExecutionResult): string | undefined {
  if (result.status === 'skipped' && (result.reason === 'quota' || result.reason === 'quota-probe')) return result.scope;
  if (result.status === 'failed') return result.quotaScope;
  return undefined;
}

function quotaSkipOf(label: string, result: RouteAttemptExecutionResult): QuotaSkip | undefined {
  if (result.status !== 'skipped' || (result.reason !== 'quota' && result.reason !== 'quota-probe')) return undefined;
  return { label, reason: result.reason, scope: result.scope, until: result.until };
}

async function relayAutoAttempt(
  routerModelId: string,
  modelConfig: RouterModelConfig,
  route: ResolvedModelRoute,
  reason: string,
  sortStrategy: string,
  context: Context,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig,
  eventStream: AssistantMessageEventStream,
  attemptedRoutes: string[],
  attemptedChannels: string[],
  displacedBy?: string,
): Promise<{ done: boolean; result: RouteAttemptExecutionResult }> {
  const channel = route.channel;
  const targetModel = route.model;
  const canonicalKey = `${modelConfig.id}@${channel}`;
  const upstreamKey = `${targetModel.id}@${channel}`;
  const displayKey = upstreamKey === canonicalKey ? canonicalKey : `${canonicalKey} -> ${upstreamKey}`;

  const result = await executeRouteAttempt({
    stateModelId: modelConfig.id,
    route,
    modelConfig,
    context,
    options,
    config,
    outputStream: eventStream,
    virtualModelId: routerModelId,
    displacedBy,
    onAdmitted: () => {
      attemptedRoutes.push(displayKey);
      attemptedChannels.push(route.routeLabel);
      updateRouteSnapshot(routerModelId, modelConfig.id, targetModel, "trying");
      updateFooterStatus(routerModelId, channel, targetModel.id, "trying", [...attemptedChannels], undefined, targetModel.api);
      logDecision({
        timestamp: Date.now(),
        modelId: "auto (router)",
        selectedChannel: displayKey,
        attemptedChannels: [...attemptedRoutes],
        sortStrategy,
        fallbackUsed: false,
        reason,
      });
    },
    onCommit: (latency) => {
      updateRouteSnapshot(routerModelId, modelConfig.id, targetModel, "success");
      updateFooterStatus(routerModelId, channel, targetModel.id, "success", [...attemptedChannels], undefined, targetModel.api);
      const lastDecision = getDecisionLogger().decisions[getDecisionLogger().decisions.length - 1];
      if (lastDecision?.modelId === "auto (router)" && lastDecision.selectedChannel === displayKey) {
        lastDecision.latencyMs = latency;
      }
    },
    onSuccess: () => {
      // Display-only for "auto"; the auto pin itself is the sticky record / affinity.
      getRouterState().activeChannels.set(routerModelId, route.routeKey);
      updateStickyRecord(routerModelId, modelConfig.id, channel, config, route.routeKey, route.upstreamId, displacedBy);
    },
  });

  if (result.status === "skipped") {
    return { done: false, result };
  }

  if (result.status === "succeeded") {
    eventStream.end();
    return { done: true, result };
  }

  const { error, aborted, committed } = result;
  debugLog(`[pi-router] Auto mode failed on ${displayKey}:`, error);

  updateRouteSnapshot(routerModelId, modelConfig.id, targetModel, "failed");
  if (aborted) {
    updateFooterStatus(routerModelId, channel, targetModel.id, "aborted", [...attemptedChannels], error, targetModel.api);
    eventStream.push(createRouterErrorEvent(routerModelId, "router", ROUTER_API, error, "aborted"));
    eventStream.end();
    return { done: true, result };
  }

  if (committed) {
    updateFooterStatus(routerModelId, channel, targetModel.id, "failed", [...attemptedChannels], error, targetModel.api);
    eventStream.push(createRouterErrorEvent(routerModelId, "router", ROUTER_API, formatUserFacingFailure(error)));
    eventStream.end();
    return { done: true, result };
  }

  updateFooterStatus(routerModelId, channel, targetModel.id, "failed", [...attemptedChannels], error, targetModel.api);
  return { done: false, result };
}

/**
 * Auto mode with channelFirst strategy
 */
function routeAutoChannelFirst(
  context: Context,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig,
  modelMap: Map<string, PiModel>,
  configuredModels: RouterModelConfig[],
  stickyRecord: StickyRecord | undefined
): AssistantMessageEventStream {
  const eventStream = createAssistantMessageEventStream();
  const attemptedRoutes: string[] = [];
  const attemptedChannels: string[] = [];
  let quotaDisplacement: string | undefined;
  const quotaSkips: QuotaSkip[] = [];
  
  (async () => {
    try {
      // Try sticky route first if available
      if (stickyRecord) {
        const stickyKey = `${stickyRecord.modelId}@${stickyRecord.routeKey || stickyRecord.channel}`;
        const stickyModelConfig = configuredModels.find(m => m.id === stickyRecord.modelId);
        const stickyRoute = stickyModelConfig
          ? resolveConfiguredRouteByKey(stickyModelConfig, stickyRecord.routeKey || stickyRecord.channel, modelMap)
          : undefined;
        
        if (stickyRoute && stickyModelConfig) {
          debugLog(`[pi-router] Auto mode: trying sticky ${stickyKey}`);
          const attempt = await relayAutoAttempt(
            "auto",
            stickyModelConfig,
            stickyRoute,
            "sticky route",
            config.sortBy || "manual",
            context,
            options,
            config,
            eventStream,
            attemptedRoutes,
            attemptedChannels,
            quotaDisplacement,
          );
          quotaDisplacement ??= quotaDisplacementOf(attempt.result);
          const quotaSkip = quotaSkipOf(stickyKey, attempt.result);
          if (quotaSkip) quotaSkips.push(quotaSkip);
          if (attempt.done) return;
          debugLog(`[pi-router] Auto mode: sticky ${stickyKey} failed, falling back`);
          clearStickyRecord("auto", config);
        } else {
          debugLog(`[pi-router] Auto mode: sticky model unavailable, clearing`);
          clearStickyRecord("auto", config);
        }
      }
      
      // Normal channel-first routing
      for (const modelConfig of configuredModels) {
        debugLog(`[pi-router] Auto mode trying model: ${modelConfig.id}`);
        
        const routeOrder = determineRouteOrder(modelConfig.id, modelConfig, config, isNewUserRequest(context));
        
        for (const routeEntry of routeOrder) {
          const key = `${modelConfig.id}@${routeEntry.routeKey}`;
          const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, modelMap);

          if (!route) {
            debugLog(`[pi-router] Auto mode: ${key} not found in modelMap`);
            continue;
          }

          debugLog(`[pi-router] Auto mode attempting ${key}...`);
          const attempt = await relayAutoAttempt(
            "auto",
            modelConfig,
            route,
            "auto mode (channelFirst)",
            config.sortBy || "manual",
            context,
            options,
            config,
            eventStream,
            attemptedRoutes,
            attemptedChannels,
            quotaDisplacement,
          );
          quotaDisplacement ??= quotaDisplacementOf(attempt.result);
          const quotaSkip = quotaSkipOf(key, attempt.result);
          if (quotaSkip) quotaSkips.push(quotaSkip);
          if (attempt.done) return;
        }
      }

      const failures = Array.from(getRouterState().lastFailures.values()).flat().slice(-Math.max(1, attemptedRoutes.length));
      const errorMsg = [
        `[pi-router] Auto router failed: all configured routes were exhausted.`,
        attemptedRoutes.length > 0 ? `Tried routes: ${attemptedRoutes.join(" → ")}` : "Tried routes: none",
        failures.length > 0 ? "Recent failures:\n" + failures.map((f, i) => `  ${i + 1}. ${f.channel}: ${formatUserFacingFailure(f.error)}`).join("\n") : "Recent failures: none recorded",
        ...quotaSkipLines(quotaSkips),
        "Run '/router explain' for detailed diagnostics.",
        "Run '/router reset' to clear the pointer/cooldowns and retry from chain index 0.",
      ].join("\n");
      debugLog(errorMsg);
      eventStream.push(createRouterErrorEvent("auto", "router", ROUTER_API, errorMsg));
      eventStream.end();
    } catch (err) {
      const error = getErrorMessage(err);
      debugLog("[pi-router] Auto mode error:", err);
      eventStream.push(createRouterErrorEvent("auto", "router", ROUTER_API, formatUserFacingFailure(error)));
      eventStream.end();
    }
  })();
  
  return eventStream;
}

/**
 * Auto mode with custom strategy - uses customOrder array
 */
function getCustomRouteOrder(config: RouterConfig): RouterCustomRouteConfig[] {
  if (Array.isArray(config.customRoutes) && config.customRoutes.length > 0) {
    return config.customRoutes.filter(route => !!route?.model && !!route?.channel);
  }

  return (config.customOrder || []).flatMap((item) => {
    if (!item || typeof item !== "string" || !item.includes("@")) return [];
    const parts = item.split("@");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return [];
    const [channel, upstreamModel] = parts[1].split("#");
    return [{ model: parts[0], channel, ...(upstreamModel ? { upstreamModel } : {}) }];
  });
}

function routeAutoCustom(
  context: Context,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig,
  modelMap: Map<string, PiModel>,
  stickyRecord: StickyRecord | undefined
): AssistantMessageEventStream {
  const eventStream = createAssistantMessageEventStream();
  const attemptedRoutes: string[] = [];
  const attemptedChannels: string[] = [];
  let quotaDisplacement: string | undefined;
  const quotaSkips: QuotaSkip[] = [];

  (async () => {
    try {
      const customRoutes = getCustomRouteOrder(config);
      if (customRoutes.length === 0) {
        const errorMsg = "[pi-router] Custom strategy requires customOrder or customRoutes array";
        debugLog(errorMsg);
        eventStream.push(createRouterErrorEvent("auto", "router", ROUTER_API, errorMsg));
        eventStream.end();
        return;
      }

      // Try sticky route first if available
      if (stickyRecord) {
        const stickyKey = `${stickyRecord.modelId}@${stickyRecord.routeKey || stickyRecord.channel}`;
        const stickyModelConfig = config.models?.find(m => m.id === stickyRecord.modelId);
        const stickyRoute = stickyModelConfig
          ? resolveConfiguredRouteByKey(stickyModelConfig, stickyRecord.routeKey || stickyRecord.channel, modelMap)
          : undefined;

        if (stickyRoute && stickyModelConfig) {
          debugLog(`[pi-router] Auto mode: trying sticky ${stickyKey}`);
          const attempt = await relayAutoAttempt(
            "auto",
            stickyModelConfig,
            stickyRoute,
            "sticky route",
            "custom",
            context,
            options,
            config,
            eventStream,
            attemptedRoutes,
            attemptedChannels,
            quotaDisplacement,
          );
          quotaDisplacement ??= quotaDisplacementOf(attempt.result);
          const quotaSkip = quotaSkipOf(stickyKey, attempt.result);
          if (quotaSkip) quotaSkips.push(quotaSkip);
          if (attempt.done) return;
          debugLog(`[pi-router] Auto mode: sticky ${stickyKey} failed, falling back`);
          clearStickyRecord("auto", config);
        } else {
          debugLog(`[pi-router] Auto mode: sticky model unavailable, clearing`);
          clearStickyRecord("auto", config);
        }
      }

      // Try routes in custom order
      for (const customRoute of customRoutes) {
        const modelId = customRoute.model;
        const channel = customRoute.channel;
        const key = customRoute.upstreamModel ? `${modelId}@${channel}#${customRoute.upstreamModel}` : `${modelId}@${channel}`;
        const modelConfig = config.models?.find(m => m.id === modelId) || { id: modelId, channels: [channel] };
        const routeEntry: RouterRouteEntry = {
          modelId,
          channel,
          upstreamModelId: customRoute.upstreamModel || modelConfig.modelByChannel?.[channel] || modelId,
          routeKey: makeRouteKey(channel, customRoute.upstreamModel || modelConfig.modelByChannel?.[channel], modelId),
          label: channel,
          explicitModel: !!customRoute.upstreamModel || !!modelConfig.modelByChannel?.[channel],
        };
        routeEntry.label = getRouteDisplayLabel(routeEntry);
        const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, modelMap);

        if (!route) {
          debugLog(`[pi-router] Auto mode: ${key} not found in modelMap`);
          continue;
        }

        debugLog(`[pi-router] Auto mode attempting ${key}...`);
        const attempt = await relayAutoAttempt(
          "auto",
          modelConfig,
          route,
          "auto mode (custom order)",
          "custom",
          context,
          options,
          config,
          eventStream,
          attemptedRoutes,
          attemptedChannels,
          quotaDisplacement,
        );
        quotaDisplacement ??= quotaDisplacementOf(attempt.result);
        const quotaSkip = quotaSkipOf(key, attempt.result);
        if (quotaSkip) quotaSkips.push(quotaSkip);
        if (attempt.done) return;
      }

      const failures = Array.from(getRouterState().lastFailures.values()).flat().slice(-Math.max(1, attemptedRoutes.length));
      const errorMsg = [
        `[pi-router] Auto router failed: all custom routes were exhausted.`,
        attemptedRoutes.length > 0 ? `Tried routes: ${attemptedRoutes.join(" → ")}` : "Tried routes: none",
        failures.length > 0 ? "Recent failures:\n" + failures.map((f, i) => `  ${i + 1}. ${f.channel}: ${formatUserFacingFailure(f.error)}`).join("\n") : "Recent failures: none recorded",
        ...quotaSkipLines(quotaSkips),
        "Run '/router explain' for detailed diagnostics.",
        "Run '/router reset' to clear the pointer/cooldowns and retry from chain index 0.",
      ].join("\n");
      debugLog(errorMsg);
      eventStream.push(createRouterErrorEvent("auto", "router", ROUTER_API, errorMsg));
      eventStream.end();
    } catch (err) {
      const error = getErrorMessage(err);
      debugLog("[pi-router] Auto mode error:", err);
      eventStream.push(createRouterErrorEvent("auto", "router", ROUTER_API, formatUserFacingFailure(error)));
      eventStream.end();
    }
  })();

  return eventStream;
}

/**
 * Route request through configured channels with failover
 */
function routeRequest(
  routerModel: any,
  context: Context,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig,
  modelMap: Map<string, PiModel>
): AssistantMessageEventStream {
  const modelId = routerModel.id;
  getRouterState().currentRouterModelId = modelId;
  
  // Special handling for "auto" meta-model (auto mode)
  if (modelId === "auto") {
    return routeAutoMode(context, options, config, modelMap);
  }
  
  const group = config.groups?.find(g => g.id === modelId);
  if (group) {
    const frozenConfig = structuredClone(config);
    return createGroupStream(frozenConfig.groups!.find(g => g.id === group.id)!, context, options, frozenConfig, new Map(modelMap));
  }

  const modelConfig = config.models?.find(m => m.id === modelId);
  
  if (!modelConfig) {
    throw new Error(`[pi-router] No configuration found for ${modelId}`);
  }

  debugLog(`[pi-router] Routing request for ${modelId}`);
  debugLog(`[pi-router] Available channels: ${modelConfig.channels.join(", ")}`);
  
  // Determine channel order based on strategy
  const channelOrder = determineChannelOrder(modelId, modelConfig, config, isNewUserRequest(context));
  
  debugLog(`[pi-router] Channel order: ${channelOrder.join(" → ")}`);
  
  // Create a wrapper stream that tries channels in order
  return createFailoverStream(
    modelId,
    channelOrder,
    context,
    options,
    config,
    modelConfig,
    modelMap
  );
}

/** Group orchestration deliberately never calls member fallback or recursively routes. */
function createGroupStream(
  group: RouterGroupConfig, context: Context, options: SimpleStreamOptions | undefined,
  config: RouterConfig, modelMap: Map<string, PiModel>,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const affinity = { mode: 'session' as const, returnToPreferred: false, ...group.affinity };
  const key = `group:${group.id}`;
  if (getRouterState().affinity.releaseIfDisplaced(key, quotaPinReleaseCheck(config), isNewUserRequest(context))) {
    debugLog(`[pi-router] Group ${group.id}: quota displacement over; restoring preferred member order`);
  }
  const pin = getRouterState().affinity.select(key, affinity, Date.now());
  const requestConfig: RouterConfig = { ...config, affinity: undefined, sticky: false,
    failoverBudget: groupBudget(config.failoverBudget, group.failoverBudget) };
  const routedOptions = applyRouterRequestOptions(options, requestConfig);
  getRequestBudget(stream, requestConfig);
  const members = group.members.flatMap(spec => {
    const member = config.models?.find(m => m.id === groupMemberRef(spec).slice(7));
    return member ? [{ member, thinking: groupMemberThinking(spec) }] : [];
  });
  const preferredMember = members.find(({ member }) => member.id === pin.record?.modelId);
  const ordered = preferredMember ? [preferredMember, ...members.filter(item => item !== preferredMember)] : members;
  const candidates = ordered.flatMap(({ member, thinking }) => {
    const routes = determineRouteOrder(member.id, { ...member, sticky: false }, requestConfig);
    const pinned = member.id === preferredMember?.member.id ? routes.find(r => r.routeKey === pin.record?.routeKey) : undefined;
    return (pinned ? [pinned, ...routes.filter(r => r !== pinned)] : routes).map(entry => ({ member, entry, thinking }));
  });
  const explanations: string[] = [];
  const attempted: string[] = [];
  const seen = new Set<string>();
  let quotaDisplacement: string | undefined;
  debugLog(`[pi-router] Group router/${group.id}: ${pin.reason}; members ${ordered.map(({ member }) => member.id).join(' → ')}`);
  const stop = (error: string, aborted = false) => {
    stream.push(createRouterErrorEvent(group.id, 'router', ROUTER_API, error, aborted ? 'aborted' : 'error'));
    stream.end();
  };
  (async () => {
    for (const { member, entry, thinking } of candidates) {
      if (routedOptions?.signal?.aborted) { stop('Group request aborted', true); return; }
      const label = `router/${member.id}@${entry.routeKey}`;
      const route = resolveConfiguredRouteByEntry(member, entry, modelMap);
      if (!route) { explanations.push(`${label}: target missing`); continue; }
      if (route.model.provider === 'magpie' && /^(group|auto)\//.test(route.model.id)) {
        explanations.push(`${label}: opaque magpie dynamic leaf unsupported`); continue;
      }
      const identity = JSON.stringify([route.model.provider, route.model.id]);
      if (seen.has(identity)) { explanations.push(`${label}: duplicate upstream skipped`); debugLog(`[pi-router] Group ${group.id}: duplicate ${identity}`); continue; }
      seen.add(identity);
      // Explicit effort is per member, not inherited from the virtual group's
      // thinking selector. No override means the existing request is untouched.
      const candidateOptions = thinking === undefined
        ? routedOptions
        : thinking === "off"
          // Pi's contract: "off" is the ABSENCE of reasoning. Passing "off"
          // verbatim would enable thinking in the Anthropic/Bedrock adapters.
          ? { ...routedOptions, reasoning: undefined }
          : { ...routedOptions, reasoning: thinking };
      const reason = groupContextIncompatibility(route.model, context, candidateOptions, estimateContextTokens(context) + Math.ceil(JSON.stringify(context.tools ?? []).length / 3));
      if (reason) { explanations.push(`${label}: ${reason}`); debugLog(`[pi-router] Group ${group.id}: skip ${label}: ${reason}`); continue; }
      const result = await executeRouteAttempt({
        stateModelId: member.id, virtualModelId: group.id, modelConfig: member, route,
        context: structuredClone(context), options: candidateOptions, config: requestConfig, outputStream: stream,
        onAdmitted: () => {
          attempted.push(label);
          debugLog(`[pi-router] Group ${group.id}: trying ${label} → ${route.model.provider}/${route.model.id}`);
          updateRouteSnapshot(group.id, member.id, route.model, 'trying');
          updateFooterStatus(group.id, route.channel, route.model.id, 'trying', [...attempted], undefined, route.model.api);
          logDecision({ timestamp: Date.now(), modelId: group.id, selectedChannel: label, attemptedChannels: [...attempted],
            sortStrategy: member.sortBy || config.sortBy || 'config', fallbackUsed: attempted.length > 1,
            reason: `group member order; ${pin.reason}; ${explanations.join('; ') || 'first eligible route'}` });
        },
        onCommit: () => {
          updateRouteSnapshot(group.id, member.id, route.model, 'success');
          updateFooterStatus(group.id, route.channel, route.model.id, 'success', [...attempted], undefined, route.model.api);
        },
        onSuccess: () => getRouterState().affinity.success(key, member.id, route.routeKey, route.channel, affinity, Date.now(),
          routedOptions?.cacheRetention === 'short' || routedOptions?.cacheRetention === 'long', quotaDisplacement),
      });
      quotaDisplacement ??= quotaDisplacementOf(result);
      if (result.status === 'succeeded') { stream.end(); return; }
      if (result.status === 'skipped') {
        const quotaSkip = quotaSkipOf(label, result);
        explanations.push(quotaSkip ? describeQuotaSkip(quotaSkip) : `${label}: ${result.reason}`);
        continue;
      }
      explanations.push(`${label}: ${formatUserFacingFailure(result.error)}`);
      updateRouteSnapshot(group.id, member.id, route.model, 'failed');
      updateFooterStatus(group.id, route.channel, route.model.id, result.aborted ? 'aborted' : 'failed', [...attempted], result.error, route.model.api);
      if (result.aborted || result.committed) { stop(`Group router/${group.id} stopped: ${formatUserFacingFailure(result.error)}`, result.aborted); return; }
    }
    stop(`Group router/${group.id} exhausted (no group escape): ${explanations.join('; ') || 'no candidates'}`);
  })().catch(error => stop(`Group router/${group.id}: ${formatUserFacingFailure(String(error))}`));
  return stream;
}

/**
 * Determine channel order based on strategy and config
 */
function determineRouteOrder(
  modelId: string,
  modelConfig: RouterModelConfig,
  config: RouterConfig,
  newUserRequest = false,
): RouterRouteEntry[] {
  let routes = [...getModelRouteEntries(modelConfig)];

  // If sticky mode and we have an active route, try it first. activeChannels
  // stores a routeKey for new configs and a channel name for legacy configs.
  const v2 = config.affinity?.mode && config.affinity.mode !== 'legacy';
  if (modelConfig.sticky !== false && config.sticky !== false) releaseDisplacedAliasPin(modelId, config, !!v2, newUserRequest);
  const affinity = v2 ? getRouterState().affinity.select(modelId, config.affinity, Date.now()) : undefined;
  if (affinity) debugLog(`[pi-router] Affinity ${modelId}: ${affinity.reason}`);
  if (modelConfig.sticky !== false && config.sticky !== false) {
    const activeRouteKey = v2 ? affinity?.record?.routeKey : getRouterState().activeChannels.get(modelId);
    const activeRoute = routes.find(route => route.routeKey === activeRouteKey || route.channel === activeRouteKey);
    if (activeRoute) {
      debugLog(`[pi-router] Keeping ${v2 ? 'scoped affinity' : 'legacy sticky'} ${modelId}@${activeRoute.routeKey}; overrides head ordering; health admission still required`);
      const activeSignature = getRouteSignature(activeRoute);
      if (!v2) return [activeRoute, ...routes.filter(route => getRouteSignature(route) !== activeSignature)];
      const tail = determineRouteOrder(modelId, { ...modelConfig, sticky: false }, config);
      return [activeRoute, ...tail.filter(route => getRouteSignature(route) !== activeSignature)];
    }
  }

  const sortBy = modelConfig.sortBy || config.sortBy || "config";
  if (sortBy === "latency") routes = sortRoutesByLatency(modelId, routes);
  if (sortBy === "cost" || sortBy === "costFirst") routes = sortRoutesByCost(modelId, routes);
  if (sortBy === "capabilityFirst") routes = sortRoutesByCapability(modelId, routes);
  refreshAllowances(config);
  const objective = config.routingPolicy?.objective;
  const result = config.routingPolicy?.enabled && (objective === 'expiring' || objective === 'smart-lite')
    ? orderAllowanceRoutes(routes, config.routeMetadata ?? {}, config.allowance?.enabled ? getRouterState().allowance : new AllowanceStore(), objective, Date.now(), config.allowance?.ttlMs)
    : orderEconomicRoutes(routes, config.routeMetadata ?? {}, config.routingPolicy ?? {}, Date.now());
  if (config.routingPolicy?.enabled) debugLog(`[pi-router] Policy ${modelId}: ${result.reason}`);
  return result.routes;
}

/**
 * Drops an alias pin that a quota scope pushed onto a fallback route once that
 * scope is inactive, at a request boundary (R3-H2 / L3-8), so the configured
 * preference (e.g. Claude first) returns at the actual reset.
 */
function releaseDisplacedAliasPin(modelId: string, config: RouterConfig, v2: boolean, newUserRequest: boolean): void {
  const released = quotaPinReleaseCheck(config);
  if (v2) {
    if (getRouterState().affinity.releaseIfDisplaced(modelId, released, newUserRequest)) {
      debugLog(`[pi-router] Affinity ${modelId}: quota displacement over; restoring preferred order`);
    }
    return;
  }
  const scope = getRouterState().pinDisplacedBy.get(modelId);
  if (!scope || !getRouterState().activeChannels.has(modelId)) {
    if (scope) getRouterState().pinDisplacedBy.delete(modelId);
    return;
  }
  if (released(scope, newUserRequest)) {
    deleteLegacyPin(modelId);
    debugLog(`[pi-router] Legacy sticky ${modelId}: quota scope ${scope} inactive; restoring preferred order`);
  }
}

function refreshAllowances(config: RouterConfig): void {
  if (!config.allowance?.enabled) return;
  const state = getRouterState();
  // Manual/gateway snapshots are explicit operator assertions, never local usage estimates.
  for (const [key, snapshot] of state.allowance.snapshots) {
    if (snapshot.source === 'manual' || snapshot.source === 'trusted-gateway') state.allowance.snapshots.delete(key);
  }
  for (const snapshot of config.allowance.snapshots ?? []) {
    if (snapshot.source === 'manual' || snapshot.source === 'trusted-gateway') state.allowance.snapshots.set(AllowanceStore.key(snapshot), snapshot);
  }
  for (const source of config.allowance.sources ?? []) {
    if (source.adapter !== 'openrouter-key' || source.providerId !== 'openrouter') continue;
    const adapter = new OpenRouterAllowanceAdapter(async () => {
      const registry = state.currentModelRegistry;
      const model = registry?.getAll?.().find((m: any) => m.provider === 'openrouter');
      if (!model || getRouterState() !== state) return undefined;
      const auth = await getResolvedRegistryAuth(registry, model);
      return auth.auth?.apiKey;
    });
    void state.allowance.refresh(source, adapter, config.allowance);
  }
}

function routeEntriesFromOrder(modelConfig: RouterModelConfig, order: string[]): RouterRouteEntry[] {
  const configuredRoutes = getModelRouteEntries(modelConfig);
  const consumed = new Set<string>();
  const result: RouterRouteEntry[] = [];

  const takeRoute = (key: string): RouterRouteEntry | undefined => {
    const exact = configuredRoutes.find(route => !consumed.has(getRouteSignature(route)) && route.routeKey === key);
    if (exact) return exact;
    return configuredRoutes.find(route => !consumed.has(getRouteSignature(route)) && route.channel === key);
  };

  for (const key of order) {
    const route = takeRoute(key);
    if (route) {
      consumed.add(getRouteSignature(route));
      result.push(route);
      continue;
    }

    const fallback: RouterRouteEntry = {
      modelId: modelConfig.id,
      channel: key,
      upstreamModelId: modelConfig.modelByChannel?.[key] || modelConfig.id,
      routeKey: makeRouteKey(key, modelConfig.modelByChannel?.[key], modelConfig.id),
      label: key,
      explicitModel: !!modelConfig.modelByChannel?.[key],
    };
    fallback.label = getRouteDisplayLabel(fallback);
    result.push(fallback);
  }

  return result;
}

function determineChannelOrder(
  modelId: string,
  modelConfig: RouterModelConfig,
  config: RouterConfig,
  newUserRequest = false,
): string[] {
  return determineRouteOrder(modelId, modelConfig, config, newUserRequest).map(route => route.routeKey);
}

function sortRoutesByCost(modelId: string, routes: RouterRouteEntry[]): RouterRouteEntry[] {
  return [...routes].sort((a, b) => {
    const aPricing = getChannelPricing(modelId, a.channel);
    const bPricing = getChannelPricing(modelId, b.channel);
    const aCost = aPricing ? estimateRequestCost(modelId, a.channel, 1000, 500, 0, 0) : Infinity;
    const bCost = bPricing ? estimateRequestCost(modelId, b.channel, 1000, 500, 0, 0) : Infinity;
    return aCost - bCost;
  });
}

function sortRoutesByLatency(modelId: string, routes: RouterRouteEntry[]): RouterRouteEntry[] {
  return [...routes].sort((a, b) => (getAverageLatency(modelId, a.routeKey) ?? Infinity) - (getAverageLatency(modelId, b.routeKey) ?? Infinity));
}

function getRouteCapabilityScore(modelId: string, route: RouterRouteEntry): number | null {
  const upstreamModelId = route.upstreamModelId || modelId;
  return CAPABILITY_SCORES[upstreamModelId] ?? CAPABILITY_SCORES[modelId] ?? null;
}

function sortRoutesByCapability(modelId: string, routes: RouterRouteEntry[]): RouterRouteEntry[] {
  return routes
    .map((route, index) => ({ route, index, score: getRouteCapabilityScore(modelId, route) }))
    .sort((a, b) => {
      if (a.score === null && b.score === null) return a.index - b.index;
      if (a.score === null) return 1;
      if (b.score === null) return -1;
      return b.score - a.score || a.index - b.index;
    })
    .map(({ route }) => route);
}

/**
 * Forward request to actual provider's streamSimple
 */
function createRouterErrorMessage(
  modelId: string,
  provider: string,
  api: Api,
  error: string,
  stopReason: "error" | "aborted" = "error"
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api,
    provider,
    model: modelId,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage: error,
    timestamp: Date.now(),
  };
}

function createRouterErrorEvent(
  modelId: string,
  provider: string,
  api: Api,
  error: string,
  stopReason: "error" | "aborted" = "error"
): AssistantMessageEvent {
  return {
    type: "error",
    reason: stopReason,
    error: createRouterErrorMessage(modelId, provider, api, error, stopReason),
  };
}

function getRouterTimeoutMs(
  options: SimpleStreamOptions | undefined,
  config?: RouterConfig
): number {
  return resolveRouterTimeoutMs(options, config?.request?.timeoutMs, DEFAULT_ROUTER_TIMEOUT_MS);
}

async function relayProviderStream(
  stream: AssistantMessageEventStream,
  outputStream: AssistantMessageEventStream,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig | undefined,
  onCommit: () => void
): Promise<RelayProviderStreamResult> {
  return relayStream(stream, outputStream, options, getRouterTimeoutMs(options, config), onCommit);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatUserFacingFailure(error: string): string {
  const text = error || "";
  if (text === 'failover budget: maximum attempts reached' || text === 'failover budget: total wait deadline reached') return text;
  const lower = text.toLowerCase();
  const code = text.match(/(?:^|\D)(401|403|408|409|429|500|502|503|504)(?:\D|$)/)?.[1];

  if (code === "401" || lower.includes("invalid token") || lower.includes("invalid api key") || text.includes("无效的令牌")) {
    return "认证失败（401/token 无效）";
  }
  if (lower.includes("no api key")) {
    return "认证不可用（未配置 API key）";
  }
  if (code === "403" || lower.includes("forbidden") || lower.includes("blocked")) {
    return lower.includes("blocked") ? "请求被平台拦截（403）" : "请求被拒绝（403）";
  }
  if (code === "429" || lower.includes("rate limit") || lower.includes("too many requests")) {
    return "触发限流（429）";
  }
  if (lower.includes("router attempt timed out")) {
    return "等待首个响应超时";
  }
  if (code === "408" || lower.includes("timeout") || lower.includes("timed out") || lower.includes("etimedout")) {
    return "上游请求超时";
  }
  if (lower.includes("connection error") || lower.includes("econnrefused") || lower.includes("enotfound") || lower.includes("connect")) {
    return "连接失败";
  }
  if (code && code.startsWith("5")) {
    return `上游服务错误（${code}）`;
  }

  return "上游返回错误（详见 /router explain）";
}

function formatUserFacingFailureList(failures: Array<{ channel: string; error: string }>): string[] {
  return failures.map(f => `  • ${f.channel}: ${formatUserFacingFailure(f.error)}`);
}

function toPiAiModel(model: PiModel): Model<Api> {
  return {
    id: model.id,
    name: model.name || model.id,
    provider: model.provider,
    api: (model.api || "openai-completions") as Api,
    baseUrl: model.baseUrl || "",
    headers: model.headers,
    reasoning: model.reasoning || false,
    input: (model.input || ["text"]) as ("text" | "image")[],
    contextWindow: model.contextWindow || 200000,
    maxTokens: model.maxTokens || 16384,
    cost: model.cost || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: model.compat,
    thinkingLevelMap: model.thinkingLevelMap,
  };
}

type UpstreamRequestAuth = {
  model: Model<Api>;
  options: SimpleStreamOptions | undefined;
};

function mergeResolvedAuth(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
  auth: ResolvedUpstreamAuth,
): UpstreamRequestAuth {
  const nextOptions: SimpleStreamOptions | undefined = options ? { ...options } : undefined;
  const headers = auth.headers || nextOptions?.headers
    ? { ...auth.headers, ...nextOptions?.headers }
    : undefined;
  const env = auth.env || nextOptions?.env
    ? { ...auth.env, ...nextOptions?.env }
    : undefined;

  return {
    model: auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model,
    options: {
      ...nextOptions,
      ...(!nextOptions?.apiKey && auth.apiKey ? { apiKey: auth.apiKey } : {}),
      ...(headers ? { headers } : {}),
      ...(env ? { env } : {}),
    },
  };
}

async function resolveUpstreamRequestAuth(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): Promise<UpstreamRequestAuth> {
  const nextOptions: SimpleStreamOptions | undefined = options ? { ...options } : undefined;

  if (nextOptions?.apiKey === ROUTER_DUMMY_API_KEY) {
    // pi authenticates the selected router/* model before entering our custom
    // streamSimple, so options.apiKey is the router provider's dummy key. If we
    // forward it, pi-ai will prefer that explicit key over the real upstream
    // provider auth and every channel fails with 401. Drop it before resolving
    // real upstream auth.
    delete nextOptions.apiKey;
  }

  const modelRegistry = getRouterState().currentModelRegistry;
  if (!modelRegistry) {
    // Keep compatibility with authless SDK providers and isolated/legacy
    // embeddings, but never reconstruct credentials from auth.json or a stale
    // session registry. Session-bound router providers normally always have
    // the registry captured by session_start.
    debugLog(`[pi-router] No active session model registry for ${model.provider}; continuing without reconstructed credentials`);
    return { model, options: nextOptions };
  }

  let registryAuthError: string | undefined;
  let registryReportedAuthless = false;
  if (typeof modelRegistry.getApiKeyAndHeaders === "function") {
    const registryAtStart = modelRegistry;
    const firstAuth = await getResolvedRegistryAuth(modelRegistry, model);
    if (getRouterState().currentModelRegistry !== registryAtStart) {
      throw new Error(`Registry auth temporarily unavailable for ${model.provider}: session registry changed`);
    }
    if (firstAuth.auth) {
      return mergeResolvedAuth(model, nextOptions, firstAuth.auth);
    }
    registryReportedAuthless = firstAuth.authless === true;
    if (firstAuth.error) {
      registryAuthError = firstAuth.error;
      debugLog(`[pi-router] Registry auth lookup failed for ${model.provider}: ${registryAuthError}`);

      // A single bounded retry handles transient runtime/credential refresh races
      // without retaining request credentials across calls.
      const retryAuth = await getResolvedRegistryAuth(modelRegistry, model);
      if (getRouterState().currentModelRegistry !== registryAtStart) {
        throw new Error(`Registry auth temporarily unavailable for ${model.provider}: session registry changed`);
      }
      if (retryAuth.auth) {
        debugLog(`[pi-router] Registry auth retry resolved for ${model.provider}`);
        return mergeResolvedAuth(model, nextOptions, retryAuth.auth);
      }
      if (retryAuth.authless) {
        registryReportedAuthless = true;
        registryAuthError = undefined;
      } else {
        registryAuthError = retryAuth.error || registryAuthError;
      }
    }
  }

  // The compatibility facade can collapse a successful ambient AuthResult to
  // ok:true with no fields. Consult the provider-auth path to preserve that
  // distinction and to recover after two transient facade failures.
  if (typeof modelRegistry.getProviderAuth === "function") {
    let providerAuth: any;
    try {
      providerAuth = await modelRegistry.getProviderAuth(model.provider);
    } catch (error) {
      registryAuthError ||= getErrorMessage(error) || `No API key for provider: ${model.provider}`;
      debugLog(`[pi-router] Provider auth lookup failed for ${model.provider}:`, error);
    }
    if (getRouterState().currentModelRegistry !== modelRegistry) {
      throw new Error(`Registry auth temporarily unavailable for ${model.provider}: session registry changed`);
    }
    if (providerAuth) {
      return mergeResolvedAuth(model, nextOptions, normalizeResolvedUpstreamAuth({
        ...(providerAuth.auth || {}),
        ...(providerAuth.env !== undefined ? { env: providerAuth.env } : {}),
      }));
    }
    if (registryReportedAuthless) {
      // On current Pi versions, getProviderAuth() is the authoritative way to
      // distinguish a genuinely authless/ambient success from the facade's
      // lossy empty ok:true compatibility result.
      registryReportedAuthless = false;
      registryAuthError ||= `No API key for provider: ${model.provider}`;
    }
  } else if (registryReportedAuthless) {
    // Preserve compatibility with older registries that only expose the facade.
    return { model, options: nextOptions };
  }

  if (registryAuthError) {
    // Registry resolution may still supplement explicit credentials with
    // configured headers, environment, or an auth-owned endpoint. If all
    // registry paths fail, preserve the caller-supplied credential rather than
    // rejecting it; only the router provider's dummy key was removed above.
    if (hasExplicitRequestCredentials(nextOptions)) {
      debugLog(`[pi-router] Registry auth unavailable for ${model.provider}; using explicit request credentials`);
      return { model, options: nextOptions };
    }

    // Do not invoke a raw provider with no credentials after the registry has
    // explicitly reported an auth failure. Preserve the provider's accurate
    // error so failover and diagnostics can classify it correctly.
    debugLog(`[pi-router] Registry auth unavailable for ${model.provider}; refusing unauthenticated provider dispatch`);
    throw new Error(registryAuthError);
  }

  // A registry that cannot resolve authentication must not cause a guaranteed
  // unauthenticated raw-provider request. Explicit credentials returned above;
  // legacy authless facades are handled by their ok:true branch.
  throw new Error(`No API key for provider: ${model.provider}`);
}

async function applyUpstreamRequestAuth(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): Promise<SimpleStreamOptions | undefined> {
  return (await resolveUpstreamRequestAuth(model, options)).options;
}

function streamThroughProvider(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  // Since pi 0.81, the model registry exposes the effective provider object.
  // Using it preserves native/extension provider stream implementations; the
  // compat dispatcher is only a fallback for isolated tests or older embeds.
  const provider = getRouterState().currentModelRegistry?.getProvider?.(model.provider);
  if (provider?.streamSimple) {
    return provider.streamSimple(model, context, options);
  }
  return streamSimple(model, context, options);
}

function forwardToProvider(
  model: PiModel,
  context: Context,
  options?: SimpleStreamOptions,
  config?: RouterConfig,
  virtualModelId?: string,
  useCacheHints = true
): AssistantMessageEventStream {
  const realModel = toPiAiModel(model);
  const hintedRequest = useCacheHints
    ? applyCacheHintsToRequest(context, options, model, virtualModelId)
    : { context, options };
  const routedOptions = applyRouterRequestOptions(hintedRequest.options, config);
  const eventStream = createAssistantMessageEventStream();
  const linkedAbort = createLinkedAbortController(routedOptions?.signal);
  const unregisterAborter = registerProviderStreamAborter(eventStream, () => linkedAbort.controller.abort());
  // Captured now, inside the router's AsyncLocalStorage context: the onResponse
  // wrapper below may run from another call's long-lived provider loop and must
  // never resolve router state itself.
  const quotaStash = createQuotaStash();
  quotaStashes.set(eventStream, quotaStash);
  // L3: fail open like every other quota entry point; a throw here must never break a forward.
  const quotaSettings = quotaFailOpen("settings lookup", resolveQuotaSettings({ enabled: false }).settings,
    () => getQuotaSettings(config ?? getRouterState().currentRouterConfig));
  const quotaStore = quotaFailOpen("runtime lookup", undefined,
    () => getQuotaRuntime(config ?? getRouterState().currentRouterConfig)?.store);

  (async () => {
    try {
      if (linkedAbort.controller.signal.aborted) {
        eventStream.push(createRouterErrorEvent(model.id, model.provider, realModel.api, "Request was aborted", "aborted"));
        eventStream.end();
        return;
      }

      const upstreamAuth = await resolveUpstreamRequestAuth(realModel, routedOptions);
      const providerOptions = upstreamAuth.options
        ? { ...upstreamAuth.options, signal: linkedAbort.controller.signal }
        : { signal: linkedAbort.controller.signal };
      // A mirror advertises the union of route capabilities so Pi can expose
      // one stable selector. Before calling a concrete route, remove thinking
      // options when that selected upstream cannot process reasoning.
      if (!upstreamAuth.model.reasoning) {
        delete providerOptions.reasoning;
      }
      // Do not pass pi/router timeoutMs into the provider SDK. Some SDKs apply it
      // as a hard request timer and still surface the generic "Request timed out."
      // message, which makes slow first-token models (DeepSeek reasoning variants)
      // look dead after the outer 10s provider timeout. pi-router enforces the
      // per-attempt timeout in relayProviderStream and aborts this upstream request
      // itself when moving to the next channel.
      delete providerOptions.timeoutMs;
      // Always installed, even when the caller passed no onResponse (gateway,
      // health probes): record first (sync, never throws), then return the
      // original callback's result so provider await semantics are kept.
      const originalOnResponse = providerOptions.onResponse;
      const quotaProvider = upstreamAuth.model.provider;
      const quotaModelId = upstreamAuth.model.id;
      // L4: a plain function so the caller's callback keeps its `this` (the options object pi-ai
      // calls it on) and receives every argument, including any a future pi-ai adds.
      providerOptions.onResponse = function (this: unknown, ...args: Parameters<NonNullable<typeof originalOnResponse>>) {
        const [response] = args;
        observeQuotaResponse(quotaStash, response, {
          store: quotaStore,
          settings: quotaSettings,
          provider: quotaProvider,
          modelId: quotaModelId,
          log: message => debugLog(`[pi-router] ${message}`),
        });
        return originalOnResponse?.apply(this, args);
      } as typeof providerOptions.onResponse;
      debugLog(`[pi-router] Forwarding to ${model.provider} streamSimple`);

      const upstreamStream = streamThroughProvider(
        upstreamAuth.model,
        hintedRequest.context,
        providerOptions,
      );
      for await (const event of upstreamStream) {
        eventStream.push(event);
      }
      eventStream.end();
    } catch (err) {
      const error = getErrorMessage(err);
      const stopReason = isAbortError(error) || linkedAbort.controller.signal.aborted ? "aborted" : "error";
      debugLog(`[pi-router] Upstream ${model.id}@${model.provider} failed:`, err);
      eventStream.push(createRouterErrorEvent(model.id, model.provider, realModel.api, error, stopReason));
      eventStream.end();
    } finally {
      unregisterAborter();
      linkedAbort.cleanup();
    }
  })();

  return eventStream;
}

function applyRouterRequestOptions(
  options: SimpleStreamOptions | undefined,
  config?: RouterConfig
): SimpleStreamOptions | undefined {
  if (!config) return options;

  const routedOptions: SimpleStreamOptions = {
    ...options,
    // pi may pass provider-level retries into streamSimple. pi-router owns
    // retries/failover, so default the provider client to fail fast and let the
    // next configured channel run. Users can opt back in via request.maxRetries.
    maxRetries: config.request?.maxRetries ?? 0,
    // Avoid hanging indefinitely on an upstream stream that never produces an
    // event. Users can override with request.timeoutMs.
    timeoutMs: getRouterTimeoutMs(options, config),
  };

  const configuredMaxTokens = config.request?.maxTokens;
  const incomingMaxTokens = options?.maxTokens;
  const maxTokens = configuredMaxTokens ?? (
    incomingMaxTokens === undefined
      ? undefined
      : Math.min(incomingMaxTokens, DEFAULT_ROUTER_MAX_TOKENS)
  );
  if (maxTokens !== undefined && maxTokens > 0) {
    routedOptions.maxTokens = maxTokens;
  }

  if (routedOptions.timeoutMs !== undefined && routedOptions.timeoutMs <= 0) {
    delete routedOptions.timeoutMs;
  }

  if (!routedOptions.signal && options?.signal) {
    routedOptions.signal = options.signal;
  }

  if (config.request?.maxRetryDelayMs !== undefined) {
    routedOptions.maxRetryDelayMs = config.request.maxRetryDelayMs;
  }

  return routedOptions;
}

/**
 * Create a failover stream that tries channels in order
 */
function createFailoverStream(
  modelId: string,
  channelOrder: string[],
  context: Context,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig,
  modelConfig: RouterModelConfig,
  modelMap: Map<string, PiModel>
): AssistantMessageEventStream {
  let currentChannelIndex = 0;
  let attemptedChannels: string[] = [];
  const sortStrategy = modelConfig.sortBy || config.sortBy || "config";
  const eventStream = createAssistantMessageEventStream();
  const routeOrder = routeEntriesFromOrder(modelConfig, channelOrder);
  let quotaDisplacement: string | undefined;
  const quotaSkips: QuotaSkip[] = [];
  
  const tryNextChannel = (): { channel: string; route: ResolvedModelRoute; targetModel: PiModel; routeDisplay: string } | null => {
    while (currentChannelIndex < routeOrder.length) {
      const routeEntry = routeOrder[currentChannelIndex];
      currentChannelIndex++;
      const channel = routeEntry.channel;
      const key = getRouteStateKey(modelId, routeEntry.routeKey);

      const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, modelMap);
      const targetModel = route?.model;
      if (!route || !targetModel) {
        debugLog(`[pi-router] Model not found: ${key}`);
        continue;
      }
      const routeDisplay = targetModel.id === modelId ? route.routeLabel : `${channel} -> ${targetModel.id}`;
      return { channel, route, targetModel, routeDisplay };
    }
    
    return null;
  };
  
  (async () => {
    while (true) {
      const attempt = tryNextChannel();
    
      if (!attempt) {
        await tryModelFallback(
          modelId,
          context,
          options,
          config,
          modelConfig,
          modelMap,
          eventStream,
          quotaSkips,
        );
        return;
      }
      
      const result = await executeRouteAttempt({
        stateModelId: modelId,
        route: attempt.route,
        modelConfig,
        context,
        options,
        config,
        outputStream: eventStream,
        virtualModelId: modelId,
        displacedBy: quotaDisplacement,
        onAdmitted: () => {
          debugLog(`[pi-router] Attempting ${attempt.routeDisplay}...`);
          attemptedChannels.push(attempt.route.routeLabel);
          updateRouteSnapshot(modelId, modelConfig.id, attempt.targetModel, "trying");
          updateFooterStatus(modelId, attempt.channel, attempt.targetModel.id, "trying", [...attemptedChannels], undefined, attempt.targetModel.api);
          logDecision({
            timestamp: Date.now(),
            modelId,
            selectedChannel: attempt.routeDisplay,
            attemptedChannels: [...attemptedChannels],
            sortStrategy,
            fallbackUsed: false,
            reason: attemptedChannels.length === 1 ? "first choice" : `failover after ${attemptedChannels.length - 1} failures`,
          });
        },
        onCommit: (latency) => {
          updateRouteSnapshot(modelId, modelConfig.id, attempt.targetModel, "success");
          updateFooterStatus(modelId, attempt.channel, attempt.targetModel.id, "success", [...attemptedChannels], undefined, attempt.targetModel.api);
          const lastDecision = getDecisionLogger().decisions[getDecisionLogger().decisions.length - 1];
          if (lastDecision?.modelId === modelId && lastDecision.selectedChannel === attempt.routeDisplay) {
            lastDecision.latencyMs = latency;
          }
        },
        onSuccess: () => {
          setLegacyPin(modelId, attempt.route.routeKey, quotaDisplacement);
        },
      });

      quotaDisplacement ??= quotaDisplacementOf(result);
      const quotaSkip = quotaSkipOf(attempt.routeDisplay, result);
      if (quotaSkip) quotaSkips.push(quotaSkip);

      if (result.status === "skipped") {
        continue;
      }

      if (result.status === "succeeded") {
        eventStream.end();
        return;
      }
      
      const { error, aborted, committed } = result;
      debugLog(`[pi-router] Stream error on ${attempt.routeDisplay}:`, error);

      updateRouteSnapshot(modelId, modelConfig.id, attempt.targetModel, "failed");
      if (aborted) {
        updateFooterStatus(modelId, attempt.channel, attempt.targetModel.id, "aborted", [...attemptedChannels], error, attempt.targetModel.api);
        eventStream.push(createRouterErrorEvent(modelId, "router", ROUTER_API, error, "aborted"));
        eventStream.end();
        return;
      }

      if (committed) {
        updateFooterStatus(modelId, attempt.channel, attempt.targetModel.id, "failed", [...attemptedChannels], error, attempt.targetModel.api);
        eventStream.push(createRouterErrorEvent(modelId, "router", ROUTER_API, formatUserFacingFailure(error)));
        eventStream.end();
        return;
      }

      updateFooterStatus(modelId, attempt.channel, attempt.targetModel.id, "failed", [...attemptedChannels], error, attempt.targetModel.api);
    }
  })().catch((err) => {
    const error = err instanceof Error ? err.message : String(err);
    debugLog(`[pi-router] Unexpected router error for ${modelId}:`, err);
    eventStream.push(createRouterErrorEvent(modelId, "router", ROUTER_API, error));
    eventStream.end();
  });
  
  return eventStream;
}

/**
 * Record a channel failure and apply cooldown
 */
function recordFailure(
  modelId: string,
  channel: string,
  error: string,
  config: RouterConfig,
  modelConfig: RouterModelConfig,
  details?: FailureClassification,
  /** Quota scope this failure produced; the alias cooldown never outlives its reset (L4-9). */
  quota?: { scope: string; until: number },
): void {
  const quotaUntil = quota?.until;
  const key = `${modelId}@${channel}`;

  // Record failure
  if (!getRouterState().lastFailures.has(modelId)) {
    getRouterState().lastFailures.set(modelId, []);
  }
  getRouterState().lastFailures.get(modelId)!.push({
    channel,
    error,
    timestamp: Date.now(),
    classification: details ?? classifyFailure(error),
    ...(quota ? { quotaScope: quota.scope } : {}),
  });
  const history = getRouterState().lastFailures.get(modelId)!;
  if (history.length > 50) history.splice(0, history.length - 50);

  // Raw upstream error (never the prettified user-facing string) so debug
  // logs show the real cause of a failover.
  debugLog(`[pi-router] Failure recorded ${key}: ${error}`);

  const configuredCooldownMs = modelConfig.failover?.cooldownMs || config.failover?.cooldownMs || 60000;
  const { cooldownMs, classification } = getFailureCooldownMs(error, configuredCooldownMs);
  debugLog(`[pi-router] Failure classified as ${classification.kind}; applying ${cooldownMs}ms cooldown`);

  const retryAt = config.failoverBudget?.respectRetryAfter ? details?.retryAt : undefined;
  let cooldownEnd = Math.max(Date.now() + cooldownMs, retryAt ?? 0);
  if (quotaUntil !== undefined && quotaUntil < cooldownEnd) {
    // The quota scope already blocks the route; a longer alias cooldown would outlive the real reset.
    cooldownEnd = Math.max(Date.now(), quotaUntil);
    debugLog(`[pi-router] Alias cooldown for ${key} capped at quota reset ${formatLocalTime(quotaUntil)}`);
  }
  getRouterState().cooldowns.set(key, cooldownEnd);

  debugLog(`[pi-router] Applied ${cooldownMs}ms cooldown to ${key}`);
}

/**
 * Resolve the model used for AI summary generation.
 *
 * config.summaryModel supports either:
 * - model-id
 * - model-id@provider
 *
 * When unset or not found, the target model is used.
 */
function resolveSummaryModel(
  configuredSummaryModel: string | undefined,
  modelMap: Map<string, PiModel>,
  targetModel: PiModel
): PiModel {
  if (!configuredSummaryModel) return targetModel;

  if (configuredSummaryModel.includes("@")) {
    const exact = modelMap.get(configuredSummaryModel);
    if (exact) return exact;
  }

  for (const model of modelMap.values()) {
    if (model.id === configuredSummaryModel) {
      return model;
    }
  }

  debugLog(`[pi-router] Configured summaryModel not found: ${configuredSummaryModel}; using target model`);
  return targetModel;
}

/**
 * Try fallback model when all channels exhausted
 */
async function tryModelFallback(
  modelId: string,
  context: Context,
  options: SimpleStreamOptions | undefined,
  config: RouterConfig,
  modelConfig: RouterModelConfig,
  modelMap: Map<string, PiModel>,
  eventStream: AssistantMessageEventStream,
  quotaSkips: QuotaSkip[] = [],
): Promise<void> {
  const fallbackModels = modelConfig.fallbackModels || [];
  const attemptedFallbackRoutes: string[] = [];
  const fallbackFailures: Array<{ route: string; error: string }> = [];

  if (fallbackModels.length === 0) {
    // No fallback configured - show detailed error to user
    const failures = getRouterState().lastFailures.get(modelId) || [];
    const recentFailures = failures.slice(-modelConfig.channels.length);

    const errorLines = [
      `[pi-router] All channels failed for ${modelId}:`,
      "",
    ];

    errorLines.push(...formatUserFacingFailureList(recentFailures));
    if (quotaSkips.length) {
      errorLines.push("");
      errorLines.push(...quotaSkipLines(quotaSkips));
    }

    errorLines.push("");
    errorLines.push("Tried channels: " + modelConfig.channels.join(", "));
    errorLines.push("No fallback models configured.");
    errorLines.push("");
    errorLines.push("Suggestions:");
    errorLines.push("  1. Check channel connectivity with /router probes");
    errorLines.push("  2. View failures with /router explain");
    errorLines.push("  3. Configure fallback models in pi-router.json");

    const errorMsg = errorLines.join("\n");
    debugLog(errorMsg);

    debugLog(`[pi-router] No fallback models configured for ${modelId}`);
    eventStream.push(createRouterErrorEvent(modelId, "router", ROUTER_API, errorMsg));
    eventStream.end();
    return;
  }

  debugLog(`[pi-router] All channels exhausted, trying fallback model...`);
  
  for (const fallbackSpec of fallbackModels) {
    debugLog(`[pi-router] Attempting fallback to ${fallbackSpec.id}...`);
    
    const fallbackChannels = fallbackSpec.channels;
    const fallbackModelConfig: RouterModelConfig = {
      id: fallbackSpec.id,
      channels: fallbackChannels,
      routes: fallbackSpec.routes,
      aliases: fallbackSpec.aliases,
      modelByChannel: fallbackSpec.modelByChannel,
      sortBy: modelConfig.sortBy,
      failover: modelConfig.failover,
      sticky: false,
      contextTransfer: modelConfig.contextTransfer,
    };
    
    for (const routeEntry of getModelRouteEntries(fallbackModelConfig)) {
      const channel = routeEntry.channel;
      const key = getRouteStateKey(fallbackSpec.id, routeEntry.routeKey);
      const fallbackRoute = resolveConfiguredRouteByEntry(fallbackModelConfig, routeEntry, modelMap);
      const targetModel = fallbackRoute?.model;
      const routeDisplay = targetModel && targetModel.id !== fallbackSpec.id
        ? `${fallbackSpec.id}@${routeEntry.label} -> ${targetModel.id}@${channel}`
        : `${fallbackSpec.id}@${routeEntry.label}`;
      
      if (!targetModel) {
        debugLog(`[pi-router] Fallback model not found: ${key}`);
        fallbackFailures.push({ route: key, error: "model not found" });
        continue;
      }
      
      // Get primary model for context transfer
      const primaryConfigured = findFirstConfiguredModel(modelConfig, modelMap);
      const primaryModel = primaryConfigured?.model;
      
      if (!primaryModel) {
        const error = `Primary model not found for context transfer: ${modelId}`;
        debugLog(`[pi-router] ${error}`);
        fallbackFailures.push({ route: routeDisplay, error });
        continue;
      }
      
      // Determine context transfer strategy
      const transferStrategy = modelConfig.contextTransfer || config.contextTransfer || "summary";
      
      // Sanitize context for model switch
      let modifiedContext = context;
      
      if (transferStrategy === "summary") {
        const estimatedTokens = estimateContextTokens(context);
        const targetWindow = targetModel.contextWindow || 0;

        if (!shouldSummarizeForTarget(context, targetModel)) {
          debugLog(`[pi-router] Context fits target model window (${estimatedTokens}/${targetWindow}), skipping summary`);
          modifiedContext = sanitizeContextForSwitch(
            context,
            primaryModel,
            targetModel,
            "full"
          );
        } else {
          debugLog(`[pi-router] Generating context summary for model switch...`);
          const configuredSummaryModel = resolveSummaryModel(config.summaryModel, modelMap, targetModel);
          // Summary calls bypass admission; never spend them on a quota-blocked account.
          const summaryModel = configuredSummaryModel !== targetModel && getRouteQuotaBlock(config, configuredSummaryModel)
            ? targetModel : configuredSummaryModel;
          const requestBudget = getRequestBudget(eventStream, config);
          // Bounded failover must not spawn unbudgeted auxiliary LLM calls.
          // Use deterministic text transfer rather than stacking another retry chain.
          const summaryResult = requestBudget ? {
            success: false, summary: generateSimpleTextSummary(context.messages || [], primaryModel, targetModel), tokensUsed: 0,
          } : await generateContextSummary(
            context.messages || [],
            primaryModel,
            targetModel,
            summaryModel,
            config.summaryPrompt || DEFAULT_SUMMARY_PROMPT,
            config.summaryMaxTokens || 2000,
            config,
          );
          
          if (summaryResult.summary) {
            modifiedContext = sanitizeContextForSwitch(
              context,
              primaryModel,
              targetModel,
              transferStrategy,
              summaryResult.summary
            );
            if (summaryResult.success) {
              debugLog(`[pi-router] Context summary generated (${summaryResult.tokensUsed || 0} tokens)`);
            } else {
              debugLog("[pi-router] AI summary unavailable, using fallback summary text");
            }
          } else {
            debugLog(`[pi-router] Summary generation failed, using full context`);
            modifiedContext = sanitizeContextForSwitch(
              context,
              primaryModel,
              targetModel,
              "full"
            );
          }
        }
      } else if (transferStrategy === "none" || transferStrategy === "full") {
        modifiedContext = sanitizeContextForSwitch(
          context,
          primaryModel,
          targetModel,
          transferStrategy
        );
      }
      
      const result = await executeRouteAttempt({
        stateModelId: fallbackSpec.id,
        route: fallbackRoute,
        modelConfig: fallbackModelConfig,
        context: modifiedContext,
        options,
        config,
        outputStream: eventStream,
        virtualModelId: modelId,
        onAdmitted: () => {
          attemptedFallbackRoutes.push(routeDisplay);
          debugLog(`[pi-router] Forwarding to fallback ${routeDisplay}...`);
          updateRouteSnapshot(modelId, fallbackSpec.id, targetModel, "trying");
          updateFooterStatus(modelId, channel, targetModel.id, "fallback", [...attemptedFallbackRoutes], undefined, targetModel.api);
          logDecision({
            timestamp: Date.now(),
            modelId,
            selectedChannel: routeDisplay,
            attemptedChannels: [...attemptedFallbackRoutes],
            sortStrategy: "fallback",
            fallbackUsed: true,
            fallbackModel: fallbackSpec.id,
            reason: `fallback after primary channels exhausted for ${modelId}`,
          });
        },
        onCommit: (latency) => {
          updateRouteSnapshot(modelId, fallbackSpec.id, targetModel, "success");
          updateFooterStatus(modelId, channel, targetModel.id, "success", [...attemptedFallbackRoutes], undefined, targetModel.api);
          const lastDecision = getDecisionLogger().decisions[getDecisionLogger().decisions.length - 1];
          if (lastDecision?.modelId === modelId && lastDecision.selectedChannel === routeDisplay) {
            lastDecision.latencyMs = latency;
          }
        },
      });

      const fallbackQuotaSkip = quotaSkipOf(routeDisplay, result);
      if (fallbackQuotaSkip) quotaSkips.push(fallbackQuotaSkip);

      if (result.status === "skipped") {
        continue;
      }

      if (result.status === "succeeded") {
        eventStream.end();
        debugLog(`[pi-router] Successfully failed over to ${routeDisplay}`);
        return;
      }

      const { error, aborted, committed } = result;
      fallbackFailures.push({ route: routeDisplay, error });
      debugLog(`[pi-router] Fallback failed on ${routeDisplay}:`, error);

      updateRouteSnapshot(modelId, fallbackSpec.id, targetModel, "failed");
      if (aborted) {
        updateFooterStatus(modelId, channel, targetModel.id, "aborted", [...attemptedFallbackRoutes], error, targetModel.api);
        eventStream.push(createRouterErrorEvent(modelId, "router", ROUTER_API, error, "aborted"));
        eventStream.end();
        return;
      }

      if (committed) {
        updateFooterStatus(modelId, channel, targetModel.id, "failed", [...attemptedFallbackRoutes], error, targetModel.api);
        eventStream.push(createRouterErrorEvent(modelId, "router", ROUTER_API, formatUserFacingFailure(error)));
        eventStream.end();
        return;
      }

      updateFooterStatus(modelId, channel, targetModel.id, "failed", [...attemptedFallbackRoutes], error, targetModel.api);
    }
  }

  // All fallback attempts exhausted - show detailed summary
  const failures = getRouterState().lastFailures.get(modelId) || [];
  const recentFailures = failures.slice(-10); // Last 10 failures

  debugLog(`[pi-router] ═══════════════════════════════════════════════════`);
  debugLog(`[pi-router] All channels exhausted for ${modelId}`);
  debugLog(`[pi-router] ═══════════════════════════════════════════════════`);
  debugLog(`[pi-router] Configured channels: ${modelConfig.channels.join(", ")}`);
  debugLog(`[pi-router] Recent failures (${recentFailures.length}):`);
  recentFailures.forEach((f, i) => {
    const errPreview = f.error.substring(0, 80);
    debugLog(`[pi-router]   ${i + 1}. ${f.channel}: ${errPreview}`);
  });

  if (!modelConfig.fallbackModels || modelConfig.fallbackModels.length === 0) {
    debugLog(`[pi-router] No fallback models configured`);
    debugLog(`[pi-router] Hint: Add fallbackModels in pi-router.json or run /router config wizard`);
  } else {
    debugLog(`[pi-router] Fallback models also failed: ${modelConfig.fallbackModels.map(f => f.id).join(", ")}`);
  }

  debugLog(`[pi-router] Run '/router explain' for detailed diagnostics`);
  debugLog(`[pi-router] ═══════════════════════════════════════════════════`);

  const finalErrorMsg = [
    `[pi-router] All channels and fallback models failed for ${modelId}.`,
    `Configured channels: ${modelConfig.channels.join(", ")}`,
    recentFailures.length > 0 ? "Recent failures:\n" + recentFailures.map((f, i) => `  ${i + 1}. ${f.channel}: ${formatUserFacingFailure(f.error)}`).join("\n") : "Recent failures: none recorded",
    fallbackFailures.length > 0 ? "Fallback failures:\n" + fallbackFailures.map((f, i) => `  ${i + 1}. ${f.route}: ${formatUserFacingFailure(f.error)}`).join("\n") : "Fallback failures: none recorded",
    ...quotaSkipLines(quotaSkips),
    `Fallback models: ${modelConfig.fallbackModels?.map(f => f.id).join(", ") || "none"}`,
    "Run '/router explain' for detailed diagnostics.",
  ].join("\n");

  eventStream.push(createRouterErrorEvent(modelId, "router", ROUTER_API, finalErrorMsg));
  eventStream.end();
}

/**
 * Sort channels by cost (lower cost first)
 */
function sortChannelsByCost(modelId: string, channels: string[]): string[] {
  // Get pricing for each channel
  const channelsWithPricing = channels.map(channel => {
    const pricing = getChannelPricing(modelId, channel);
    if (!pricing) {
      return { channel, cost: Infinity };
    }
    
    // Calculate weighted average cost (assume typical usage: 1000 input, 500 output tokens)
    const estimatedCost = estimateRequestCost(modelId, channel, 1000, 500, 0, 0);
    
    return { channel, cost: estimatedCost };
  });
  
  // Sort by cost (lowest first)
  channelsWithPricing.sort((a, b) => a.cost - b.cost);
  
  debugLog(`[pi-router] Sorted channels by cost for ${modelId}:`);
  channelsWithPricing.forEach(({ channel, cost }) => {
    const costStr = cost === Infinity ? "unknown" : cost === 0 ? "free" : `$${cost.toFixed(6)}`;
    debugLog(`  ${channel}: ${costStr}`);
  });
  
  return channelsWithPricing.map(c => c.channel);
}

/**
 * Sort channels by capability score (higher capability first)
 */
/**
 * Latency tracking for channel performance
 */
type LatencyRecord = {
  channel: string;
  latencyMs: number;
  timestamp: number;
};

type LatencyTracker = {
  records: Map<string, LatencyRecord[]>; // "modelId@routeKey" -> recent latencies
  maxRecords: number; // Keep last N measurements
};

function getLatencyTracker(): LatencyTracker {
  return getRouterState().latencyTracker;
}

/**
 * Record latency for a channel
 */
function recordLatency(modelId: string, channel: string, latencyMs: number): void {
  const key = `${modelId}@${channel}`;
  
  if (!getLatencyTracker().records.has(key)) {
    getLatencyTracker().records.set(key, []);
  }
  
  const records = getLatencyTracker().records.get(key)!;
  records.push({
    channel,
    latencyMs,
    timestamp: Date.now(),
  });
  
  // Keep only recent measurements
  if (records.length > getLatencyTracker().maxRecords) {
    records.shift();
  }
  
  debugLog(`[pi-router] Recorded latency for ${key}: ${latencyMs}ms`);
}

/**
 * Get average latency for a channel
 */
function getAverageLatency(modelId: string, channel: string): number | null {
  const key = `${modelId}@${channel}`;
  const records = getLatencyTracker().records.get(key);
  
  if (!records || records.length === 0) {
    return null;
  }
  
  const sum = records.reduce((acc, r) => acc + r.latencyMs, 0);
  return sum / records.length;
}

/**
 * Sort channels by latency (lower is better)
 */
function sortChannelsByLatency(modelId: string, channels: string[]): string[] {
  const channelLatencies = channels.map(channel => {
    const avgLatency = getAverageLatency(modelId, channel);
    return {
      channel,
      latency: avgLatency ?? Infinity, // Unknown latencies go last
    };
  });
  
  // Sort by latency (ascending)
  channelLatencies.sort((a, b) => a.latency - b.latency);
  
  const sorted = channelLatencies.map(c => c.channel);
  debugLog(
    `[pi-router] Latency-sorted channels for ${modelId}:`,
    sorted.map((c, i) => {
      const lat = channelLatencies[i].latency;
      return lat === Infinity ? `${c}(unknown)` : `${c}(${lat.toFixed(0)}ms)`;
    }).join(", ")
  );
  
  return sorted;
}

/**
 * Health check system for periodic channel monitoring
 */
type HealthCheckStatus = {
  channel: string;
  healthy: boolean;
  lastCheck: number;
  consecutiveFailures: number;
};

type HealthChecker = {
  status: Map<string, HealthCheckStatus>; // "modelId@routeKey" -> status
  intervalMs: number;
  enabled: boolean;
};

function getHealthChecker(): HealthChecker {
  return getRouterState().healthChecker;
}

/**
 * Mark channel health status
 */
function updateHealthStatus(
  modelId: string,
  channel: string,
  healthy: boolean
): void {
  const key = `${modelId}@${channel}`;
  const current = getHealthChecker().status.get(key);
  
  if (!current) {
    getHealthChecker().status.set(key, {
      channel,
      healthy,
      lastCheck: Date.now(),
      consecutiveFailures: healthy ? 0 : 1,
    });
  } else {
    current.healthy = healthy;
    current.lastCheck = Date.now();
    current.consecutiveFailures = healthy ? 0 : current.consecutiveFailures + 1;
  }
  
  debugLog(`[pi-router] Health status updated: ${key} = ${healthy ? 'healthy' : 'unhealthy'}`);
}

/**
 * Get health status for a channel
 */
function isChannelHealthy(modelId: string, channel: string): boolean {
  const key = `${modelId}@${channel}`;
  const status = getHealthChecker().status.get(key);
  
  // If no health data, assume healthy
  if (!status) {
    return true;
  }
  
  // Mark unhealthy if 3+ consecutive failures
  if (status.consecutiveFailures >= 3) {
    return false;
  }
  
  return status.healthy;
}

/**
 * Circuit breaker for fast-fail on consistently failing channels
 */
function getCircuitBreaker(): CircuitBreaker {
  return getRouterState().circuitBreaker;
}

/**
 * Check if circuit breaker allows request
 */
function canAttemptChannel(modelId: string, channel: string): boolean {
  const key = `${modelId}@${channel}`;
  return canAttemptCircuit(getCircuitBreaker(), key, message => debugLog(`[pi-router] ${message}`));
}

/**
 * Record circuit breaker outcome
 */
function recordCircuitOutcome(
  modelId: string,
  channel: string,
  success: boolean
): void {
  const key = `${modelId}@${channel}`;
  recordCircuitResult(getCircuitBreaker(), key, success, message => debugLog(`[pi-router] ${message}`));
}

function releaseCircuitAttempt(modelId: string, channel: string): void {
  const key = `${modelId}@${channel}`;
  releaseCircuitProbe(getCircuitBreaker(), key, message => debugLog(`[pi-router] ${message}`));
}

/**
 * Decision logger for observability
 */
type RoutingDecision = {
  timestamp: number;
  modelId: string;
  selectedChannel: string;
  attemptedChannels: string[];
  sortStrategy: string;
  latencyMs?: number;
  fallbackUsed: boolean;
  fallbackModel?: string;
  reason: string;
  estimatedCost?: number;  // v0.3.0: Estimated cost in USD
};

type DecisionLogger = {
  decisions: RoutingDecision[];
  maxDecisions: number;
  enabled: boolean;
};

function getDecisionLogger(): DecisionLogger {
  return getRouterState().decisionLogger;
}

/**
 * Log routing decision
 */
function logDecision(decision: RoutingDecision): void {
  if (!getDecisionLogger().enabled) {
    return;
  }
  
  getDecisionLogger().decisions.push(decision);
  
  // Keep only recent decisions
  if (getDecisionLogger().decisions.length > getDecisionLogger().maxDecisions) {
    getDecisionLogger().decisions.shift();
  }
  
  debugLog(
    `[pi-router] Decision: ${decision.modelId} -> ${decision.selectedChannel}` +
    (decision.fallbackUsed ? ` (fallback: ${decision.fallbackModel})` : "") +
    ` | ${decision.reason}`
  );
}

/**
 * Get recent routing decisions
 */
function getRecentDecisions(limit: number = 10): RoutingDecision[] {
  return getDecisionLogger().decisions.slice(-limit);
}

// ============================================================================
// Background Health Probes (v0.2.0)
// ============================================================================

interface HealthProbeConfig {
  enabled: boolean;
  intervalMs: number;        // Probe interval (default: 5 minutes)
  timeoutMs: number;         // Probe timeout (default: 10 seconds)
  probeMessage: string;      // Simple test message
}

interface HealthProbeResult {
  channel: string;
  success: boolean;
  latencyMs?: number;
  error?: string;
  timestamp: number;
}

// Default probe message. Must be >10 characters: some third-party channels
// reject very short messages (e.g. "ping") as liveness probes.
const DEFAULT_PROBE_MESSAGE = "Red, green, yellow — just tell me which color you like best.";

function getHealthProber() {
  return getRouterState().healthProber;
}

/**
 * Start background health probes for all channels
 */
function startHealthProbes(config: RouterConfig): void {
  if (config.healthProbe?.enabled !== true) {
    debugLog("[pi-router] Health probes disabled");
    return;
  }
  
  getHealthProber().enabled = true;
  getHealthProber().intervalMs = config.healthProbe.intervalMs || 5 * 60 * 1000;
  getHealthProber().timeoutMs = config.healthProbe.timeoutMs || 10 * 1000;
  // probeMessage must be >10 characters: some third-party channels reject
  // short messages (e.g. "ping") as liveness probes. Fall back to the safe
  // default when the configured value is missing or too short.
  const configuredProbeMsg = config.healthProbe.probeMessage;
  if (configuredProbeMsg && configuredProbeMsg.length > 10) {
    getHealthProber().probeMessage = configuredProbeMsg;
  } else {
    if (configuredProbeMsg) {
      debugLog(`[pi-router] probeMessage "${configuredProbeMsg}" is <=10 chars; some third-party channels reject short probes. Using default.`);
    }
    getHealthProber().probeMessage = DEFAULT_PROBE_MESSAGE;
  }
  
  debugLog(`[pi-router] Starting health probes (interval: ${getHealthProber().intervalMs}ms)`);
  
  // Probe all configured routes. Route keys distinguish same-provider variants.
  const modelMap = getCachedModelMap(getRouterState().currentModelRegistry);
  for (const modelConfig of config.models) {
    if (isDeprecatedModelId(modelConfig.id)) {
      continue;
    }
    for (const routeEntry of getModelRouteEntries(modelConfig)) {
      if (isDeprecatedModelId(routeEntry.upstreamModelId)) {
        continue;
      }
      const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, modelMap);
      if (!route || isDeprecatedModel(route.model)) {
        continue;
      }
      const key = getRouteStateKey(modelConfig.id, routeEntry.routeKey);
      scheduleProbe(key, modelConfig, routeEntry, config);
    }
  }
}

/**
 * Schedule periodic probe for a channel/route
 */
function scheduleProbe(
  key: string,
  modelConfig: RouterModelConfig,
  routeEntry: RouterRouteEntry,
  config: RouterConfig
): void {
  // Clear existing timer if any
  const existingTimer = getHealthProber().timers.get(key);
  if (existingTimer) {
    clearInterval(existingTimer);
  }

  const state = getRouterState();

  // Schedule periodic probe
  const timer = setInterval(() => {
    void routerStateStorage.run(state, () => probeChannel(key, modelConfig, routeEntry, config));
  }, getHealthProber().intervalMs);

  getHealthProber().timers.set(key, timer);

  // Delay initial probe by 30 seconds to avoid startup noise
  // This gives pi time to fully initialize before probing
  const initialTimer = setTimeout(() => routerStateStorage.run(state, () => {
    getHealthProber().initialTimers.delete(initialTimer);
    void probeChannel(key, modelConfig, routeEntry, config);
  }), 30000);
  getHealthProber().initialTimers.add(initialTimer);
}

/**
 * Probe a single channel/route
 */
async function probeChannel(
  key: string,
  modelConfig: RouterModelConfig,
  routeEntry: RouterRouteEntry,
  config: RouterConfig
): Promise<void> {
  const healthProber = getHealthProber();
  if (healthProber.inFlight.has(key)) {
    debugLog(`[pi-router] Skipping probe for ${key} (probe already in flight)`);
    return;
  }

  healthProber.inFlight.add(key);
  try {
    await probeChannelOnce(key, modelConfig, routeEntry, config);
  } finally {
    healthProber.inFlight.delete(key);
  }
}

async function probeChannelOnce(
  key: string,
  modelConfig: RouterModelConfig,
  routeEntry: RouterRouteEntry,
  config: RouterConfig
): Promise<void> {
  const modelId = modelConfig.id;
  const channel = routeEntry.channel;
  
  // Never spend a probe (or Extra Usage) on a quota-blocked account. Checked
  // before canAttemptChannel, which can take the half-open slot. Probes never
  // acquire or resolve a quota lease. Looked up by the resolved upstream model's
  // provider and id, the same key routing uses (L2).
  const quotaBlock = getRouteQuotaBlock(config, resolveQuotaModelForEntry(modelConfig, routeEntry));
  if (quotaBlock) {
    debugLog(`[pi-router] Skipping probe for ${key} (quota scope ${quotaBlock.scope}${quotaBlock.kind === 'probe' ? ', probe in progress' : ''})`);
    return;
  }

  // Skip if circuit breaker is open
  if (!canAttemptChannel(modelId, routeEntry.routeKey)) {
    debugLog(`[pi-router] Skipping probe for ${key} (circuit breaker open)`);
    return;
  }

  // A successful canAttemptChannel() call may have acquired the single
  // half-open test slot. Keep that ownership separate from the probe result so
  // a best-effort probe failure can release it without recording a route
  // failure.
  const circuitStatus = getCircuitBreaker().circuits.get(`${modelId}@${routeEntry.routeKey}`);
  const acquiredHalfOpenProbe = circuitStatus?.state === "half-open" && circuitStatus.halfOpenInFlight === true;
  let probeSucceeded = false;
  
  debugLog(`[pi-router] Probing ${key}...`);
  
  const startTime = Date.now();
  
  try {
    // FIX #15: Use cached modelMap instead of rebuilding
    const modelMap = getCachedModelMap(getRouterState().currentModelRegistry);

    const route = resolveConfiguredRouteByEntry(modelConfig, routeEntry, modelMap);
    const targetModel = route?.model;

    if (!route || !targetModel) {
      throw new Error(`Model not found: ${key}`);
    }
    
    // Create probe context
    const probeContext: Context = {
      messages: [
        {
          role: "user",
          content: getHealthProber().probeMessage,
          timestamp: Date.now(),
        },
      ],
    };
    
    // Forward to provider with timeout
    const probeAbort = new AbortController();
    const stream = forwardToProvider(targetModel, probeContext, {
      timeoutMs: getHealthProber().timeoutMs,
      maxRetries: 0,
      signal: probeAbort.signal,
    }, config, modelConfig.id, false);
    
    try {
      // Wait for the first response, with a local deadline because the
      // provider-facing timeoutMs is intentionally removed by forwardToProvider.
      const stopProbeStream = () => {
        probeAbort.abort();
        abortProviderStream(stream);
        stream.end();
      };
      let gotResponse = false;
      const firstResponse = (async () => {
        for await (const event of stream) {
          if (event.type === "text_delta" || event.type === "text_start") {
            gotResponse = true;
            break;
          }
          if (event.type === "error") {
            throw new Error("Probe received error event");
          }
        }

        if (!gotResponse) {
          throw new Error("No response from probe");
        }
      })();
      const timeoutMs = getHealthProber().timeoutMs;
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          firstResponse,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              stopProbeStream();
              reject(new Error(`Health probe timed out after ${timeoutMs}ms`));
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    } finally {
      probeAbort.abort();
      abortProviderStream(stream);
    }
    
    const latencyMs = Date.now() - startTime;
    
    // Record success
    getHealthProber().lastProbe.set(key, {
      channel: route.routeLabel,
      success: true,
      latencyMs,
      timestamp: Date.now(),
    });
    
    // Update health status and circuit breaker
    updateHealthStatus(modelId, route.routeKey, true);
    recordCircuitOutcome(modelId, route.routeKey, true);
    probeSucceeded = true;
    
    debugLog(`[pi-router] Probe ${key} succeeded (${latencyMs}ms)`);
    
  } catch (err) {
    const latencyMs = Date.now() - startTime;
    
    // Record failure in the probe-only diagnostics. Do not mark the main
    // routing health/circuit breaker as failed: health probes are best-effort
    // and can be false negatives for providers that reject `ping`, have cold
    // starts, or need longer than the probe timeout. Real user traffic is the
    // source of truth for failover health.
    getHealthProber().lastProbe.set(key, {
      channel: routeEntry.label,
      success: false,
      error: formatUserFacingFailure(getErrorMessage(err)),
      timestamp: Date.now(),
    });
    
    debugLog(`[pi-router] Probe ${key} failed (${latencyMs}ms):`, err);
  } finally {
    if (acquiredHalfOpenProbe && !probeSucceeded) {
      releaseCircuitAttempt(modelId, routeEntry.routeKey);
    }
  }
}

/**
 * Stop all background health probes
 */
function stopHealthProbes(): void {
  debugLog("[pi-router] Stopping health probes");
  
  for (const timer of getHealthProber().timers.values()) {
    clearInterval(timer);
  }
  for (const timer of getHealthProber().initialTimers.values()) {
    clearTimeout(timer);
  }
  
  getHealthProber().timers.clear();
  getHealthProber().initialTimers.clear();
  getHealthProber().enabled = false;
}

/**
 * Get health probe results
 */
function getHealthProbeResults(): HealthProbeResult[] {
  return Array.from(getHealthProber().lastProbe.values());
}

function __testResetInternalState(): void {
  getRouterState().activeChannels.clear();
  getRouterState().pinDisplacedBy.clear();
  __resetQuotaStoresForTest(true);
  quotaStorePathOverride = null;
  getRouterState().cooldowns.clear();
  getRouterState().lastFailures.clear();
  getRouterState().currentUi = undefined;
  getRouterState().currentTheme = undefined;
  getRouterState().currentModel = undefined;
  getRouterState().currentModelProvider = undefined;
  getRouterState().currentThinkingLevel = undefined;
  getRouterState().currentSessionManager = undefined;
  getRouterState().currentSessionHash = undefined;
  getRouterState().currentRouterModelId = undefined;
  getRouterState().currentGetContextUsage = undefined;
  getRouterState().currentModelRegistry = undefined;
  getRouterState().customFooterInstalled = undefined;
  getRouterState().customFooterEnabled = undefined;
  getRouterState().footerStatusLineEnabled = undefined;
  getRouterState().lastStatusUpdate = undefined;
  getRouterState().activeRouteSnapshots.clear();
  getRouterState().routeListeners.clear();
  getRouterState().unregisterRoutingAdapter?.();
  getRouterState().unregisterRoutingAdapter = undefined;
  getLatencyTracker().records.clear();
  getHealthChecker().status.clear();
  getCircuitBreaker().circuits.clear();
  for (const timer of getHealthProber().timers.values()) {
    clearInterval(timer);
  }
  for (const timer of getHealthProber().initialTimers.values()) {
    clearTimeout(timer);
  }
  getHealthProber().timers.clear();
  getHealthProber().initialTimers.clear();
  getHealthProber().lastProbe.clear();
  getHealthProber().enabled = false;
  getRouterState().healthProbeCostWarningShown = false;
  getDecisionLogger().decisions.length = 0;
  fileHashCache.clear();
  providerIdsCache = null;
  modelsCache = null;
  modelsCacheTimestamp = 0;
  modelsCacheModelsMtime = null;
  modelsCacheAuthMtime = null;
  modelsCacheModelsPath = null;
  modelsCacheAuthPath = null;
  getRouterState().cachedModelMap = null;
  getRouterState().cachedModelMapTimestamp = 0;
  getRouterState().cachedModelMapRegistryRef = null;
  getRouterState().cachedModelMapModelsMtime = null;
  getRouterState().cachedModelMapAuthMtime = null;
  getRouterState().configFileMtimeMs = null;
  getRouterState().currentRouterConfig = null;
  getRouterState().autoSyncChecked = false;
  getRouterState().autoSyncConfig = null;
  piConfigDirOverride = null;
  if (getRouterState().stickyPersistTimer) {
    clearTimeout(getRouterState().stickyPersistTimer);
    getRouterState().stickyPersistTimer = null;
  }
  fallbackRouterState = createRouterState();
}

function __testSetPiConfigDir(configDir: string | null): void {
  piConfigDirOverride = configDir;
  providerIdsCache = null;
  modelsCache = null;
  modelsCacheTimestamp = 0;
  modelsCacheModelsMtime = null;
  modelsCacheAuthMtime = null;
  modelsCacheModelsPath = null;
  modelsCacheAuthPath = null;
  getRouterState().cachedModelMap = null;
  getRouterState().cachedModelMapTimestamp = 0;
  getRouterState().cachedModelMapRegistryRef = null;
  getRouterState().cachedModelMapModelsMtime = null;
  getRouterState().cachedModelMapAuthMtime = null;
  fileHashCache.clear();
  getRouterState().configFileMtimeMs = null;
  getRouterState().currentRouterConfig = null;
  getRouterState().activeRouteSnapshots.clear();
  getRouterState().routeListeners.clear();
  getRouterState().unregisterRoutingAdapter?.();
  getRouterState().unregisterRoutingAdapter = undefined;
  getRouterState().healthProbeCostWarningShown = false;
  getRouterState().autoSyncChecked = false;
  getRouterState().autoSyncConfig = null;
}

function __testLoadModelsJson(): PiModel[] {
  return loadModelsJson();
}

function __testLoadConfig(): RouterConfig {
  const config = loadConfig();
  getRouterState().configFileMtimeMs = getFileMtimeMs(getRouterConfigPath());
  return setCurrentRouterConfig(config);
}

function __testSaveConfig(config: RouterConfig): void {
  saveConfig(config);
}

function __testRefreshConfigFromDisk(): RouterConfig {
  return refreshConfigFromDisk();
}

function __testGetCachedModelMap(modelRegistry?: any): Map<string, PiModel> {
  return getCachedModelMap(modelRegistry);
}

function __testSetCurrentModelRegistry(modelRegistry: any): void {
  getRouterState().currentModelRegistry = modelRegistry;
}

function __testGetConfigurableModels(modelRegistry?: any, forceRefresh = false): PiModel[] {
  return getConfigurableModels(modelRegistry, forceRefresh);
}

function __testGetSyncModels(): PiModel[] {
  return getSyncModels();
}

function __testRegisterRoutingAdapter(): void {
  registerRoutingAdapter();
}

function __testStartHealthProbes(config: RouterConfig): void {
  startHealthProbes(config);
}

function __testGetHealthProbeTimerKeys(): string[] {
  return Array.from(getHealthProber().timers.keys());
}

function __testCalculateFileHash(filePath: string): string {
  return calculateFileHash(filePath);
}

function __testGetInternalState() {
  return {
    currentSessionManager: getRouterState().currentSessionManager,
    currentModelRegistry: getRouterState().currentModelRegistry,
    activeChannels: getRouterState().activeChannels,
    pinDisplacedBy: getRouterState().pinDisplacedBy,
    affinity: getRouterState().affinity,
    cooldowns: getRouterState().cooldowns,
    failures: getRouterState().lastFailures,
    latencies: getLatencyTracker().records,
    health: getHealthChecker().status,
    circuits: getCircuitBreaker().circuits,
    lastStatusUpdate: getRouterState().lastStatusUpdate,
    decisions: getDecisionLogger().decisions,
  };
}

function __testSetQuotaStorePath(filePath: string | null): void {
  quotaStorePathOverride = filePath;
}

function __testGetQuotaStore(): QuotaCooldownStore {
  return getQuotaStore(getQuotaStorePath());
}

function __testGetQuotaStorePath(): string {
  return getQuotaStorePath();
}

/**
 * @internal Test-only hooks for the quota cooldown suites. Not part of the
 * public API: stripped from the published type declarations (`stripInternal`)
 * and may change or disappear in any release.
 */
export const __internalQuotaTestHooks = {
  setQuotaStorePath: __testSetQuotaStorePath,
  getQuotaStore: __testGetQuotaStore,
  getQuotaStorePath: __testGetQuotaStorePath,
  executeRouteAttempt,
  forwardToProvider,
  probeChannel,
  routerHandler,
};

function __testCreateRouterState(): RouterState {
  return createRouterState();
}

function __testRunWithRouterState<T>(state: RouterState, fn: () => T): T {
  return routerStateStorage.run(state, fn);
}

export {
  getChannelPricing,
  estimateRequestCost,
  groupModelsByChannels,
  detectModelChanges,
  estimateContextTokens,
  shouldSummarizeForTarget,
  generateSimpleTextSummary,
  sanitizeContextForSwitch,
  recordFailure,
  resetRoutingPointer,
  resolveSummaryModel,
  recordLatency,
  getAverageLatency,
  sortChannelsByLatency,
  sortChannelsByCost,
  updateHealthStatus,
  canAttemptChannel,
  recordCircuitOutcome,
  updateFooterStatus,
  formatFooterStatus,
  formatRightAlignedStatusLine,
  formatUserFacingFailure,
  applyRouterRequestOptions,
  applyUpstreamRequestAuth,
  getStreamEventFailure,
  isAbortError,
  createMirrorModels,
  createFailoverStream,
  createGroupStream,
  routeRequest,
  determineChannelOrder,
  expandProviderModels,
  modelsFromRegistry,
  filterConfigurableModels,
  buildModelMap,
  __testResetInternalState,
  __testGetInternalState,
  __testCreateRouterState,
  __testRunWithRouterState,
  __testSetPiConfigDir,
  __testLoadModelsJson,
  __testLoadConfig,
  __testSaveConfig,
  __testRefreshConfigFromDisk,
  __testGetCachedModelMap,
  __testSetCurrentModelRegistry,
  __testGetConfigurableModels,
  __testGetSyncModels,
  __testRegisterRoutingAdapter,
  __testStartHealthProbes,
  __testGetHealthProbeTimerKeys,
  __testCalculateFileHash,
};
