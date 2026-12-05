export type FailureKind =
  | "transient-auth"
  | "network"
  | "timeout"
  | "rate-limit"
  | "quota-exhausted"
  | "credit-exhausted"
  | "auth"
  | "abort"
  | "provider"
  | "unknown";

export type FailureClassification = {
  kind: FailureKind;
  retryable: boolean;
  retryAt?: number;
  status?: number;
};

/**
 * Retry-After as seconds (pure number, checked before any Date.parse: Node
 * parses "3600" as the year 3600), an HTTP-date, or `retry-after-ms`.
 * Returns an absolute timestamp capped at `capMs` from now.
 */
export function parseRetryAfter(raw: unknown, rawMs: unknown, now = Date.now(), capMs = 86400000): number | undefined {
  let retryAt: number | undefined;
  if (typeof rawMs === 'string' && /^\d+(?:\.\d+)?$/.test(rawMs.trim())) {
    retryAt = now + Number(rawMs.trim());
  } else if (typeof raw === 'string' && raw.trim()) {
    const value = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(value)) retryAt = now + Number(value) * 1000;
    else {
      const date = Date.parse(value);
      if (Number.isFinite(date)) retryAt = date;
    }
  }
  if (retryAt === undefined || !Number.isFinite(retryAt) || retryAt <= now) return undefined;
  return Math.min(retryAt, now + capMs);
}

/** Only structured provider fields are accepted as reset hints; never infer balances from usage. */
export function structuredFailure(error: unknown, now = Date.now()): FailureClassification {
  const e = error as any;
  const message = typeof error === 'string' ? error : e?.message ?? String(error);
  const base = classifyFailure(message);
  const status = Number(e?.status ?? e?.statusCode);
  const header = (name: string) => e?.headers?.get?.(name) ?? e?.headers?.[name];
  let retryAt = parseRetryAfter(header('retry-after'), header('retry-after-ms'), now);
  const code = e?.code ?? e?.error?.code;
  const quotaCode = code === 'insufficient_quota' || code === 'usage_limit_reached' || code === 'usage_not_included';
  const kind = quotaCode ? 'quota-exhausted' : base.kind;
  // Codex words its reset as a relative hint; absolute clock text ("resets 10:00:00") is never parsed.
  const relative = kind === 'quota-exhausted' ? /Try again in ~(\d+(?:\.\d+)?) min/i.exec(message)?.[1] : undefined;
  if (retryAt === undefined && relative !== undefined) retryAt = Math.min(now + Number(relative) * 60000, now + 86400000);
  return { ...base,
    ...(quotaCode ? { kind: 'quota-exhausted' as const, retryable: false } : {}),
    ...(code === 'insufficient_credits' ? { kind: 'credit-exhausted' as const, retryable: false } : {}),
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? {status} : {}),
    ...(retryAt !== undefined && retryAt > now ? {retryAt} : {}),
  };
}

/**
 * Codex `usage_limit_reached` as pi-ai's Codex WebSocket transport reports it
 * (`Codex error: ${server message}`). Only the `Codex error:` prefix, which
 * pi-ai adds for the openai-codex provider alone, makes the generic sentence a
 * Codex quota signal (R-L1).
 */
export const CODEX_WS_USAGE_LIMIT = /(?:^|:\s*)Codex error:\s*the usage limit has been reached\b/i;

export function classifyFailure(error: string): FailureClassification {
  const text = error || "";
  const lower = text.toLowerCase();
  const statusCode = text.match(/(?:^|\D)(401|403|408|409|429|500|502|503|504)(?:\D|$)/)?.[1];

  if (
    lower.includes("registry auth temporarily unavailable") ||
    lower.includes("auth resolution temporarily unavailable") ||
    lower.includes("credential store temporarily unavailable") ||
    lower.includes("authentication temporarily unavailable")
  ) {
    return { kind: "transient-auth", retryable: true };
  }

  if (
    lower.includes("aborterror") ||
    lower.includes("request was aborted") ||
    lower.includes("operation was aborted")
  ) {
    return { kind: "abort", retryable: false };
  }

  if (
    statusCode === "401" ||
    statusCode === "403" ||
    lower.includes("invalid token") ||
    lower.includes("invalid api key") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("no api key")
  ) {
    return { kind: "auth", retryable: false };
  }

  if (/insufficient_quota|quota exhausted|usage limit reached/i.test(text)) return {kind:'quota-exhausted',retryable:false};
  // pi-claude-bridge prefixes subscription-window rejections with this exact phrase.
  if (/(?:^|:\s)Claude quota exceeded\b/.test(text)) return {kind:'quota-exhausted',retryable:false};
  // Codex (pi-ai openai-codex-responses) and Claude Code usage-limit wording.
  if (/hit your (?:chatgpt )?usage limit|usage_limit_reached|usage_not_included|out of extra usage|hit your (?:weekly|session) limit/i.test(text)) return {kind:'quota-exhausted',retryable:false};
  // pi-ai's Codex WebSocket transport surfaces the raw server message as `Codex error: The usage limit has been reached`.
  // The bare sentence is generic English other providers may use, so it counts only with that prefix (R-L1).
  if (CODEX_WS_USAGE_LIMIT.test(text)) return {kind:'quota-exhausted',retryable:false};
  if (/insufficient_credits|credit balance.*(?:low|exhausted)|insufficient balance/i.test(text)) return {kind:'credit-exhausted',retryable:false};

  if (
    statusCode === "429" ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  ) {
    return { kind: "rate-limit", retryable: true };
  }

  if (
    statusCode === "408" ||
    lower.includes("etimedout") ||
    lower.includes("timeout") ||
    lower.includes("timed out")
  ) {
    return { kind: "timeout", retryable: true };
  }

  if (
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("enotfound") ||
    lower.includes("ehostunreach") ||
    lower.includes("enetunreach") ||
    lower.includes("connection error") ||
    lower.includes("connection refused") ||
    lower.includes("dns lookup failed")
  ) {
    return { kind: "network", retryable: true };
  }

  if (statusCode && ["500", "502", "503", "504"].includes(statusCode)) {
    return { kind: "provider", retryable: true };
  }

  return { kind: "unknown", retryable: false };
}

export function getFailureCooldownMs(
  error: string,
  configuredCooldownMs: number,
): { cooldownMs: number; classification: FailureClassification } {
  const classification = classifyFailure(error);

  if (
    classification.kind === "transient-auth" ||
    classification.kind === "network" ||
    classification.kind === "timeout"
  ) {
    return { cooldownMs: 5000, classification };
  }

  return { cooldownMs: configuredCooldownMs, classification };
}
