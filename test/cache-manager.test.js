import test from 'node:test';
import assert from 'node:assert/strict';

import { CacheManager, CACHE_KIND, fullKey, naiveKey } from '../src/cache-manager.js';

const weightKey = (model, version) => fullKey({ kind: CACHE_KIND.WEIGHT, model, version });
const tensorKey = (model, version, blockId) =>
  fullKey({ kind: CACHE_KIND.TENSOR, model, version, blockId });
const adapterKey = (adapter, version) =>
  fullKey({ kind: CACHE_KIND.ADAPTER, adapter, version });

test('全量键包含版本，朴素键只按模型名生成', () => {
  const v1 = { kind: CACHE_KIND.WEIGHT, model: 'llama', version: 1 };
  const v2 = { kind: CACHE_KIND.WEIGHT, model: 'llama', version: 2 };
  assert.notEqual(fullKey(v1), fullKey(v2));
  assert.equal(naiveKey(v1), naiveKey(v2));
});

test('版本升级：朴素键命中旧版本会记录错误复用，且不会真的返回旧对象', () => {
  const manager = new CacheManager();
  manager.requestStart({ requestId: 'r1', model: 'llama', version: 1 });
  manager.requestComplete('r1');

  manager.requestStart({ requestId: 'r2', model: 'llama', version: 2 });
  assert.equal(manager.hazards.length, 1);
  assert.equal(manager.hazards[0].expectedVersion, 2);
  assert.equal(manager.hazards[0].foundVersion, 1);

  const v2Entry = manager.entries.get(weightKey('llama', 2));
  assert.ok(v2Entry, '必须创建 v2 条目，不能复用 v1');
  assert.equal(manager.entries.size, 2);
  manager.shutdown();
});

test('模型回滚：全量键保证回滚拿到正确版本，朴素键误报被隔离不影响实际复用', () => {
  const manager = new CacheManager();
  manager.requestStart({ requestId: 'r1', model: 'llama', version: 1, blocks: ['b1'] });
  manager.requestComplete('r1');
  manager.requestStart({ requestId: 'r2', model: 'llama', version: 2, blocks: ['b1'] });
  manager.requestComplete('r2');
  assert.equal(manager.hazards.length, 2, '升级到 v2 的朴素键错误复用记录');

  const beforeRollback = manager.entries.size;

  const rollbackRequest = manager.requestStart({
    requestId: 'r3',
    model: 'llama',
    version: 1,
    blocks: ['b1']
  });
  const reusedEntry = rollbackRequest.held.get(weightKey('llama', 1));
  assert.equal(reusedEntry.refCount, 1);
  assert.equal(manager.entries.size, beforeRollback, '两个版本同时驻留，互不覆盖');
  assert.equal(manager.hazards.length, 4, '回滚到 v1 同样触发朴素键错误复用记录');
  assert.equal(reusedEntry.version, 1, '全量键保证实际拿到的是 v1 对象');
  manager.requestComplete('r3');
  manager.shutdown();
});

test('版本切换：存活对象延迟淘汰，最后一个引用释放时才真正移除', () => {
  const manager = new CacheManager();
  manager.requestStart({ requestId: 'r1', model: 'llama', version: 1, blocks: ['b1'] });
  manager.versionSwitch('llama', 1, 2);

  const oldWeight = manager.entries.get(weightKey('llama', 1));
  const oldBlock = manager.entries.get(tensorKey('llama', 1, 'b1'));
  assert.ok(oldWeight.cleanupPending);
  assert.ok(oldBlock.cleanupPending);
  assert.equal(manager.cleanupOrder.length, 0, '有存活引用时不能释放');

  manager.requestComplete('r1');
  assert.equal(manager.entries.has(weightKey('llama', 1)), false);
  assert.equal(manager.entries.has(tensorKey('llama', 1, 'b1')), false);
  assert.deepEqual(
    manager.cleanupOrder.map((item) => item.reason),
    ['version-switch', 'version-switch']
  );
  assert.ok(manager.cleanupOrder.every((item) => item.deferred));
});

