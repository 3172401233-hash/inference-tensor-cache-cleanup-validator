// 事件场景运行器：把 JSON 事件流喂给 CacheManager，输出每个缓存对象的复用/释放结论。

import { CacheManager, fullKey, summarize } from './cache-manager.js';

export function runScenario(scenario) {
  const manager = new CacheManager();
  const trace = [];

  const record = (event, type, detail) => {
    trace.push({ seq: trace.length + 1, type, event, ...detail });
  };

  for (const event of scenario.events ?? []) {
    switch (event.type) {
      case 'request:start': {
        const request = manager.requestStart(event);
        record(event.type, 'ok', {
          requestId: event.requestId,
          acquired: [...request.held.keys()].map((key) => {
            const entry = request.held.get(key);
            return {
              key,
              kind: entry.kind,
              version: entry.version,
              loading: entry.loading,
              decision: entry.reused ? 'reuse' : 'load'
            };
          })
        });
        break;
      }
      case 'load:complete': {
        const result = manager.loadComplete(event.requestId, event.key);
        record(event.type, result.ok ? 'ok' : 'warn', result);
        break;
      }
      case 'request:complete': {
        const result = manager.requestComplete(event.requestId);
        record(event.type, result.ok ? 'ok' : 'warn', result);
        break;
      }
      case 'request:cancel': {
        const result = manager.cancelRequest(event.requestId);
        record(event.type, result.ok ? 'ok' : 'warn', result);
        break;
      }
      case 'cache:evict': {
        const target = event.key ?? event.entry;
        const result = manager.evict(target, { reason: event.reason ?? 'evict' });
        record(event.type, result.ok ? 'ok' : 'warn', result);
        break;
      }
      case 'model:switch': {
        const result = manager.versionSwitch(
          event.model,
          event.oldVersion,
          event.newVersion,
          event.reason ?? 'version-switch'
        );
        if (result.evicted.length === 0) {
          manager.warnings.push({
            type: 'duplicate-switch',
            model: event.model,
            version: event.oldVersion
          });
        }
        record(event.type, result.evicted.length === 0 ? 'warn' : 'ok', result);
        break;
      }
      case 'adapter:switch': {
        const result = manager.adapterSwitch(
          event.adapter,
          event.oldVersion,
          event.newVersion,
          event.model,
          event.reason ?? 'adapter-switch'
        );
        if (result.evicted.length === 0) {
          manager.warnings.push({
            type: 'duplicate-switch',
            adapter: event.adapter,
            version: event.oldVersion
          });
        }
        record(event.type, result.evicted.length === 0 ? 'warn' : 'ok', result);
        break;
      }
      default:
        record(event.type, 'error', { reason: 'unknown-event-type' });
    }
  }

  // 关闭前快照用于判定泄漏；关闭后再补充 shutdown 阶段的释放顺序。
  const preShutdown = manager.analyze();
  const finalReport = scenario.shutdown === false ? preShutdown : manager.shutdown();

  return {
    scenario: scenario.name ?? 'unnamed',
    summary: summarize(preShutdown),
    trace,
    hazards: finalReport.hazards,
    leakedBlocks: finalReport.leaked,
    stuckLoading: finalReport.stuckLoading,
    duplicateEvictions: finalReport.duplicateEvictions,
    warnings: finalReport.warnings,
    cleanupOrder: finalReport.cleanupOrder,
    finalResident: finalReport.resident
  };
}

export { CacheManager, fullKey };
