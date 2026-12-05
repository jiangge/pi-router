/**
 * Quota store failure handling (issue #13 review: H1, M1, L6, L7, L8, L11).
 * A quota-store I/O problem must never throw out of the store, and the lock
 * loop must always honour its deadline.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Makes renameSync onto `target` fail with `code` (simulates Windows EPERM/EBUSY or a full disk). */
const fsFail = vi.hoisted(() => ({ code: null as string | null, target: '', fromLock: '', calls: 0, statCalls: 0, statThrows: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const real: any = await importOriginal();
  const renameSync = (from: any, to: any) => {
    if (fsFail.code && (String(to) === fsFail.target || (fsFail.fromLock && String(from) === fsFail.fromLock))) {
      fsFail.calls++;
      throw Object.assign(new Error(`${fsFail.code}: simulated rename failure, rename '${from}' -> '${to}'`), { code: fsFail.code });
    }
    return real.renameSync(from, to);
  };
  const statSync = (p: any, opts?: any) => {
    fsFail.statCalls++;
    try {
      return real.statSync(p, opts);
    } catch (error) {
      fsFail.statThrows++;
      throw error;
    }
  };
  const mocked = { ...real, renameSync, statSync };
  return { ...mocked, default: mocked };
});

import { QuotaCooldownStore, __resetQuotaStoresForTest, findQuotaBlock, type QuotaRecordOp } from '../core/quota-cooldown.js';
import { resolveQuotaSettings } from '../core/quota-config.js';

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 5, 2, 0, 0);
let dir: string;
let file: string;
let clock: number;
const newStore = (extra: any = {}) => new QuotaCooldownStore(file, { now: () => clock, ...extra });
const rec = (scope: string, until: number, extra: Partial<QuotaRecordOp> = {}): QuotaRecordOp => ({
  scope, until, reason: 'test', source: 'fixed', observedAt: clock, capMs: 8 * DAY, ...extra,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-router-quota-fail-'));
  file = path.join(dir, 'pi-router', 'quota-cooldowns.json');
  clock = T0;
  Object.assign(fsFail, { code: null, target: file, fromLock: '', calls: 0, statCalls: 0, statThrows: 0 });
});
afterEach(() => {
  fsFail.code = null;
  __resetQuotaStoresForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('store write failures never throw (H1)', () => {
  for (const code of ['EPERM', 'ENOSPC']) {
    it(`${code} on rename: record is queued, visible locally, replayed once writes work`, () => {
      const a = newStore({ flushBackoffMs: 0 });
      fsFail.code = code;
      expect(() => a.record(rec('s', T0 + H))).not.toThrow();
      expect(fsFail.calls).toBeGreaterThan(0);
      expect(a.pendingOps).toBe(1);
      expect(a.scopeState('s').state).toBe('active');
      expect(newStore().scopeState('s').state).toBe('absent');
      // Every read path keeps working while writes keep failing, and the op stays queued.
      expect(() => a.refresh()).not.toThrow();
      expect(() => a.entries()).not.toThrow();
      expect(() => a.tombstone(['other'])).not.toThrow();
      expect(a.pendingOps).toBe(2);
      expect(fs.readdirSync(path.dirname(file)).filter(f => f.endsWith('.tmp'))).toEqual([]);
      expect(fs.existsSync(`${file}.lock`)).toBe(false);
      fsFail.code = null;
      a.refresh();
      expect(a.pendingOps).toBe(0);
      expect(newStore().scopeState('s').state).toBe('active');
    });

    it(`${code} on rename during acquire: a lost probe, never an exception, and no lease is kept`, () => {
      const a = newStore({ flushBackoffMs: 0 });
      a.record(rec('s', T0 + H));
      clock = T0 + 2 * H;
      fsFail.code = code;
      let result: any;
      expect(() => { result = a.tryAcquire(['s'], 'me', 60_000); }).not.toThrow();
      expect(result).toEqual({ ok: false, reason: 'quota-probe', scope: 's' });
      expect(a.pendingOps).toBe(0);
      expect(a.scopeState('s')).toMatchObject({ state: 'expired', probing: false });
      fsFail.code = null;
      expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: ['s'] });
    });
  }

  it('tryAcquire fails open when it cannot even tell whether a lease is needed', () => {
    const a = newStore() as any;
    a.scopeState = () => { throw new Error('EIO: simulated'); };
    expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: [] });
  });

  it('a failing flush of queued ops inside the admission check does not throw (P1b)', () => {
    const a = newStore({ flushBackoffMs: 0, lockTimeoutMs: 20 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(a.lockPath, 'busy');
    a.record(rec('account:other', T0 + H));
    expect(a.pendingOps).toBe(1);
    fs.unlinkSync(a.lockPath);
    fsFail.code = 'EPERM';
    const settings = resolveQuotaSettings(undefined).settings;
    expect(() => findQuotaBlock(a, settings, 'claude-bridge', 'claude-opus-5-5', clock)).not.toThrow();
    expect(findQuotaBlock(a, settings, 'claude-bridge', 'claude-opus-5-5', clock)).toBeUndefined();
    expect(a.pendingOps).toBe(1);
  });

  it('release and commit tombstones survive a failed write by being queued', () => {
    const a = newStore({ flushBackoffMs: 0 });
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    const lease = a.tryAcquire(['s'], 'me', 60_000);
    expect(lease.ok).toBe(true);
    fsFail.code = 'EBUSY';
    expect(() => a.tombstone(['s'], (lease as any).acquiredAt, 'me')).not.toThrow();
    expect(a.scopeState('s').state).toBe('absent');
    fsFail.code = null;
    a.refresh();
    expect(newStore().scopeState('s').state).toBe('absent');
  });

  it('retries a transient rename failure on win32 a few times (H1, optional)', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const a = newStore({ flushBackoffMs: 0 });
      fsFail.code = 'EPERM';
      a.record(rec('s', T0 + H));
      expect(fsFail.calls).toBe(3);
      expect(a.pendingOps).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    // Not retried elsewhere: a persistent EPERM on POSIX is not transient.
    fsFail.calls = 0;
    const b = newStore({ flushBackoffMs: 0 });
    b.record(rec('t', T0 + H));
    expect(fsFail.calls).toBe(1);
  });

  it('backs off flushing for a while after a failure instead of retrying on every refresh (L7)', () => {
    const a = newStore({ flushBackoffMs: 60_000 });
    fsFail.code = 'EPERM';
    a.record(rec('s', T0 + H));
    expect(fsFail.calls).toBe(1);
    fsFail.code = null;
    for (let i = 0; i < 5; i++) a.refresh();
    a.record(rec('t', T0 + H)); // queued without touching the lock or the disk
    expect(a.pendingOps).toBe(2);
    expect(a.scopeState('t').state).toBe('active');
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('lock loop is bounded (M1, L11)', () => {
  it('a dangling-symlink lock times out instead of spinning forever', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(path.join(dir, 'does-not-exist'), `${file}.lock`);
    const a = newStore({ lockTimeoutMs: 50, flushBackoffMs: 0 });
    const started = performance.now();
    expect(a.record(rec('s', T0 + H))).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(a.pendingOps).toBe(1);
    expect(a.scopeState('s', T0, false).state).toBe('active');
  });

  it('an old dangling-symlink lock ages out (lstat) and is broken', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(path.join(dir, 'does-not-exist'), `${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    fs.lutimesSync(`${file}.lock`, old, old);
    const a = newStore({ lockTimeoutMs: 50, staleLockMs: 1_000 });
    expect(a.record(rec('s', T0 + H))).toBe(true);
    expect(a.pendingOps).toBe(0);
    expect(newStore().scopeState('s').state).toBe('active');
  });

  it('a stale lock whose rename keeps failing counts as busy and times out', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.lock`, 'dead');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    const a = newStore({ lockTimeoutMs: 50, staleLockMs: 1_000 });
    // Any rename of the lock (the stale-break) fails with EPERM.
    fsFail.code = 'EPERM';
    fsFail.target = '';
    fsFail.fromLock = `${file}.lock`;
    const started = performance.now();
    a.record(rec('s', T0 + H));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(fsFail.calls).toBeGreaterThan(0);
    expect(a.pendingOps).toBe(1);
  });

  it('the lock deadline uses a monotonic clock, so a frozen fake Date cannot hang it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T0);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.lock`, 'busy');
      const a = new QuotaCooldownStore(file, { lockTimeoutMs: 30 });
      const started = performance.now();
      a.record(rec('s', T0 + H));
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(a.pendingOps).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('stale lock leftovers (L8)', () => {
  it('removes .lock.stale.* files left by a failed unlink on the next successful lock', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const leftover = `${file}.lock.stale.0b5e1c7c-dead-beef-0000-000000000000`;
    fs.writeFileSync(leftover, 'old');
    const a = newStore();
    a.record(rec('s', T0 + H));
    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.readdirSync(path.dirname(file)).filter(f => f.includes('.lock'))).toEqual([]);
  });
});

describe('hot path (L6)', () => {
  it('a missing quota file costs no thrown stat on admission', () => {
    const a = newStore();
    const settings = resolveQuotaSettings(undefined).settings;
    fsFail.statCalls = 0;
    fsFail.statThrows = 0;
    for (let i = 0; i < 10; i++) findQuotaBlock(a, settings, 'claude-bridge', 'claude-opus-5-5', clock);
    expect(fsFail.statCalls).toBeGreaterThan(0);
    expect(fsFail.statThrows).toBe(0);
  });
});
