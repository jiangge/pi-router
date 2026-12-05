/**
 * Quota-aware, account-scoped cooldowns (issue #13).
 *
 * A provider quota (Claude 5h / 7d windows, Codex usage limits) belongs to an
 * account or a model family, not to a pi-router alias. This module derives the
 * scope of a rejection, persists it in a small shared file so every process
 * (interactive pi and pi-proxy-gateway) sees it, and answers admission
 * questions for a concrete upstream route.
 *
 * Scopes:
 * - `account:<label>` (user label) or `account:provider:<provider>` (default);
 * - `<account>/family:opus|sonnet` for per-family weekly windows;
 * - `model:<provider>#<upstreamModel>` for single-model limits.
 *
 * Store semantics (all writes are operations applied under an O_EXCL lockfile
 * to the freshly read file, never whole snapshots):
 * - record: per scope keeps max(until); recordedAt is the time the op is applied.
 * - tombstone(clearedAt): physically removes entries recorded before clearedAt.
 * - acquire/release: a single-flight probe lease on expired-unresolved scopes.
 * - entries are retained after `until` (expired-unresolved, probe needed) until
 *   tombstoned or older than until + maxResetMs; tombstones are GC'd after maxResetMs.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFileSync } from './atomic-file.js';
import { parseRetryAfter, type FailureClassification } from './failure-classifier.js';
import { DEFAULT_QUOTA_MAX_RESET_MS, RETRY_AFTER_MAX_MS, type QuotaSettings } from './quota-config.js';

export type QuotaSource = 'bridge-unified-headers' | 'anthropic-429' | 'retry-after' | 'codex-text' | 'fixed';

export type QuotaEntry = {
  scope: string;
  until: number;
  recordedAt: number;
  reason: string;
  claim?: string;
  source: QuotaSource;
  provider?: string;
  model?: string;
  probeOwner?: string;
  probeUntil?: number;
  probeAcquiredAt?: number;
};

export type QuotaTombstone = { scope: string; clearedAt: number };

type QuotaFileData = {
  version: 1;
  entries: Record<string, QuotaEntry>;
  tombstones: Record<string, QuotaTombstone>;
};

export type QuotaRecordOp = {
  scope: string;
  until: number;
  reason: string;
  claim?: string;
  source: QuotaSource;
  provider?: string;
  model?: string;
  /** When the rejection was observed; a later tombstone wins over it. */
  observedAt: number;
  /** Maximum distance of `until` from the apply time. */
  capMs: number;
};

type StoreOp =
  | ({ type: 'record' } & QuotaRecordOp)
  | { type: 'tombstone'; scopes: string[] | 'all'; clearedAt: number; owner?: string }
  | { type: 'acquire'; scopes: string[]; owner: string; leaseUntil: number }
  | { type: 'release'; scopes: string[]; owner: string };

export type QuotaAcquireResult =
  | { ok: true; leased: string[]; acquiredAt: number }
  | { ok: false; reason: 'quota' | 'quota-probe'; scope: string };

export type QuotaScopeState =
  | { state: 'active'; entry: QuotaEntry; until: number }
  | { state: 'expired'; entry: QuotaEntry; until: number; probing: boolean }
  | { state: 'absent'; clearedAt?: number };

/** Clock-skew grace added to provider-reported resets. */
export const QUOTA_RESET_GRACE_MS = 30_000;
const LOCK_TIMEOUT_MS = 150;
const STALE_LOCK_MS = 5_000;

