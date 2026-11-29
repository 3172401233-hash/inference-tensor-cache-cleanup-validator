// 纯内存缓存引擎：模拟推理引擎对量化权重、LoRA Adapter 与中间张量块的缓存管理。
// 不接触任何 GPU / 原生运行时，所有“张量”都只是普通 JS 对象。

export const CACHE_KIND = Object.freeze({
  WEIGHT: 'weight',
  ADAPTER: 'adapter',
  TENSOR: 'tensor'
});

// 正确的缓存键必须包含模型名 + 版本 + 类型，张量块还要包含块 id。
export function fullKey(entry) {
  const base = `${entry.model}:${entry.version}`;
  if (entry.kind === CACHE_KIND.TENSOR) {
    return `tensor:${base}:block:${entry.blockId}`;
  }
  if (entry.kind === CACHE_KIND.ADAPTER) {
    return `adapter:${entry.adapter}:${entry.version}`;
  }
  return `weight:${base}`;
}

// 复现缺陷实现：缓存键只按模型名（Adapter 只按 adapter 名）生成。
// 不同版本会被映射到同一个朴素键，旧版本对象因此可能被新请求错误复用。
export function naiveKey(entry) {
  if (entry.kind === CACHE_KIND.ADAPTER) {
    return `adapter:${entry.adapter}`;
  }
  if (entry.kind === CACHE_KIND.TENSOR) {
    return `tensor:${entry.model}:block:${entry.blockId}`;
  }
  return `weight:${entry.model}`;
}

let idCounter = 0;
const nextId = () => `entry-${++idCounter}`;

export class CacheManager {
  constructor() {
    /** @type {Map<string, object>} 全量键 -> 缓存条目 */
    this.entries = new Map();
    /** @type {Map<string, object>} 朴素键 -> 最近写入的条目（用于复现错误复用） */
    this.naiveIndex = new Map();
    /** @type {Map<string, object>} 请求 id -> 请求记录 */
    this.requests = new Map();
    /** @type {object[]} 按时间顺序记录的危险复用（版本不匹配却命中朴素键） */
    this.hazards = [];
    /** @type {object[]} 按时间顺序记录的对象移除（即真实释放顺序） */
    this.cleanupOrder = [];
    /** @type {Map<string, object>} 全量键 -> 淘汰事件账本（对象移除后仍保留，用于识别重复淘汰） */
    this.evictionEvents = new Map();
    /** @type {object[]} 其它告警（如淘汰未知对象、重复取消） */
    this.warnings = [];
    this.closed = false;
  }

  // 把一次请求声明要访问的对象展开成条目描述符。
  _buildNeeded(input) {
    const needed = [
      { kind: CACHE_KIND.WEIGHT, model: input.model, version: input.version }
    ];
    if (input.adapter) {
      needed.push({
        kind: CACHE_KIND.ADAPTER,
        model: input.model,
        version: input.adapterVersion ?? input.version,
        adapter: input.adapter
      });
    }
    for (const blockId of input.blocks ?? []) {
      needed.push({
        kind: CACHE_KIND.TENSOR,
        model: input.model,
        version: input.version,
        blockId
      });
    }
    return needed;
  }

  // 发起推理请求：对每个对象做缓存查找、危险复用判定与引用登记。
  // 加载中的条目（loadComplete 之前）也会被登记为“运行时存活引用”。
  requestStart(input) {
    if (this.closed) throw new Error('CacheManager 已关闭');
    if (this.requests.has(input.requestId)) {
      throw new Error(`请求 id 重复: ${input.requestId}`);
    }
    const needed = this._buildNeeded(input);
    const request = {
      requestId: input.requestId,
      model: input.model,
      version: input.version,
      status: 'running',
      held: new Map() // 全量键 -> 条目
    };
    this.requests.set(input.requestId, request);

    for (const descriptor of needed) {
      const key = fullKey(descriptor);
      let entry = this.entries.get(key);
      let reused = true;
      if (!entry) {
        reused = false;
        entry = {
          id: nextId(),
          kind: descriptor.kind,
          model: descriptor.model,
          version: descriptor.version,
          adapter: descriptor.adapter ?? null,
          blockId: descriptor.blockId ?? null,
          key,
          naiveKey: naiveKey(descriptor),
          refCount: 0,
          loading: true,
          cleanupPending: false,
          holders: new Set(),
          createdBy: input.requestId,
          createdAt: this.cleanupOrder.length + this.entries.size
        };
        this.entries.set(key, entry);
      }

      // 朴素键命中但全量键不同：缺陷实现会把旧版本对象交给新版本请求。
      const stale = this.naiveIndex.get(entry.naiveKey);
      if (stale && stale.key !== key) {
        this.hazards.push({
          requestId: input.requestId,
          kind: entry.kind,
          naiveKey: entry.naiveKey,
          expectedKey: key,
          expectedVersion: descriptor.version,
          foundKey: stale.key,
          foundVersion: stale.version
        });
      }
      this.naiveIndex.set(entry.naiveKey, entry);

      this._addRef(entry, input.requestId);
      request.held.set(key, entry);
      entry.reused = reused;
    }
    return request;
  }

