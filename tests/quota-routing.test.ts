/**
 * End-to-end quota cooldown behaviour through the router (issue #13): mock
 * providers report pi-claude-bridge style `anthropic-ratelimit-unified-*`
 * headers via pi-ai's per-call onResponse, then fail with the bridge text.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/compat';
import {
  __internalQuotaTestHooks,
  __testCreateRouterState,
  __testLoadConfig,
  __testResetInternalState,
  __testRunWithRouterState,
  __testSaveConfig,
  __testSetCurrentModelRegistry,
  __testSetPiConfigDir,
  buildModelMap,
  createGroupStream,
  determineChannelOrder,
  resetRoutingPointer,
  routeRequest,
} from '../index.js';

const {
  executeRouteAttempt: __testExecuteRouteAttempt,
  getQuotaStore: __testGetQuotaStore,
  setQuotaStorePath: __testSetQuotaStorePath,
  probeChannel,
  routerHandler,
} = __internalQuotaTestHooks;
import { QuotaCooldownStore, __resetQuotaStoresForTest } from '../core/quota-cooldown.js';

/**
 * H1: makes renameSync onto the quota file fail (Windows EPERM/EBUSY, a full disk).
 * R-M1: `lockCode` makes creating the quota lock file fail (EACCES/EROFS/ENOSPC). Off by default.
 */
const fsFail = vi.hoisted(() => ({ code: null as string | null, lockCode: null as string | null }));
vi.mock('node:fs', async (importOriginal) => {
  const real: any = await importOriginal();
  const renameSync = (from: any, to: any) => {
    if (fsFail.code && String(to).endsWith(`quota-cooldowns.json`)) {
      throw Object.assign(new Error(`${fsFail.code}: simulated rename failure`), { code: fsFail.code });
    }
    return real.renameSync(from, to);
  };
  const openSync = (p: any, ...rest: any[]) => {
    if (fsFail.lockCode && String(p).endsWith('quota-cooldowns.json.lock')) {
      throw Object.assign(new Error(`${fsFail.lockCode}: simulated lock open failure`), { code: fsFail.lockCode });
    }
    return real.openSync(p, ...rest);
  };
  const mocked = { ...real, renameSync, openSync };
  return { ...mocked, default: mocked };
});

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 5, 2, 0, 0);
const ACCOUNT = 'account:provider:claude-bridge';
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-4-5';
const BRIDGE_TEXT = (claim = 'seven_day') => `Claude quota exceeded — rate limit (${claim}) — resets 10:00:00: Claude Code returned an error result`;

const leaf = (id: string, provider: string) => ({ id, provider, name: id, api: 'openai-completions', input: ['text'], reasoning: false, contextWindow: 200000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const modelMap = () => buildModelMap([
  leaf(OPUS, 'claude-bridge'), leaf(SONNET, 'claude-bridge'), leaf('claude-fable-5', 'claude-bridge'),
  leaf(OPUS, 'claude-bridge-2'), leaf('gpt-5', 'openai-codex'), leaf('gpt-5-mini', 'openai-codex'),
] as any);
const alias = (id: string, claude = OPUS, extra: any = {}) => ({
  id, channels: ['claude-bridge', 'openai-codex'], modelByChannel: { 'claude-bridge': claude, 'openai-codex': 'gpt-5' }, ...extra,
});
const baseConfig = (extra: any = {}): any => ({
  models: [alias('expert'), alias('heavy'), alias('normal', SONNET)],
  failover: { cooldownMs: 300_000 },
  ...extra,
});
const unified = (fields: Record<string, string | number>) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [`anthropic-ratelimit-unified-${k}`, String(v)]));
const sec = (ms: number) => Math.floor(ms / 1000);
const userCtx = (text = 'hi'): any => ({ messages: [{ role: 'user', content: text, timestamp: 1 }] });
const toolCtx = (): any => ({ messages: [
  { role: 'user', content: 'do it', timestamp: 1 },
  { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: {} }], timestamp: 2 },
  { role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 3 },
] });

type Behavior = (call: { provider: string; model: any; options: any; stream: any }) => void | Promise<void>;
let state: ReturnType<typeof __testCreateRouterState>;
let dir: string;
let calls: string[];
let behavior: Behavior;

const message = (model: any, content: any[] = [], stopReason = 'stop') => ({ role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason, timestamp: Date.now() });
const succeed = (s: any, m: any) => {
  const msg = message(m, [{ type: 'text', text: 'ok' }]);
  s.push({ type: 'text_delta', contentIndex: 0, delta: 'ok', partial: msg });
  s.push({ type: 'done', reason: 'stop', message: msg });
  s.end();
};
const failWith = (s: any, m: any, text: string) => {
  s.push({ type: 'error', reason: 'error', error: { ...message(m, [], 'error'), errorMessage: text } });
  s.end();
};
const rejectHeaders = (fields: Record<string, string | number> = {}) => unified({ status: 'rejected', 'representative-claim': 'seven_day', reset: sec(Date.now() + 3 * DAY), ...fields });
/** Claude rejects (bridge: onResponse with rejected headers, then the error text); everything else succeeds. */
const claudeRejects = (fields: Record<string, string | number> = {}, claim = 'seven_day'): Behavior => async ({ provider, model, options, stream }) => {
  if (provider.startsWith('claude-bridge')) {
    await options.onResponse?.({ status: 200, headers: rejectHeaders({ 'representative-claim': claim, ...fields }) }, model);
    failWith(stream, model, BRIDGE_TEXT(claim));
  } else succeed(stream, model);
};
const allSucceed: Behavior = ({ model, stream }) => succeed(stream, model);

async function collect(stream: AsyncIterable<any>) {
  const events: any[] = [];
  for await (const event of stream) events.push(event);
  // The terminal event reaches the consumer before the router's success hooks run.
  await new Promise(resolve => setImmediate(resolve));
  return events;
}
const request = (config: any, id: string, context: any = userCtx(), options?: any) =>
  __testRunWithRouterState(state, () => collect(routeRequest({ id }, context, options, config, modelMap())));
const groupRequest = (config: any, context: any = userCtx()) =>
  __testRunWithRouterState(state, () => collect(createGroupStream(config.groups[0], context, undefined, config, modelMap())));
const store = () => __testRunWithRouterState(state, () => __testGetQuotaStore());
const lastText = (events: any[]) => events.at(-1)?.type === 'error' ? events.at(-1).error.errorMessage : 'ok';

