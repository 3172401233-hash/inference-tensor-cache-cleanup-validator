# inference-tensor-cache-cleanup-validator

推理引擎缓存清理验证器（Node.js 24.16.0，纯内存模拟）。

## 背景与目标

推理引擎会缓存三类对象：

- 量化权重（`weight`）
- LoRA Adapter（`adapter`）
- 中间张量块（`tensor`）

缺陷实现的缓存键只按模型名生成（Adapter 只按 Adapter 名），会导致两个问题：

1. **错误复用**：模型/Adapter 版本更新后，新版本请求通过朴素键命中旧版本对象。
2. **泄漏块**：请求取消后运行时存活引用没有释放，淘汰事件遇到存活引用又无法立即回收。

本项目用确定性事件流复现并验证正确的缓存清理逻辑，输出每个缓存对象能否复用、何时释放。

## 不访问真实 GPU

本验证器**不加载任何模型、不调用 CUDA/ROCm/原生运行时、不分配设备显存**。
所有“权重 / Adapter / 张量块”都是普通 JavaScript 对象，仅用于验证键设计、
引用计数、淘汰与释放顺序。可以在没有 GPU 的机器上直接运行。

## 目录结构

- `src/cache-manager.js`：缓存引擎。版本感知全量键、朴素键缺陷模拟、引用计数、
  延迟淘汰、重复淘汰账本、泄漏分析、关闭清理顺序。
- `src/runner.js`：事件场景运行器，把 JSON 事件流转换为复用/释放结论。
- `src/cli.js`：命令行报告（文本或 `--json`）。
- `scenarios/`：四个事件场景（版本升级、模型回滚、Adapter 切换、取消竞争）。
- `test/`：基于 `node:test` 的 14 个测试用例。

## 缓存键设计

| 类型 | 朴素键（缺陷） | 全量键（正确） |
| --- | --- | --- |
| 权重 | `weight:<model>` | `weight:<model>:<version>` |
| Adapter | `adapter:<name>` | `adapter:<name>:<version>` |
| 张量块 | `tensor:<model>:block:<id>` | `tensor:<model>:<version>:block:<id>` |

引擎同时维护两个索引：朴素索引用于**检测并记录错误复用**，全量索引用于**实际查找**。
因此危险事件会被记录，但新版本请求永远不会真的拿到旧版本对象。

## 核心规则

- **版本切换**：旧版本权重与张量块收到淘汰事件；仍有存活引用的对象标记
  `cleanupPending` 进入延迟淘汰，最后一个引用释放时立即回收，释放原因保留为
  原始淘汰原因（如 `version-switch`）。
- **共享块**：多个请求持有同一张量块时按 `refCount` 计数，任一请求取消都不会
  提前释放；引用归零才允许回收。
- **取消竞争**：加载中的请求被取消且对象没有其他持有者时，以 `cancelled-load`
  立即回收；重复取消是幂等操作，只产生 `duplicate-cancel` 告警。
- **重复淘汰**：独立淘汰账本保证对象已释放后再次收到淘汰事件仍能识别为重复，
  不会重复释放，也不会误报为“未知对象”。
- **关闭顺序**：`shutdown()` 按 `张量块 -> Adapter -> 权重` 的依赖顺序释放残留对象；
  仍带存活引用的对象标记为 `shutdown-live-reference`。

## 事件格式

场景文件由 `events` 数组组成，支持的事件类型：

- `request:start`：`requestId`、`model`、`version`、可选 `adapter` / `adapterVersion`、`blocks`
- `load:complete`：`requestId` + 已完成加载的对象 `key`
- `request:complete` / `request:cancel`：`requestId`
- `cache:evict`：对象 `key`（或 `entry` 描述符）与 `reason`
- `model:switch`：`model`、`oldVersion`、`newVersion`
- `adapter:switch`：`adapter`、`oldVersion`、`newVersion`、`model`

输出包含：错误复用 `hazards`、泄漏块 `leakedBlocks`、卡住加载 `stuckLoading`、
重复淘汰 `duplicateEvictions`、告警 `warnings` 和真实释放顺序 `cleanupOrder`。

## 运行

```bash
node -v        # 需要 v24.16.0 或更高
npm test       # 等价于 node --test，执行 test/ 下全部用例
npm run demo   # 文本报告
node src/cli.js scenarios/cancel-race.json --json   # 机器可读 JSON
```

## 覆盖的测试场景

- 模型版本升级与**模型回滚**：全量键隔离版本，朴素键误报不影响实际复用。
- **Adapter 切换**：同名不同版本的错误复用记录与旧版本淘汰、重复切换告警。
- **取消竞争**：加载中取消、共享块延迟释放、重复取消幂等。
- 版本切换下的存活引用延迟淘汰、零引用立即淘汰、重复淘汰只生效一次。
- 未释放请求的泄漏分析，以及关闭时张量块 -> Adapter -> 权重的清理顺序。