  _addRef(entry, requestId) {
    entry.refCount += 1;
    entry.holders.add(requestId);
  }

  // 权重 / Adapter / 张量块异步加载完成，取消运行时存活引用。
  loadComplete(requestId, key) {
    const request = this.requests.get(requestId);
    if (!request || request.status !== 'running') return { ok: false, reason: 'unknown-request' };
    const entry = request.held.get(key);
    if (!entry) return { ok: false, reason: 'unknown-entry' };
    if (!entry.loading) return { ok: false, reason: 'duplicate' };
    entry.loading = false;
    return { ok: true, key };
  }

  // 请求正常结束：释放它持有的全部引用。
  requestComplete(requestId) {
    const request = this.requests.get(requestId);
    if (!request) return { ok: false, reason: 'unknown-request' };
    if (request.status !== 'running') return { ok: false, reason: 'duplicate' };
    request.status = 'completed';
    this._releaseAll(request);
    return { ok: true };
  }

  // 取消请求：同样必须释放全部引用；重复取消是无害的幂等操作。
  cancelRequest(requestId) {
    const request = this.requests.get(requestId);
    if (!request) return { ok: false, reason: 'unknown-request' };
    if (request.status !== 'running') {
      this.warnings.push({ type: 'duplicate-cancel', requestId });
      return { ok: false, reason: 'duplicate' };
    }
    request.status = 'cancelled';
    this._releaseAll(request);
    return { ok: true };
  }

  _releaseAll(request) {
    for (const entry of request.held.values()) {
      if (!this.entries.has(entry.key)) continue;
      entry.refCount -= 1;
      entry.holders.delete(request.requestId);
      if (entry.refCount === 0) this._onZeroRefs(entry);
    }
    request.held.clear();
  }

  _onZeroRefs(entry) {
    if (entry.cleanupPending) {
      // 延迟淘汰：最后一个运行时存活引用消失时立即释放。
      this._remove(entry, entry.evictReason ?? 'evict-last-reference', true);
    } else if (
      entry.loading &&
      entry.holders.size === 0 &&
      this.requests.get(entry.createdBy)?.status === 'cancelled'
    ) {
      // 取消竞争：加载请求被取消且没有其他持有者，加载中的对象立即回收。
      this._remove(entry, 'cancelled-load', false);
    }
  }

  // 淘汰事件。target 可以是全量键，也可以是描述符对象。
  // 存活对象只标记延迟淘汰；重复淘汰被记录但不会重复释放。
  evict(target, meta = {}) {
    const key = typeof target === 'string' ? target : fullKey(target);
    const entry = this.entries.get(key);
    const reason = meta.reason ?? 'evict';
    const existing = this.evictionEvents.get(key);

    if (existing || entry?.cleanupPending) {
      // 对象仍在延迟淘汰队列，或已经被释放：后续淘汰事件都算重复淘汰。
      const record = existing ?? {
        key,
        count: 1,
        firstReason: entry.evictReason ?? reason
      };
      record.count += 1;
      this.evictionEvents.set(key, record);
      this.warnings.push({ type: 'duplicate-evict', key, count: record.count });
      return { ok: false, reason: 'duplicate' };
    }
    if (!entry) {
      this.warnings.push({ type: 'evict-unknown', key });
      return { ok: false, reason: 'unknown-entry' };
    }
    this.evictionEvents.set(key, { key, count: 1, firstReason: reason });
    entry.cleanupPending = true;
    entry.evictReason = reason;
    if (entry.refCount === 0) {
      this._remove(entry, reason, false);
      return { ok: true, deferred: false, key };
    }
    return { ok: true, deferred: true, key };
  }

