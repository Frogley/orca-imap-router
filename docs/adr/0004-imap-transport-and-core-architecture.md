# Phase 1 架构决策：三层边界、独立会话层与验证分层

本 ADR 记录 `orca-imap-router` Phase 1（M-01）在协议传输、插件标识、宿主生命周期与 CI 分层上的核心架构决定；业务边界、标记已读语义与独占命中语义分别见 [0001](0001-domain-agnostic-archiver-boundary.md)、[0002](0002-rule-level-mark-as-read.md) 与 [0003](0003-first-match-exclusive-routing.md)。

## Context

- 仓库为公开开源项目，需保持零第三方运行依赖与最小 Orca 能力声明（`secrets:own`、`storage:own`、`notifications:show`）。
- 上游参考实现 `dengsixue-stack/mail-trigger`（v0.3.3，MIT）的协议层具有可用基础，但其重连与轮询编排耦合在 `worker.ts` 中，测试依赖 `orca/testing`，且使用了 TypeScript 构造函数参数属性（Node 直接类型擦除无法运行）。
- Orca 保留 `orca-` 插件 ID 前缀；Worker 空闲后可能被宿主回收，只有同时声明 `main` 与 `statusBarItems` 才可在插件启用期间常驻。
- `SecretsApi` 不提供 `protection` 属性，必须调用 `orca.host.call('secrets.protection')` 检测 `os-keyring`。

## Decision

1. **三层解耦架构**：
   - 纯 Node 核心层（`src/types.ts`、`src/contracts.ts`、`src/diagnostics.ts`、`src/mail/**`）：不导入任何 `orca*` 模块，严格兼容 `erasableSyntaxOnly: true`、`allowImportingTsExtensions: true`、`verbatimModuleSyntax: true`。
   - Worker 宿主层（`src/worker.ts`、`src/protocol.ts`）：负责 Orca 能力调用、钥匙串检测、诊断请求生命周期与安全脱敏，不直接泄露明文凭证。
   - Panel 界面层（`src/panel.tsx`、`src/panel.check.ts`）：仅使用 `>=1.4.246` 对应的 Catalog 1 基础组件构建简体中文只读诊断面板。

2. **插件 ID 与版本常量**：
   - GitHub 仓库名保持 `Frogley/orca-imap-router`，`orca-plugin.json` 插件 ID 与面板 ID 统一改为 `imap-router`，规避 `orca-` 保留前缀。
   - 独立维护 `STORAGE_SCHEMA_VERSION = 1`、`ARCHIVE_SCHEMA_VERSION = 1`、`PROTOCOL_VERSION = 1`，避免存储键、归档元数据和面板协议彼此耦合。

3. **独立 `src/mail/session.ts` 与诚实的 `IDLE` 降级**：
   - 将连接状态机、指数退避（5s→15s→45s→120s→300s + 抖动）、`AbortSignal` 快速释放与 `auth_failed` 熔断从 Worker 中抽离为独立会话层。
   - 依据账号 `syncMode`（`auto | poll | manual`）、服务器实际 `CAPABILITY` 与监听文件夹数量决定 `effectiveMode`（`idle | poll | manual`）：支持 `IDLE` 且仅监听 1 个文件夹时使用实时推送 + 轮询兜底；不支持 `IDLE` 或监听 ≥2 个文件夹时自动降级为单连接定时轮询（RFC 2177 单连接同时仅能在一个选中文件夹上 `IDLE`），并如实回报原因（如 `server_no_idle`、`idle_rejected`、`multi_folder_poll`）。

4. **精确字节级解析与有界 `BODYSTRUCTURE`**：
   - `imap.ts` 通过 `segments` 精确绑定每个 `{N}` literal 与其响应属性（`BODYSTRUCTURE`、`BODY[HEADER.FIELDS ...]`、`BODY[]`），并严格校验响应 UID、日期语法（`YYYY-MM-DD` 含闰年）与资源上限（单行 256 KiB、头 512 KiB、邮件默认 32 MiB）。
   - 常规拉取始终只读（`EXAMINE` + `BODY.PEEK[]`）；仅显式调用受控 `markAsSeen(folder, uid)` 时执行 `SELECT` + `UID STORE +FLAGS.SILENT (\Seen)`，遇只读/拒绝返回 `{ marked: false, error }` 而非抛出致命异常。
   - `bodystructure.ts` 使用有界 S-expression 解析器（最大深度 32、最大 part 数 256），失败安全降级为 `structureStatus: 'unknown'`。
   - `mime.ts` 按原始字节边界切分 multipart，保留二进制 CRLF 完整性，分离 `plainText` / `html` / `searchableText`、`inlineParts` 与 `attachments`，以 `complete: false` + `warnings` 显式暴露超限或截断。

5. **Phase 2 常驻生命周期依赖**：
   - Phase 1 不声明 `statusBarItems`，仅提供按需启动的只读连接诊断。
   - Phase 2 实现后台自动监听时，必须同步在 `orca-plugin.json` 中声明最小 `statusBarItems` 并将 `engines.orca` 至少提升至支持所需常驻能力与组件的最低版本。

6. **CI 与宿主机验证分层**：
   - GitHub Actions（Node 22.x & 24.x）运行 `scripts/check-public.mjs`、纯 Node 单元测试（`node --experimental-strip-types --test`）与隔离临时目录 `tsc --project tsconfig.core.json --noEmit`（仓库本身保持无 `package.json` 与零运行依赖）。
   - 宿主机负责 `orca plugin validate/check/test`、涉及端口绑定的本地模拟测试以及后续真实邮箱只读冒烟。

## Consequences

- 纯核心层可在无 Orca 运行时的 CI 环境中稳定执行类型检查与行为测试。
- 所有改编自上游 MIT 的模块均集中于 `src/mail/` 并保留标准 SPDX 版权头与脱敏测试夹具。
- Phase 2 规则引擎、归档写入与派发适配器可直接复用 `src/types.ts`、`src/contracts.ts`、`schemas/mail-meta.v1.schema.json` 及 `src/mail/` 底座，无需破坏性重构。