const emptyData = (): QuotaFileData => ({ version: 1, entries: {}, tombstones: {} });

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function statSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.ino}:${st.size}`;
  } catch {
    return '';
  }
}

function parseData(raw: string): QuotaFileData {
  const parsed = JSON.parse(raw);
  const data = emptyData();
  if (!parsed || typeof parsed !== 'object') return data;
  for (const [scope, entry] of Object.entries<any>(parsed.entries ?? {})) {
    if (!entry || typeof entry !== 'object' || !Number.isFinite(entry.until) || !Number.isFinite(entry.recordedAt)) continue;
    data.entries[scope] = { ...entry, scope };
  }
  for (const [scope, tomb] of Object.entries<any>(parsed.tombstones ?? {})) {
    if (!tomb || !Number.isFinite(tomb.clearedAt)) continue;
    data.tombstones[scope] = { scope, clearedAt: tomb.clearedAt };
  }
  return data;
}

function clearLease(entry: QuotaEntry): void {
  delete entry.probeOwner;
  delete entry.probeUntil;
  delete entry.probeAcquiredAt;
}

/** Applies one operation to `data`; returns whether it changed and, for acquire, its result. */
function applyOp(data: QuotaFileData, op: StoreOp, now: number): { changed: boolean; acquire?: QuotaAcquireResult } {
  switch (op.type) {
    case 'record': {
      if (!(op.until > now)) return { changed: false };
      const until = Math.min(op.until, now + op.capMs);
      const tomb = data.tombstones[op.scope];
      if (tomb && tomb.clearedAt > op.observedAt) return { changed: false };
      const existing = data.entries[op.scope];
      if (existing && existing.until >= until) return { changed: false };
      const next: QuotaEntry = {
        scope: op.scope, until, recordedAt: now, reason: op.reason, source: op.source,
        ...(op.claim ? { claim: op.claim } : {}),
        ...(op.provider ? { provider: op.provider } : {}),
        ...(op.model ? { model: op.model } : {}),
      };
      if (existing?.probeOwner) {
        next.probeOwner = existing.probeOwner;
        next.probeUntil = existing.probeUntil;
        next.probeAcquiredAt = existing.probeAcquiredAt;
      }
      data.entries[op.scope] = next;
      return { changed: true };
    }
    case 'tombstone': {
      const scopes = op.scopes === 'all' ? Object.keys(data.entries) : op.scopes;
      let changed = false;
      for (const scope of scopes) {
        const entry = data.entries[scope];
        if (entry && entry.recordedAt < op.clearedAt) {
          delete data.entries[scope];
          changed = true;
        } else if (entry && op.owner && entry.probeOwner === op.owner) {
          clearLease(entry);
          changed = true;
        }
        const prior = data.tombstones[scope];
        if (!prior || prior.clearedAt < op.clearedAt) {
          data.tombstones[scope] = { scope, clearedAt: op.clearedAt };
          changed = true;
        }
      }
      return { changed };
    }
    case 'acquire': {
      const leased: string[] = [];
      for (const scope of op.scopes) {
        const entry = data.entries[scope];
        if (!entry) continue;
        if (entry.until > now) return { changed: false, acquire: { ok: false, reason: 'quota', scope } };
        if (entry.probeOwner && entry.probeOwner !== op.owner && (entry.probeUntil ?? 0) > now) {
          return { changed: false, acquire: { ok: false, reason: 'quota-probe', scope } };
        }
        leased.push(scope);
      }
      for (const scope of leased) {
        Object.assign(data.entries[scope], { probeOwner: op.owner, probeUntil: op.leaseUntil, probeAcquiredAt: now });
      }
      return { changed: leased.length > 0, acquire: { ok: true, leased, acquiredAt: now } };
    }
    case 'release': {
      let changed = false;
      for (const scope of op.scopes) {
        const entry = data.entries[scope];
        if (entry?.probeOwner === op.owner) {
          clearLease(entry);
          changed = true;
        }
      }
      return { changed };
    }
  }
}

function gc(data: QuotaFileData, now: number, horizonMs: number): boolean {
  let changed = false;
  for (const [scope, entry] of Object.entries(data.entries)) {
    if (now > entry.until + horizonMs) { delete data.entries[scope]; changed = true; }
  }
  for (const [scope, tomb] of Object.entries(data.tombstones)) {
    if (now > tomb.clearedAt + horizonMs) { delete data.tombstones[scope]; changed = true; }
  }
  return changed;
}

export type QuotaStoreOptions = {
  lockTimeoutMs?: number;
  staleLockMs?: number;
  now?: () => number;
  log?: (message: string) => void;
};

/**
 * File-backed quota cooldown store. Use `getQuotaStore(path)` for the
 * process-level singleton; separate instances on one file behave like
 * separate processes (used by tests).
 */
export class QuotaCooldownStore {
  readonly filePath: string;
  readonly lockPath: string;
  private data: QuotaFileData = emptyData();
  private signature: string | null = null;
  private pending: StoreOp[] = [];
  private horizonMs = DEFAULT_QUOTA_MAX_RESET_MS;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(filePath: string, options: QuotaStoreOptions = {}) {
    this.filePath = filePath;
    this.lockPath = `${filePath}.lock`;
    this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? STALE_LOCK_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /** Retention horizon for expired entries and tombstones (the configured maxResetMs). */
  setHorizon(maxResetMs: number): void {
    if (Number.isFinite(maxResetMs) && maxResetMs > 0) this.horizonMs = maxResetMs;
  }

  get pendingOps(): number {
    return this.pending.length;
  }

  /** One statSync; reloads when (mtimeMs, ino, size) changed, then replays queued ops. */
  refresh(): void {
    const signature = statSignature(this.filePath);
    if (signature !== this.signature) {
      this.data = this.readFile();
      this.signature = signature;
    }
    if (this.pending.length) this.flushPending();
  }

  entries(): QuotaEntry[] {
    this.refresh();
    return Object.values(this.data.entries).map(entry => ({ ...entry }));
  }

  tombstones(): QuotaTombstone[] {
    this.refresh();
    return Object.values(this.data.tombstones).map(t => ({ ...t }));
  }

  /** `until` is clamped to recordedAt + horizon so a hand-edited or foreign file cannot block forever. */
  scopeState(scope: string, now = this.now(), refresh = true): QuotaScopeState {
    if (refresh) this.refresh();
    const entry = this.data.entries[scope];
    if (!entry) return { state: 'absent', clearedAt: this.data.tombstones[scope]?.clearedAt };
    const until = Math.min(entry.until, entry.recordedAt + this.horizonMs);
    if (until > now) return { state: 'active', entry: { ...entry }, until };
    return { state: 'expired', entry: { ...entry }, until, probing: !!entry.probeOwner && (entry.probeUntil ?? 0) > now };
  }

  record(op: QuotaRecordOp): boolean {
    return this.mutate({ type: 'record', ...op }).changed;
  }

  /** Without `clearedAt` (a manual clear) everything recorded up to and including now is cleared. */
  tombstone(scopes: string[] | 'all', clearedAt = this.now() + 1, owner?: string): boolean {
    return this.mutate({ type: 'tombstone', scopes, clearedAt, owner }).changed;
  }

  tryAcquire(scopes: string[], owner: string, leaseMs: number): QuotaAcquireResult {
    this.refresh();
    const now = this.now();
    // Cheap pre-check without the lock: nothing expired-unresolved means no lease is needed.
    let needsLease = false;
    for (const scope of scopes) {
      const state = this.scopeState(scope, now, false);
      if (state.state === 'active') return { ok: false, reason: 'quota', scope };
      if (state.state === 'expired') {
        if (state.probing && state.entry.probeOwner !== owner) return { ok: false, reason: 'quota-probe', scope };
        needsLease = true;
      }
    }
    if (!needsLease) return { ok: true, leased: [], acquiredAt: now };
    const result = this.mutate({ type: 'acquire', scopes, owner, leaseUntil: now + leaseMs });
    if (result.lockFailed) return { ok: false, reason: 'quota-probe', scope: scopes[0] };
    const acquire = result.acquire!;
    if (!acquire.ok || !acquire.leased.length) return acquire;
    // L3-1: a broken stale lock can let two writers race; confirm the lease survived.
    this.signature = null;
    this.refresh();
    const lost = acquire.leased.find(scope => this.data.entries[scope]?.probeOwner !== owner);
    if (lost) return { ok: false, reason: 'quota-probe', scope: lost };
    return acquire;
  }

  release(scopes: string[], owner: string): boolean {
    if (!scopes.length) return false;
    return this.mutate({ type: 'release', scopes, owner }).changed;
  }

  private readFile(): QuotaFileData {
    try {
      return parseData(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error: any) {
      if (error?.code !== 'ENOENT') this.log(`quota store unreadable (${String(error?.message ?? error)}); treating as empty`);
      return emptyData();
    }
  }

  private mutate(op: StoreOp): { changed: boolean; acquire?: QuotaAcquireResult; lockFailed?: boolean } {
    if (this.pending.length) this.flushPending();
    if (!this.lock()) {
      if (op.type !== 'acquire') {
        this.pending.push(op);
        this.applyInMemory(op);
        this.log(`quota store lock busy; queued ${op.type} for replay`);
      }
      return { changed: op.type !== 'acquire', lockFailed: true };
    }
    try {
      const fresh = this.readFile();
      const now = this.now();
      const result = applyOp(fresh, op, now);
      const collected = gc(fresh, now, this.horizonMs);
      if (result.changed || collected) this.writeFile(fresh);
      this.data = fresh;
      this.signature = statSignature(this.filePath);
      return result;
    } finally {
      this.unlock();
    }
  }

  /** Keeps local admission correct while an op waits for the lock. */
  private applyInMemory(op: StoreOp): void {
    try { applyOp(this.data, op, this.now()); } catch { /* best effort */ }
  }

  private flushPending(): void {
    if (!this.lock()) return;
    try {
      const fresh = this.readFile();
      const now = this.now();
      let changed = false;
      for (const op of this.pending) changed = applyOp(fresh, op, now).changed || changed;
      changed = gc(fresh, now, this.horizonMs) || changed;
      this.pending = [];
      if (changed) this.writeFile(fresh);
      this.data = fresh;
      this.signature = statSignature(this.filePath);
    } finally {
      this.unlock();
    }
  }

  private writeFile(data: QuotaFileData): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf8', 0o600);
  }

  /** Bounded O_EXCL lock: never spins for the stale window (L4-7). */
  private lock(): boolean {
    const deadline = Date.now() + this.lockTimeoutMs;
    let mkdirDone = false;
    while (true) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try { fs.writeSync(fd, `${process.pid}`); } finally { fs.closeSync(fd); }
        return true;
      } catch (error: any) {
        if (error?.code === 'ENOENT' && !mkdirDone) {
          mkdirDone = true;
          try { fs.mkdirSync(path.dirname(this.lockPath), { recursive: true, mode: 0o700 }); } catch { /* retried below */ }
          continue;
        }
        if (error?.code !== 'EEXIST') {
          this.log(`quota store lock failed: ${String(error?.message ?? error)}`);
          return false;
        }
      }
      try {
        const age = Date.now() - fs.statSync(this.lockPath).mtimeMs;
        if (age > this.staleLockMs) {
          // L3-1: rename before re-creating, so two breakers cannot both unlink a fresh lock.
          const stale = `${this.lockPath}.stale.${randomUUID()}`;
          fs.renameSync(this.lockPath, stale);
          try { fs.unlinkSync(stale); } catch { /* ignore */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return false;
      sleepSync(5);
    }
  }

  private unlock(): void {
    try { fs.unlinkSync(this.lockPath); } catch { /* ignore */ }
  }
}

const stores = new Map<string, QuotaCooldownStore>();

/** Process-level singleton per file path, shared by every router state and session. */
export function getQuotaStore(filePath: string, options?: QuotaStoreOptions): QuotaCooldownStore {
  const resolved = path.resolve(filePath);
  let store = stores.get(resolved);
  if (!store) {
    store = new QuotaCooldownStore(resolved, options);
    stores.set(resolved, store);
  }
  return store;
}

export function __resetQuotaStoresForTest(deleteFiles = false): void {
  if (deleteFiles) {
    for (const store of stores.values()) {
      for (const file of [store.filePath, store.lockPath]) {
        try { fs.unlinkSync(file); } catch { /* ignore */ }
      }
    }
  }
  stores.clear();
  unknownClaimsLogged.clear();
}

// ---------------------------------------------------------------------------
// Scopes
// ---------------------------------------------------------------------------

export type QuotaScopeTarget = { scope: string; kind: 'account' | 'family' | 'model'; family?: 'opus' | 'sonnet' };

const ACCOUNT_CLAIMS = new Set(['five_hour', 'seven_day', 'seven_day_overage_included', 'overage']);
const FAMILY_CLAIMS: Record<string, 'opus' | 'sonnet'> = { seven_day_opus: 'opus', seven_day_sonnet: 'sonnet' };
/** Claude Code's window-name → header-abbreviation table (pi-claude-bridge rate-limit.ts). */
const WINDOW_ABBREVIATIONS: Record<string, string> = {
  five_hour: '5h', seven_day: '7d', seven_day_overage_included: '7d_oi', overage: 'overage',
};
const unknownClaimsLogged = new Set<string>();

export function accountScope(provider: string, settings: Pick<QuotaSettings, 'providers'>): string {
  const label = settings.providers[provider]?.account;
  return label ? `account:${label}` : `account:provider:${provider}`;
}

export function modelScope(provider: string, modelId: string): string {
  return `model:${provider}#${modelId}`;
}

