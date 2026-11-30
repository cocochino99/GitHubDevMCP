# 安全说明

GitHubDevMCP 是单用户、自托管的 GitHub MCP 代理。每位使用者须部署自己的 Worker，并使用自己的 GitHub PAT。OAuth 授权成功的客户端可调用该 PAT 所允许的工具，不能把同一实例当作多租户共享服务。

- 优先使用细粒度 PAT，限定目标仓库、权限和有效期。
- 仅通过 Cloudflare Secret 保存 GITHUB_PAT、ADMIN_PIN、SIGNING_SECRET；不要提交 .dev.vars、.env 或凭据。
- 授权前核对 Worker 域名。不要把 PIN 或 PAT 发给其他人或聊天模型。
- 先在测试仓库验证写入；使用 dry_run 和 expected HEAD/Blob SHA 防止误覆盖。
- 若疑似泄漏，撤销 GitHub PAT，轮换签名密钥和 PIN，重新授权客户端。仅改变 PIN 不会撤销已经签发的会话。
- 导入上游源码前检查其许可证。公开可读不自动意味着允许再分发。
- 如发现安全问题，请先通过 GitHub 的私密漏洞报告（若已启用）或其他私下渠道联系维护者，不要在公开 Issue 中粘贴可用凭据或敏感信息。

上游安全设计说明：[docs/upstream-v1/SECURITY.md](docs/upstream-v1/SECURITY.md)。