  // 模型版本切换：淘汰该模型旧版本的权重与全部中间张量块。
  versionSwitch(model, oldVersion, newVersion, reason = 'version-switch') {
    const victims = [];
    for (const entry of this.entries.values()) {
      if (entry.model !== model || entry.version !== oldVersion) continue;
      if (entry.kind === CACHE_KIND.WEIGHT || entry.kind === CACHE_KIND.TENSOR) {
        victims.push(entry);
      }
    }
    const results = victims.map((entry) => this.evict(entry.key, { reason }));
    return { model, oldVersion, newVersion, evicted: results };
  }

  // Adapter 切换：同名 Adapter 的旧版本必须淘汰，避免错误复用。
  adapterSwitch(adapter, oldVersion, newVersion, model, reason = 'adapter-switch') {
    const victims = [];
    for (const entry of this.entries.values()) {
      if (
        entry.kind === CACHE_KIND.ADAPTER &&
        entry.adapter === adapter &&
        entry.version === oldVersion &&
        (model === undefined || entry.model === model)
      ) {
        victims.push(entry);
      }
    }
    const results = victims.map((entry) => this.evict(entry.key, { reason }));
    return { adapter, oldVersion, newVersion, evicted: results };
  }

  _remove(entry, reason, deferred) {
    this.entries.delete(entry.key);
    if (this.naiveIndex.get(entry.naiveKey)?.key === entry.key) {
      this.naiveIndex.delete(entry.naiveKey);
    }
    this.cleanupOrder.push({
      key: entry.key,
      naiveKey: entry.naiveKey,
      kind: entry.kind,
      model: entry.model,
      version: entry.version,
      adapter: entry.adapter,
      blockId: entry.blockId,
      reason,
      deferred: Boolean(deferred),
      refCountAtRemoval: entry.refCount
    });
  }

  // 快照分析：区分“运行时存活引用泄漏”与普通零引用驻留缓存。
  analyze() {
    const resident = [];
    for (const entry of this.entries.values()) {
      resident.push({
        key: entry.key,
        naiveKey: entry.naiveKey,
        kind: entry.kind,
        model: entry.model,
        version: entry.version,
        adapter: entry.adapter,
        blockId: entry.blockId,
        refCount: entry.refCount,
        loading: entry.loading,
        cleanupPending: entry.cleanupPending,
        holders: [...entry.holders]
      });
    }
    const liveRefLeaks = resident.filter((entry) => entry.refCount > 0);
    const stuckLoading = resident.filter((entry) => entry.loading);
    const zeroRefCached = resident.filter((entry) => entry.refCount === 0);
    return {
      residentCount: resident.length,
      liveRefLeakCount: liveRefLeaks.length,
      stuckLoadingCount: stuckLoading.length,
      zeroRefCachedCount: zeroRefCached.length,
      leaked: liveRefLeaks,
      stuckLoading,
      resident,
      hazards: this.hazards,
      duplicateEvictions: [...this.evictionEvents.values()].filter((item) => item.count > 1),
      warnings: this.warnings,
      cleanupOrder: this.cleanupOrder
    };
  }

  // 关闭缓存：按 张量块 -> Adapter -> 权重 的依赖顺序释放全部残留对象。
  shutdown() {
    const before = this.analyze();
    const priority = {
      [CACHE_KIND.TENSOR]: 0,
      [CACHE_KIND.ADAPTER]: 1,
      [CACHE_KIND.WEIGHT]: 2
    };
    const remaining = [...this.entries.values()].sort(
      (a, b) => priority[a.kind] - priority[b.kind]
    );
    for (const entry of remaining) {
      const reason = entry.refCount > 0 ? 'shutdown-live-reference' : 'shutdown';
      this._remove(entry, reason, entry.refCount > 0);
    }
    this.closed = true;
    return this.analyze();
  }
}

export function summarize(report) {
  return {
    错误复用: report.hazards.length,
    泄漏块: report.liveRefLeakCount,
    卡住加载: report.stuckLoadingCount,
    零引用驻留: report.zeroRefCachedCount,
    重复淘汰: report.duplicateEvictions.reduce((sum, item) => sum + item.count - 1, 0),
    清理事件: report.cleanupOrder.length
  };
}
