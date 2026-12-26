# Verification Log

本文件记录 `Frogley/orca-imap-router` 各阶段的实测验证证据，严格区分「已实测通过」与「未验证」。

## Phase 2（M-02A + M-02B，版本 `0.2.0`）— 完整 MVP 闭环（核心引擎、常驻状态栏与 4 标签中文面板）

- **验证日期**：2026-12-26
- **目标分支**：`feat/phase-2b-host-panel`（基线 `origin/main` = `f2eff5b` [已合入 M-02A PR #2]，验证提交 `aae6fa9`）
- **运行环境**：macOS arm64、Node.js `v24.13.0`、Orca CLI（本机开发宿主机，零第三方运行时依赖）

### 已实测通过

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| Public 脱敏与开源门禁（工作树） | `node scripts/check-public.mjs` | 通过（版本一致性 `0.2.0`、`engines.orca >=1.4.248`、最小 `statusBarItems`、最小三权限、禁 `worker_threads` / `shell: true` / `clipboard.writeText`、脱敏与 MIT 署名全过） |
| Public 脱敏与开源门禁（提交历史） | `node scripts/check-public.mjs --history origin/main..HEAD` | 通过（覆盖全部新增提交 diff 与提交说明） |
| 纯核心模块与集成测试（含内存双工流、临时目录归档、Mock CLI、故障注入与脱敏快照） | `node --experimental-strip-types --test --test-timeout=15000 src/mail/*.test.ts src/contracts.test.ts src/diagnostics.test.ts src/store.test.ts src/safe-regex.test.ts src/rules.test.ts src/links.test.ts src/archive.test.ts src/orca-cli.test.ts src/dispatch.test.ts src/sync.test.ts src/coordinator.test.ts src/snapshot.test.ts` | 131 passed, 0 failed（约 1.8s），覆盖 `os-keyring` fail-closed 存储、纯静态安全正则与 NFA 预算、O1/O2/O3 规则与补扫、超大邮件有界正文抓取、原子归档与符号链接/路径穿越防护、32,768 未闭合锚点线性链接提取、实测 CLI 信封与矛盾回执防护、崩溃恢复与 200 KiB 最终序列化硬预算 |
| Orca 插件清单校验 | `orca plugin validate .` | 通过（`local.imap-router 0.2.0`，3 项最小权限，面板 `IMAP Router`，状态栏 `IMAP`） |
| Orca 面板多场景静态检查 | `orca plugin check .` | 通过（10 个合成场景全部渲染 0 错 0 警告：`fresh`、`protectionUnavailable`、`diagnosticSuccess`、`configuredIdle`、`configuredPolling`、`multiFolderPolling`、`authenticationFailed`、`emptyRuleConfirmation`、`recordsWithIssues`、`backfillIncomplete`） |
| Orca 插件测试套件（Worker + 4 标签面板 + Core） | `orca plugin test .` | 21 test files, 143 passed, 0 failed（约 1.98s），覆盖空配置零连接、启动恢复 `sending -> uncertain`、广播与列表零凭证泄露、空条件摘要防篡改、`moveRule` 跨页调序、冲突保留草稿重试、安全剪贴板回退与快速停用 |
| 空白与补丁格式检查 | `git diff --check origin/main..HEAD` | 通过 |
| 独立只读 Code Review（M-02B 2 轮复审） | 物理只读独立审查子代理 | 第 2 轮 `PASS`（第 1 轮 3 Blocker + 12 Major + 7 重点 Minor 全部关闭） |

### 待验证 / 将在 CI 与合入后本机加载阶段补齐

- **GitHub Actions 远端 CI（Node 22.x / Node 24.x 与独立 `tsc --project tsconfig.core.json --noEmit`）**：将在创建 PR #3 后由 `.github/workflows/ci.yml` 自动执行并要求全绿后再合入。
- **真实 163 邮箱受控冒烟与真实 Bot/Session 宿主派发**：需在 M-02B 合入并本地加载插件后，由用户在桌面 Orca 中通过系统钥匙串输入测试授权码、配置隔离测试文件夹与合成测试邮件执行实测（真实邮件样本、凭证与路径绝不入仓）。

---

## Phase 1（M-01，版本 `0.1.1`）— 通用 IMAP/MIME 底座与中文只读诊断面板

- **验证日期**：2026-12-26
- **目标分支**：`feat/phase-1-imap-foundation`（基线 `origin/main` = `761f6ad`，验证提交 `9c6b9d8`）
- **运行环境**：macOS arm64、Node.js `v24.13.0`、Orca CLI（本机开发宿主机，零第三方运行时依赖）

### 已实测通过

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| Public 脱敏与开源门禁（工作树） | `node scripts/check-public.mjs` | 通过（0 违规，零第三方依赖、最小三权限、MIT 版权头与脱敏扫描全过） |
| Public 脱敏与开源门禁（提交历史） | `node scripts/check-public.mjs --history origin/main..HEAD` | 通过（覆盖全部新增提交 diff 与提交说明） |
| 核心模块纯单测与内存/本地回环集成测试 | `node --experimental-strip-types --test --test-timeout=15000 src/mail/*.test.ts src/contracts.test.ts src/diagnostics.test.ts` | 71 passed, 0 failed（约 0.8s），覆盖 RFC 2971 `ID`、TLS/STARTTLS、SOCKS5/HTTP CONNECT 代理、`BODYSTRUCTURE`、MIME/GBK/RFC2231、稳定 `UID SEARCH SINCE` 50,000 封大邮箱与并发 `EXPUNGE`、`budgetMs` 截止超时、单文件夹 `IDLE` 与多文件夹单连接轮询降级、凭证脱敏与 200 KiB 广播预算 |
| Orca 插件清单校验 | `orca plugin validate .` | 通过 |
| Orca 面板多场景静态检查 | `orca plugin check .` | 通过（`fresh`、`protectionUnavailable`、`diagnosticSuccess` 3 场景渲染 0 错） |
| Orca 插件测试套件（Worker + Panel + Core） | `orca plugin test .` | 10 test files, 81 passed, 0 failed（约 0.8s） |
| 空白与补丁格式检查 | `git diff --check origin/main..HEAD` | 通过 |

### 待验证 / 未在本地执行的项

- **GitHub Actions CI（Node 22 / Node 24 与独立 `tsc` 严格类型检查）**：将在创建 PR 后由 `.github/workflows/ci.yml` 在远端自动执行并要求全绿后再合入。
- **面板视觉截图（`orca plugin shot --scenario`）**：因当前桌面 Orca 窗口处于可见状态，CLI 要求窗口隐藏或最小化才可执行离线重放截图，故本次仅完成了 `orca plugin check .` 三场景渲染验证。
- **真实 IMAP 邮箱（如 163 / QQ）只读连接诊断冒烟**：将在 Phase 1 合入并本地加载插件后，由用户在受控环境下使用系统钥匙串授权码做实测验证（且真实邮件样本绝不入仓）。
