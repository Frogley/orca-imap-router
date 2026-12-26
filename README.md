# orca-imap-router

面向 [Orca](https://github.com/stablyai/orca) 的通用、领域无关 IMAP 邮件路由、本地自动归档与下游唤起插件（`worker-panel` 架构，零第三方运行依赖，MIT License）。

> 说明：GitHub 仓库名为 `Frogley/orca-imap-router`；为规避 Orca 对 `orca-` 插件 ID 前缀的保留限制，`orca-plugin.json` 中的插件 ID 为 `imap-router`。

## 当前交付状态

### Phase 1（`0.1.1`，已完成代码）
- **通用 IMAP / MIME 底层（`src/mail/`）**：
  - TLS / STARTTLS 连接、LOGIN、CAPABILITY、RFC 2971 `ID` 握手、Modified UTF-7 中文文件夹名、`EXAMINE` + `BODY.PEEK[]` 默认只读读取；
  - 新增 `searchUidsSince`（严格 `YYYY-MM-DD` 与闰年校验，排他 `BEFORE` 上界）、`fetchSummaries`（含 `INTERNALDATE`、`RFC822.SIZE`、`BODYSTRUCTURE` 有界解析与精确 literal 关联）、`fetchFlags` 与受控 `markAsSeen`（仅显式调用时设置 `\Seen`，失败返回结果不崩溃）；
  - 独立 `session.ts` 连接生命周期状态机：支持 `auto | poll | manual` 拉取模式、1–1440 分钟轮询间隔、根据 `CAPABILITY` 诚实回报 `idle` vs `poll`、指数退避抖动、`auth_failed` 熔断与 `AbortSignal` 快速释放；
  - 修复边界的 `mime.ts`（严格字符集探测、跨平台保留文件名防冲突、二进制 multipart 原始字节切分保留 CRLF、分离 `plainText`/`html`/`searchableText` 与 `inlineParts`/`attachments`、显式 `complete: false` 与 `warnings`）；
  - 精简 `providers.ts`、`discover.ts`（可注入 DNS）、`proxy.ts`（仅显式 HTTP/HTTPS CONNECT 与 SOCKS5，已移除系统代理探测）。
- **跨阶段领域契约与 Schema**：`src/types.ts`、`src/contracts.ts`、`schemas/mail-meta.v1.schema.json`（含 `syncMode`、`pollIntervalMinutes` 1–1440、独占首条命中无穿透、规则级 `markAsRead`、32 MB `truncated` 标记、Bot 三种会话模式 + Session 目标，不含任何 ZIP 解压或外链下载字段）。
- **最小权限与只读诊断面板**：`secrets:own`、`storage:own`、`notifications:show`；通过 `orca.host.call('secrets.protection')` 检测 `os-keyring`；简体中文基础诊断面板（诊断发起后立即清空内存密码输入值）。
- **公开脱敏门禁与 CI**：`scripts/check-public.mjs`、`tsconfig.core.json`、`.github/workflows/ci.yml`（Node 22.x & 24.x 纯核心单测 + 隔离临时目录 `tsc`）。

### Phase 2 / Phase 3 路线图（未实现）
- **Phase 2（`0.2.0`）**：通用规则引擎、本地归档包持久化与正文 URL 离线提取、增量水位与区间补扫、可配置 Orca Bot/Session 派发与单条重新唤起、最小 `statusBarItems` 后台常驻声明、4 标签中文面板。
- **Phase 3（`0.3.0`）**：Dry-Run 规则测试器、动态状态栏与快捷命令、Automation / Webhook 扩展目标、完整开源文档与合成截图。

## 本地验证

```bash
# Public 脱敏、权限白名单、依赖与 SPDX 版权门禁
node scripts/check-public.mjs

# 纯 Node 核心单元测试（无需 Orca 运行时）
node --experimental-strip-types --test \
  src/mail/*.test.ts \
  src/contracts.test.ts \
  src/diagnostics.test.ts

# 宿主机 Orca 插件验证
orca plugin validate .
orca plugin check .
orca plugin test .
```

## 开源致谢
`src/mail/` 下的 `providers.ts`、`imap.ts`、`mime.ts`、`discover.ts`、`proxy.ts` 及其测试选择性改编自 [dengsixue-stack/mail-trigger](https://github.com/dengsixue-stack/mail-trigger)（v0.3.3，MIT License），各文件顶部保留 SPDX MIT 版权声明，全文见 [LICENSE](LICENSE)。