export function familyOfModel(modelId: string): 'opus' | 'sonnet' | undefined {
  return /(?:^|[/:])claude-(opus|sonnet)-/i.exec(modelId)?.[1]?.toLowerCase() as 'opus' | 'sonnet' | undefined;
}

export function claimToScope(
  claim: string | undefined, provider: string, modelId: string, settings: Pick<QuotaSettings, 'providers'>,
  log?: (message: string) => void,
): QuotaScopeTarget {
  if (settings.providers[provider]?.scope === 'model') return { scope: modelScope(provider, modelId), kind: 'model' };
  const account = accountScope(provider, settings);
  const family = claim ? FAMILY_CLAIMS[claim] : undefined;
  if (family) return { scope: `${account}/family:${family}`, kind: 'family', family };
  if (claim && !ACCOUNT_CLAIMS.has(claim) && !unknownClaimsLogged.has(claim)) {
    unknownClaimsLogged.add(claim);
    log?.(`unknown quota claim "${claim}"; treating it as account-wide`);
  }
  return { scope: account, kind: 'account' };
}

/** Every scope that can block a route to `provider`/`modelId`. */
export function applicableScopes(provider: string, modelId: string, settings: Pick<QuotaSettings, 'providers'>): string[] {
  if (settings.providers[provider]?.scope === 'model') return [modelScope(provider, modelId)];
  const account = accountScope(provider, settings);
  const family = familyOfModel(modelId);
  return [account, ...(family ? [`${account}/family:${family}`] : []), modelScope(provider, modelId)];
}

