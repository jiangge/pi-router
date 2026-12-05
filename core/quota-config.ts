/**
 * Optional top-level `quota` block (issue #13).
 *
 * ```json
 * "quota": {
 *   "enabled": true,
 *   "providers": { "claude-bridge": { "account": "claude-main" }, "anthropic": { "account": "claude-main" } },
 *   "allowOverage": true,
 *   "maxResetMs": 691200000
 * }
 * ```
 *
 * The block is validated separately from `groups`: a mistake here must never
 * disable routing, so callers notify and fall back to `enabled: false`.
 */
export type QuotaProviderConfig = {
  /** Shared account label. Providers with the same label share one cooldown (`account:<label>`). */
  account?: string;
  /** `model` forces model-scoped cooldowns for this provider; `account` is the default. */
  scope?: 'account' | 'model';
};

export type QuotaConfig = {
  enabled?: boolean;
  providers?: Record<string, QuotaProviderConfig>;
  /** Default true: a rejected window still served from Extra Usage records no cooldown. */
  allowOverage?: boolean;
  /** Upper bound for a provider quota reset. Default 8 days. */
  maxResetMs?: number;
};

export const DEFAULT_QUOTA_MAX_RESET_MS = 8 * 24 * 60 * 60 * 1000;
/** Plain Retry-After hints keep the historical 24h cap. */
export const RETRY_AFTER_MAX_MS = 24 * 60 * 60 * 1000;

export type QuotaSettings = {
  enabled: boolean;
  providers: Record<string, QuotaProviderConfig>;
  allowOverage: boolean;
  maxResetMs: number;
};

export const DISABLED_QUOTA_SETTINGS: QuotaSettings = Object.freeze({
  enabled: false,
  providers: {},
  allowOverage: true,
  maxResetMs: DEFAULT_QUOTA_MAX_RESET_MS,
}) as QuotaSettings;

const ACCOUNT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;

/** Strict validation in the style of validateGroups. Throws `quota.<path>: <reason>`. */
export function validateQuotaConfig(quota: unknown): void {
  if (quota === undefined) return;
  const fail = (path: string, reason: string): never => { throw new Error(`${path}: ${reason}`); };
  const keys = (value: any, allowed: string[], path: string) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected object');
    for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${path}.${key}`, 'unknown field');
  };
  const q = quota as any;
  keys(q, ['enabled', 'providers', 'allowOverage', 'maxResetMs'], 'quota');
  if (q.enabled !== undefined && typeof q.enabled !== 'boolean') fail('quota.enabled', 'expected boolean');
  if (q.allowOverage !== undefined && typeof q.allowOverage !== 'boolean') fail('quota.allowOverage', 'expected boolean');
  if (q.maxResetMs !== undefined && (!Number.isFinite(q.maxResetMs) || q.maxResetMs <= 0))
    fail('quota.maxResetMs', 'expected positive finite duration');
  if (q.providers !== undefined) {
    keys(q.providers, Object.keys(q.providers ?? {}), 'quota.providers');
    for (const [provider, value] of Object.entries(q.providers as Record<string, any>)) {
      const p = `quota.providers.${provider}`;
      if (!provider.trim()) fail(p, 'empty provider id');
      keys(value, ['account', 'scope'], p);
      if (value.account !== undefined && (typeof value.account !== 'string' || !ACCOUNT_LABEL.test(value.account)))
        fail(`${p}.account`, 'expected label of letters, digits, . _ @ -');
      if (value.scope !== undefined && !['account', 'model'].includes(value.scope)) fail(`${p}.scope`, 'expected account/model');
    }
  }
}

/** Non-throwing: invalid blocks resolve to disabled settings plus the error text. */
export function resolveQuotaSettings(quota: QuotaConfig | undefined): { settings: QuotaSettings; error?: string } {
  try {
    validateQuotaConfig(quota);
  } catch (error) {
    return { settings: DISABLED_QUOTA_SETTINGS, error: error instanceof Error ? error.message : String(error) };
  }
  return {
    settings: {
      enabled: quota?.enabled !== false,
      providers: { ...(quota?.providers ?? {}) },
      allowOverage: quota?.allowOverage !== false,
      maxResetMs: quota?.maxResetMs ?? DEFAULT_QUOTA_MAX_RESET_MS,
    },
  };
}
