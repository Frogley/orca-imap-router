# Phase 2 架构决策：同步水位、分片幂等索引与崩溃恢复

本 ADR 记录 `orca-imap-router` Phase 2（M-02）在增量同步、区间补扫、持久化去重与 Worker 重启恢复上的核心决策；业务边界、标记已读与独占命中语义分别见 [0001](0001-domain-agnostic-archiver-boundary.md)、[0002](0002-rule-level-mark-as-read.md) 与 [0003](0003-first-match-exclusive-routing.md)。

## Context

- `orca.storage` 是按 key 存取的私有 JSON 存储，不提供事务、CAS 或按前缀分页查询接口。
- 邮件同步同时存在后台 `IDLE` / 定时轮询、手动「立即检查」与日期「区间补扫」三种入口，若无串行控制和持久化幂等记录，并发或崩溃重启容易造成漏信或重复派发。
- Worker 停用时宿主最多等待 2 秒，因此关键状态不能依赖停用钩子兜底落盘。

## Decision

1. **四层串行控制与乐观配置修订号**：
   - 在 `RouterStore` 内维护配置写入锁、账号执行锁、邮件处理锁与记录写入锁。
   - Worker 作为唯一业务配置写入者，所有配置变更携带 `expectedRevision`，校验不等时返回冲突并保留面板编辑草稿。
2. **分片持久化处理索引与独立水位**：
   - 每个账号与文件夹独立维护 `uidValidity + lastUid` 增量水位，与配置对象分离存储，避免配置编辑覆盖运行进度。
   - 首次初始化默认跳过历史存量；`UIDVALIDITY` 变化时安全隔离并重置对应代际，防止误跳过新邮件。
   - 区间补扫忽略增量水位起点但查询分片持久化处理索引（`router.v1.processed.*`），即使热去重键集合淘汰也不会重复归档或派发，且补扫绝不推进或倒退日常增量水位。
3. **严格提交顺序与崩溃恢复**：
   - 处理流水线严格按「身份确定 → 持久化去重查询 → 两阶段独占匹配 → 归档意图 → 原子提交归档 → `pending` → `sending` → 派发 → `accepted`/`failed`/`uncertain` → 可选标记已读 → 写入已读结果 → 推进水位」顺序执行。
   - Worker 激活时执行 `recoverInFlightRecords()`，将遗留的 `sending` 记录转为 `uncertain` 并修复脏索引页，禁止在缺少可靠 CLI 重放请求 ID 时盲目自动重发。
   - 超限截断归档（`truncated: true`）默认保持未读并记录原因。
4. **常驻保活与异步后台任务**：
   - `orca-plugin.json` 声明最小 `statusBarItems`（`imap-status`，无 `command`/`alignment`）并要求 `engines.orca >= 1.4.248`，使插件启用期间 Worker 保持常驻。
   - 耗时的 `checkNow` 与 `backfill` 提交后立即返回 `jobId` 异步执行，脱离单次 `plugin.request` 超时限制；停用时递增代际、Abort 在途任务与诊断，并并行调用 `stopAll(1500)`。

## Consequences

- 重复补扫与崩溃恢复不会导致重复归档或主动重复唤起。
- 后台状态与配置彼此隔离，关闭面板不影响已提交的同步或补扫任务。
- 插件不宣称跨文件系统、Orca Storage 与外部 CLI 的分布式 exactly-once 事务，对 `uncertain` 状态采取人工核实优先策略。