export type QuotaBlock = {
  kind: 'active' | 'probe';
  scope: string;
  until: number;
  reason: string;
  claim?: string;
  source: QuotaSource;
};

/** Pure admission check: an active scope blocks; an expired scope with a live lease is "probe in progress". */
export function findQuotaBlock(
  store: QuotaCooldownStore, settings: QuotaSettings, provider: string, modelId: string, now = Date.now(),
): QuotaBlock | undefined {
  if (!settings.enabled) return undefined;
  store.setHorizon(settings.maxResetMs);
  store.refresh();
  const scopes = applicableScopes(provider, modelId, settings);
  let probe: QuotaBlock | undefined;
  for (const scope of scopes) {
    const state = store.scopeState(scope, now, false);
    if (state.state === 'active') {
      return { kind: 'active', scope, until: state.until, reason: state.entry.reason, claim: state.entry.claim, source: state.entry.source };
    }
    if (state.state === 'expired' && state.probing && !probe) {
      probe = { kind: 'probe', scope, until: state.until, reason: state.entry.reason, claim: state.entry.claim, source: state.entry.source };
    }
  }
  return probe;
}

// ---------------------------------------------------------------------------
// Response metadata
// ---------------------------------------------------------------------------

const UNIFIED_PREFIX = 'anthropic-ratelimit-unified-';

