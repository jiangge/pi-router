import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QuotaCooldownStore,
  QUOTA_RESET_GRACE_MS,
  accountScope,
  applicableScopes,
  claimToScope,
  createQuotaStash,
  evaluateUnifiedHeaders,
  familyOfModel,
  findQuotaBlock,
  formatLocalTime,
  getQuotaStore,
  observeQuotaResponse,
  parseQuotaFailureText,
  parseResetTime,
  planQuotaFailure,
  __resetQuotaStoresForTest,
  type QuotaRecordOp,
} from '../core/quota-cooldown.js';
import { resolveQuotaSettings, type QuotaConfig } from '../core/quota-config.js';
import { classifyFailure } from '../core/failure-classifier.js';

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 5, 2, 0, 0);
const settings = (quota?: QuotaConfig) => resolveQuotaSettings(quota).settings;
const unified = (fields: Record<string, string | number>) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [`anthropic-ratelimit-unified-${k}`, String(v)]));
const sec = (ms: number) => Math.floor(ms / 1000);

let dir: string;
let clock: number;
const newStore = (file = path.join(dir, 'quota-cooldowns.json'), extra: any = {}) =>
  new QuotaCooldownStore(file, { now: () => clock, ...extra });
const rec = (scope: string, until: number, extra: Partial<QuotaRecordOp> = {}): QuotaRecordOp => ({
  scope, until, reason: 'test', source: 'bridge-unified-headers', observedAt: clock, capMs: 8 * DAY, ...extra,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-router-quota-'));
  clock = T0;
});
afterEach(() => {
  __resetQuotaStoresForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('scopes', () => {
  it('uses user labels so different providers on one subscription share a scope', () => {
    const s = settings({ providers: { 'claude-bridge': { account: 'claude-main' }, anthropic: { account: 'claude-main' } } });
    expect(accountScope('claude-bridge', s)).toBe('account:claude-main');
    expect(accountScope('anthropic', s)).toBe('account:claude-main');
    // L-8: default labels are namespaced, so a user label equal to a provider id cannot merge them.
    expect(accountScope('openai-codex', s)).toBe('account:provider:openai-codex');
  });

  it('maps claims to account, family and unknown scopes', () => {
    const s = settings();
    for (const claim of ['five_hour', 'seven_day', 'seven_day_overage_included', 'overage', undefined]) {
      expect(claimToScope(claim, 'claude-bridge', 'claude-sonnet-4-5', s)).toEqual({ scope: 'account:provider:claude-bridge', kind: 'account' });
    }
    expect(claimToScope('seven_day_opus', 'claude-bridge', 'claude-opus-5-5', s).scope).toBe('account:provider:claude-bridge/family:opus');
    expect(claimToScope('seven_day_sonnet', 'claude-bridge', 'claude-opus-5-5', s).scope).toBe('account:provider:claude-bridge/family:sonnet');
    const log = vi.fn();
    expect(claimToScope('brand_new', 'claude-bridge', 'm', s, log).kind).toBe('account');
    claimToScope('brand_new', 'claude-bridge', 'm', s, log);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('honours scope:"model" overrides', () => {
    const s = settings({ providers: { 'openai-codex': { scope: 'model' } } });
    expect(claimToScope('five_hour', 'openai-codex', 'gpt-5', s)).toEqual({ scope: 'model:openai-codex#gpt-5', kind: 'model' });
    expect(applicableScopes('openai-codex', 'gpt-5', s)).toEqual(['model:openai-codex#gpt-5']);
  });

  it('matches families on prefixed ids too (M-4)', () => {
    expect(familyOfModel('claude-opus-5-5')).toBe('opus');
    expect(familyOfModel('anthropic/claude-sonnet-4-5')).toBe('sonnet');
    expect(familyOfModel('claude-haiku-4-5')).toBeUndefined();
    expect(familyOfModel('claude-fable-5')).toBeUndefined();
    expect(applicableScopes('claude-bridge', 'claude-opus-5-5', settings())).toEqual([
      'account:provider:claude-bridge', 'account:provider:claude-bridge/family:opus', 'model:claude-bridge#claude-opus-5-5',
    ]);
  });
});

describe('unified header evaluation', () => {
  const s = settings();
  const reset7d = T0 + 3 * DAY;

  it('parses epoch seconds, epoch ms and ISO resets', () => {
    expect(parseResetTime(String(sec(reset7d)))).toBe(sec(reset7d) * 1000);
    expect(parseResetTime(String(reset7d))).toBe(reset7d);
    expect(parseResetTime(new Date(reset7d).toISOString())).toBe(reset7d);
    expect(parseResetTime('nope')).toBeUndefined();
  });

  it('records an account scope with grace for a rejected seven_day window', () => {
    const r = evaluateUnifiedHeaders(unified({ status: 'rejected', reset: sec(reset7d), 'representative-claim': 'seven_day', '7d-utilization': 1, '7d-reset': sec(reset7d) }), 200, 'claude-bridge', 'claude-opus-5-5', s, T0);
    expect(r.records).toHaveLength(1);
    expect(r.records[0]).toMatchObject({ scope: 'account:provider:claude-bridge', until: sec(reset7d) * 1000 + QUOTA_RESET_GRACE_MS, source: 'bridge-unified-headers', claim: 'seven_day' });
  });

  it('ignores allowed and allowed_warning', () => {
    expect(evaluateUnifiedHeaders(unified({ status: 'allowed', reset: sec(reset7d) }), 200, 'p', 'm', s, T0).records).toEqual([]);
    expect(evaluateUnifiedHeaders(unified({ status: 'allowed_warning', reset: sec(reset7d) }), 200, 'p', 'm', s, T0).records).toEqual([]);
  });

  it('records nothing when overage serves the request, unless allowOverage is false', () => {
    const h = unified({ status: 'rejected', reset: sec(reset7d), 'representative-claim': 'seven_day', 'overage-status': 'allowed' });
    expect(evaluateUnifiedHeaders(h, 200, 'p', 'm', s, T0)).toMatchObject({ rejected: true, overageServed: true, records: [] });
    expect(evaluateUnifiedHeaders(h, 200, 'p', 'm', settings({ allowOverage: false }), T0).records).toHaveLength(1);
    expect(evaluateUnifiedHeaders({ ...h, 'anthropic-ratelimit-unified-overage-status': 'rejected' }, 200, 'p', 'm', s, T0).records).toHaveLength(1);
  });

  it('records nothing from headers when the reset is missing', () => {
    expect(evaluateUnifiedHeaders(unified({ status: 'rejected', 'representative-claim': 'seven_day' }), 200, 'p', 'm', s, T0).records).toEqual([]);
  });

  it('falls back to the claim window reset via the abbreviation table', () => {
    const r = evaluateUnifiedHeaders(unified({ status: 'rejected', 'representative-claim': 'seven_day', '7d-reset': sec(reset7d) }), 200, 'p', 'm', s, T0);
    expect(r.records[0].until).toBe(sec(reset7d) * 1000 + QUOTA_RESET_GRACE_MS);
  });

  it('extends a 5h rejection to the 7d reset when 7d is also full, but not the overage reset', () => {
    const reset5h = T0 + 2 * H;
    const r = evaluateUnifiedHeaders(unified({
      status: 'rejected', reset: sec(reset5h), 'representative-claim': 'five_hour',
      '5h-utilization': 1, '5h-reset': sec(reset5h), '7d-utilization': 1, '7d-reset': sec(reset7d),
      'overage-reset': sec(T0 + 20 * DAY),
    }), 200, 'p', 'm', s, T0);
    expect(r.records[0].until).toBe(sec(reset7d) * 1000 + QUOTA_RESET_GRACE_MS);
  });

  it('5h full only does not produce a 7d block, on both utilization scales (M-3)', () => {
    const reset5h = T0 + 2 * H;
    for (const [full, partial] of [[1, 0.4], [100, 40], [99.7, 63]]) {
      const r = evaluateUnifiedHeaders(unified({
        status: 'rejected', reset: sec(reset5h), 'representative-claim': 'five_hour',
        '5h-utilization': full, '5h-reset': sec(reset5h), '7d-utilization': partial, '7d-reset': sec(reset7d),
      }), 200, 'p', 'm', s, T0);
      expect(r.records).toHaveLength(1);
      expect(r.records[0].until).toBe(sec(reset5h) * 1000 + QUOTA_RESET_GRACE_MS);
    }
    // percent scale: a full 7d window does extend
    const r = evaluateUnifiedHeaders(unified({
      status: 'rejected', reset: sec(reset5h), 'representative-claim': 'five_hour',
      '5h-utilization': 100, '5h-reset': sec(reset5h), '7d-utilization': 100, '7d-reset': sec(reset7d),
    }), 200, 'p', 'm', s, T0);
    expect(r.records[0].until).toBe(sec(reset7d) * 1000 + QUOTA_RESET_GRACE_MS);
  });

  it('a seven_day_opus claim blocks only the opus family; a full 7d window becomes its own account entry', () => {
    const famReset = T0 + 4 * DAY;
    const only = evaluateUnifiedHeaders(unified({ status: 'rejected', reset: sec(famReset), 'representative-claim': 'seven_day_opus', 'seven_day_opus-utilization': 1, '7d-utilization': 0.5, '7d-reset': sec(reset7d) }), 200, 'claude-bridge', 'claude-opus-5-5', s, T0);
    expect(only.records.map(r => r.scope)).toEqual(['account:provider:claude-bridge/family:opus']);
    expect(only.familyMismatch).toBeUndefined();
    const both = evaluateUnifiedHeaders(unified({ status: 'rejected', reset: sec(famReset), 'representative-claim': 'seven_day_opus', '7d-utilization': 1, '7d-reset': sec(reset7d) }), 200, 'claude-bridge', 'claude-opus-5-5', s, T0);
    expect(both.records.map(r => [r.scope, r.until])).toEqual([
      ['account:provider:claude-bridge/family:opus', sec(famReset) * 1000 + QUOTA_RESET_GRACE_MS],
      ['account:provider:claude-bridge', sec(reset7d) * 1000 + QUOTA_RESET_GRACE_MS],
    ]);
  });

  it('a family claim on a model outside the family yields a deferred model block (M-4, L4-11)', () => {
    const r = evaluateUnifiedHeaders(unified({ status: 'rejected', reset: sec(T0 + DAY), 'representative-claim': 'seven_day_opus' }), 200, 'claude-bridge', 'claude-fable-5', s, T0);
    expect(r.records.map(x => x.scope)).toEqual(['account:provider:claude-bridge/family:opus']);
    expect(r.familyMismatch?.scope).toBe('model:claude-bridge#claude-fable-5');
  });

  it('labels native 429 unified headers as anthropic-429', () => {
    const r = evaluateUnifiedHeaders(unified({ status: 'rejected', reset: sec(reset7d), 'representative-claim': 'five_hour' }), 429, 'anthropic', 'm', s, T0);
    expect(r.records[0].source).toBe('anthropic-429');
  });
});

describe('response observer', () => {
  it('records synchronously, keeps the most severe response and never throws', () => {
    const store = newStore();
    const stash = createQuotaStash();
    const ctx = { store, settings: settings(), provider: 'claude-bridge', modelId: 'claude-opus-5-5', now: T0 };
    observeQuotaResponse(stash, { status: 200, headers: unified({ status: 'rejected', reset: sec(T0 + DAY), 'representative-claim': 'seven_day' }) }, ctx);
    observeQuotaResponse(stash, { status: 200, headers: unified({ status: 'allowed' }) }, ctx);
    expect(stash.rejected).toBe(true);
    expect(stash.unified?.['anthropic-ratelimit-unified-status']).toBe('rejected');
    expect(stash.recorded.map(r => r.scope)).toEqual(['account:provider:claude-bridge']);
    expect(store.scopeState('account:provider:claude-bridge').state).toBe('active');
    expect(() => observeQuotaResponse(stash, { headers: { get: () => { throw new Error('boom'); }, forEach: () => { throw new Error('boom'); } } } as any, ctx)).not.toThrow();
  });

  it('a stale "allowed" never clears an active scope (M4)', () => {
    const store = newStore();
    store.record(rec('account:provider:claude-bridge', T0 + DAY));
    observeQuotaResponse(createQuotaStash(), { status: 200, headers: unified({ status: 'allowed', reset: sec(T0 + 2 * H) }) },
      { store, settings: settings(), provider: 'claude-bridge', modelId: 'm', now: T0 });
    expect(store.scopeState('account:provider:claude-bridge').state).toBe('active');
  });

  it('stashes Retry-After for streaming failures and does not record when quota is disabled', () => {
    const store = newStore();
    const stash = createQuotaStash();
    observeQuotaResponse(stash, { status: 429, headers: { 'retry-after': '120', ...unified({ status: 'rejected', reset: sec(T0 + DAY) }) } },
      { store, settings: settings({ enabled: false }), provider: 'p', modelId: 'm', now: T0 });
    expect(stash.retryAfter).toBe('120');
    expect(store.entries()).toEqual([]);
  });
});

describe('store persistence and multi-process semantics', () => {
  it('persists with 0600 in a 0700 directory and survives a new instance (restart)', () => {
    const file = path.join(dir, 'pi-router', 'quota-cooldowns.json');
    const a = newStore(file);
    expect(a.record(rec('account:x', T0 + H))).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    const b = newStore(file);
    expect(b.scopeState('account:x')).toMatchObject({ state: 'active', until: T0 + H });
  });

  it('keeps max(until) per scope and writes only on change', () => {
    const a = newStore();
    a.record(rec('s', T0 + 2 * H));
    const mtime = fs.statSync(a.filePath).ino;
    expect(a.record(rec('s', T0 + H))).toBe(false);
    expect(fs.statSync(a.filePath).ino).toBe(mtime);
    expect(a.record(rec('s', T0 + 3 * H))).toBe(true);
    expect(a.scopeState('s')).toMatchObject({ until: T0 + 3 * H });
    expect(a.record(rec('s2', T0 - 1))).toBe(false);
  });

  it('clamps until to the cap on record and on load', () => {
    const a = newStore();
    a.record(rec('s', T0 + 30 * DAY));
    expect(a.scopeState('s')).toMatchObject({ until: T0 + 8 * DAY });
    fs.writeFileSync(a.filePath, JSON.stringify({ version: 1, entries: { h: { scope: 'h', until: T0 + 90 * DAY, recordedAt: T0, reason: 'r', source: 'fixed' } }, tombstones: {} }));
    const b = newStore();
    expect(b.scopeState('h')).toMatchObject({ until: T0 + 8 * DAY });
  });

  it('merges records from two instances and reloads on file change', () => {
    const a = newStore();
    const b = newStore();
    a.record(rec('account:a', T0 + H));
    b.record(rec('account:b', T0 + 2 * H));
    expect(a.entries().map(e => e.scope).sort()).toEqual(['account:a', 'account:b']);
    expect(b.entries().map(e => e.scope).sort()).toEqual(['account:a', 'account:b']);
  });

  it('a tombstone from one instance clears the scope everywhere, and wins over older observations', () => {
    const a = newStore();
    const b = newStore();
    const observedEarly = clock;
    a.record(rec('s', T0 + H));
    clock += 10;
    b.tombstone(['s']);
    expect(a.scopeState('s').state).toBe('absent');
    // A rejection observed before the clear (e.g. a replayed op) does not resurrect it.
    expect(a.record(rec('s', T0 + 2 * H, { observedAt: observedEarly }))).toBe(false);
    // A rejection observed after the clear does.
    clock += 10;
    expect(a.record(rec('s', T0 + 2 * H, { observedAt: clock }))).toBe(true);
  });

  it('retains expired entries across reloads until tombstoned or past the GC horizon (R3-M1)', () => {
    const a = newStore();
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    a.record(rec('unrelated', T0 + 3 * H)); // a write that runs GC
    const b = newStore();
    expect(b.scopeState('s').state).toBe('expired');
    clock = T0 + H + 8 * DAY + 1;
    b.record(rec('another', clock + H));
    expect(b.scopeState('s').state).toBe('absent');
  });

  it('GCs tombstones after the horizon without resurrecting entries (L4-5b)', () => {
    const a = newStore();
    a.record(rec('s', T0 + H));
    clock += 1;
    a.tombstone(['s']);
    clock += 8 * DAY + 10;
    a.record(rec('x', clock + H));
    expect(a.tombstones().map(t => t.scope)).toEqual([]);
    expect(a.scopeState('s').state).toBe('absent');
  });
});

describe('probe leases', () => {
  const scopes = ['account:provider:claude-bridge', 'account:provider:claude-bridge/family:opus', 'model:claude-bridge#claude-opus-5-5'];

  it('needs no lease while nothing is expired, and refuses while a scope is active', () => {
    const a = newStore();
    expect(a.tryAcquire(scopes, 'me', 60_000)).toEqual({ ok: true, leased: [], acquiredAt: T0 });
    a.record(rec(scopes[0], T0 + H));
    expect(a.tryAcquire(scopes, 'me', 60_000)).toMatchObject({ ok: false, reason: 'quota', scope: scopes[0] });
  });

  it('exactly one probe wins across two instances after expiry (R3-M1)', () => {
    const a = newStore();
    const b = newStore();
    a.record(rec(scopes[0], T0 + H));
    clock = T0 + H + 1;
    const first = a.tryAcquire(scopes, 'pa', 60_000);
    const second = b.tryAcquire(scopes, 'pb', 60_000);
    expect(first).toMatchObject({ ok: true, leased: [scopes[0]] });
    expect(second).toMatchObject({ ok: false, reason: 'quota-probe' });
    const block = findQuotaBlock(b, settings(), 'claude-bridge', 'claude-opus-5-5', clock);
    expect(block).toMatchObject({ kind: 'probe', scope: scopes[0] });
  });

  it('leases account and family together; one commit resolves both (R3-M3)', () => {
    const a = newStore();
    a.record(rec(scopes[0], T0 + H));
    a.record(rec(scopes[1], T0 + H));
    clock = T0 + H + 1;
    const lease = a.tryAcquire(scopes, 'p', 60_000) as any;
    expect(lease.leased).toEqual([scopes[0], scopes[1]]);
    clock += 100;
    a.tombstone(lease.leased, lease.acquiredAt, 'p');
    expect(a.scopeState(scopes[0]).state).toBe('absent');
    expect(a.scopeState(scopes[1]).state).toBe('absent');
    expect(a.tryAcquire(scopes, 'q', 60_000)).toMatchObject({ ok: true, leased: [] });
  });

  it('refuses the whole lease if any applicable scope is still active', () => {
    const a = newStore();
    a.record(rec(scopes[0], T0 + H));
    a.record(rec(scopes[1], T0 + 5 * H));
    clock = T0 + 2 * H;
    expect(a.tryAcquire(scopes, 'p', 60_000)).toMatchObject({ ok: false, reason: 'quota', scope: scopes[1] });
    expect(a.scopeState(scopes[0])).toMatchObject({ state: 'expired', probing: false });
  });

  it('a crashed lease frees itself after probeUntil', () => {
    const a = newStore();
    a.record(rec(scopes[0], T0 + H));
    clock = T0 + H + 1;
    expect(a.tryAcquire(scopes, 'crashed', 30_000).ok).toBe(true);
    const b = newStore();
    expect(b.tryAcquire(scopes, 'b', 30_000).ok).toBe(false);
    clock += 30_001;
    expect(b.tryAcquire(scopes, 'b', 30_000)).toMatchObject({ ok: true, leased: [scopes[0]] });
  });

  it('release returns the scope to expired-unresolved without re-blocking', () => {
    const a = newStore();
    a.record(rec(scopes[0], T0 + H));
    clock = T0 + H + 1;
    a.tryAcquire(scopes, 'p', 60_000);
    a.release([scopes[0]], 'p');
    expect(a.scopeState(scopes[0])).toMatchObject({ state: 'expired', probing: false });
    expect(a.tryAcquire(scopes, 'q', 60_000).ok).toBe(true);
  });

  it('a record applied during the lease survives the commit tombstone (R3-M2, L4-5a)', () => {
    const a = newStore();
    const other = newStore();
    a.record(rec(scopes[0], T0 + H));
    clock = T0 + H + 1;
    const lease = a.tryAcquire(scopes, 'p', 60_000) as any;
    clock += 50;
    // Another process records a fresh rejection that extends the pre-lease entry.
    other.record(rec(scopes[0], clock + 2 * H, { observedAt: clock }));
    clock += 50;
    a.tombstone(lease.leased, lease.acquiredAt, 'p');
    const state = a.scopeState(scopes[0]);
    expect(state.state).toBe('active');
    expect((state as any).entry.probeOwner).toBeUndefined();
  });

  it('another process write does not resurrect a released lease (op-based writes)', () => {
    const a = newStore();
    const b = newStore();
    a.record(rec(scopes[0], T0 + H));
    clock = T0 + H + 1;
    b.entries(); // b caches the pre-lease view
    a.tryAcquire(scopes, 'p', 60_000);
    a.release([scopes[0]], 'p');
    b.record(rec('unrelated', clock + H));
    expect(a.scopeState(scopes[0])).toMatchObject({ state: 'expired', probing: false });
  });
});

describe('review fixes (L1, L2, L5)', () => {
  it('L1: a rejected header whose reset is already past is not stashed as recorded, so the text fallback applies', () => {
    const s = settings();
    const store = newStore();
    const stash = createQuotaStash();
    observeQuotaResponse(stash, { status: 200, headers: unified({ status: 'rejected', 'representative-claim': 'seven_day', reset: sec(clock - 10 * 60_000) }) },
      { store, settings: s, provider: 'claude-bridge', modelId: 'claude-opus-5-5', now: clock });
    expect(stash.rejected).toBe(true);
    expect(stash.recorded).toEqual([]);
    expect(store.entries()).toEqual([]);
    const plan = planQuotaFailure({
      settings: s, provider: 'claude-bridge', modelId: 'claude-opus-5-5', now: clock, configuredCooldownMs: 300_000, stash,
      error: 'Claude quota exceeded — rate limit (seven_day) — resets 10:00:00: x', details: { kind: 'quota-exhausted', retryable: false },
    });
    expect(plan.records).toEqual([expect.objectContaining({ scope: 'account:provider:claude-bridge', until: clock + 300_000, source: 'fixed' })]);
  });

  it('L2: the horizon clamp is applied the same way by readers, acquire, record and GC', () => {
    const file = path.join(dir, 'quota-cooldowns.json');
    const entry = { scope: 's', until: T0 + 30 * DAY, recordedAt: T0 - 9 * DAY, reason: 'x', source: 'fixed' };
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: { s: entry }, tombstones: {} }));
    const a = newStore();
    a.setHorizon(8 * DAY);
    expect(a.scopeState('s')).toMatchObject({ state: 'expired', until: T0 - DAY });
    expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: ['s'] });
    // A real new rejection replaces the clamped entry instead of being swallowed by its raw until.
    expect(a.record(rec('s', T0 + H))).toBe(true);
    expect(a.scopeState('s')).toMatchObject({ state: 'active', until: T0 + H });
    // GC uses the clamped until too.
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: { s: entry }, tombstones: {} }));
    const b = newStore();
    b.setHorizon(4 * DAY);
    clock = T0 + 4 * DAY;
    b.record(rec('other', clock + H));
    expect(newStore().entries().map(e => e.scope)).toEqual(['other']);
  });

  it('L5: an expired Retry-After entry needs no probe and is collected', () => {
    const a = newStore();
    a.record(rec('model:p#m', T0 + 30_000, { source: 'retry-after' }));
    expect(a.scopeState('model:p#m').state).toBe('active');
    clock = T0 + 31_000;
    expect(a.scopeState('model:p#m').state).toBe('absent');
    expect(findQuotaBlock(a, settings(), 'p', 'm', clock)).toBeUndefined();
    expect(a.tryAcquire(['model:p#m'], 'one', 60_000)).toEqual({ ok: true, leased: [], acquiredAt: clock });
    expect(a.tryAcquire(['model:p#m'], 'two', 60_000)).toEqual({ ok: true, leased: [], acquiredAt: clock });
    a.record(rec('x', clock + H));
    expect(newStore().entries().map(e => e.scope)).toEqual(['x']);
    // Provider resets (non Retry-After) still require the single-flight probe.
    a.record(rec('account:q', clock + 1_000));
    clock += 2_000;
    expect(a.scopeState('account:q').state).toBe('expired');
  });
});

