#!/usr/bin/env node
// 用法: node src/cli.js scenarios/version-switch-hazard.json [--json]

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runScenario } from './runner.js';

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const file = args.find((arg) => !arg.startsWith('--'));
  if (!file) {
    console.error('用法: node src/cli.js <scenario.json> [--json]');
    process.exit(1);
  }

  const scenario = JSON.parse(await readFile(resolve(file), 'utf8'));
  const result = runScenario(scenario);

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`场景: ${result.scenario}`);
  console.log('汇总:', result.summary);
  console.log('');
  if (result.hazards.length) {
    console.log('错误复用（朴素键命中但版本不匹配）:');
    for (const hazard of result.hazards) {
      console.log(
        `  - 请求 ${hazard.requestId} 期望 ${hazard.expectedKey}，` +
          `朴素键 ${hazard.naiveKey} 却命中 ${hazard.foundKey}（v${hazard.foundVersion}）`
      );
    }
    console.log('');
  }
  if (result.leakedBlocks.length) {
    console.log('泄漏块（关闭前仍有运行时存活引用）:');
    for (const leak of result.leakedBlocks) {
      console.log(
        `  - ${leak.key} refCount=${leak.refCount} holders=[${leak.holders.join(', ')}]`
      );
    }
    console.log('');
  }
  if (result.duplicateEvictions.length) {
    console.log('重复淘汰:');
    for (const item of result.duplicateEvictions) {
      console.log(`  - ${item.key} 共收到 ${item.count} 次淘汰，仅首次生效`);
    }
    console.log('');
  }
  console.log('清理顺序:');
  for (const [index, item] of result.cleanupOrder.entries()) {
    const flag = item.deferred ? ' [延迟]' : '';
    console.log(`  ${index + 1}. ${item.key} <- ${item.reason}${flag}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
