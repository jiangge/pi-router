/**
 * Quota store failure handling (issue #13 review: H1, M1, L6, L7, L8, L11;
 * re-review: R-M1 broken store vs contention, R-L2 bounded queue, R-L3 gaps).
 * A quota-store I/O problem must never throw out of the store, and the lock
 * loop must always honour its deadline.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Makes renameSync onto `target` fail with `code` (simulates Windows EPERM/EBUSY or a full disk). */
const fsFail = vi.hoisted(() => ({
  code: null as string | null, target: '', fromLock: '', calls: 0, statCalls: 0, statThrows: 0,
  /** Makes openSync of the lock file fail with this code (EACCES/EROFS/ENOSPC: an unwritable store, R-M1). */
  lockOpenCode: null as string | null, lockPath: '', lockOpens: 0,
  /** When > 0, lockOpenCode fails only this many more opens, then clears (a transient win32 error, R3-L2). */
  lockOpenFailures: 0,
  /** Replaces statSync of the quota file with fixed stats (FAT/exFAT: ino 0, coarse mtime; R-L3). */
  fakeStat: null as null | { ino: number; mtimeMs: number; ctimeMs: number; size: number },
  reads: 0,
}));
vi.mock('node:fs', async (importOriginal) => {
  const real: any = await importOriginal();
  const renameSync = (from: any, to: any) => {
    if (fsFail.code && (String(to) === fsFail.target || (fsFail.fromLock && String(from) === fsFail.fromLock))) {
      fsFail.calls++;
      throw Object.assign(new Error(`${fsFail.code}: simulated rename failure, rename '${from}' -> '${to}'`), { code: fsFail.code });
    }
    return real.renameSync(from, to);
  };
  const openSync = (p: any, ...rest: any[]) => {
    if (fsFail.lockPath && String(p) === fsFail.lockPath) {
      fsFail.lockOpens++;
      if (fsFail.lockOpenCode && fsFail.lockOpenFailures > 0 && --fsFail.lockOpenFailures === 0) {
        const code = fsFail.lockOpenCode;
        fsFail.lockOpenCode = null;
        throw Object.assign(new Error(`${code}: simulated open failure '${p}'`), { code });
      }
      if (fsFail.lockOpenCode) throw Object.assign(new Error(`${fsFail.lockOpenCode}: simulated open failure '${p}'`), { code: fsFail.lockOpenCode });
    }
    return real.openSync(p, ...rest);
  };
  const readFileSync = (p: any, ...rest: any[]) => {
    if (String(p) === fsFail.target) fsFail.reads++;
    return real.readFileSync(p, ...rest);
  };
  const statSync = (p: any, opts?: any) => {
    fsFail.statCalls++;
    if (fsFail.fakeStat && String(p) === fsFail.target) return { ...fsFail.fakeStat };
    try {
      return real.statSync(p, opts);
    } catch (error) {
      fsFail.statThrows++;
      throw error;
    }
  };
  const mocked = { ...real, renameSync, statSync, openSync, readFileSync };
  return { ...mocked, default: mocked };
});