export function normalizeHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof (headers as any).forEach === 'function' && typeof (headers as any).get === 'function') {
    (headers as any).forEach((value: string, key: string) => { out[String(key).toLowerCase()] = String(value); });
    return out;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (value !== undefined && value !== null) out[key.toLowerCase()] = String(value);
    }
  }
  return out;
}

/** Epoch seconds (< 1e12), epoch ms, or ISO/RFC 3339. */
export function parseResetTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export type UnifiedEvaluation = {
  rejected: boolean;
  overageServed?: boolean;
  claim?: string;
  records: QuotaRecordOp[];
  /** Family claim on a model outside that family; recorded only if the attempt fails (L4-11). */
  familyMismatch?: QuotaRecordOp;
};

/** Translates `anthropic-ratelimit-unified-*` headers into record operations. */
export function evaluateUnifiedHeaders(
  headers: Record<string, string>, httpStatus: number | undefined, provider: string, modelId: string,
  settings: QuotaSettings, now = Date.now(), log?: (message: string) => void,
): UnifiedEvaluation {
  const h = (name: string) => headers[`${UNIFIED_PREFIX}${name}`];
  if (h('status') !== 'rejected') return { rejected: false, records: [] };
  const claim = h('representative-claim') || undefined;
  const overage = h('overage-status');
  if (settings.allowOverage && (overage === 'allowed' || overage === 'allowed_warning')) {
    return { rejected: true, overageServed: true, claim, records: [] };
  }

  const windows = new Map<string, { utilization?: number; reset?: number }>();
  for (const key of Object.keys(headers)) {
    const match = key.startsWith(UNIFIED_PREFIX) ? /^(.+)-(utilization|reset)$/.exec(key.slice(UNIFIED_PREFIX.length)) : null;
    if (!match || match[1] === 'overage' && match[2] === 'reset' && !headers[`${UNIFIED_PREFIX}overage-utilization`]) continue;
    const window = windows.get(match[1]) ?? {};
    if (match[2] === 'utilization') {
      const n = Number(headers[key]);
      if (Number.isFinite(n)) window.utilization = n;
    } else {
      window.reset = parseResetTime(headers[key]);
    }
    windows.set(match[1], window);
  }
  // M-3 / L3-3: a rejected set on the 0..100 scale has its representative window near 100.
  const percent = [...windows.values()].some(w => (w.utilization ?? 0) > 1.5);
  const isFull = (w: { utilization?: number }) => w.utilization !== undefined && (percent ? w.utilization / 100 : w.utilization) >= 0.995;
  const familyWindowNames = new Set(['seven_day_opus', 'seven_day_sonnet']);
  const abbreviation = claim ? (WINDOW_ABBREVIATIONS[claim] ?? claim) : undefined;
  const primary = parseResetTime(h('reset'))
    ?? (abbreviation ? windows.get(abbreviation)?.reset : undefined)
    ?? (claim === 'overage' ? parseResetTime(h('overage-reset')) : undefined);
  const source: QuotaSource = httpStatus === 429 ? 'anthropic-429' : 'bridge-unified-headers';
  const target = claimToScope(claim, provider, modelId, settings, log);
  const base = { claim, source, provider, model: modelId, observedAt: now, capMs: settings.maxResetMs };
  const reason = `quota rejected${claim ? ` (${claim})` : ''}`;
  const fullAccountReset = (): number | undefined => {
    let max: number | undefined;
    for (const [name, window] of windows) {
      if (familyWindowNames.has(name) || (name === 'overage' && claim !== 'overage')) continue;
      if (isFull(window) && window.reset !== undefined) max = Math.max(max ?? 0, window.reset);
    }
    return max;
  };
  const records: QuotaRecordOp[] = [];
  let familyMismatch: QuotaRecordOp | undefined;
  if (target.kind === 'family') {
    if (primary !== undefined) {
      records.push({ ...base, scope: target.scope, until: primary + QUOTA_RESET_GRACE_MS, reason });
      if (familyOfModel(modelId) !== target.family) {
        familyMismatch = { ...base, scope: modelScope(provider, modelId), until: primary + QUOTA_RESET_GRACE_MS, reason };
      }
    }
    // A full plan window alongside a family claim is its own account entry; it never lengthens the family one.
    const account = fullAccountReset();
    if (account !== undefined) {
      records.push({ ...base, scope: accountScope(provider, settings), until: account + QUOTA_RESET_GRACE_MS, reason: 'quota window full' });
    }
  } else {
    const extended = fullAccountReset();
    const until = primary === undefined && extended === undefined ? undefined : Math.max(primary ?? 0, extended ?? 0);
    if (until !== undefined) records.push({ ...base, scope: target.scope, until: until + QUOTA_RESET_GRACE_MS, reason });
  }
  return { rejected: true, claim, records, familyMismatch };
}

