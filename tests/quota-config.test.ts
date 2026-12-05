import { describe, expect, it } from 'vitest';
import { DEFAULT_QUOTA_MAX_RESET_MS, resolveQuotaSettings, validateQuotaConfig } from '../core/quota-config.js';

describe('quota config validation', () => {
  it('accepts the documented block and an absent block', () => {
    expect(() => validateQuotaConfig(undefined)).not.toThrow();
    expect(() => validateQuotaConfig({
      enabled: true,
      providers: { 'claude-bridge': { account: 'claude-main' }, anthropic: { account: 'claude-main' }, 'openai-codex': { scope: 'model' } },
      allowOverage: false,
      maxResetMs: 691200000,
    })).not.toThrow();
  });

  it('rejects unknown keys and wrong types strictly', () => {
    expect(() => validateQuotaConfig({ enable: true })).toThrow(/quota\.enable: unknown field/);
    expect(() => validateQuotaConfig({ enabled: 'yes' })).toThrow(/quota\.enabled/);
    expect(() => validateQuotaConfig({ maxResetMs: -1 })).toThrow(/quota\.maxResetMs/);
    expect(() => validateQuotaConfig({ providers: { x: { label: 'a' } } })).toThrow(/quota\.providers\.x\.label: unknown field/);
    expect(() => validateQuotaConfig({ providers: { x: { scope: 'global' } } })).toThrow(/scope/);
    expect(() => validateQuotaConfig({ providers: { x: { account: 'has space' } } })).toThrow(/account/);
    expect(() => validateQuotaConfig([])).toThrow(/expected object/);
  });

  it('resolves defaults: enabled, overage allowed, 8 day cap', () => {
    expect(resolveQuotaSettings(undefined).settings).toEqual({ enabled: true, providers: {}, allowOverage: true, maxResetMs: DEFAULT_QUOTA_MAX_RESET_MS });
    expect(DEFAULT_QUOTA_MAX_RESET_MS).toBe(691200000);
  });

  it('an invalid block resolves to disabled with the error text instead of throwing', () => {
    const result = resolveQuotaSettings({ enabled: true, bogus: 1 } as any);
    expect(result.settings.enabled).toBe(false);
    expect(result.error).toMatch(/bogus/);
  });
});
