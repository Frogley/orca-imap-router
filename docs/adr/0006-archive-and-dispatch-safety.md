# Phase 2 架构决策：安全正则、归档边界、派发围栏与零泄露矩阵

本 ADR 记录 `orca-imap-router` Phase 2（M-02）在规则安全执行、本地归档、下游派发、剪贴板复制与前后端脱敏契约上的核心安全决策。

## Context

- 规则条件允许用户配置正则、目录模板与派发提示词模板，而邮件主题、发件人、正文和附件名均属于外部不可信数据。
- `orca.panels.post` 单次广播上限为 256 KiB、每 10 秒最多 200 次；本机 `.orca/types` 未提供剪贴板 Host API，也不提供 `Dialog`/`Modal` 组件。
- 公开开源仓库须坚持零第三方运行时依赖与最小权限（`secrets:own`、`storage:own`、`notifications:show`）。

## Decision

1. **纯静态安全正则子集（无 `worker_threads`）**：
   - `src/safe-regex.ts` 将正则词法分析为受限 AST，静态拒绝反向引用、环视、星高大于 1、可空重复、歧义交替与超大计数，并通过有界 NFA 匹配计划执行步数与时间预算。
   - 预算耗尽返回 `budget_exceeded`，严禁当作未命中而穿透给低优先级规则。
2. **有界正文抓取与原子本地归档**：
   - 邮件超出 `maxMessageBytes` 时按 MIME part 有界抓取正文，以 `truncated: true` 与 `truncationReason` 如实落盘，不放弃正文。
   - 归档器禁止路径穿越、符号链接逃逸与重名覆盖，采用临时目录写入 + `fsync` + 原子提交；链接提取器纯离线解析 HTTP(S) URL，严格禁止联网与压缩包解压。
3. **CLI 严格信封校验与不可信数据围栏**：
   - `src/orca-cli.ts` 全部采用 `spawn(..., { shell: false })`，通过 `--body-file -` 传输正文，严格校验 JSON 信封、本机 Bot 归属与未关闭 Chat。
   - 提示词模板使用单次非递归替换，外部邮件字段统一放入 `<untrusted_email_data>` 围栏并转义 `<`、`>`、`&` 为 Unicode 形式，防止标签闭合逃逸。
   - 派发状态严格区分 `accepted`、`failed` 与 `uncertain`；Phase 2 拒绝 `automation` 与 `webhook` 目标。
4. **数据可见性矩阵与 200 KiB 硬预算**：
   - `src/snapshot.ts` 以显式白名单构造全部 Protocol v2 DTO，并对最终 `JSON.stringify()` 的 UTF-8 字节长度施加硬上限（全局广播 `<= 200 KiB`，快照 `<= 32 KiB`、账号分页 `<= 64 KiB`、规则分页 `<= 96 KiB`、记录分页/详情 `<= 128 KiB`），配合 250ms 广播合并节流。
   - 密码、授权码、代理认证与 `secretRef` 永不进入任何 DTO、日志或广播；全局广播、账号列表、诊断输出与日志绝不包含合法 IMAP `host`/`port`/`username`、代理地址或原始服务端报错；仅单账号显式编辑 `router.getAccount` 返回非密钥连接参数。
5. **安全剪贴板与阻断式二次确认**：
   - `router.copyArchivePath` 仅接受 `recordId`，由 Worker 读取存储内真实 `archiveDir` 并经 `spawn('pbcopy', [], { shell: false })` 写入 stdin；不支持或失败时返回 `{ copied: false, path }` 由面板提供只读路径展示，不虚构剪贴板 Host API。
   - 空条件规则采用阻断式 `Card + Callout + Button` 二次确认，配合 Worker 基于规则内容与 `expectedRevision` 的 SHA-256 摘要校验防止绕过。

## Consequences

- 规则匹配、归档与派发均在零第三方依赖和最小权限边界内运行。
- 即使单条记录、规则或诊断包含大体积文本，最终广播也绝不突破宿主 256 KiB 限制。
- 面板草稿与运行快照彻底隔离，后台更新不会覆盖用户输入或留存持久化凭证。