export type QuotaResponseStash = {
  status?: number;
  retryAfter?: string;
  retryAfterMs?: string;
  unified?: Record<string, string>;
  /** Most-severe-wins: a later "allowed" never overwrites a rejection. */
  rejected: boolean;
  hadUnified: boolean;
  claim?: string;
  recorded: Array<{ scope: string; until: number }>;
  familyMismatch?: QuotaRecordOp;
};

export function createQuotaStash(): QuotaResponseStash {
  return { rejected: false, hadUnified: false, recorded: [] };
}

/**
 * Observes one provider response (pi-ai `onResponse`). Never throws. Records
 * scope entries synchronously; the caller invokes the original callback after.
 */
export function observeQuotaResponse(
  stash: QuotaResponseStash,
  response: { status?: number; headers?: unknown } | undefined,
  ctx: { store?: QuotaCooldownStore; settings: QuotaSettings; provider: string; modelId: string; log?: (message: string) => void; now?: number },
): void {
  try {
    const headers = normalizeHeaders(response?.headers);
    const unified: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) if (key.startsWith(UNIFIED_PREFIX)) unified[key] = value;
    const hasUnified = Object.keys(unified).length > 0;
    const rejected = unified[`${UNIFIED_PREFIX}status`] === 'rejected';
    const severe = rejected || (typeof response?.status === 'number' && response.status >= 400);
    if (rejected || !stash.rejected && (severe || stash.status === undefined || stash.status < 400)) {
      stash.status = response?.status;
      stash.retryAfter = headers['retry-after'];
      stash.retryAfterMs = headers['retry-after-ms'];
      if (hasUnified) stash.unified = unified;
    }
    stash.hadUnified ||= hasUnified;
    if (!rejected) return;
    stash.rejected = true;
    stash.claim = unified[`${UNIFIED_PREFIX}representative-claim`] || stash.claim;
    if (!ctx.settings.enabled || !ctx.store) return;
    const now = ctx.now ?? Date.now();
    ctx.store.setHorizon(ctx.settings.maxResetMs);
    const evaluation = evaluateUnifiedHeaders(headers, response?.status, ctx.provider, ctx.modelId, ctx.settings, now, ctx.log);
    for (const record of evaluation.records) {
      ctx.store.record(record);
      stash.recorded.push({ scope: record.scope, until: Math.min(record.until, now + record.capMs) });
    }
    if (evaluation.familyMismatch) stash.familyMismatch = evaluation.familyMismatch;
    if (evaluation.records.length) ctx.log?.(`quota rejection recorded: ${evaluation.records.map(r => `${r.scope} until ${new Date(r.until).toISOString()}`).join(', ')}`);
  } catch (error) {
    ctx.log?.(`quota onResponse handling failed: ${String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Failure text
// ---------------------------------------------------------------------------

export type QuotaFailureText = {
  /** Exact claim from the pi-claude-bridge prefix `Claude quota exceeded — rate limit (<claim>)`. */
  claim?: string;
  codex?: { relativeMs?: number; code?: string };
};

export function parseQuotaFailureText(text: string): QuotaFailureText {
  const result: QuotaFailureText = {};
  const claim = /^\s*Claude quota exceeded\s*[—–-]+\s*rate limit \(([a-z0-9_]+)\)/.exec(text || '')?.[1];
  if (claim) result.claim = claim;
  const codexText = /hit your (?:chatgpt )?usage limit|out of extra usage|hit your (?:weekly|session) limit|usage_limit_reached|usage_not_included/i.test(text || '');
  if (codexText) {
    const minutes = /Try again in ~(\d+(?:\.\d+)?) min/i.exec(text)?.[1];
    const code = /usage_limit_reached|usage_not_included/i.exec(text)?.[0]?.toLowerCase();
    result.codex = {
      ...(minutes !== undefined ? { relativeMs: Number(minutes) * 60_000 } : {}),
      ...(code ? { code } : {}),
    };
  }
  return result;
}

export type QuotaFailurePlan = {
  records: QuotaRecordOp[];
  /** Retry-After recovered from the response stash (streaming failures carry no headers). */
  retryAt?: number;
};

/**
 * Decides which scope entries a failed attempt adds. Header-derived records
 * were already written by the onResponse observer; this covers the
 * family-mismatch model block, text-only metadata, fixed cooldowns for
 * providers known to report account quota, re-blocking a failed probe, and
 * plain 429 + Retry-After (model scope, gated by respectRetryAfter).
 */
export function planQuotaFailure(input: {
  settings: QuotaSettings;
  provider: string;
  modelId: string;
  error: string;
  details?: FailureClassification;
  stash?: QuotaResponseStash;
  configuredCooldownMs: number;
  leasedScopes?: string[];
  respectRetryAfter?: boolean;
  now?: number;
  log?: (message: string) => void;
}): QuotaFailurePlan {
  const now = input.now ?? Date.now();
  const stash = input.stash ?? createQuotaStash();
  const retryAt = parseRetryAfter(stash.retryAfter, stash.retryAfterMs, now, RETRY_AFTER_MAX_MS);
  const plan: QuotaFailurePlan = { records: [], ...(retryAt !== undefined ? { retryAt } : {}) };
  if (!input.settings.enabled) return plan;
  const { settings, provider, modelId } = input;
  const base = { provider, model: modelId, observedAt: now, capMs: settings.maxResetMs };
  const fixedUntil = now + Math.max(1, input.configuredCooldownMs);
  const kind = input.details?.kind;

  if (kind === 'quota-exhausted') {
    if (stash.familyMismatch) plan.records.push({ ...stash.familyMismatch, observedAt: now });
    if (!stash.recorded.length) {
      const text = parseQuotaFailureText(input.error);
      const codeFromDetails = (input.details as any)?.code;
      if (text.claim) {
        const target = claimToScope(text.claim, provider, modelId, settings, input.log);
        const reason = `quota exceeded (${text.claim})`;
        plan.records.push({ ...base, scope: target.scope, until: fixedUntil, reason, claim: text.claim, source: 'fixed' });
        if (target.kind === 'family' && familyOfModel(modelId) !== target.family) {
          plan.records.push({ ...base, scope: modelScope(provider, modelId), until: fixedUntil, reason, claim: text.claim, source: 'fixed' });
        }
      } else if (text.codex && (text.codex.relativeMs !== undefined || text.codex.code || /usage_limit_reached|usage_not_included/.test(String(codeFromDetails ?? '')))) {
        const scope = settings.providers[provider]?.scope === 'model' ? modelScope(provider, modelId) : accountScope(provider, settings);
        const relative = text.codex.relativeMs;
        plan.records.push({
          ...base, scope,
          until: relative !== undefined ? now + relative + QUOTA_RESET_GRACE_MS : fixedUntil,
          reason: 'usage limit reached', source: relative !== undefined ? 'codex-text' : 'fixed',
        });
      } else if (stash.rejected && stash.claim) {
        // Unified headers named the claim but carried no reset.
        const target = claimToScope(stash.claim, provider, modelId, settings, input.log);
        plan.records.push({ ...base, scope: target.scope, until: fixedUntil, reason: `quota rejected (${stash.claim})`, claim: stash.claim, source: 'fixed' });
      }
    }
    if (!plan.records.length && !stash.recorded.length && input.leasedScopes?.length) {
      for (const scope of input.leasedScopes) {
        plan.records.push({ ...base, scope, until: fixedUntil, reason: 'quota probe failed', source: 'fixed' });
      }
    }
    return plan;
  }

  if (input.respectRetryAfter && !stash.hadUnified && (kind === 'rate-limit' || input.details?.status === 429 || stash.status === 429)) {
    const until = input.details?.retryAt ?? retryAt;
    if (until !== undefined && until > now) {
      plan.records.push({ ...base, scope: modelScope(provider, modelId), until, reason: 'rate limited (Retry-After)', source: 'retry-after', capMs: RETRY_AFTER_MAX_MS });
    }
  }
  return plan;
}

/** Local ISO time plus zone, e.g. `2026-12-05T21:00:00+08:00 (Asia/Shanghai)`. */
export function formatLocalTime(ms: number): string {
  if (!Number.isFinite(ms)) return 'unknown';
  const d = new Date(ms);
  const pad = (n: number) => String(Math.abs(Math.trunc(n))).padStart(2, '0');
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* ignore */ }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `${sign}${pad(offset / 60)}:${pad(offset % 60)}${zone ? ` (${zone})` : ''}`;
}
