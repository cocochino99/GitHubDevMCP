# 独立部署指南

## 准备

1. 安装 Git 和 Node.js 22+（推荐使用与 CI 一致的 Node.js 24）。
2. 注册 Cloudflare 账号，启用自己的 workers.dev 子域。
3. 在 [GitHub PAT 设置](https://github.com/settings/personal-access-tokens/new) 创建细粒度 PAT。仅选择需要操作的仓库。只读使用时 Contents 设为 Read；需要提交时设为 Read and write。其他权限按需添加，例如 Issues、Pull requests、Actions。编辑工作流需要对应 Workflows 权限。
4. 克隆本公开仓库，运行 `npm ci`。WASM 构建依赖由安装脚本收取、校验，不需要手动复制二进制。

不要把 PAT 发送给 AI 或他人。Cloudflare Secret 是运行时凭据存储位置。

## Gemini

在仓库根目录运行：

```bash
npm run setup
```

按交互提示完成 Cloudflare 登录、GitHub PAT 输入、Worker 部署。程序会输出自己的 MCP URL 和授权所需信息。根据当前 Gemini 客户端提供的自定义 MCP 入口，填写 MCP URL（以 /mcp 结尾）并完成 OAuth 授权。客户端是否开放该入口取决于账号、平台与版本。

验证：

```bash
npm run verify
```

原始 Gemini 接入、故障排查与授权机制可参考 [上游中文说明](upstream-v1/README.zh.md) 与 [排障文档](upstream-v1/TROUBLESHOOTING.md)。其中旧版本安装包、发布流程不适用于本仓库。

## ChatGPT

使用同一套源码的独立 chatgpt 环境。

1. 编辑本地 `wrangler.jsonc`，在 env.chatgpt.vars.CHATGPT_ISSUER 填写你的真实 Worker HTTPS origin（没有 /mcp 和尾部斜杠），例如 `https://githubdevmcp-chatgpt.YOUR-SUBDOMAIN.workers.dev`。如改变 Worker 名称，issuer 也要一致。
2. 登录并部署：

```bash
npx wrangler login
npm run wasm:vendor
npx wrangler deploy --env chatgpt
```

3. 给该环境设置独立 Secret。下面命令会提示输入值：

```bash
npx wrangler secret put GITHUB_PAT --env chatgpt
npx wrangler secret put ADMIN_PIN --env chatgpt
npx wrangler secret put SIGNING_SECRET --env chatgpt
```

ADMIN_PIN 使用自己生成的 12–64 位随机数字。SIGNING_SECRET 使用密码管理器生成的高熵随机字符串，例如 48 随机字节编码成十六进制。不要复用其他部署的 Secret。

4. 访问自己 Worker 的 /health 检查状态；确认 /mcp 未授权请求被拒绝。
5. 在支持自定义远程 MCP 的 ChatGPT 账户中创建连接，服务器 URL 填写自己的 `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/mcp`，使用 OAuth。按客户端提供的 OAuth 配置方式连接，若支持 CIMD 则采用该方式，默认范围 github:access 和 offline_access。核对授权页域名后输入自己的 PIN。不要向客户端聊天窗口输入 PAT。
6. 刷新工具，在新对话中选择该连接器，先执行只读仓库查询。确认返回的是自己的 GitHub 账号授权范围。

实际界面及支持范围取决于客户端和账号。此仓库不会自动在任何 ChatGPT/Gemini 账户中安装插件。

## 使用示例

- “在我的测试仓库中列出 src 目录，固定当前提交并检查主要模块。”
- “使用 AST 大纲查找指定函数，先 dry_run，确认变更后按当前 HEAD 提交。”
- “先预览公开上游仓库的源码导入计划和许可证；确认目标分支与目标目录后分批导入，最后验证并发布。”

写入工具要求当前 HEAD、Blob SHA 或导入任务状态。遇到冲突应重新读取并检查，不应强行覆盖。

## 安全、费用与限制

这是单用户自托管代理，所有 GitHub 操作最终使用该部署的 PAT。不要把授权会话、PIN 或自己的 Worker URL 当作多人共享服务。Cloudflare 和 GitHub 存在请求、CPU、权限等限制，较大的仓库或导入任务可能需要调整服务计划或分批执行。客户端的授权与工具调用额度也由客户端决定。

参考：[Cloudflare Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)、[GitHub PAT 权限](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)、[安全说明](../SECURITY.md)。