describe('lock handling (L4-7, L3-1)', () => {
  it('queues a record when the lock is busy and replays it later', () => {
    const a = newStore(undefined, { lockTimeoutMs: 20, flushBackoffMs: 0 });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(a.lockPath, 'other');
    const started = Date.now();
    a.record(rec('s', T0 + H));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(a.pendingOps).toBe(1);
    expect(a.scopeState('s', T0, false).state).toBe('active'); // local admission already sees it
    expect(newStore().scopeState('s').state).toBe('absent');
    fs.unlinkSync(a.lockPath);
    a.refresh();
    expect(a.pendingOps).toBe(0);
    expect(newStore().scopeState('s').state).toBe('active');
  });

  it('treats a busy lock as a lost probe instead of waiting', () => {
    const a = newStore(undefined, { lockTimeoutMs: 20 });
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    fs.writeFileSync(a.lockPath, 'other');
    expect(a.tryAcquire(['s'], 'p', 60_000)).toMatchObject({ ok: false, reason: 'quota-probe' });
    expect(a.pendingOps).toBe(0);
  });

  it('breaks a stale lock older than the stale window', () => {
    const a = newStore(undefined, { lockTimeoutMs: 20, staleLockMs: 1000 });
    fs.writeFileSync(a.lockPath, 'dead');
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(a.lockPath, old, old);
    expect(a.record(rec('s', T0 + H))).toBe(true);
    expect(a.pendingOps).toBe(0);
    expect(fs.readdirSync(dir).filter(f => f.includes('.lock'))).toEqual([]);
  });

  it('treats a corrupt file as empty', () => {
    fs.writeFileSync(path.join(dir, 'quota-cooldowns.json'), '{not json');
    const a = newStore();
    expect(a.entries()).toEqual([]);
    expect(a.record(rec('s', T0 + H))).toBe(true);
  });

  it('getQuotaStore is a process-level singleton per path', () => {
    const file = path.join(dir, 'x.json');
    expect(getQuotaStore(file)).toBe(getQuotaStore(path.join(dir, '.', 'x.json')));
  });
});

