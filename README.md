# orca-imap-router

面向 [Orca](https://github.com/stablyai/orca) 的通用、领域无关 IMAP 邮件路由、本地自动归档与下游唤起插件（`worker-panel` 架构，零第三方运行依赖，MIT License）。

> 说明：GitHub 仓库名为 `Frogley/orca-imap-router`；为规避 Orca 对 `orca-` 插件 ID 前缀的保留限制，`orca-plugin.json` 中的插件 ID 为 `imap-router`。

## 当前交付状态

### Phase 2（`0.2.0`，代码完成待宿主机受控验收）
- **常驻 Worker 与 Protocol v2（`src/worker.ts`、`src/protocol.ts`、`src/snapshot.ts`）**：
  - 声明最小 `statusBarItems`（`imap-status`，无 `command`/`alignment`/菜单/快捷键），最低要求 Orca `>=1.4.248`；
  - 激活流程自动检测 `os-keyring`、加载配置（空配置零外部连接）、调用 `recoverInFlightRecords()` 恢复未完成派发、启动启用且非 `manual` 账号并更新轻量状态栏；
  - 停用流程递增代际、Abort 所有在途诊断/任务/子进程并并行停止全部账号（`stopAll(1500)`）；
  - 全量对外 DTO 显式白名单投影，强制最终序列化 UTF-8 字节预算（`<= 200 KiB`；快照 `<= 32 KiB`、账号分页 `<= 64 KiB`、规则分页 `<= 96 KiB`、记录分页/详情 `<= 128 KiB`），并实行 250ms 广播合并节流；
  - 严格数据可见性矩阵：全局广播、账号列表、诊断结果与日志不含密码/授权码、`secretRef`、合法 IMAP `host`/`port`/`username`、代理地址或原始服务端报错；仅单账号显式编辑 `router.getAccount` 返回非密钥连接参数；
  - 耗时 `checkNow`/`backfill` 返回 `jobId` 异步执行，脱离单次 `plugin.request` 超时限制；
  - 归档路径复制通过 `router.copyArchivePath(recordId)` 从存储读取真实 `archiveDir`，macOS 使用 `spawn('pbcopy', [], { shell: false })` 写 stdin，失败或不支持平台回退只读路径展示。
- **4 标签简体中文管理面板（`src/panel.tsx`、`src/panel.check.ts`）**：
  - 概览、邮箱账号、路由规则、处理记录四个标签页，仅使用 Orca Components Catalog 真实组件（无 React Hooks、DOM、`window.confirm` 或不存在的浮层弹窗）；
  - 独立 Atom 草稿隔离，密码/代理认证仅存内存非持久化 Atom 且提交/失败后清空，后台快照绝不覆盖编辑中草稿，revision 冲突保留草稿并提示用户；
  - 空条件规则采用阻断式 `Card + Callout + Button` 二次确认，配合 Worker 内容摘要 + `expectedRevision` 校验防绕过；
  - 处理记录支持筛选、分页、详情、一键复制/回退以及单条「重新唤起」（防连点，`uncertain` 明确提示可能重复唤起）。
- **核心引擎底座（M-02A，`src/store.ts`、`src/safe-regex.ts`、`src/rules.ts`、`src/links.ts`、`src/archive.ts`、`src/orca-cli.ts`、`src/dispatch.ts`、`src/sync.ts`、`src/coordinator.ts`、`src/mail/`）**：
  - 零第三方运行时依赖，纯静态安全正则子集（无 `worker_threads`），两阶段独占命中，受限有界正文抓取，原子本地归档与 SHA-256 校验，CLI 严格信封校验与 `<untrusted_email_data>` 防闭合逃逸围栏，分片持久化幂等与故障恢复。
- **ADR 文档**：新增 [0005-sync-idempotency-and-recovery.md](docs/adr/0005-sync-idempotency-and-recovery.md) 与 [0006-archive-and-dispatch-safety.md](docs/adr/0006-archive-and-dispatch-safety.md)。

### Phase 3 路线图（未实现）
- Dry-Run 规则测试器、动态状态栏与快捷命令、Automation / Webhook 扩展目标、完整合成截图。

## 本地验证

```bash
# Public 脱敏、权限白名单、版本一致、最小状态栏与 SPDX 版权门禁
node scripts/check-public.mjs

# 纯 Node 核心单元测试（无需 Orca 运行时）
node --experimental-strip-types --test --test-timeout=15000 \
  src/mail/*.test.ts \
  src/contracts.test.ts \
  src/diagnostics.test.ts \
  src/store.test.ts \
  src/safe-regex.test.ts \
  src/rules.test.ts \
  src/links.test.ts \
  src/archive.test.ts \
  src/orca-cli.test.ts \
  src/dispatch.test.ts \
  src/sync.test.ts \
  src/coordinator.test.ts \
  src/snapshot.test.ts

# 宿主机 Orca 插件验证
orca plugin validate .
orca plugin check .
orca plugin test .
```

## 开源致谢
`src/mail/` 下的 `providers.ts`、`imap.ts`、`mime.ts`、`discover.ts`、`proxy.ts` 及其测试选择性改编自 [dengsixue-stack/mail-trigger](https://github.com/dengsixue-stack/mail-trigger)（v0.3.3，MIT License），各文件顶部保留 SPDX MIT 版权声明，全文见 [LICENSE](LICENSE)。
