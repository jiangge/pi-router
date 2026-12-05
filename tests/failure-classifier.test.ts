import { describe, expect, it } from 'vitest';
import { classifyFailure, getFailureCooldownMs, parseRetryAfter, structuredFailure } from '../core/failure-classifier.js';

describe('failure classifier', () => {
  it('does not mistake arbitrary words containing "connect" for network failures', () => {
    expect(classifyFailure('The connector returned an invalid request')).toEqual({
      kind: 'unknown',
      retryable: false,
    });
  });

  it('classifies concrete retryable transport failures', () => {
    expect(classifyFailure('ECONNREFUSED 127.0.0.1')).toEqual({ kind: 'network', retryable: true });
    expect(classifyFailure('Request timed out after 120000ms')).toEqual({ kind: 'timeout', retryable: true });
    expect(classifyFailure('429 rate limit exceeded')).toEqual({ kind: 'rate-limit', retryable: true });
  });

  it('keeps permanent auth failures on the configured cooldown', () => {
    const result = getFailureCooldownMs('401 invalid api key', 60_000);
    expect(result.classification.kind).toBe('auth');
    expect(result.cooldownMs).toBe(60_000);
  });

  it('uses a short cooldown for transient auth resolution and transport failures', () => {
    expect(getFailureCooldownMs('Registry auth temporarily unavailable', 60_000).cooldownMs).toBe(5_000);
    expect(getFailureCooldownMs('ENOTFOUND upstream.example', 60_000).cooldownMs).toBe(5_000);
    expect(getFailureCooldownMs('ETIMEDOUT', 60_000).cooldownMs).toBe(5_000);
  });
});

describe('quota classification (issue #13)', () => {
  const bridgeText = 'Claude quota exceeded — rate limit (seven_day) — resets 10:00:00: Claude Code returned an error result';

  it('classifies the pi-claude-bridge rejection as quota-exhausted, not rate-limit', () => {
    expect(classifyFailure(bridgeText)).toEqual({ kind: 'quota-exhausted', retryable: false });
    expect(classifyFailure('Claude quota exceeded — rate limit (seven_day_opus): x').kind).toBe('quota-exhausted');
  });

  it('classifies Codex and Claude Code usage-limit wording', () => {
    for (const text of [
      'You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.',
      'You have hit your usage limit',
      // pi-ai's Codex WebSocket transport (L4): `Codex error: ${server message}`.
      'Codex error: The usage limit has been reached',
      'usage_limit_reached',
      'usage_not_included',
      "You're out of extra usage · resets 6:30pm",
      'You have hit your weekly limit',
      'You have hit your session limit',
    ]) expect(classifyFailure(text).kind).toBe('quota-exhausted');
  });

  it('treats "the usage limit has been reached" as quota only with pi-ai\'s `Codex error:` prefix (R-L1)', () => {
    expect(classifyFailure('Error: Codex error: The usage limit has been reached').kind).toBe('quota-exhausted');
    expect(classifyFailure('429 The usage limit has been reached for this key').kind).toBe('rate-limit');
    expect(classifyFailure('Error: the usage limit has been reached, please upgrade your plan').kind).toBe('unknown');
    expect(classifyFailure('OpenRouter error: The usage limit has been reached').kind).toBe('unknown');
  });

  it('only treats window names as quota inside the bridge prefix (L6)', () => {
    expect(classifyFailure('429 rate limit for five_hour bucket').kind).toBe('rate-limit');
    expect(classifyFailure('seven_day report generated').kind).toBe('unknown');
  });

  it('never parses the absolute bridge clock text as a reset', () => {
    expect(structuredFailure(new Error(bridgeText)).retryAt).toBeUndefined();
  });

  it('parses the Codex relative "Try again in ~N min" hint', () => {
    const now = 1_000_000;
    const result = structuredFailure(new Error('You have hit your ChatGPT usage limit (plus plan). Try again in ~2 min.'), now);
    expect(result).toMatchObject({ kind: 'quota-exhausted', retryAt: now + 120_000 });
  });

  it('maps Codex usage-limit error codes to quota-exhausted', () => {
    expect(structuredFailure(Object.assign(new Error('limit'), { code: 'usage_limit_reached' })).kind).toBe('quota-exhausted');
  });
});

describe('Retry-After parsing (RC4 regression)', () => {
  const now = Date.UTC(2026, 11, 5, 3, 0, 0);

  it('treats a pure number as seconds before Date.parse ever sees it', () => {
    expect(parseRetryAfter('30', undefined, now)).toBe(now + 30_000);
    // Date.parse("3600") is the year 3600; it must be one hour, not a 24h cap.
    expect(parseRetryAfter('3600', undefined, now)).toBe(now + 3_600_000);
    expect(parseRetryAfter('1.5', undefined, now)).toBe(now + 1_500);
  });

  it('accepts HTTP-dates and retry-after-ms', () => {
    expect(parseRetryAfter(new Date(now + 90_000).toUTCString(), undefined, now)).toBe(now + 90_000);
    expect(parseRetryAfter(undefined, '2500', now)).toBe(now + 2_500);
    expect(parseRetryAfter('30', '2500', now)).toBe(now + 2_500);
  });

  it('caps at 24h and ignores past or garbage values', () => {
    expect(parseRetryAfter('999999', undefined, now)).toBe(now + 86_400_000);
    expect(parseRetryAfter('0', undefined, now)).toBeUndefined();
    expect(parseRetryAfter('soon', undefined, now)).toBeUndefined();
    expect(parseRetryAfter(new Date(now - 1000).toUTCString(), undefined, now)).toBeUndefined();
  });

  it('structuredFailure reads numeric Retry-After headers from thrown errors', () => {
    const err = Object.assign(new Error('429 Too Many Requests'), { status: 429, headers: { 'retry-after': '3600' } });
    expect(structuredFailure(err, now)).toMatchObject({ kind: 'rate-limit', status: 429, retryAt: now + 3_600_000 });
    const viaGet = Object.assign(new Error('429'), { headers: new Headers({ 'retry-after-ms': '1200' }) });
    expect(structuredFailure(viaGet, now).retryAt).toBe(now + 1_200);
  });
});
