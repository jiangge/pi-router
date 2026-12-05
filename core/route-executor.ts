import { structuredFailure, type FailureClassification } from './failure-classifier.js';
import type {
  AssistantMessageEventStream,
  Context,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  isAbortError,
  isAbortSignalAborted,
  type RelayProviderStreamResult,
} from "./stream-relay.js";

export type RouteAttemptSkipReason = "cooldown" | "circuit" | "capability" | "quota" | "quota-probe";

export type RouteAttemptExecutionResult =
  | { status: "skipped"; reason: RouteAttemptSkipReason; scope?: string; until?: number }
  | { status: "succeeded"; latencyMs: number }
  | { status: "failed"; error: string; aborted: boolean; committed: boolean; quotaScope?: string };

/** Provider quota scope blocking a route (issue #13). `probe`: reset passed, another request is probing. */
export type RouteQuotaBlock = { kind: "active" | "probe"; scope: string; until: number };

export type RouteQuotaAcquire =
  | { ok: true }
  | { ok: false; reason: "quota" | "quota-probe"; scope: string; until?: number };

/** What recordFailure reports back to the executor. */
export type RouteFailureOutcome = { quotaScope?: string };

export type RouteAttemptRoute<TModel> = {
  routeKey: string;
  routeLabel: string;
  model: TModel;
};

export type RouteAttemptDependencies<TModel, TModelConfig, TConfig> = {
  /** Pure quota check; runs before the alias cooldown and canAttempt (which mutates half-open state). */
  getQuotaBlock?: (route: RouteAttemptRoute<TModel>) => RouteQuotaBlock | undefined;
  /** Leases expired-unresolved quota scopes; runs after canAttempt and immediately before onAdmitted. */
  tryAcquireQuotaProbe?: (route: RouteAttemptRoute<TModel>) => RouteQuotaAcquire;
  getCooldownEnd: (stateModelId: string, routeKey: string) => number | undefined;
  canAttempt: (stateModelId: string, routeKey: string) => boolean;
  forward: (
    model: TModel,
    context: Context,
    options: SimpleStreamOptions | undefined,
    config: TConfig,
    virtualModelId: string,
  ) => AssistantMessageEventStream;
  relay: (
    stream: AssistantMessageEventStream,
    outputStream: AssistantMessageEventStream,
    options: SimpleStreamOptions | undefined,
    config: TConfig,
    onCommit: () => void,
  ) => Promise<RelayProviderStreamResult>;
  recordLatency: (stateModelId: string, routeKey: string, latencyMs: number) => void;
  /**
   * Returns `{ quotaScope }` when a provider quota scope now actively blocks this route (the
   * failure was handled by quota cooldowns). Only then does the failure bypass the circuit
   * breaker and health; any other failure, including a quota-class one with quota disabled
   * or without a recorded scope, counts exactly as before (L1).
   */
  recordFailure: (stateModelId: string, routeKey: string, error: string, config: TConfig, modelConfig: TModelConfig, details?: FailureClassification) => void | RouteFailureOutcome;
  updateHealth: (stateModelId: string, routeKey: string, healthy: boolean) => void;
  recordCircuit: (stateModelId: string, routeKey: string, success: boolean) => void;
  releaseCircuit: (stateModelId: string, routeKey: string) => void;
  debugLog?: (message: string) => void;
};

export type ExecuteRouteAttemptParams<TModel, TModelConfig, TConfig> = {
  stateModelId: string;
  route: RouteAttemptRoute<TModel>;
  modelConfig: TModelConfig;
  context: Context;
  options: SimpleStreamOptions | undefined;
  config: TConfig;
  outputStream: AssistantMessageEventStream;
  virtualModelId: string;
  onAdmitted?: () => void;
  onCommit?: (latencyMs: number) => void;
  onSuccess?: (latencyMs: number) => void;
};

