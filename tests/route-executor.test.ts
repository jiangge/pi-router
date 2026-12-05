import { describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/compat';
import { executeRouteAttempt } from '../core/route-executor.js';
import { relayProviderStream } from '../core/stream-relay.js';
import { canAttemptCircuit, recordCircuitResult, releaseCircuitProbe, type CircuitBreaker } from '../reliability/circuit-breaker.js';

function createSuccessfulStream() {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      api: 'test-api',
      provider: 'provider-a',
      model: 'm1',
      usage: {
        input: 0,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    } as any;
    stream.push({ type: 'text_delta', contentIndex: 0, delta: 'ok', partial: message } as any);
    stream.push({ type: 'done', reason: 'stop', message } as any);
    stream.end();
  });
  return stream;
}

describe('route executor', () => {
  it('skips a route before dispatch when cooldown is active', async () => {
    const forward = vi.fn(() => createSuccessfulStream());
    const output = createAssistantMessageEventStream();

    const result = await executeRouteAttempt(
      {
        stateModelId: 'm1',
        route: { routeKey: 'provider-a', routeLabel: 'provider-a', model: { id: 'm1' } },
        modelConfig: { id: 'm1' },
        context: { messages: [] } as any,
        options: undefined,
        config: {},
        outputStream: output,
        virtualModelId: 'm1',
      },
      {
        getCooldownEnd: () => Date.now() + 60_000,
        canAttempt: () => true,
        forward,
        relay: () => Promise.resolve({ ok: true }),
        recordLatency: vi.fn(),
        recordFailure: vi.fn(),
        updateHealth: vi.fn(),
        recordCircuit: vi.fn(),
        releaseCircuit: vi.fn(),
      },
    );

    expect(result).toEqual({ status: 'skipped', reason: 'cooldown' });
    expect(forward).not.toHaveBeenCalled();
  });

  it('records first-token latency at commit and success health only after terminal completion', async () => {
    const output = createAssistantMessageEventStream();
    const recordLatency = vi.fn();
    const updateHealth = vi.fn();
    const recordCircuit = vi.fn();
    const onCommit = vi.fn();
    const onSuccess = vi.fn();

    const result = await executeRouteAttempt(
      {
        stateModelId: 'm1',
        route: { routeKey: 'provider-a#upstream-v2', routeLabel: 'provider-a#upstream-v2', model: { id: 'upstream-v2' } },
        modelConfig: { id: 'm1' },
        context: { messages: [] } as any,
        options: undefined,
        config: {},
        outputStream: output,
        virtualModelId: 'm1',
        onCommit,
        onSuccess,
      },
      {
        getCooldownEnd: () => undefined,
        canAttempt: () => true,
        forward: () => createSuccessfulStream(),
        relay: (stream, outputStream, options, _config, commit) => relayProviderStream(stream, outputStream, options, 1_000, commit),
        recordLatency,
        recordFailure: vi.fn(),
        updateHealth,
        recordCircuit,
        releaseCircuit: vi.fn(),
      },
    );

    expect(result.status).toBe('succeeded');
    expect(recordLatency).toHaveBeenCalledWith('m1', 'provider-a#upstream-v2', expect.any(Number));
    expect(updateHealth).toHaveBeenCalledWith('m1', 'provider-a#upstream-v2', true);
    expect(recordCircuit).toHaveBeenCalledWith('m1', 'provider-a#upstream-v2', true);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('marks a committed stream failure as a route failure without retrying another route', async () => {
    const output = createAssistantMessageEventStream();
    const recordFailure = vi.fn();
    const updateHealth = vi.fn();
    const recordCircuit = vi.fn();
    const releaseCircuit = vi.fn();
    const onSuccess = vi.fn();
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial' }],
        api: 'test-api',
        provider: 'provider-a',
        model: 'm1',
        usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'error',
        timestamp: Date.now(),
      } as any;
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'partial', partial: message } as any);
      stream.push({ type: 'error', reason: 'error', error: { ...message, errorMessage: '500 after partial output' } } as any);
      stream.end();
    });

    const result = await executeRouteAttempt(
      {
        stateModelId: 'm1',
        route: { routeKey: 'provider-a', routeLabel: 'provider-a', model: { id: 'm1' } },
        modelConfig: { id: 'm1' },
        context: { messages: [] } as any,
        options: undefined,
        config: {},
        outputStream: output,
        virtualModelId: 'm1',
        onSuccess,
      },
      {
        getCooldownEnd: () => undefined,
        canAttempt: () => true,
        forward: () => stream,
        relay: (providerStream, outputStream, options, _config, commit) => relayProviderStream(providerStream, outputStream, options, 1_000, commit),
        recordLatency: vi.fn(),
        recordFailure,
        updateHealth,
        recordCircuit,
        releaseCircuit,
      },
    );

    expect(result).toEqual(expect.objectContaining({ status: 'failed', committed: true, aborted: false }));
    expect(recordFailure).toHaveBeenCalledWith('m1', 'provider-a', '500 after partial output', {}, { id: 'm1' });
    expect(updateHealth).toHaveBeenCalledWith('m1', 'provider-a', false);
    expect(recordCircuit).toHaveBeenCalledWith('m1', 'provider-a', false);
    expect(releaseCircuit).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  describe('quota admission (issue #13)', () => {
    const params = (overrides: any = {}) => ({
      stateModelId: 'expert',
      route: { routeKey: 'claude-bridge#claude-opus-5-5', routeLabel: 'claude-bridge', model: { id: 'claude-opus-5-5' } },
      modelConfig: { id: 'expert' },
      context: { messages: [] } as any,
      options: undefined,
      config: {},
      outputStream: createAssistantMessageEventStream(),
      virtualModelId: 'expert',
      ...overrides,
    });
    const deps = (overrides: any = {}) => ({
      getCooldownEnd: vi.fn(() => undefined),
      canAttempt: vi.fn(() => true),
      forward: vi.fn(() => createSuccessfulStream()),
      relay: (stream: any, out: any, options: any, _c: any, commit: any) => relayProviderStream(stream, out, options, 1_000, commit),
      recordLatency: vi.fn(),
      recordFailure: vi.fn(),
      updateHealth: vi.fn(),
      recordCircuit: vi.fn(),
      releaseCircuit: vi.fn(),
      ...overrides,
    });
    const quotaErrorStream = (text = 'Claude quota exceeded — rate limit (seven_day): x') => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], stopReason: 'error', errorMessage: text } } as any);
        stream.end();
      });
      return stream;
    };

    it('checks quota before the alias cooldown and canAttempt, returning the scope', async () => {
      const d = deps({ getQuotaBlock: () => ({ kind: 'active', scope: 'account:claude-main', until: 123 }) });
      const result = await executeRouteAttempt(params(), d);
      expect(result).toEqual({ status: 'skipped', reason: 'quota', scope: 'account:claude-main', until: 123 });
      expect(d.getCooldownEnd).not.toHaveBeenCalled();
      expect(d.canAttempt).not.toHaveBeenCalled();
      expect(d.forward).not.toHaveBeenCalled();
    });

    it('reports a live foreign lease as quota-probe', async () => {
      const result = await executeRouteAttempt(params(), deps({ getQuotaBlock: () => ({ kind: 'probe', scope: 'S', until: 1 }) }));
      expect(result).toMatchObject({ status: 'skipped', reason: 'quota-probe', scope: 'S' });
    });

    it('acquires the probe lease only after canAttempt; losing releases the circuit slot', async () => {
      const order: string[] = [];
      const d = deps({
        canAttempt: vi.fn(() => { order.push('canAttempt'); return true; }),
        tryAcquireQuotaProbe: vi.fn(() => { order.push('acquire'); return { ok: false, reason: 'quota-probe', scope: 'S' }; }),
      });
      const onAdmitted = vi.fn();
      const result = await executeRouteAttempt(params({ onAdmitted }), d);
      expect(order).toEqual(['canAttempt', 'acquire']);
      expect(result).toMatchObject({ status: 'skipped', reason: 'quota-probe', scope: 'S' });
      expect(d.releaseCircuit).toHaveBeenCalledWith('expert', 'claude-bridge#claude-opus-5-5');
      expect(onAdmitted).not.toHaveBeenCalled();
    });

    it('never acquires a lease when the alias cooldown skips first (N-H2)', async () => {
      const tryAcquireQuotaProbe = vi.fn(() => ({ ok: true }));
      const result = await executeRouteAttempt(params(), deps({ getCooldownEnd: () => Date.now() + 60_000, tryAcquireQuotaProbe }));
      expect(result).toEqual({ status: 'skipped', reason: 'cooldown' });
      expect(tryAcquireQuotaProbe).not.toHaveBeenCalled();
    });

    it('a throwing getQuotaBlock fails open and the route is attempted (H1)', async () => {
      const d = deps({ getQuotaBlock: () => { throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' }); } });
      const result = await executeRouteAttempt(params(), d);
      expect(result.status).toBe('succeeded');
      expect(d.forward).toHaveBeenCalled();
    });

    it('a throwing tryAcquireQuotaProbe is a lost probe: route skipped, half-open slot released (H1)', async () => {
      const breaker: CircuitBreaker = { circuits: new Map([['k', { state: 'open', failureCount: 5, lastFailureTime: 0, nextRetryTime: 0 }]]), failureThreshold: 5, resetTimeoutMs: 120_000, enabled: true };
      const d = deps({
        canAttempt: () => canAttemptCircuit(breaker, 'k'),
        releaseCircuit: vi.fn(() => releaseCircuitProbe(breaker, 'k')),
        tryAcquireQuotaProbe: () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); },
      });
      const result = await executeRouteAttempt(params(), d);
      expect(result).toMatchObject({ status: 'skipped', reason: 'quota-probe' });
      expect(d.forward).not.toHaveBeenCalled();
      expect(d.releaseCircuit).toHaveBeenCalledTimes(1);
      expect(breaker.circuits.get('k')).toMatchObject({ state: 'open', halfOpenInFlight: false });
      expect(breaker.circuits.get('k')!.nextRetryTime).toBeLessThanOrEqual(Date.now());
    });

    it('a quota failure on a half-open circuit releases the slot instead of reopening (M-1)', async () => {
      const breaker: CircuitBreaker = { circuits: new Map([['k', { state: 'open', failureCount: 5, lastFailureTime: 0, nextRetryTime: 0 }]]), failureThreshold: 5, resetTimeoutMs: 120_000, enabled: true };
      const updateHealth = vi.fn();
      // recordFailure reports the active quota scope that now covers the route.
      const recordFailure = vi.fn(() => ({ quotaScope: 'account:provider:claude-bridge' }));
      const result = await executeRouteAttempt(params(), deps({
        canAttempt: () => canAttemptCircuit(breaker, 'k'),
        forward: () => quotaErrorStream(),
        recordCircuit: (_m: string, _r: string, ok: boolean) => recordCircuitResult(breaker, 'k', ok),
        releaseCircuit: () => releaseCircuitProbe(breaker, 'k'),
        updateHealth,
        recordFailure,
      }));
      expect(result.status).toBe('failed');
      expect(breaker.circuits.get('k')!.halfOpenInFlight).toBe(false);
      expect(breaker.circuits.get('k')!.nextRetryTime).toBeLessThanOrEqual(Date.now());
      expect(updateHealth).not.toHaveBeenCalled();
      expect(recordFailure.mock.calls[0][5]).toMatchObject({ kind: 'quota-exhausted' });
    });

    it('the synchronous forward() throw path also releases and forwards quota details (L4-8)', async () => {
      const d = deps({
        forward: () => { throw new Error('You have hit your ChatGPT usage limit (plus plan). Try again in ~5 min.'); },
        recordFailure: vi.fn(() => ({ quotaScope: 'account:provider:openai-codex' })),
      });
      const result = await executeRouteAttempt(params(), d);
      expect(result.status).toBe('failed');
      expect(d.releaseCircuit).toHaveBeenCalled();
      expect(d.recordCircuit).not.toHaveBeenCalled();
      expect(d.updateHealth).not.toHaveBeenCalled();
      expect(d.recordFailure.mock.calls[0][5]).toMatchObject({ kind: 'quota-exhausted', retryAt: expect.any(Number) });
    });

    it('a quota-class failure no quota scope covers counts toward health and the circuit as on master (L1)', async () => {
      // Quota disabled, or OpenAI insufficient_quota with no reset: recordFailure reports no scope.
      for (const forward of [
        () => quotaErrorStream(),
        () => quotaErrorStream('429 insufficient_quota: You exceeded your current quota'),
        () => { throw Object.assign(new Error('You exceeded your current quota'), { code: 'insufficient_quota', status: 429 }); },
      ]) {
        const breaker: CircuitBreaker = { circuits: new Map(), failureThreshold: 1, resetTimeoutMs: 120_000, enabled: true };
        const d = deps({
          forward,
          recordFailure: vi.fn(() => undefined),
          recordCircuit: vi.fn((_m: string, _r: string, ok: boolean) => recordCircuitResult(breaker, 'k', ok)),
        });
        const result = await executeRouteAttempt(params(), d);
        expect(result.status).toBe('failed');
        expect(d.recordFailure.mock.calls[0][5]).toMatchObject({ kind: 'quota-exhausted' });
        expect(d.updateHealth).toHaveBeenCalledWith('expert', 'claude-bridge#claude-opus-5-5', false);
        expect(d.recordCircuit).toHaveBeenCalledWith('expert', 'claude-bridge#claude-opus-5-5', false);
        expect(d.releaseCircuit).not.toHaveBeenCalled();
        expect(breaker.circuits.get('k')?.state).toBe('open');
      }
    });

    it('non-quota failures still count toward health and the circuit', async () => {
      const d = deps({ forward: () => quotaErrorStream('ECONNREFUSED') });
      await executeRouteAttempt(params(), d);
      expect(d.updateHealth).toHaveBeenCalledWith('expert', 'claude-bridge#claude-opus-5-5', false);
      expect(d.recordCircuit).toHaveBeenCalledWith('expert', 'claude-bridge#claude-opus-5-5', false);
    });
  });
});