describe('failure text and failure plans', () => {
  const s = settings();
  const base = { settings: s, configuredCooldownMs: 300_000, now: T0 };

  it('L4: Codex WebSocket usage-limit text (pi-ai `Codex error: <server message>`) is quota text with the code inferred', () => {
    // pi-ai openai-codex-responses mapCodexEvents: `Codex error: ${message || code || JSON.stringify(event)}`.
    expect(parseQuotaFailureText('Codex error: The usage limit has been reached').codex).toEqual({ code: 'usage_limit_reached' });
    expect(parseQuotaFailureText('Codex error: usage_limit_reached').codex).toEqual({ code: 'usage_limit_reached' });
    expect(parseQuotaFailureText('Codex error: {"type":"error","error":{"type":"usage_limit_reached","resets_in_seconds":1800}}').codex)
      .toEqual({ code: 'usage_limit_reached', relativeMs: 1_800_000 });
    const plan = planQuotaFailure({ ...base, provider: 'openai-codex', modelId: 'gpt-5', error: 'Codex error: The usage limit has been reached', details: { kind: 'quota-exhausted', retryable: false } });
    expect(plan.records).toEqual([expect.objectContaining({ scope: 'account:provider:openai-codex', until: T0 + 300_000, source: 'fixed' })]);
  });

  it('R-L1: the generic usage-limit sentence from other providers never cools down the account', () => {
    for (const [provider, error] of [
      ['openrouter', '429 The usage limit has been reached for this key'],
      ['some-proxy', 'Error: the usage limit has been reached, please upgrade your plan'],
    ]) {
      expect(parseQuotaFailureText(error).codex).toBeUndefined();
      const details = classifyFailure(error);
      expect(details.kind).not.toBe('quota-exhausted');
      const plan = planQuotaFailure({ ...base, provider, modelId: 'm', error, details });
      expect(plan.records).toEqual([]);
      // Even if a caller had classified it as quota-exhausted, no account scope is derived from the text.
      expect(planQuotaFailure({ ...base, provider, modelId: 'm', error, details: { kind: 'quota-exhausted', retryable: false } }).records).toEqual([]);
    }
  });

  it('parses the bridge claim exactly and the Codex hints', () => {
    expect(parseQuotaFailureText('Claude quota exceeded — rate limit (seven_day_opus) — resets 10:00:00: x').claim).toBe('seven_day_opus');
    expect(parseQuotaFailureText('Claude quota exceeded — rate limit: x').claim).toBeUndefined();
    expect(parseQuotaFailureText('You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.').codex).toEqual({ relativeMs: 42 * 60_000 });
    expect(parseQuotaFailureText('usage_limit_reached').codex).toEqual({ code: 'usage_limit_reached' });
  });

  it('bridge text with (seven_day_opus) and no headers blocks only the opus family (M-2a)', () => {
    const plan = planQuotaFailure({ ...base, provider: 'claude-bridge', modelId: 'claude-opus-5-5', error: 'Claude quota exceeded — rate limit (seven_day_opus): x', details: { kind: 'quota-exhausted', retryable: false } });
    expect(plan.records.map(r => [r.scope, r.until, r.source])).toEqual([['account:provider:claude-bridge/family:opus', T0 + 300_000, 'fixed']]);
  });

  it('bridge text without a claim keeps the existing alias-scoped behaviour', () => {
    const plan = planQuotaFailure({ ...base, provider: 'claude-bridge', modelId: 'm', error: 'Claude quota exceeded — rate limit: x', details: { kind: 'quota-exhausted', retryable: false } });
    expect(plan.records).toEqual([]);
  });

  it('Codex: relative hint → account until now+N; code → fixed; plain usage limit → alias only (M-2b)', () => {
    const relative = planQuotaFailure({ ...base, provider: 'openai-codex', modelId: 'gpt-5', error: 'You have hit your ChatGPT usage limit (plus plan). Try again in ~2 min.', details: { kind: 'quota-exhausted', retryable: false } });
    expect(relative.records.map(r => [r.scope, r.until, r.source])).toEqual([['account:provider:openai-codex', T0 + 120_000 + QUOTA_RESET_GRACE_MS, 'codex-text']]);
    const coded = planQuotaFailure({ ...base, provider: 'openai-codex', modelId: 'gpt-5', error: 'usage_limit_reached', details: { kind: 'quota-exhausted', retryable: false } });
    expect(coded.records.map(r => r.source)).toEqual(['fixed']);
    const transient = planQuotaFailure({ ...base, provider: 'openai-codex', modelId: 'gpt-5', error: 'You have hit your ChatGPT usage limit (plus plan).', details: { kind: 'quota-exhausted', retryable: false } });
    expect(transient.records).toEqual([]);
  });

  it('adds the family-mismatch model block only on failure (L4-11)', () => {
    const stash = createQuotaStash();
    const store = newStore();
    observeQuotaResponse(stash, { status: 200, headers: unified({ status: 'rejected', reset: sec(T0 + DAY), 'representative-claim': 'seven_day_opus' }) },
      { store, settings: s, provider: 'claude-bridge', modelId: 'claude-fable-5', now: T0 });
    expect(store.scopeState('model:claude-bridge#claude-fable-5').state).toBe('absent');
    const plan = planQuotaFailure({ ...base, provider: 'claude-bridge', modelId: 'claude-fable-5', error: 'Claude quota exceeded — rate limit (seven_day_opus): x', details: { kind: 'quota-exhausted', retryable: false }, stash });
    expect(plan.records.map(r => r.scope)).toEqual(['model:claude-bridge#claude-fable-5']);
  });

  it('re-blocks leased scopes with the fixed cooldown when a probe fails as quota without metadata', () => {
    const plan = planQuotaFailure({ ...base, provider: 'p', modelId: 'm', error: 'usage limit reached', details: { kind: 'quota-exhausted', retryable: false }, leasedScopes: ['account:x'] });
    expect(plan.records.map(r => [r.scope, r.until])).toEqual([['account:x', T0 + 300_000]]);
  });

  it('plain 429 + Retry-After records a model scope only when respectRetryAfter is on (L-5)', () => {
    const stash = createQuotaStash();
    stash.status = 429; stash.retryAfter = '3600';
    const off = planQuotaFailure({ ...base, provider: 'p', modelId: 'm', error: '429 Too Many Requests', details: { kind: 'rate-limit', retryable: true }, stash });
    expect(off.records).toEqual([]);
    expect(off.retryAt).toBe(T0 + H);
    const on = planQuotaFailure({ ...base, provider: 'p', modelId: 'm', error: '429 Too Many Requests', details: { kind: 'rate-limit', retryable: true }, stash, respectRetryAfter: true });
    expect(on.records.map(r => [r.scope, r.until, r.source, r.capMs])).toEqual([['model:p#m', T0 + H, 'retry-after', DAY]]);
  });

  it('does nothing when quota is disabled except recovering Retry-After for a rate-limit failure', () => {
    const stash = createQuotaStash(); stash.status = 429; stash.retryAfter = '30';
    const quotaPlan = planQuotaFailure({ ...base, settings: settings({ enabled: false }), provider: 'claude-bridge', modelId: 'm', error: 'Claude quota exceeded — rate limit (seven_day): x', details: { kind: 'quota-exhausted', retryable: false }, stash });
    expect(quotaPlan).toEqual({ records: [] });
    const ratePlan = planQuotaFailure({ ...base, settings: settings({ enabled: false }), provider: 'claude-bridge', modelId: 'm', error: '429 Too Many Requests', details: { kind: 'rate-limit', retryable: true }, stash });
    expect(ratePlan).toEqual({ records: [], retryAt: T0 + 30_000 });
  });
});