test('零引用对象立即淘汰，重复淘汰只生效一次', () => {
  const manager = new CacheManager();
  manager.requestStart({ requestId: 'r1', model: 'llama', version: 1, blocks: ['b1'] });
  manager.requestComplete('r1');

  const key = tensorKey('llama', 1, 'b1');
  const first = manager.evict(key);
  const second = manager.evict(key);
  const third = manager.evict(key);
  assert.deepEqual(first, { ok: true, deferred: false, key });
  assert.equal(second.ok, false);
  assert.equal(third.ok, false);
  assert.equal(manager.evictionEvents.get(key).count, 3);
  assert.equal(manager.cleanupOrder.filter((item) => item.key === key).length, 1);
  manager.shutdown();
});

test('Adapter 切换：同名不同版本产生错误复用记录并淘汰旧版本', () => {
  const manager = new CacheManager();
  manager.requestStart({
    requestId: 'r1',
    model: 'llama',
    version: 3,
    adapter: 'lora-a',
    adapterVersion: 1
  });
  manager.requestComplete('r1');

  manager.requestStart({
    requestId: 'r2',
    model: 'llama',
    version: 3,
    adapter: 'lora-a',
    adapterVersion: 2
  });
  assert.equal(manager.hazards.length, 1);
  assert.equal(manager.hazards[0].naiveKey, 'adapter:lora-a');

  manager.adapterSwitch('lora-a', 1, 2, 'llama');
  assert.equal(manager.entries.has(adapterKey('lora-a', 1)), false);
  assert.ok(manager.entries.has(adapterKey('lora-a', 2)));
  manager.requestComplete('r2');
  manager.shutdown();
});

test('取消竞争：加载中取消回收独占块，共享块保留，重复取消幂等', () => {
  const manager = new CacheManager();
  manager.requestStart({
    requestId: 'r1',
    model: 'llama',
    version: 1,
    blocks: ['shared', 'only-r1']
  });
  manager.requestStart({
    requestId: 'r2',
    model: 'llama',
    version: 1,
    blocks: ['shared']
  });
  manager.evict(tensorKey('llama', 1, 'shared'));

  const firstCancel = manager.cancelRequest('r1');
  const secondCancel = manager.cancelRequest('r1');
  assert.equal(firstCancel.ok, true);
  assert.equal(secondCancel.ok, false);

  assert.equal(manager.entries.has(tensorKey('llama', 1, 'only-r1')), false);
  const shared = manager.entries.get(tensorKey('llama', 1, 'shared'));
  assert.ok(shared.cleanupPending);
  assert.equal(shared.refCount, 1, 'r2 仍持有共享块');

  manager.requestComplete('r2');
  assert.equal(manager.entries.has(tensorKey('llama', 1, 'shared')), false);
  assert.deepEqual(
    manager.cleanupOrder
      .filter((item) => item.kind === CACHE_KIND.TENSOR)
      .map((item) => item.key),
    [
      tensorKey('llama', 1, 'only-r1'),
      tensorKey('llama', 1, 'shared')
    ]
  );
  manager.shutdown();
});

test('泄漏分析：未释放请求产生 liveRef 泄漏，关闭时强制清理并标注原因', () => {
  const manager = new CacheManager();
  manager.requestStart({
    requestId: 'r1',
    model: 'llama',
    version: 1,
    blocks: ['b1']
  });

  const report = manager.analyze();
  assert.equal(report.liveRefLeakCount, 2);
  assert.deepEqual(report.leaked.map((item) => item.holders[0]).sort(), [
    'r1',
    'r1'
  ]);

  const finalReport = manager.shutdown();
  assert.equal(finalReport.residentCount, 0);
  assert.ok(
    finalReport.cleanupOrder.every((item) => item.reason === 'shutdown-live-reference')
  );
});

test('关闭顺序：张量块 -> Adapter -> 权重', () => {
  const manager = new CacheManager();
  manager.requestStart({
    requestId: 'r1',
    model: 'llama',
    version: 1,
    adapter: 'lora-a',
    adapterVersion: 1,
    blocks: ['b1']
  });
  manager.requestComplete('r1');

  const order = manager.shutdown().cleanupOrder.map((item) => item.kind);
  assert.deepEqual(order, [
    CACHE_KIND.TENSOR,
    CACHE_KIND.ADAPTER,
    CACHE_KIND.WEIGHT
  ]);
});
