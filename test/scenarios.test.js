import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runScenario } from '../src/runner.js';

const here = dirname(fileURLToPath(import.meta.url));

async function loadScenario(name) {
  const file = resolve(here, '..', 'scenarios', name);
  return JSON.parse(await readFile(file, 'utf8'));
}

test('版本升级场景：记录 3 个朴素键错误复用，延迟淘汰在取消后执行', async () => {
  const result = runScenario(await loadScenario('version-switch-hazard.json'));

  assert.equal(result.summary['错误复用'], 3);
  assert.deepEqual(
    result.hazards.map((hazard) => hazard.naiveKey),
    ['weight:llama', 'tensor:llama:block:b1', 'tensor:llama:block:b2']
  );
  assert.equal(result.summary['泄漏块'], 0);
  assert.equal(result.summary['重复淘汰'], 1);

  const reasons = result.cleanupOrder.map((item) => item.key);
  assert.ok(reasons.includes('weight:llama:1'));
  assert.ok(reasons.includes('tensor:llama:1:block:b1'));
  assert.ok(reasons.includes('tensor:llama:1:block:b2'));

  const deferredV1 = result.cleanupOrder.filter((item) =>
    item.key.startsWith('weight:llama:1') || item.key.startsWith('tensor:llama:1')
  );
  assert.ok(deferredV1.every((item) => item.deferred));
  assert.equal(result.finalResident.length, 0);
});

test('模型回滚场景：朴素键在回滚时同样误报，但全量键保证回滚复用正确版本', async () => {
  const result = runScenario(await loadScenario('model-rollback.json'));

  assert.equal(result.summary['错误复用'], 4);
  const rollbackHazards = result.hazards.filter((hazard) => hazard.requestId === 'r3');
  assert.deepEqual(
    rollbackHazards.map((hazard) => hazard.foundVersion),
    [2, 2]
  );
  assert.equal(result.summary['泄漏块'], 0);

  const rollbackTrace = result.trace.find((item) => item.requestId === 'r3');
  const weight = rollbackTrace.acquired.find((item) => item.key === 'weight:llama:1');
  const block = rollbackTrace.acquired.find((item) => item.key === 'tensor:llama:1:block:b1');
  assert.equal(weight.decision, 'reuse');
  assert.equal(block.decision, 'reuse');
  assert.equal(weight.version, 1);
  assert.equal(block.version, 1);

  const v2Weight = result.cleanupOrder.find((item) => item.key === 'weight:llama:2');
  assert.equal(v2Weight.reason, 'shutdown', '回滚不删除新版本，v2 仅在关闭时回收');
  assert.equal(
    result.cleanupOrder.some((item) => item.key === 'weight:llama:1' && item.deferred),
    false
  );
});

test('Adapter 切换场景：记录 Adapter 错误复用，重复切换只淘汰一次', async () => {
  const result = runScenario(await loadScenario('adapter-switch.json'));

  assert.equal(result.summary['错误复用'], 1);
  assert.equal(result.hazards[0].naiveKey, 'adapter:lora-a');
  assert.equal(result.hazards[0].foundVersion, 1);
  assert.equal(result.hazards[0].expectedVersion, 2);
  assert.equal(result.summary['泄漏块'], 0);

  const adapterRemovals = result.cleanupOrder.filter(
    (item) => item.key === 'adapter:lora-a:1'
  );
  assert.equal(adapterRemovals.length, 1);
  assert.equal(adapterRemovals[0].reason, 'adapter-switch');
  assert.ok(
    result.warnings.some(
      (warning) => warning.type === 'duplicate-switch' && warning.adapter === 'lora-a'
    ),
    '第二次切换没有可淘汰对象，应记录重复切换告警'
  );
});

test('取消竞争场景：独占块立即回收、共享块延迟释放、重复取消幂等', async () => {
  const result = runScenario(await loadScenario('cancel-race.json'));

  assert.equal(result.summary['错误复用'], 0);
  assert.equal(result.summary['泄漏块'], 0);
  assert.ok(
    result.warnings.some((warning) => warning.type === 'duplicate-cancel' && warning.requestId === 'r1')
  );

  assert.deepEqual(
    result.cleanupOrder
      .filter((item) => !item.reason.startsWith('shutdown'))
      .map((item) => item.key),
    [
      'tensor:llama:1:block:only-r1',
      'tensor:llama:1:block:shared'
    ]
  );
  const shared = result.cleanupOrder.find((item) => item.key.endsWith('block:shared'));
  assert.equal(shared.deferred, true);
  assert.equal(shared.reason, 'capacity-evict');
  assert.equal(result.finalResident.length, 0);
});

test('运行器输出结构包含复用/释放决策、泄漏块与清理顺序', async () => {
  const result = runScenario(await loadScenario('cancel-race.json'));
  for (const key of [
    'summary',
    'trace',
    'hazards',
    'leakedBlocks',
    'duplicateEvictions',
    'warnings',
    'cleanupOrder',
    'finalResident'
  ]) {
    assert.ok(Object.hasOwn(result, key), `缺少输出字段 ${key}`);
  }
});