function installRegistry(target = state) {
  __testRunWithRouterState(target, () => __testSetCurrentModelRegistry({
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k' }),
    getProvider: (provider: string) => ({
      streamSimple: (model: any, _context: any, options: any) => {
        calls.push(`${provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => { void behavior({ provider, model, options, stream }); });
        return stream;
      },
    }),
  }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-router-quota-routing-'));
  __testSetQuotaStorePath(path.join(dir, 'pi-router', 'quota-cooldowns.json'));
  state = __testCreateRouterState();
  calls = [];
  behavior = allSucceed;
  installRegistry();
});

afterEach(() => {
  fsFail.code = null;
  fsFail.lockCode = null;
  vi.useRealTimers();
  __testResetInternalState();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('account-scoped quota cooldowns', () => {
  it('one rejection blocks every alias on the account; later requests go straight to the fallback', async () => {
    behavior = claudeRejects();
    const first = await request(baseConfig(), 'expert');
    expect(lastText(first)).toBe('ok');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5', 'openai-codex/gpt-5']);
    const entry = store().entries()[0];
    expect(entry).toMatchObject({ scope: ACCOUNT, claim: 'seven_day', source: 'bridge-unified-headers' });
    expect(entry.until).toBe(sec(T0 + 3 * DAY) * 1000 + 30_000);

    calls = [];
    const config = baseConfig();
    await request(config, 'heavy');
    await request(config, 'normal');
    expect(calls).toEqual(['openai-codex/gpt-5', 'openai-codex/gpt-5']);
    // Quota failures are not route ill-health.
    expect(state.circuitBreaker.circuits.get('expert@claude-bridge#claude-opus-5-5')?.failureCount ?? 0).toBe(0);
    expect(state.healthChecker.status.get('expert@claude-bridge#claude-opus-5-5')).toBeUndefined();
  });

  it('works with undefined options (gateway) and with a throwing original onResponse', async () => {
    const original = vi.fn(() => { throw new Error('extension handler failed'); });
    behavior = async ({ provider, model, options, stream }) => {
      if (provider === 'claude-bridge') {
        try { await options.onResponse({ status: 200, headers: rejectHeaders() }, model); } catch { /* the bridge swallows */ }
        failWith(stream, model, BRIDGE_TEXT());
      } else succeed(stream, model);
    };
    await request(baseConfig(), 'expert', userCtx(), { onResponse: original });
    expect(original).toHaveBeenCalledTimes(1);
    expect(store().scopeState(ACCOUNT).state).toBe('active');
    __testResetInternalState();
    __testSetQuotaStorePath(path.join(dir, 'b', 'q.json'));
    state = __testCreateRouterState(); installRegistry(); calls = [];
    await request(baseConfig(), 'expert', userCtx(), undefined);
    expect(store().scopeState(ACCOUNT).state).toBe('active');
  });

  it('records via captured settings even when onResponse fires under another router state (H3)', async () => {
    let held: any;
    behavior = ({ provider, model, options, stream }) => {
      if (provider === 'claude-bridge') { held = { options, model }; failWith(stream, model, 'Connection error.'); }
      else succeed(stream, model);
    };
    const config = baseConfig({ quota: { providers: { 'claude-bridge': { account: 'claude-main' } } } });
    await request(config, 'expert');
    const other = __testCreateRouterState();
    await __testRunWithRouterState(other, async () => held.options.onResponse({ status: 200, headers: rejectHeaders() }, held.model));
    expect(store().scopeState('account:claude-main').state).toBe('active');
  });

  it('independent accounts stay isolated', async () => {
    behavior = claudeRejects();
    const config = baseConfig({
      models: [{ id: 'expert', channels: ['claude-bridge', 'claude-bridge-2', 'openai-codex'], modelByChannel: { 'claude-bridge': OPUS, 'claude-bridge-2': OPUS, 'openai-codex': 'gpt-5' } }],
      quota: { providers: { 'claude-bridge': { account: 'claude-a' }, 'claude-bridge-2': { account: 'claude-b' } } },
      sticky: false,
    });
    behavior = async (c) => c.provider === 'claude-bridge' ? claudeRejects()(c) : allSucceed(c);
    await request(config, 'expert');
    calls = [];
    await request(config, 'expert');
    expect(calls).toEqual(['claude-bridge-2/claude-opus-5-5']);
    expect(store().entries().map(e => e.scope)).toEqual(['account:claude-a']);
  });

  it('two providers sharing one account label share one cooldown', async () => {
    const config = baseConfig({
      models: [alias('expert'), { id: 'native', channels: ['claude-bridge-2', 'openai-codex'], modelByChannel: { 'claude-bridge-2': OPUS, 'openai-codex': 'gpt-5' } }],
      quota: { providers: { 'claude-bridge': { account: 'claude-main' }, 'claude-bridge-2': { account: 'claude-main' } } },
    });
    behavior = claudeRejects();
    await request(config, 'expert');
    calls = [];
    await request(config, 'native');
    expect(calls).toEqual(['openai-codex/gpt-5']);
  });

  it('a seven_day_opus rejection blocks opus routes only', async () => {
    behavior = claudeRejects({}, 'seven_day_opus');
    await request(baseConfig(), 'expert');
    expect(store().entries().map(e => e.scope)).toEqual([`${ACCOUNT}/family:opus`]);
    calls = [];
    behavior = allSucceed;
    await request(baseConfig(), 'heavy');
    await request(baseConfig(), 'normal');
    expect(calls).toEqual(['openai-codex/gpt-5', 'claude-bridge/claude-sonnet-4-5']);
  });

  it('a family claim on a non-family model blocks the originating model when it fails (M-4, L4-11)', async () => {
    const config = baseConfig({ models: [alias('fable', 'claude-fable-5'), alias('expert')] });
    behavior = claudeRejects({}, 'seven_day_opus');
    await request(config, 'fable');
    expect(store().entries().map(e => e.scope).sort()).toEqual([`${ACCOUNT}/family:opus`, 'model:claude-bridge#claude-fable-5']);
    // A rejected header whose content still streams does not block the non-family model.
    __testResetInternalState();
    __testSetQuotaStorePath(path.join(dir, 'c', 'q.json'));
    state = __testCreateRouterState(); installRegistry();
    behavior = async ({ model, options, stream }) => {
      await options.onResponse?.({ status: 200, headers: rejectHeaders({ 'representative-claim': 'seven_day_opus' }) }, model);
      succeed(stream, model);
    };
    await request(baseConfig({ models: [alias('fable', 'claude-fable-5')] }), 'fable');
    expect(store().entries().map(e => e.scope)).toEqual([`${ACCOUNT}/family:opus`]);
  });

  it('a plain 429 + Retry-After (from the response stash) is model-scoped when respectRetryAfter is on', async () => {
    behavior = async ({ provider, model, options, stream }) => {
      if (provider === 'claude-bridge' && model.id === OPUS) {
        await options.onResponse?.({ status: 429, headers: { 'retry-after': '600' } }, model);
        failWith(stream, model, '429 Too Many Requests');
      } else succeed(stream, model);
    };
    const config = baseConfig({ failoverBudget: { respectRetryAfter: true } });
    await request(config, 'expert');
    expect(store().entries()).toEqual([expect.objectContaining({ scope: 'model:claude-bridge#claude-opus-5-5', until: T0 + 600_000, source: 'retry-after' })]);
    const failure = state.lastFailures.get('expert')![0];
    expect(failure.classification).toMatchObject({ kind: 'rate-limit', retryAt: T0 + 600_000 });
    calls = [];
    await request(config, 'heavy');
    await request(config, 'normal');
    expect(calls).toEqual(['openai-codex/gpt-5', 'claude-bridge/claude-sonnet-4-5']);
  });

  it('keeps the existing alias-scoped fixed cooldown when metadata is missing', async () => {
    behavior = ({ provider, model, stream }) => provider === 'claude-bridge'
      ? failWith(stream, model, 'Claude quota exceeded — rate limit: no claim reported')
      : succeed(stream, model);
    const config = baseConfig();
    await request(config, 'expert');
    expect(store().entries()).toEqual([]);
    expect(state.cooldowns.get('expert@claude-bridge#claude-opus-5-5')).toBe(T0 + 300_000);
    calls = [];
    await request(config, 'heavy');
    expect(calls[0]).toBe('claude-bridge/claude-opus-5-5');
  });

  it('bridge text with a claim but no headers uses the fixed cooldown at the claim scope', async () => {
    behavior = ({ provider, model, stream }) => provider === 'claude-bridge' ? failWith(stream, model, BRIDGE_TEXT('five_hour')) : succeed(stream, model);
    await request(baseConfig(), 'expert');
    expect(store().entries()).toEqual([expect.objectContaining({ scope: ACCOUNT, until: T0 + 300_000, source: 'fixed', claim: 'five_hour' })]);
  });

  it('a Codex "Try again in ~2 min" quota lifts after ~2 min despite a 300s cooldown (L4-9)', async () => {
    const config = baseConfig({ models: [{ id: 'fast', channels: ['openai-codex', 'claude-bridge'], modelByChannel: { 'openai-codex': 'gpt-5', 'claude-bridge': SONNET } }] });
    behavior = ({ provider, model, stream }) => provider === 'openai-codex'
      ? failWith(stream, model, 'You have hit your ChatGPT usage limit (plus plan). Try again in ~2 min.')
      : succeed(stream, model);
    await request(config, 'fast');
    expect(store().entries()).toEqual([expect.objectContaining({ scope: 'account:provider:openai-codex', source: 'codex-text', until: T0 + 2 * MIN + 30_000 })]);
    expect(state.cooldowns.get('fast@openai-codex#gpt-5')).toBe(T0 + 2 * MIN + 30_000);
    vi.setSystemTime(T0 + 3 * MIN);
    behavior = allSucceed; calls = [];
    state.activeChannels.clear(); state.pinDisplacedBy.clear();
    await request(config, 'fast');
    expect(calls[0]).toBe('openai-codex/gpt-5');
  });

  it('a transient Codex 429 without "Try again" stays alias-scoped (M-2b)', async () => {
    const config = baseConfig({ models: [{ id: 'fast', channels: ['openai-codex', 'claude-bridge'], modelByChannel: { 'openai-codex': 'gpt-5', 'claude-bridge': SONNET } }] });
    behavior = ({ provider, model, stream }) => provider === 'openai-codex'
      ? failWith(stream, model, 'You have hit your ChatGPT usage limit (plus plan).')
      : succeed(stream, model);
    await request(config, 'fast');
    expect(store().entries()).toEqual([]);
    expect(state.cooldowns.get('fast@openai-codex#gpt-5')).toBe(T0 + 300_000);
  });

  for (const enabled of [true, false]) {
    it(`a 429 the SDK retried successfully leaves no Retry-After cooldown on a later network failure (M1, quota ${enabled ? 'enabled' : 'disabled'})`, async () => {
      behavior = async ({ provider, model, options, stream }) => {
        if (provider === 'claude-bridge' && model.id === OPUS) {
          await options.onResponse?.({ status: 429, headers: { 'retry-after': '600' } }, model);
          await options.onResponse?.({ status: 200, headers: {} }, model);
          failWith(stream, model, 'Connection error.');
        } else succeed(stream, model);
      };
      const config = baseConfig({ failoverBudget: { respectRetryAfter: true }, ...(enabled ? {} : { quota: { enabled: false } }) });
      const events = await request(config, 'expert');
      expect(lastText(events)).toBe('ok');
      expect(store().entries()).toEqual([]);
      expect(state.cooldowns.get('expert@claude-bridge#claude-opus-5-5')).toBe(T0 + 5_000);
      const failure = state.lastFailures.get('expert')![0];
      expect(failure.classification.kind).toBe('network');
      expect(failure.classification.retryAt).toBeUndefined();
    });
  }

  it('quota disabled: quota-class failures count toward the circuit breaker and health exactly as on master (L1)', async () => {
    const config = baseConfig({ quota: { enabled: false } });
    const ROUTE = 'expert@claude-bridge#claude-opus-5-5';
    for (const fail of [
      claudeRejects(),
      ({ provider, model, stream }: any) => provider === 'claude-bridge' ? failWith(stream, model, 'You have hit your ChatGPT usage limit (plus plan). Try again in ~2 min.') : succeed(stream, model),
      ({ provider, model, stream }: any) => provider === 'claude-bridge' ? failWith(stream, model, '429 insufficient_quota: You exceeded your current quota') : succeed(stream, model),
    ] as Behavior[]) {
      state.circuitBreaker.circuits.clear(); state.healthChecker.status.clear(); state.cooldowns.clear(); state.activeChannels.clear();
      behavior = fail;
      await request(config, 'expert');
      expect(store().entries()).toEqual([]);
      expect(state.circuitBreaker.circuits.get(ROUTE)?.failureCount).toBe(1);
      expect(state.healthChecker.status.get(ROUTE)).toMatchObject({ healthy: false, consecutiveFailures: 1 });
    }
  });

  it('OpenAI insufficient_quota without a reset counts toward the circuit and keeps the alias cooldown, quota enabled (L1)', async () => {
    const ROUTE = 'expert@claude-bridge#claude-opus-5-5';
    behavior = ({ provider, model, stream }) => provider === 'claude-bridge' ? failWith(stream, model, '429 insufficient_quota: You exceeded your current quota') : succeed(stream, model);
    const config = baseConfig();
    await request(config, 'expert');
    expect(store().entries()).toEqual([]);
    expect(state.circuitBreaker.circuits.get(ROUTE)?.failureCount).toBe(1);
    expect(state.healthChecker.status.get(ROUTE)).toMatchObject({ healthy: false });
    expect(state.cooldowns.get(ROUTE)).toBe(T0 + 300_000);
    expect(state.lastFailures.get('expert')![0].classification).toMatchObject({ kind: 'quota-exhausted', retryable: false });
    expect(state.lastFailures.get('expert')![0].quotaScope).toBeUndefined();
  });

  it('the caller onResponse keeps `this` and receives every argument (L4)', async () => {
    const seen: any[] = [];
    const callerOptions: any = { onResponse: function (this: any, ...args: any[]) { seen.push({ self: this, args }); return 'ret'; } };
    let returned: any;
    behavior = async ({ model, options, stream }) => {
      returned = await options.onResponse({ status: 200, headers: {} }, model, 'future-arg');
      succeed(stream, model);
    };
    await request(baseConfig(), 'expert', userCtx(), callerOptions);
    expect(returned).toBe('ret');
    expect(seen).toHaveLength(1);
    expect(seen[0].args).toEqual([{ status: 200, headers: {} }, expect.objectContaining({ id: OPUS }), 'future-arg']);
    // pi-ai calls it as `options.onResponse(...)`: `this` is the options object the provider received.
    expect(seen[0].self).toBeTypeOf('object');
    expect(seen[0].self.onResponse).toBeTypeOf('function');
    expect(seen[0].self.signal).toBeDefined();
  });

  it('a throwing quota settings lookup in forwardToProvider fails open (L3)', async () => {
    const config = baseConfig();
    let reads = 0;
    // Throws on every read except the router's own (fail-open) lookups have already returned disabled.
    Object.defineProperty(config, 'quota', { get() { reads++; throw new Error('simulated quota settings failure'); }, enumerable: false });
    const events = await request(config, 'expert');
    expect(lastText(events)).toBe('ok');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    expect(reads).toBeGreaterThan(0);
  });

  it('quota disabled records no quota scopes and keeps alias cooldowns (classifier and Retry-After fixes still apply)', async () => {
    behavior = claudeRejects();
    const config = baseConfig({ quota: { enabled: false } });
    await request(config, 'expert');
    expect(store().entries()).toEqual([]);
    calls = [];
    await request(config, 'heavy');
    expect(calls[0]).toBe('claude-bridge/claude-opus-5-5');
  });
});

describe('restoring preference at the reset (pins)', () => {
  const expire = () => vi.setSystemTime(sec(T0 + 3 * DAY) * 1000 + 31_000);

  async function displacedThenRecover(run: (ctx?: any) => Promise<any>, claudeCall = 'claude-bridge/claude-opus-5-5') {
    behavior = claudeRejects();
    await run();
    expect(calls).toEqual([claudeCall, 'openai-codex/gpt-5']);
    // Second success on the pinned fallback while the scope is still active: carry-over keeps the mark.
    calls = []; behavior = allSucceed;
    vi.setSystemTime(T0 + DAY);
    await run();
    expect(calls).toEqual(['openai-codex/gpt-5']);
    // After the reset, the next user request goes back to Claude (and resolves the probe).
    expire(); calls = [];
    await run();
    expect(calls).toEqual([claudeCall]);
    expect(store().scopeState(ACCOUNT).state).toBe('absent');
    calls = [];
    await run();
    expect(calls).toEqual([claudeCall]);
  }

  it('legacy alias pin (activeChannels)', async () => {
    const config = baseConfig();
    await displacedThenRecover(() => request(config, 'expert'));
  });

  it('v2 alias affinity pin', async () => {
    const config = baseConfig({ affinity: { mode: 'session' } });
    await displacedThenRecover(() => request(config, 'expert'));
  });

  it('group pin', async () => {
    const config = baseConfig({ groups: [{ id: 'plan', members: ['router/expert', 'router/normal'] }] });
    await displacedThenRecover(() => groupRequest(config));
  });

  it('auto v2 affinity pin', async () => {
    const config = baseConfig({ auto: true, affinity: { mode: 'session' } });
    await displacedThenRecover(() => request(config, 'auto'));
  });

  it('legacy auto sticky pin survives a restart / second process and still returns', async () => {
    const config = baseConfig({ auto: true });
    behavior = claudeRejects();
    await request(config, 'auto');
    expect(config.stickyRecords.auto).toMatchObject({ routeKey: 'openai-codex#gpt-5', displacedBy: ACCOUNT });
    // "Restart": fresh router state, fresh store instance, config re-read from disk (cloned).
    const persisted = structuredClone(config);
    __resetQuotaStoresForTest(false);
    state = __testCreateRouterState(); installRegistry(); calls = []; behavior = allSucceed;
    vi.setSystemTime(T0 + DAY);
    await request(persisted, 'auto');
    expect(calls).toEqual(['openai-codex/gpt-5']);
    expect(persisted.stickyRecords.auto.displacedBy).toBe(ACCOUNT);
    expire(); calls = [];
    await request(persisted, 'auto');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    expect(persisted.stickyRecords.auto).toMatchObject({ routeKey: 'claude-bridge#claude-opus-5-5' });
    expect(persisted.stickyRecords.auto.displacedBy).toBeUndefined();
  });

  it('auto sticky moving to another model on a shared routeKey does not carry the mark (L4-4)', async () => {
    const config = baseConfig({
      auto: true,
      models: [{ id: 'm1', channels: ['openai-codex'], modelByChannel: { 'openai-codex': 'gpt-5' } }, { id: 'm2', channels: ['openai-codex'], modelByChannel: { 'openai-codex': 'gpt-5-mini' } }],
      stickyRecords: { auto: { modelId: 'm1', channel: 'openai-codex', routeKey: 'openai-codex#gpt-5', successCount: 1, lastSuccess: T0, lastUpdate: T0, displacedBy: 'account:x' } },
    });
    behavior = ({ model, stream }) => model.id === 'gpt-5' ? failWith(stream, model, 'ECONNREFUSED') : succeed(stream, model);
    await request(config, 'auto', toolCtx());
    expect(config.stickyRecords.auto).toMatchObject({ modelId: 'm2' });
    expect(config.stickyRecords.auto.displacedBy).toBeUndefined();
  });

  it('gateway flow without beginUserTurn: pins are kept on toolResult requests and released on user requests (R3-H2)', async () => {
    for (const kind of ['v2', 'group'] as const) {
      __testResetInternalState();
      __testSetQuotaStorePath(path.join(dir, kind, 'q.json'));
      state = __testCreateRouterState(); installRegistry(); calls = [];
      vi.setSystemTime(T0);
      const config = kind === 'v2'
        ? baseConfig({ affinity: { mode: 'session' } })
        : baseConfig({ groups: [{ id: 'plan', members: ['router/expert'] }] });
      const run = (ctx: any) => kind === 'v2' ? request(config, 'expert', ctx) : groupRequest(config, ctx);
      behavior = claudeRejects();
      await run(userCtx());
      behavior = allSucceed; expire(); calls = [];
      await run(toolCtx());
      expect(calls).toEqual(['openai-codex/gpt-5']);
      // A trailing system message is a continuation too (L4-2).
      calls = [];
      await run({ messages: [...toolCtx().messages, { role: 'system', content: 'note', timestamp: 4 }] });
      expect(calls).toEqual(['openai-codex/gpt-5']);
      // Anthropic /messages: [tool_result, text] → toolResult then a trailing user message → boundary.
      calls = [];
      await run({ messages: [...toolCtx().messages, { role: 'user', content: '<system-reminder>x</system-reminder>', timestamp: 4 }] });
      expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    }
  });

  it('a long autonomous tool loop releases the pin 30 min after the scope went inactive (L4-3)', async () => {
    const config = baseConfig({ affinity: { mode: 'session' } });
    behavior = claudeRejects();
    await request(config, 'expert');
    behavior = allSucceed; calls = [];
    expire();
    await request(config, 'expert', toolCtx());
    expect(calls).toEqual(['openai-codex/gpt-5']);
    vi.setSystemTime(Date.now() + 31 * MIN); calls = [];
    await request(config, 'expert', toolCtx());
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
  });

  it('a mid-turn interactive v2 pin is not dropped (no boundary)', async () => {
    const config = baseConfig({ affinity: { mode: 'session' } });
    behavior = claudeRejects();
    await request(config, 'expert');
    behavior = allSucceed; expire(); calls = [];
    await request(config, 'expert', toolCtx());
    expect(calls).toEqual(['openai-codex/gpt-5']);
    state.affinity.beginUserTurn(); calls = [];
    await request(config, 'expert', toolCtx());
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
  });

  it('model fallback never pins the primary routes', async () => {
    const config = baseConfig({
      affinity: { mode: 'session' },
      models: [{ id: 'solo', channels: ['claude-bridge'], modelByChannel: { 'claude-bridge': OPUS }, fallbackModels: [{ id: 'gpt-5', channels: ['openai-codex'] }], contextTransfer: 'full' }],
    });
    behavior = claudeRejects();
    await request(config, 'solo');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5', 'openai-codex/gpt-5']);
    expect(state.affinity.get('solo')?.displacedBy).toBeUndefined();
    expect(__testRunWithRouterState(state, () => determineChannelOrder('solo', config.models[0], config))).toEqual(['claude-bridge#claude-opus-5-5']);
  });
});

describe('expiry probe (single flight)', () => {
  const expired = () => {
    store().record({ scope: ACCOUNT, until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: 8 * DAY });
    vi.setSystemTime(T0 + 2 * H);
  };

  it('admits one probe; a concurrent alias skips with quota-probe and returns after the probe succeeds', async () => {
    const config = baseConfig();
    __testRunWithRouterState(state, expired);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    behavior = async ({ provider, model, stream }) => {
      if (provider === 'claude-bridge') { await gate; succeed(stream, model); } else succeed(stream, model);
    };
    const probe = request(config, 'expert');
    await vi.waitFor(() => expect(calls).toContain('claude-bridge/claude-opus-5-5'));
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: true });
    const concurrent = await request(config, 'heavy');
    expect(lastText(concurrent)).toBe('ok');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5', 'openai-codex/gpt-5']);
    expect(state.pinDisplacedBy.get('heavy')).toBe(ACCOUNT);
    release();
    await probe;
    expect(store().scopeState(ACCOUNT).state).toBe('absent');
    calls = [];
    await request(config, 'heavy');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
  });

  it('the probe winner skipped by alias cooldown never takes the lease; another alias can probe', async () => {
    const config = baseConfig({ sticky: false });
    __testRunWithRouterState(state, expired);
    state.cooldowns.set('expert@claude-bridge#claude-opus-5-5', Date.now() + 60_000);
    await request(config, 'expert');
    expect(calls).toEqual(['openai-codex/gpt-5']);
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: false });
    calls = [];
    await request(config, 'heavy');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
  });

  it('an aborted probe releases the lease without re-blocking', async () => {
    const config = baseConfig({ sticky: false });
    __testRunWithRouterState(state, expired);
    const controller = new AbortController();
    behavior = ({ provider, model, stream, options }) => {
      if (provider === 'claude-bridge') options.signal.addEventListener('abort', () => failWith(stream, model, 'Request was aborted'));
      else succeed(stream, model);
    };
    const pending = request(config, 'expert', userCtx(), { signal: controller.signal });
    await vi.waitFor(() => expect(calls).toContain('claude-bridge/claude-opus-5-5'));
    // L3: the lease was really taken, so the final check below proves it was released.
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: true });
    controller.abort();
    const events = await pending;
    expect(events.at(-1).reason).toBe('aborted');
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: false });
  });

  it('a network-error probe releases the lease without re-blocking', async () => {
    const config = baseConfig({ sticky: false });
    __testRunWithRouterState(state, expired);
    let midFlight: any;
    behavior = ({ provider, model, stream }) => {
      if (provider !== 'claude-bridge') return succeed(stream, model);
      midFlight = store().scopeState(ACCOUNT);
      failWith(stream, model, 'ECONNREFUSED');
    };
    await request(config, 'expert');
    expect(midFlight).toMatchObject({ state: 'expired', probing: true });
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: false });
  });

  it('a quota-failed probe without metadata re-blocks with the fixed cooldown', async () => {
    const config = baseConfig({ sticky: false });
    __testRunWithRouterState(state, expired);
    behavior = ({ provider, model, stream }) => provider === 'claude-bridge' ? failWith(stream, model, 'usage limit reached') : succeed(stream, model);
    await request(config, 'expert');
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'active', until: Date.now() + 300_000 });
  });

  it('a probe that sees rejected + overage content with allowOverage:false leaves the scope blocked (R3-M2)', async () => {
    const config = baseConfig({ sticky: false, quota: { allowOverage: false } });
    __testRunWithRouterState(state, expired);
    behavior = async ({ provider, model, options, stream }) => {
      if (provider === 'claude-bridge') {
        await options.onResponse?.({ status: 200, headers: rejectHeaders({ 'overage-status': 'allowed' }) }, model);
      }
      succeed(stream, model);
    };
    await request(config, 'expert');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    expect(store().scopeState(ACCOUNT).state).toBe('active');
  });

  it('with allowOverage:true a probe served from overage resolves the scope; later requests are not serialised (L4-1)', async () => {
    const config = baseConfig({ sticky: false });
    __testRunWithRouterState(state, expired);
    behavior = async ({ provider, model, options, stream }) => {
      if (provider === 'claude-bridge') await options.onResponse?.({ status: 200, headers: rejectHeaders({ 'overage-status': 'allowed' }) }, model);
      succeed(stream, model);
    };
    await request(config, 'expert');
    expect(store().scopeState(ACCOUNT).state).toBe('absent');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    behavior = async ({ model, stream }) => { await gate; succeed(stream, model); };
    calls = [];
    const a = request(config, 'expert');
    const b = request(config, 'heavy');
    await vi.waitFor(() => expect(calls).toEqual(['claude-bridge/claude-opus-5-5', 'claude-bridge/claude-opus-5-5']));
    release();
    await Promise.all([a, b]);
  });

  it('the lease is released when onAdmitted or forward throws (L4-6)', async () => {
    __testRunWithRouterState(state, expired);
    const config = baseConfig();
    const route = (model: any) => ({ canonicalId: 'expert', upstreamId: OPUS, channel: 'claude-bridge', routeKey: 'claude-bridge#claude-opus-5-5', routeLabel: 'claude-bridge', routeEntry: {} as any, model });
    let atAdmission: any;
    await expect(__testRunWithRouterState(state, () => __testExecuteRouteAttempt({
      stateModelId: 'expert', route: route(modelMap().get(`${OPUS}@claude-bridge`)), modelConfig: config.models[0], context: userCtx(), options: undefined,
      config, outputStream: createAssistantMessageEventStream(), virtualModelId: 'expert',
      onAdmitted: () => { atAdmission = store().scopeState(ACCOUNT); throw new Error('admitted hook failed'); },
    } as any))).rejects.toThrow(/admitted hook failed/);
    expect(atAdmission).toMatchObject({ state: 'expired', probing: true });
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: false });

    const s = store();
    const acquired: any[] = [];
    const tryAcquire = s.tryAcquire.bind(s);
    (s as any).tryAcquire = (...args: Parameters<typeof s.tryAcquire>) => { const r = tryAcquire(...args); acquired.push(r); return r; };
    const exploding = { ...leaf(OPUS, 'claude-bridge'), get baseUrl(): string { throw new Error('bad model'); } };
    const result = await __testRunWithRouterState(state, () => __testExecuteRouteAttempt({
      stateModelId: 'expert', route: route(exploding), modelConfig: config.models[0], context: userCtx(), options: undefined,
      config, outputStream: createAssistantMessageEventStream(), virtualModelId: 'expert',
    } as any));
    expect(result).toMatchObject({ status: 'failed' });
    expect(acquired).toEqual([expect.objectContaining({ ok: true, leased: [ACCOUNT] })]);
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: false });
  });
});

describe('quota store failures never fail routing (H1)', () => {
  const ROUTE = 'expert@claude-bridge#claude-opus-5-5';
  const expired = () => {
    store().record({ scope: ACCOUNT, until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: 8 * DAY });
    vi.setSystemTime(T0 + 2 * H);
  };

  for (const code of ['EPERM', 'ENOSPC']) {
    it(`${code} on rename during probe acquire: the expired primary is still probed (local lease, R-M1)`, async () => {
      const config = baseConfig({ sticky: false });
      __testRunWithRouterState(state, expired);
      fsFail.code = code;
      const events = await request(config, 'expert');
      expect(lastText(events)).toBe('ok');
      expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
      // The successful probe resolves the scope in this process even though nothing could be written.
      expect(store().scopeState(ACCOUNT).state).toBe('absent');
      expect(new QuotaCooldownStore(store().filePath).scopeState(ACCOUNT).state).toBe('expired');
      calls = [];
      await request(config, 'heavy');
      expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    });
  }

  for (const code of ['EACCES', 'EROFS', 'ENOSPC']) {
    it(`${code} creating the lock (unwritable store) past expiry: the route is attempted, not blocked forever (R-M1)`, async () => {
      const config = baseConfig({ sticky: false });
      __testRunWithRouterState(state, expired);
      fsFail.lockCode = code;
      vi.setSystemTime(T0 + 30 * DAY); // far past the reset and the 8-day horizon
      const events = await request(config, 'expert');
      expect(lastText(events)).toBe('ok');
      expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
      expect(store().scopeState(ACCOUNT).state).toBe('absent');
    });
  }

  it('a busy lock (contention) during probe acquire still falls through and releases the half-open slot', async () => {
    const config = baseConfig({ sticky: false });
    __testRunWithRouterState(state, expired);
    state.circuitBreaker.circuits.set(ROUTE, { state: 'open', failureCount: 5, lastFailureTime: 0, nextRetryTime: 0 } as any);
    const s = store();
    fs.writeFileSync(s.lockPath, 'held by another process');
    const events = await request(config, 'expert');
    expect(lastText(events)).toBe('ok');
    expect(calls).toEqual(['openai-codex/gpt-5']);
    expect(state.circuitBreaker.circuits.get(ROUTE)).toMatchObject({ state: 'open', halfOpenInFlight: false });
    expect(s.scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: false });
    fs.unlinkSync(s.lockPath);
  });

  it('a failing flush of a queued op during admission does not abort the request (P1b)', async () => {
    const config = baseConfig({ sticky: false });
    const s = store();
    fs.mkdirSync(path.dirname(s.filePath), { recursive: true });
    fs.writeFileSync(s.lockPath, 'busy');
    s.record({ scope: 'account:other', until: T0 + H, reason: 'x', source: 'fixed', observedAt: T0, capMs: DAY });
    expect(s.pendingOps).toBe(1);
    fs.unlinkSync(s.lockPath);
    fsFail.code = 'EPERM';
    const events = await request(config, 'expert');
    expect(lastText(events)).toBe('ok');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
  });

  it('a rejection recorded while writes fail still blocks the account in this process', async () => {
    behavior = claudeRejects();
    const config = baseConfig({ sticky: false });
    fsFail.code = 'EPERM';
    const first = await request(config, 'expert');
    expect(lastText(first)).toBe('ok');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5', 'openai-codex/gpt-5']);
    calls = [];
    await request(config, 'heavy');
    expect(calls).toEqual(['openai-codex/gpt-5']);
  });

  it('store methods that throw are contained at the router boundary (fail open)', async () => {
    const config = baseConfig({ sticky: false });
    const s = store() as any;
    const boom = () => { throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' }); };
    s.refresh = boom;
    s.scopeState = boom;
    const admitted = await request(config, 'expert');
    expect(lastText(admitted)).toBe('ok');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);

    // A throwing acquire is a lost probe: the route is skipped and the half-open slot released.
    calls = [];
    delete s.refresh;
    delete s.scopeState;
    __testRunWithRouterState(state, expired);
    s.tryAcquire = boom;
    state.circuitBreaker.circuits.set(ROUTE, { state: 'open', failureCount: 5, lastFailureTime: 0, nextRetryTime: 0 } as any);
    const skipped = await request(config, 'expert');
    expect(lastText(skipped)).toBe('ok');
    expect(calls).toEqual(['openai-codex/gpt-5']);
    expect(state.circuitBreaker.circuits.get(ROUTE)).toMatchObject({ state: 'open', halfOpenInFlight: false });
  });
});

describe('diagnostics, commands and probes', () => {
  const ctx = () => { const notes: string[] = []; return { notes, ui: { notify: (text: string) => notes.push(text) } }; };

  it('explain shows scope, window, source, absolute reset and blocked routes; failures show retryAt as local time', async () => {
    behavior = claudeRejects();
    const config = baseConfig();
    await request(config, 'expert');
    const c = ctx();
    __testSetPiConfigDir(dir);
    __testRunWithRouterState(state, () => { state.currentRouterConfig = config; });
    fs.writeFileSync(path.join(dir, 'pi-router.json'), JSON.stringify(config));
    await __testRunWithRouterState(state, () => routerHandler('explain', c));
    const text = c.notes.join('\n');
    expect(text).toContain('Quota Cooldowns:');
    expect(text).toContain(`${ACCOUNT}: blocked`);
    expect(text).toMatch(/window: seven_day; source: bridge-unified-headers/);
    expect(text).toMatch(/until: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/);
    expect(text).toContain('blocks: expert@claude-bridge#claude-opus-5-5, heavy@claude-bridge#claude-opus-5-5, normal@claude-bridge#claude-sonnet-4-5');
    expect(text).toMatch(/quota-exhausted; retryable=false; retryAt=unknown; quota scope=account:provider:claude-bridge/);
  });

  it('when every route is quota-skipped the final error names the reset, or the probe in progress', async () => {
    const config = baseConfig({ models: [{ id: 'solo', channels: ['claude-bridge'], modelByChannel: { 'claude-bridge': OPUS } }] });
    store().record({ scope: ACCOUNT, until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: DAY });
    const blocked = await request(config, 'solo');
    expect(lastText(blocked)).toMatch(/Quota-skipped routes:\n\s+1\. claude-bridge -> claude-opus-5-5: quota cooldown account:provider:claude-bridge until \d{4}-/);
    expect(calls).toEqual([]);
    vi.setSystemTime(T0 + 2 * H);
    expect(store().tryAcquire([ACCOUNT], 'someone-else', 60_000).ok).toBe(true);
    const probing = await request(config, 'solo');
    expect(lastText(probing)).toMatch(/quota reset passed for account:provider:claude-bridge; probe in progress/);
  });

  it('/router quota lists, /router quota clear lifts a scope and its alias cooldowns (L-6)', async () => {
    behavior = claudeRejects();
    const config = baseConfig();
    await request(config, 'expert');
    expect(state.cooldowns.has('expert@claude-bridge#claude-opus-5-5')).toBe(true);
    __testSetPiConfigDir(dir);
    fs.writeFileSync(path.join(dir, 'pi-router.json'), JSON.stringify(config));
    const list = ctx();
    await __testRunWithRouterState(state, () => routerHandler('quota', list));
    expect(list.notes[0]).toContain(`${ACCOUNT}: blocked`);
    const clear = ctx();
    await __testRunWithRouterState(state, () => routerHandler(`quota clear ${ACCOUNT}`, clear));
    expect(clear.notes[0]).toMatch(/Quota cooldowns cleared: account:provider:claude-bridge\nAlias cooldowns removed \(this process only\): 1/);
    expect(store().scopeState(ACCOUNT).state).toBe('absent');
    expect(state.cooldowns.has('expert@claude-bridge#claude-opus-5-5')).toBe(false);
  });

  it('/router reset (all) tombstones quota entries in every process', async () => {
    behavior = claudeRejects();
    const config = baseConfig();
    await request(config, 'expert');
    const other = new QuotaCooldownStore(store().filePath);
    expect(other.scopeState(ACCOUNT).state).toBe('active');
    __testSetPiConfigDir(dir);
    const result = __testRunWithRouterState(state, () => resetRoutingPointer(config, 'all'));
    expect(result.quotaCleared).toBe(1);
    expect(other.scopeState(ACCOUNT).state).toBe('absent');
  });

  it('/router reset <model> drops that alias pin, its displacement and the quota scopes blocking it (L5)', async () => {
    behavior = claudeRejects();
    const config = baseConfig();
    await request(config, 'expert');
    expect(state.pinDisplacedBy.get('expert')).toBe(ACCOUNT);
    // Unrelated scopes (another account, another model) are left alone.
    store().record({ scope: 'account:provider:claude-bridge-2', until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: DAY });
    store().record({ scope: 'model:openai-codex#gpt-5-mini', until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: DAY });
    const result = __testRunWithRouterState(state, () => resetRoutingPointer(config, 'expert'));
    expect(state.pinDisplacedBy.has('expert')).toBe(false);
    expect(state.activeChannels.has('expert')).toBe(false);
    expect(result).toMatchObject({ quotaCleared: 1, quotaScopesCleared: [ACCOUNT] });
    expect(store().scopeState(ACCOUNT).state).toBe('absent');
    expect(store().scopeState('account:provider:claude-bridge-2').state).toBe('active');
    expect(store().scopeState('model:openai-codex#gpt-5-mini').state).toBe('active');
    // The next request really starts at chain index 0.
    behavior = allSucceed; calls = [];
    await request(config, 'expert');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);

    // `/router reset <model>` output names the cleared scopes; `reset auto` leaves quota alone.
    vi.setSystemTime(T0 + 1_000); // a rejection observed after the tombstone
    behavior = claudeRejects();
    await request(config, 'heavy');
    expect(__testRunWithRouterState(state, () => resetRoutingPointer(config, 'auto')).quotaCleared).toBe(0);
    expect(store().scopeState(ACCOUNT).state).toBe('active');
    __testSetPiConfigDir(dir);
    fs.writeFileSync(path.join(dir, 'pi-router.json'), JSON.stringify(config));
    const c = ctx();
    await __testRunWithRouterState(state, () => routerHandler('reset normal', c));
    expect(c.notes[0]).toContain(`Quota cooldowns cleared: 1 (${ACCOUNT})`);
    expect(c.notes[0]).toContain('quota scopes are shared');
    expect(store().scopeState(ACCOUNT).state).toBe('absent');
  });

  it('/router reset <model> with quota disabled or no matching scope clears nothing', async () => {
    store().record({ scope: 'account:provider:claude-bridge-2', until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: DAY });
    expect(__testRunWithRouterState(state, () => resetRoutingPointer(baseConfig(), 'expert')).quotaScopesCleared).toEqual([]);
    store().record({ scope: ACCOUNT, until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: DAY });
    expect(__testRunWithRouterState(state, () => resetRoutingPointer(baseConfig({ quota: { enabled: false } }), 'expert')).quotaCleared).toBe(0);
    expect(store().scopeState(ACCOUNT).state).toBe('active');
  });

  it('health probes look up quota by the resolved upstream model, as routing does (L2)', async () => {
    const allModels = [leaf(OPUS, 'claude-bridge'), leaf('gpt-5', 'openai-codex')];
    __testRunWithRouterState(state, () => __testSetCurrentModelRegistry({
      getAvailable: () => allModels,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k' }),
      getProvider: (provider: string) => ({
        streamSimple: (model: any, _context: any, options: any) => {
          calls.push(`${provider}/${model.id}`);
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => { void behavior({ provider, model, options, stream }); });
          return stream;
        },
      }),
    }));
    // No modelByChannel: the entry's configured upstream id is the alias id ("opus"); routing
    // resolves it through `aliases` to the real upstream model claude-opus-5-5.
    const modelConfig = { id: 'opus', aliases: [OPUS], channels: ['claude-bridge'] };
    const config = baseConfig({ models: [modelConfig], quota: { providers: { 'claude-bridge': { scope: 'model' } } } });
    const entry = { modelId: 'opus', channel: 'claude-bridge', upstreamModelId: 'opus', routeKey: 'claude-bridge', label: 'claude-bridge', explicitModel: false };
    store().record({ scope: `model:claude-bridge#${OPUS}`, until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: DAY });
    await __testRunWithRouterState(state, () => probeChannel('opus@claude-bridge', modelConfig as any, entry as any, config));
    expect(calls).toEqual([]);
    // `/router quota` "blocks:" uses the same key.
    __testSetPiConfigDir(dir);
    fs.writeFileSync(path.join(dir, 'pi-router.json'), JSON.stringify(config));
    const c = ctx();
    await __testRunWithRouterState(state, () => routerHandler('quota', c));
    expect(c.notes[0]).toMatch(/blocks: opus@claude-bridge/);
    // Positive control: once lifted, the probe reaches the provider.
    store().tombstone('all');
    await __testRunWithRouterState(state, () => probeChannel('opus@claude-bridge', modelConfig as any, entry as any, config));
    expect(calls).toEqual([`claude-bridge/${OPUS}`]);
  });

  it('health probes skip quota-blocked routes before touching the circuit (L-7, L3-5)', async () => {
    const ROUTE = 'expert@claude-bridge#claude-opus-5-5';
    const allModels = [leaf(OPUS, 'claude-bridge'), leaf(SONNET, 'claude-bridge'), leaf('gpt-5', 'openai-codex')];
    __testRunWithRouterState(state, () => __testSetCurrentModelRegistry({
      getAvailable: () => allModels,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k' }),
      getProvider: (provider: string) => ({
        streamSimple: (model: any, _context: any, options: any) => {
          calls.push(`${provider}/${model.id}`);
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => { void behavior({ provider, model, options, stream }); });
          return stream;
        },
      }),
    }));
    const config = baseConfig();
    const entry = { modelId: 'expert', channel: 'claude-bridge', upstreamModelId: OPUS, routeKey: 'claude-bridge#claude-opus-5-5', label: 'claude-bridge', explicitModel: true };
    const probe = () => __testRunWithRouterState(state, () => probeChannel('expert@claude-bridge', config.models[0], entry, config));

    // M2 positive control: with no quota entry the probe really reaches the provider and closes the circuit.
    state.circuitBreaker.circuits.set(ROUTE, { state: 'open', failureCount: 5, lastFailureTime: 0, nextRetryTime: 0 } as any);
    await probe();
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    expect(state.circuitBreaker.circuits.get(ROUTE)?.state).toBe('closed');

    // Active scope: skipped before canAttempt, so an open circuit stays open (no half-open slot taken).
    calls = [];
    const openCircuit = { state: 'open', failureCount: 5, lastFailureTime: 0, nextRetryTime: 0 };
    state.circuitBreaker.circuits.set(ROUTE, { ...openCircuit } as any);
    store().record({ scope: ACCOUNT, until: T0 + H, reason: 'test', source: 'fixed', observedAt: T0, capMs: DAY });
    await probe();
    expect(calls).toEqual([]);
    expect(state.circuitBreaker.circuits.get(ROUTE)).toEqual(openCircuit);

    // Expired scope with someone else's live lease: also skipped, the lease is untouched.
    vi.setSystemTime(T0 + 2 * H);
    expect(store().tryAcquire([ACCOUNT], 'live-probe', 60_000).ok).toBe(true);
    await probe();
    expect(calls).toEqual([]);
    expect(state.circuitBreaker.circuits.get(ROUTE)).toEqual(openCircuit);
    expect(store().scopeState(ACCOUNT)).toMatchObject({ state: 'expired', probing: true, entry: { probeOwner: 'live-probe' } });
  });

  it('releases a half-open circuit slot when a health probe fails (1)', async () => {
    const ROUTE = 'expert@claude-bridge#claude-opus-5-5';
    const allModels = [leaf(OPUS, 'claude-bridge'), leaf('gpt-5', 'openai-codex')];
    __testRunWithRouterState(state, () => __testSetCurrentModelRegistry({
      getAvailable: () => allModels,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k' }),
      getProvider: (provider: string) => ({
        streamSimple: (model: any, _context: any, options: any) => {
          calls.push(`${provider}/${model.id}`);
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => { void behavior({ provider, model, options, stream }); });
          return stream;
        },
      }),
    }));
    const config = baseConfig();
    const entry = { modelId: 'expert', channel: 'claude-bridge', upstreamModelId: OPUS, routeKey: 'claude-bridge#claude-opus-5-5', label: 'claude-bridge', explicitModel: true };
    const probe = () => __testRunWithRouterState(state, () => probeChannel('expert@claude-bridge', config.models[0], entry, config));

    state.circuitBreaker.circuits.set(ROUTE, { state: 'open', failureCount: 5, lastFailureTime: 0, nextRetryTime: 0 });
    behavior = ({ model, stream }) => failWith(stream, model, 'probe failed');
    await probe();

    expect(state.circuitBreaker.circuits.get(ROUTE)).toMatchObject({ state: 'open', halfOpenInFlight: false });
    expect(state.circuitBreaker.circuits.get(ROUTE)!.nextRetryTime).toBeLessThanOrEqual(Date.now());

    calls = [];
    behavior = allSucceed;
    await request(config, 'expert');
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    expect(state.circuitBreaker.circuits.get(ROUTE)?.state).toBe('closed');
  });

  it('times out a hanging health probe and prevents same-route overlap (2)', async () => {
    const allModels = [leaf(OPUS, 'claude-bridge')];
    let probeOptions: any;
    __testRunWithRouterState(state, () => __testSetCurrentModelRegistry({
      getAvailable: () => allModels,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k' }),
      getProvider: (provider: string) => ({
        streamSimple: (model: any, _context: any, options: any) => {
          calls.push(`${provider}/${model.id}`);
          probeOptions = options;
          return createAssistantMessageEventStream();
        },
      }),
    }));
    state.healthProber.timeoutMs = 10;
    const config = baseConfig();
    const entry = { modelId: 'expert', channel: 'claude-bridge', upstreamModelId: OPUS, routeKey: 'claude-bridge', label: 'claude-bridge', explicitModel: true };
    const probe = () => __testRunWithRouterState(state, () => probeChannel('expert@claude-bridge', config.models[0], entry, config));

    const first = probe();
    await new Promise(resolve => setImmediate(resolve));
    await probe();
    expect(calls).toEqual(['claude-bridge/claude-opus-5-5']);
    await first;

    expect(probeOptions.signal.aborted).toBe(true);
    expect(state.healthProber.inFlight.has('expert@claude-bridge')).toBe(false);
    expect(state.healthProber.lastProbe.get('expert@claude-bridge')).toMatchObject({ success: false });
  });
});

describe('quota config persistence', () => {
  it('the quota block survives saveConfig; an invalid block disables quotas but keeps routing', () => {
    __testSetPiConfigDir(dir);
    const quota = { enabled: true, providers: { 'claude-bridge': { account: 'claude-main' } }, allowOverage: false, maxResetMs: 691200000 };
    __testRunWithRouterState(state, () => __testSaveConfig({ ...baseConfig(), quota } as any));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'pi-router.json'), 'utf8'));
    expect(saved.quota).toEqual(quota);
    expect(saved._comment_quota).toBeTruthy();

    const notify = vi.fn();
    fs.writeFileSync(path.join(dir, 'pi-router.json'), JSON.stringify({ ...baseConfig(), quota: { enabled: true, typo: 1 } }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loaded = __testRunWithRouterState(state, () => { state.currentUi = { notify }; return __testLoadConfig(); });
    errorSpy.mockRestore();
    expect(loaded.models).toHaveLength(3);
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/quota\.typo: unknown field/), 'warning');
  });

  it('an invalid quota block means no quota recording', async () => {
    behavior = claudeRejects();
    const config = baseConfig({ quota: { bogus: true } });
    await request(config, 'expert');
    expect(store().entries()).toEqual([]);
  });
});