describe('stale 429 in the response stash (regression M1)', () => {
  const pctx = (enabled = true) => ({ settings: settings({ enabled }), provider: 'openai-codex', modelId: 'gpt-5', now: T0 });
  const network = { kind: 'network' as const, retryable: true };

  for (const enabled of [true, false]) {
    it(`a later successful response clears the stashed 429/Retry-After (quota ${enabled ? 'enabled' : 'disabled'})`, () => {
      const store = newStore();
      const stash = createQuotaStash();
      observeQuotaResponse(stash, { status: 429, headers: { 'retry-after': '60', 'retry-after-ms': '60000' } }, { ...pctx(enabled), store });
      expect(stash).toMatchObject({ status: 429, retryAfter: '60', retryAfterMs: '60000' });
      observeQuotaResponse(stash, { status: 200, headers: {} }, { ...pctx(enabled), store });
      expect(stash.status).toBe(200);
      expect(stash.retryAfter).toBeUndefined();
      expect(stash.retryAfterMs).toBeUndefined();
      // /tmp/stash.mjs: 429(ra=60) -> 200 -> `Connection error.` records nothing and recovers no retryAt.
      for (const respectRetryAfter of [true, false]) {
        const plan = planQuotaFailure({ ...pctx(enabled), error: 'Connection error.', details: network, stash, configuredCooldownMs: 60_000, respectRetryAfter });
        expect(plan).toEqual({ records: [] });
      }
      expect(store.entries()).toEqual([]);
    });

    it(`an unrelated failure after a still-stashed 429 gets no Retry-After cooldown (quota ${enabled ? 'enabled' : 'disabled'})`, () => {
      // The SDK retried the 429 and the retry died before any response (no onResponse for it).
      const stash = createQuotaStash();
      observeQuotaResponse(stash, { status: 429, headers: { 'retry-after': '60' } }, pctx(enabled));
      for (const [error, details] of [
        ['Connection error.', network],
        ['Request timed out.', { kind: 'timeout' as const, retryable: true }],
        ['529 overloaded_error', { kind: 'unknown' as const, retryable: false }],
      ] as const) {
        const plan = planQuotaFailure({ ...pctx(enabled), error, details, stash, configuredCooldownMs: 60_000, respectRetryAfter: true });
        expect(plan).toEqual({ records: [] });
      }
    });
  }

  it('a final 429 that is itself the failure still gets its Retry-After cooldown', () => {
    const stash = createQuotaStash();
    observeQuotaResponse(stash, { status: 200, headers: {} }, pctx());
    observeQuotaResponse(stash, { status: 429, headers: { 'retry-after': '60' } }, pctx());
    const plan = planQuotaFailure({ ...pctx(), error: '429 Too Many Requests', details: { kind: 'rate-limit', retryable: true }, stash, configuredCooldownMs: 60_000, respectRetryAfter: true });
    expect(plan.retryAt).toBe(T0 + 60_000);
    expect(plan.records.map(r => [r.scope, r.until, r.source])).toEqual([['model:openai-codex#gpt-5', T0 + 60_000, 'retry-after']]);
    // A failure carrying status 429 counts even when its text is not rate-limit wording.
    const byStatus = planQuotaFailure({ ...pctx(), error: 'upstream error', details: { kind: 'unknown', retryable: false, status: 429 }, stash, configuredCooldownMs: 60_000, respectRetryAfter: true });
    expect(byStatus.retryAt).toBe(T0 + 60_000);
  });

  it('a unified "rejected" response stays sticky across a later success', () => {
    const store = newStore();
    const stash = createQuotaStash();
    const ctx = { store, settings: settings(), provider: 'claude-bridge', modelId: 'claude-opus-5-5', now: T0 };
    observeQuotaResponse(stash, { status: 429, headers: { 'retry-after': '60', ...unified({ status: 'rejected', reset: sec(T0 + DAY), 'representative-claim': 'seven_day' }) } }, ctx);
    observeQuotaResponse(stash, { status: 200, headers: {} }, ctx);
    expect(stash).toMatchObject({ rejected: true, status: 429, retryAfter: '60' });
  });
});

describe('formatLocalTime', () => {
  it('prints local ISO time with offset and zone', () => {
    expect(formatLocalTime(T0)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/);
    expect(formatLocalTime(NaN)).toBe('unknown');
  });
});
