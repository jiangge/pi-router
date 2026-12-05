export type AffinityConfig = { mode?: 'legacy' | 'turn' | 'session' | 'cache-aware'; returnToPreferred?: boolean; minResidenceMs?: number; cacheTtlMs?: number };
export type AffinityRecord = {
  modelId: string; routeKey: string; channel: string; since: number; cacheUntil: number; turn: number;
  /** Quota scope that pushed this pin off a preferred route (issue #13). */
  displacedBy?: string;
};
/** One instance per session; branch navigation invalidates it. Never persisted across sessions. */
export class RouteAffinity {
  turn = 0;
  private records = new Map<string, AffinityRecord>();
  beginUserTurn() { this.turn++; }
  delete(key: string) { this.records.delete(key); }
  clear() { this.records.clear(); this.turn++; }
  /**
   * `displacedBy`: a quota displacement observed by this request. Without one,
   * a success on the same (modelId, routeKey) carries the prior mark over and a
   * move to another route clears it.
   */
  success(key: string, modelId: string, routeKey: string, channel: string, config: AffinityConfig, now: number, cache: boolean, displacedBy?: string) {
    const prior = this.records.get(key);
    const same = prior?.modelId === modelId && prior.routeKey === routeKey;
    const mark = displacedBy ?? (same ? prior?.displacedBy : undefined);
    this.records.set(key, {modelId,routeKey,channel,turn:this.turn,
      since: same ? prior!.since : now,
      cacheUntil: cache ? now + Math.max(0, config.cacheTtlMs ?? 300000) : 0,
      ...(mark ? { displacedBy: mark } : {}) });
  }
  get(key: string): AffinityRecord | undefined { return this.records.get(key); }
  /**
   * Drops a displaced pin once its quota scope is released. `boundary` is true
   * at a new turn counter or for a request ending in a user message (the
   * gateway never advances the counter); tool-loop continuations are not a
   * boundary, and the release callback decides what that means.
   */
  releaseIfDisplaced(key: string, isScopeReleased: (scope: string, boundary: boolean) => boolean, newUserRequest: boolean): boolean {
    const record = this.records.get(key);
    if (!record?.displacedBy) return false;
    if (!isScopeReleased(record.displacedBy, record.turn !== this.turn || newUserRequest)) return false;
    this.records.delete(key);
    return true;
  }
  select(key: string, config: AffinityConfig, now: number): { record?: AffinityRecord; reason: string } {
    const record = this.records.get(key);
    if (!record) return { reason: 'no session affinity' };
    if (record.turn === this.turn) return { record, reason: 'keep successful route within user turn (including tools)' };
    const resident = now - record.since < Math.max(0,config.minResidenceMs ?? 0);
    if (resident) return {record,reason:'minimum residence prevents recovery oscillation'};
    if (config.returnToPreferred) return {reason:'new user turn: retry preferred order through normal health admission'};
    if (config.mode === 'turn') return {reason:'new user turn: previous turn pin expired'};
    if (config.mode === 'cache-aware' && record.cacheUntil <= now) return {reason:'cache value unknown/expired: restore preferred ordering'};
    return {record,reason:config.mode === 'cache-aware' ? 'keep route with explicit unexpired cache hint' : 'keep session route'};
  }
}