export async function executeRouteAttempt<TModel, TModelConfig, TConfig>(
  params: ExecuteRouteAttemptParams<TModel, TModelConfig, TConfig>,
  deps: RouteAttemptDependencies<TModel, TModelConfig, TConfig>,
): Promise<RouteAttemptExecutionResult> {
  const {
    stateModelId,
    route,
    modelConfig,
    context,
    options,
    config,
    outputStream,
    virtualModelId,
    onAdmitted,
    onCommit,
    onSuccess,
  } = params;
  const routeKey = route.routeKey;
  // Quota deps fail open (H1): a quota problem must never disable routing.
  let quotaBlock: RouteQuotaBlock | undefined;
  try {
    quotaBlock = deps.getQuotaBlock?.(route);
  } catch (err) {
    deps.debugLog?.(`Quota lookup for ${route.routeLabel} failed (${err instanceof Error ? err.message : String(err)}); admitting route`);
  }
  if (quotaBlock) {
    const reason = quotaBlock.kind === "probe" ? "quota-probe" : "quota";
    deps.debugLog?.(`Route ${route.routeLabel} blocked by quota scope ${quotaBlock.scope} (${reason}), skipping`);
    return { status: "skipped", reason, scope: quotaBlock.scope, until: quotaBlock.until };
  }
  const cooldownEnd = deps.getCooldownEnd(stateModelId, routeKey);
  if (cooldownEnd && Date.now() < cooldownEnd) {
    deps.debugLog?.(`Route ${route.routeLabel} in cooldown, skipping`);
    return { status: "skipped", reason: "cooldown" };
  }
  if (!deps.canAttempt(stateModelId, routeKey)) {
    deps.debugLog?.(`Circuit breaker open for ${route.routeLabel}, skipping`);
    return { status: "skipped", reason: "circuit" };
  }
  let acquired: RouteQuotaAcquire | undefined;
  try {
    acquired = deps.tryAcquireQuotaProbe?.(route);
  } catch (err) {
    // Treated as a lost probe so the half-open slot taken by canAttempt is released below.
    deps.debugLog?.(`Quota probe acquire for ${route.routeLabel} failed (${err instanceof Error ? err.message : String(err)})`);
    acquired = { ok: false, reason: "quota-probe", scope: "" };
  }
  if (acquired && !acquired.ok) {
    const lease = acquired as Extract<RouteQuotaAcquire, { ok: false }>;
    deps.releaseCircuit(stateModelId, routeKey);
    deps.debugLog?.(`Route ${route.routeLabel} quota scope ${lease.scope} unavailable (${lease.reason}), skipping`);
    return { status: "skipped", reason: lease.reason, scope: lease.scope, ...(lease.until !== undefined ? { until: lease.until } : {}) };
  }

  onAdmitted?.();

  let stream: AssistantMessageEventStream;
  try {
    stream = deps.forward(route.model, context, options, config, virtualModelId);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const aborted = isAbortError(error) || isAbortSignalAborted(options);
    if (aborted) {
      deps.releaseCircuit(stateModelId, routeKey);
    } else {
      const details = structuredFailure(err);
      const outcome = details.status !== undefined || details.retryAt !== undefined || (err as any)?.code || details.kind === 'quota-exhausted' || details.kind === 'credit-exhausted'
        ? deps.recordFailure(stateModelId, routeKey, error, config, modelConfig, details)
        : deps.recordFailure(stateModelId, routeKey, error, config, modelConfig);
      recordUnhealthy(deps, stateModelId, routeKey, outcome);
    }
    return { status: "failed", error, aborted, committed: false };
  }

  const streamStartTime = Date.now();
  let commitLatencyMs: number | undefined;
  const relayResult = await deps.relay(stream, outputStream, options, config, () => {
    commitLatencyMs = Date.now() - streamStartTime;
    deps.recordLatency(stateModelId, routeKey, commitLatencyMs);
    onCommit?.(commitLatencyMs);
  });

  if (relayResult.ok) {
    const latencyMs = commitLatencyMs ?? (Date.now() - streamStartTime);
    deps.updateHealth(stateModelId, routeKey, true);
    deps.recordCircuit(stateModelId, routeKey, true);
    onSuccess?.(latencyMs);
    return { status: "succeeded", latencyMs };
  }

  const { error, aborted, committed } = relayResult as Extract<RelayProviderStreamResult, { ok: false }>;
  if (aborted) {
    deps.releaseCircuit(stateModelId, routeKey);
  } else {
    const details = (relayResult as any).details as FailureClassification | undefined;
    const outcome = details && (details.status !== undefined || details.retryAt !== undefined || details.kind === 'quota-exhausted' || details.kind === 'credit-exhausted')
      ? deps.recordFailure(stateModelId, routeKey, error, config, modelConfig, details)
      : deps.recordFailure(stateModelId, routeKey, error, config, modelConfig);
    recordUnhealthy(deps, stateModelId, routeKey, outcome);
  }
  return { status: "failed", error, aborted, committed };
}

/**
 * A provider quota that quota cooldowns now track (an active scope blocks the
 * route) is not route ill-health: release a half-open slot instead of
 * reopening the circuit, and leave health untouched, so the route returns
 * promptly at the quota reset. Every other failure, including a quota-class
 * failure with quota disabled or without a recorded scope (OpenAI
 * `insufficient_quota` with no reset), counts toward health and the circuit
 * exactly as before #13 (L1).
 */
function recordUnhealthy<TModel, TModelConfig, TConfig>(
  deps: RouteAttemptDependencies<TModel, TModelConfig, TConfig>,
  stateModelId: string,
  routeKey: string,
  outcome: void | RouteFailureOutcome,
): void {
  if (outcome && outcome.quotaScope) {
    deps.releaseCircuit(stateModelId, routeKey);
    return;
  }
  deps.updateHealth(stateModelId, routeKey, false);
  deps.recordCircuit(stateModelId, routeKey, false);
}
