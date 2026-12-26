# orca-imap-router

面向 [Orca](https://github.com/stablyai/orca) 的通用 IMAP 邮件路由、本地自动归档与 Bot 触发插件（`worker-panel` 架构，零外部运行依赖，MIT License）。

## 核心定位
- **通用、领域无关**：只负责安全只读监听 IMAP 邮箱（支持 163/126/QQ 等国内邮箱 RFC 2971 `ID` 握手与中文文件夹）、按灵活规则筛选邮件、将邮件内容与附件持久化落盘，并按配置唤起指定的 Orca Bot 或发送通知。
- **下游解耦**：具体邮件内容的业务处理（如文档整理、票据分类、工单录入等）完全交由用户配置的下游 Bot 负责，插件本身不耦合任何特定业务规则。
- **最小权限与安全设计**：仅申请 `secrets:own`、`storage:own`、`notifications:show`；系统钥匙串存储授权码；全程只读拉取（`EXAMINE` + `BODY.PEEK[]`）；归档路径防穿越与 Zip Slip 校验；传给 Bot 的外部邮件内容使用 `<untrusted_email_data>` 围栏隔离。

## 本地验证

```bash
orca plugin validate .
orca plugin check .
orca plugin test .
```

## 开源致谢
`src/mail/` 下的 IMAP/MIME 底层通信与解析模块计划参考并选择性移植自 [dengsixue-stack/mail-trigger](https://github.com/dengsixue-stack/mail-trigger)（v0.3.3，MIT License），详见 [LICENSE](LICENSE)。