import { MAX_PENDING_OPS, QuotaCooldownStore, __resetQuotaStoresForTest, findQuotaBlock, type QuotaRecordOp } from '../core/quota-cooldown.js';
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
  Object.assign(fsFail, {
    code: null, target: file, fromLock: '', calls: 0, statCalls: 0, statThrows: 0,
    lockOpenCode: null, lockPath: `${file}.lock`, lockOpens: 0, lockOpenFailures: 0, fakeStat: null, reads: 0,
  });
});
afterEach(() => {
  fsFail.code = null;
  fsFail.lockOpenCode = null;
  fsFail.fakeStat = null;
  try { fs.chmodSync(path.join(dir, 'pi-router'), 0o700); } catch { /* not created */ }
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

    it(`${code} on rename during acquire: a process-local lease, never an exception (R-M1)`, () => {
      const a = newStore({ flushBackoffMs: 0 });
      a.record(rec('s', T0 + H));
      clock = T0 + 2 * H;
      fsFail.code = code;
      let result: any;
      expect(() => { result = a.tryAcquire(['s'], 'me', 60_000); }).not.toThrow();
      expect(result).toEqual({ ok: true, leased: ['s'], acquiredAt: clock });
      // Single-flight still holds inside this process; the file has no lease.
      expect(a.scopeState('s')).toMatchObject({ state: 'expired', probing: true });
      expect(a.tryAcquire(['s'], 'other', 60_000)).toEqual({ ok: false, reason: 'quota-probe', scope: 's' });
      expect(newStore().scopeState('s')).toMatchObject({ state: 'expired', probing: false });
      expect(a.pendingOps).toBe(1);
      // A lost probe releases the local lease; the queued acquire is dropped, nothing to replay.
      a.release(['s'], 'me');
      expect(a.pendingOps).toBe(0);
      expect(a.scopeState('s')).toMatchObject({ state: 'expired', probing: false });
      fsFail.code = null;
      expect(a.tryAcquire(['s'], 'me2', 60_000)).toMatchObject({ ok: true, leased: ['s'] });
      expect(newStore().scopeState('s')).toMatchObject({ state: 'expired', probing: true });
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

  it('a failed write keeps older queued ops ahead of the current op in memory (N1)', () => {
    const a = newStore({ flushBackoffMs: 0, lockTimeoutMs: 5 });
    a.record(rec('s', T0 + H));
    fs.writeFileSync(a.lockPath, 'busy');
    a.record(rec('t', T0 + H)); // queued behind a busy lock
    expect(a.pendingOps).toBe(1);
    fs.unlinkSync(a.lockPath);
    fsFail.code = 'ENOSPC';
    clock += 1_000;
    a.tombstone('all'); // newer than the queued record, but its write fails too
    expect(a.scopeState('s', clock, false).state).toBe('absent');
    expect(a.scopeState('t', clock, false).state).toBe('absent');
    expect(a.pendingOps).toBe(2);
    fsFail.code = null;
    a.refresh();
    expect(a.pendingOps).toBe(0);
    expect(newStore().scopeState('t').state).toBe('absent');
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

describe('a persistently unwritable store never blocks an expired scope forever (R-M1)', () => {
  const unwritableDir = () => {
    fs.chmodSync(path.dirname(file), 0o500);
    // Root ignores directory modes; the open mock gives the same EACCES there.
    if (process.getuid?.() === 0) fsFail.lockOpenCode = 'EACCES';
  };

  it('read-only directory past expiry: the probe is admitted with a local lease, and its commit clears the scope', () => {
    const a = newStore({ flushBackoffMs: 0 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    unwritableDir();
    a.record(rec('account:x', T0 + 60_000));
    expect(a.scopeState('account:x').state).toBe('active');
    expect(a.tryAcquire(['account:x'], 'early', 60_000)).toEqual({ ok: false, reason: 'quota', scope: 'account:x' });
    for (const later of [2 * 60_000, DAY, 30 * DAY]) {
      clock = T0 + later;
      const lease = a.tryAcquire(['account:x'], `probe-${later}`, 60_000);
      expect(lease).toMatchObject({ ok: true, leased: ['account:x'] });
      // While the probe runs, other requests in this process keep using the fallback.
      expect(a.tryAcquire(['account:x'], 'concurrent', 60_000)).toMatchObject({ ok: false, reason: 'quota-probe' });
      a.release(['account:x'], `probe-${later}`); // e.g. an aborted probe
    }
    const lease = a.tryAcquire(['account:x'], 'winner', 60_000) as any;
    expect(lease.ok).toBe(true);
    a.tombstone(['account:x'], lease.acquiredAt, 'winner');
    expect(a.scopeState('account:x').state).toBe('absent');
    expect(a.tryAcquire(['account:x'], 'next', 60_000)).toMatchObject({ ok: true, leased: [] });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a directory that becomes read-only after the record was written behaves the same', () => {
    const a = newStore({ flushBackoffMs: 0 });
    a.record(rec('account:x', T0 + 60_000));
    expect(fs.existsSync(file)).toBe(true);
    unwritableDir();
    clock = T0 + DAY;
    expect(a.tryAcquire(['account:x'], 'p', 60_000)).toMatchObject({ ok: true, leased: ['account:x'] });
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  for (const code of ['EACCES', 'EROFS', 'ENOSPC']) {
    it(`${code} creating the lock past expiry: probe admitted; recovered writes replay lease + commit`, () => {
      const a = newStore({ flushBackoffMs: 0 });
      a.record(rec('account:x', T0 + 60_000));
      clock = T0 + 10 * 60_000;
      fsFail.lockOpenCode = code;
      const lease = a.tryAcquire(['account:x'], 'p', 60_000) as any;
      expect(lease).toMatchObject({ ok: true, leased: ['account:x'] });
      a.tombstone(['account:x'], lease.acquiredAt, 'p');
      expect(a.scopeState('account:x').state).toBe('absent');
      expect(newStore().scopeState('account:x').state).toBe('expired');
      fsFail.lockOpenCode = null;
      a.refresh();
      expect(a.pendingOps).toBe(0);
      expect(newStore().scopeState('account:x').state).toBe('absent');
    });
  }

  it('contention stays a lost probe: a busy lock never grants a local lease', () => {
    const a = newStore({ lockTimeoutMs: 20, flushBackoffMs: 0 });
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    fs.writeFileSync(a.lockPath, 'held by another process');
    expect(a.tryAcquire(['s'], 'me', 60_000)).toEqual({ ok: false, reason: 'quota-probe', scope: 's' });
    expect(a.pendingOps).toBe(0);
    expect(a.scopeState('s')).toMatchObject({ state: 'expired', probing: false });
  });

  it('inside the backoff after a broken-store failure the local lease is granted without touching the lock', () => {
    const a = newStore({ flushBackoffMs: 60_000 });
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    fsFail.lockOpenCode = 'EACCES';
    a.record(rec('other', T0 + 3 * H)); // fails: broken store, backoff starts
    fsFail.lockOpens = 0;
    expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: ['s'] });
    expect(fsFail.lockOpens).toBe(0);
  });
});

describe('win32 EPERM/EBUSY creating the lock file is contention, not a broken store (R3-L2)', () => {
  const asWin32 = (fn: () => void) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try { fn(); } finally { Object.defineProperty(process, 'platform', platform); }
  };
  const expiredScope = (extra: any = {}) => {
    const a = newStore({ flushBackoffMs: 0, ...extra });
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    fsFail.lockOpens = 0;
    return a;
  };

  for (const code of ['EPERM', 'EBUSY']) {
    it(`${code} that clears before the deadline: retried, and the lease is written to the file`, () => {
      const a = expiredScope({ lockTimeoutMs: 1_000 });
      fsFail.lockOpenCode = code;
      fsFail.lockOpenFailures = 3;
      asWin32(() => expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: ['s'] }));
      expect(fsFail.lockOpens).toBeGreaterThanOrEqual(4);
      expect(a.pendingOps).toBe(0);
      // The lease reached the file, so another process sees the probe in progress.
      expect(newStore().tryAcquire(['s'], 'other', 60_000)).toMatchObject({ ok: false, reason: 'quota-probe' });
    });

    it(`${code} that persists to the deadline: broken store, process-local lease`, () => {
      const a = expiredScope({ lockTimeoutMs: 30 });
      fsFail.lockOpenCode = code;
      const started = Date.now();
      asWin32(() => expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: ['s'] }));
      expect(Date.now() - started).toBeGreaterThanOrEqual(25);
      expect(fsFail.lockOpens).toBeGreaterThan(1);
      expect(a.pendingOps).toBe(1);
    });
  }

  it('EPERM then a held lock (EEXIST) to the deadline: busy, a lost probe without a local lease', () => {
    const a = expiredScope({ lockTimeoutMs: 30 });
    fs.writeFileSync(a.lockPath, 'held by another process');
    fsFail.lockOpenCode = 'EPERM';
    fsFail.lockOpenFailures = 2;
    asWin32(() => expect(a.tryAcquire(['s'], 'me', 60_000)).toEqual({ ok: false, reason: 'quota-probe', scope: 's' }));
    expect(fsFail.lockOpens).toBeGreaterThan(2);
    expect(a.pendingOps).toBe(0);
  });

  it('elsewhere EPERM on the lock open is still a broken store at once', () => {
    const a = expiredScope({ lockTimeoutMs: 1_000 });
    fsFail.lockOpenCode = 'EPERM';
    expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: ['s'] });
    expect(fsFail.lockOpens).toBe(1);
    expect(a.pendingOps).toBe(1);
  });
});

describe('acquire inside the backoff window after contention (deviation 2, R-L3)', () => {
  it('reports a lost probe without touching the lock', () => {
    const a = newStore({ lockTimeoutMs: 20, flushBackoffMs: 60_000 });
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    fs.writeFileSync(a.lockPath, 'busy');
    expect(a.tryAcquire(['s'], 'first', 60_000)).toMatchObject({ ok: false, reason: 'quota-probe' });
    // The holder is gone, but the store is still backing off: no lock attempt, still a lost probe.
    fs.unlinkSync(a.lockPath);
    fsFail.lockOpens = 0;
    expect(a.tryAcquire(['s'], 'second', 60_000)).toMatchObject({ ok: false, reason: 'quota-probe' });
    expect(fsFail.lockOpens).toBe(0);
    expect(fs.existsSync(a.lockPath)).toBe(false);
  });
});

describe('replay queue is bounded and coalesced (R-L2)', () => {
  it('identical records and releases collapse; a record per scope keeps the longest', () => {
    const a = newStore({ flushBackoffMs: 60_000, lockTimeoutMs: 5 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(a.lockPath, 'busy');
    for (let i = 0; i < 1000; i++) a.record(rec('account:a', T0 + H));
    for (let i = 0; i < 1000; i++) a.release(['account:a'], 'x');
    expect(a.pendingOps).toBe(2);
    a.record(rec('account:a', T0 + 2 * H));
    a.record(rec('account:a', T0 + 30 * 60_000));
    expect(a.pendingOps).toBe(2);
    expect(a.scopeState('account:a')).toMatchObject({ state: 'active', until: T0 + 2 * H });
    // An already-expired record is a no-op and is not queued.
    a.record(rec('account:b', T0 - 1));
    expect(a.pendingOps).toBe(2);
    fs.unlinkSync(a.lockPath);
    const b = newStore({ flushBackoffMs: 0 });
    (a as any).flushBlockedUntil = 0;
    a.refresh();
    expect(a.pendingOps).toBe(0);
    expect(b.scopeState('account:a')).toMatchObject({ state: 'active', until: T0 + 2 * H });
  });

  it('a record after a queued tombstone for its scope is kept separately (order matters)', () => {
    const a = newStore({ flushBackoffMs: 60_000, lockTimeoutMs: 5 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(a.lockPath, 'busy');
    a.record(rec('s', T0 + H));
    clock += 10;
    a.tombstone(['s']);
    clock += 10;
    a.record(rec('s', T0 + H, { observedAt: clock }));
    expect(a.pendingOps).toBe(3);
    expect(a.scopeState('s').state).toBe('active');
  });

  it('a newer but shorter record is not coalesced away: it survives a foreign tombstone between the two (R3-L1)', () => {
    const a = newStore({ flushBackoffMs: 0, lockTimeoutMs: 5 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(a.lockPath, 'busy');
    a.record(rec('s', T0 + 5 * H)); // R1: observed T0, long
    clock = T0 + 10 * 60_000;
    a.record(rec('s', T0 + 30 * 60_000)); // R2: observed T0+10m, shorter
    expect(a.pendingOps).toBe(2);
    fs.unlinkSync(a.lockPath);
    // Another process commits a probe at T0+5m, between the two observations.
    newStore().tombstone(['s'], T0 + 5 * 60_000);
    a.refresh();
    expect(a.pendingOps).toBe(0);
    expect(newStore().scopeState('s')).toMatchObject({ state: 'active', until: T0 + 30 * 60_000 });
    expect(a.scopeState('s')).toMatchObject({ state: 'active', until: T0 + 30 * 60_000 });
  });

  it('records merge only when one dominates on until and observedAt with the same cap (R3-L1)', () => {
    const a = newStore({ flushBackoffMs: 60_000, lockTimeoutMs: 5 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(a.lockPath, 'busy');
    const queued = () => (a as any).pending.map((op: any) => [op.until - T0, op.observedAt - T0, op.capMs]);
    a.record(rec('s', T0 + H));
    clock = T0 + 1_000;
    a.record(rec('s', T0 + 2 * H)); // newer and longer: replaces
    expect(queued()).toEqual([[2 * H, 1_000, 8 * DAY]]);
    a.record(rec('s', T0 + H, { observedAt: T0 })); // older and shorter: dropped
    expect(queued()).toEqual([[2 * H, 1_000, 8 * DAY]]);
    a.record(rec('s', T0 + 3 * H, { observedAt: T0 })); // older but longer: kept beside it
    expect(queued()).toEqual([[2 * H, 1_000, 8 * DAY], [3 * H, 0, 8 * DAY]]);
    a.record(rec('s', T0 + 4 * H, { observedAt: T0 + 2_000, capMs: DAY })); // dominates but another cap: kept
    expect(a.pendingOps).toBe(3);
  });

  it(`never holds more than ${MAX_PENDING_OPS} ops, dropping expired ones first`, () => {
    const logs: string[] = [];
    const a = newStore({ flushBackoffMs: 60_000, lockTimeoutMs: 5, log: (m: string) => logs.push(m) });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(a.lockPath, 'busy');
    const scopes = () => (a as any).pending.map((op: any) => op.scope);
    for (let i = 0; i < 10; i++) a.record(rec(`short-${i}`, T0 + 1_000));
    for (let i = 0; i < MAX_PENDING_OPS - 10; i++) a.record(rec(`long-${i}`, T0 + H));
    expect(a.pendingOps).toBe(MAX_PENDING_OPS);
    // Once the short records have expired, they are dropped before any live op.
    clock = T0 + 2_000;
    a.record(rec('fresh', T0 + H));
    expect(a.pendingOps).toBe(MAX_PENDING_OPS - 9);
    expect(scopes().filter((scope: string) => scope.startsWith('short-'))).toEqual([]);
    expect(scopes()[0]).toBe('long-0');
    // With nothing expired, the oldest op goes.
    for (let i = 0; i < 20; i++) a.record(rec(`more-${i}`, T0 + H));
    expect(a.pendingOps).toBe(MAX_PENDING_OPS);
    expect(scopes()[0]).toBe('long-11');
    expect(scopes().at(-1)).toBe('more-19');
    expect(logs.filter(m => m.includes('replay queue full'))).toHaveLength(1);
  });
});

describe('reload keeps queued ops visible (R-L3)', () => {
  it('a foreign write while an op is queued: the reload re-applies the queued op', () => {
    const a = newStore({ flushBackoffMs: 60_000, lockTimeoutMs: 5 });
    const b = newStore();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(a.lockPath, 'busy');
    a.record(rec('account:a', T0 + H));
    expect(a.pendingOps).toBe(1);
    fs.unlinkSync(a.lockPath);
    b.record(rec('account:b', T0 + H));
    a.refresh(); // reloads the foreign write (signature changed); still backing off, so no flush
    expect(a.pendingOps).toBe(1);
    expect(a.scopeState('account:b').state).toBe('active');
    expect(a.scopeState('account:a').state).toBe('active');
    expect(b.scopeState('account:a').state).toBe('absent');
  });

  it('a queued local lease survives a reload too (R-M1)', () => {
    const a = newStore({ flushBackoffMs: 60_000 });
    const b = newStore();
    a.record(rec('s', T0 + H));
    clock = T0 + 2 * H;
    fsFail.lockOpenCode = 'EACCES';
    expect(a.tryAcquire(['s'], 'me', 60_000)).toMatchObject({ ok: true, leased: ['s'] });
    fsFail.lockOpenCode = null;
    b.record(rec('t', T0 + 3 * H));
    expect(a.scopeState('s')).toMatchObject({ state: 'expired', probing: true });
    expect(a.scopeState('t').state).toBe('active');
  });
});

describe('filesystems without inode numbers (L6, R-L3)', () => {
  it('ino 0 is never cached: a same-size rewrite with identical times is still picked up', () => {
    const a = newStore();
    const b = newStore();
    a.record(rec('aaaa', T0 + H));
    const size = fs.statSync(file).size;
    fsFail.fakeStat = { ino: 0, mtimeMs: 1, ctimeMs: 1, size };
    expect(a.scopeState('aaaa').state).toBe('active');
    // Another process replaces the entry with one of the same length (same size, same fake times).
    const raw = fs.readFileSync(file, 'utf8').replaceAll('aaaa', 'bbbb');
    fs.writeFileSync(file, raw);
    expect(raw.length).toBe(size);
    fsFail.reads = 0;
    expect(a.scopeState('bbbb').state).toBe('active');
    expect(a.scopeState('aaaa').state).toBe('absent');
    expect(fsFail.reads).toBeGreaterThan(0);
    // With a real inode the same fake times and size are cached (one read, then none).
    fsFail.fakeStat = { ino: 42, mtimeMs: 1, ctimeMs: 1, size };
    b.refresh();
    fsFail.reads = 0;
    b.refresh();
    b.refresh();
    expect(fsFail.reads).toBe(0);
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
