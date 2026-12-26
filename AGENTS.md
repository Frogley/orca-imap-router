# orca-imap-router

- 本仓库为 **GitHub Public 开源仓库**，定位为**通用、领域无关的 Orca IMAP 邮件路由、本地自动归档与 Bot 触发插件**。
- 插件仅负责监听 IMAP 邮箱、按规则筛选邮件、持久化落盘邮件元数据/正文/附件/通用链接，以及按配置派发后续动作（本地归档通知、唤起指定 Orca Bot、Automation/Webhook）。**严禁将具体下游业务逻辑（如发票抬头、报销分类、餐票口径等）耦合进插件代码**，具体业务处理完全交由被唤醒的 Bot 负责。
- **Public 开源脱敏红线**：严禁在代码、默认配置、文档、测试夹具或提交历史中写入任何个人真实路径、公司名、真实邮箱地址、IMAP 授权码、密钥、令牌或真实邮件样本。
- 严禁批量/递归删除文件或目录，测试产物保留在 `.test-artifacts/`，不得自动递归清理。
- `CONTEXT.md` 仅维护领域术语表；架构权衡写入 `docs/adr/`；验证证据写入 `docs/VERIFICATION.md`。
- 保持零外部运行依赖与最小插件权限（仅 `secrets:own`、`storage:own`、`notifications:show`，严禁申请 `workspace:create`、`workspace:write`、`agent:launch`）。
- 移植自 `dengsixue-stack/mail-trigger`（MIT License）的模块放在 `src/mail/` 并保留原作者 MIT 版权头。
- 本地验证必须跑通：`orca plugin validate .`、`orca plugin check .`、`orca plugin test .`。
