# GitHubDevMCP V3.1

面向 ChatGPT 和 Gemini 的自托管 GitHub MCP 开发连接器。基于 Cloudflare Workers，无需常驻本地开发代理即可在支持远程 MCP 的 AI 客户端中阅读、分析、编辑和提交 GitHub 源码。

**Self-hosted GitHub MCP for ChatGPT and Gemini.** AST navigation, atomic Git edits, repository maps, and server-side source import.

## 能力

| 工具 | 功能 |
| --- | --- |
| GitHub 官方 MCP 工具代理 | 仓库、Issue、PR 等上游工具（实际可用范围取决于 PAT 和上游工具配置） |
| `v2_read_file` / `v2_search_repository` | 固定 commit 分页读取、多关键词搜索、目录浏览 |
| `v2_commit_files` / `v2_verify_commit` | 原子提交、精确替换、预演和提交校验 |
| `v2_upload` | 分块上传文本与二进制 |
| `v3_code_outline` | Tree-sitter AST 大纲和符号导航 |
| `v3_repo_map` | 基于 Aider 思路的仓库地图 |
| `v3_structured_edit` | 绑定 Blob SHA 的结构化编辑和语法回归检查 |
| `v3_import_repository` | 服务端直接搬运公开上游源码、断点续传、来源记录、原子发布 |

V3.1 的源码导入在服务器端搬运 Git Blob，无需 AI 逐字复述源文件。导入公开项目时仍需核对其许可证和再分发义务。工具不代替真实运行测试，也不绕过 GitHub 权限。

## 快速开始

需要 Node.js 22+、GitHub 账号、Cloudflare 账号，以及支持自定义远程 MCP 的客户端。

```bash
git clone https://github.com/cocochino99/GitHubDevMCP.git
cd GitHubDevMCP
npm ci
```

Gemini：运行 `npm run setup`，按提示部署及连接。

ChatGPT：按 [部署指南](docs/DEPLOYMENT.md#chatgpt) 创建自己的 Worker、设置 Secret、配置远程 MCP。

连接后可以先让 AI 在你自己的测试仓库执行只读目录浏览，然后尝试 `dry_run` 和一次小型提交。不要使用生产仓库作为首次写入测试。

## 文档

- [独立部署指南](docs/DEPLOYMENT.md)
- [工具协议](docs/TOOLS.md)
- [V3 架构](docs/V3_ARCHITECTURE.md)
- [V3.1 源码直传](docs/V31_SOURCE_IMPORT.md)
- [上游来源与许可证](docs/UPSTREAMS.md)
- [安全说明](SECURITY.md)

## 开发与验证

```bash
npm run typecheck
npm test
npx playwright-core install chromium
npm run check
```

本公开快照保留 V3.1 生产源码、依赖锁文件、通用测试及第三方许可，移除了个人部署地址和内部生产验收脚本。公开版尚需独立部署和 CI 验证。

## 许可与致谢

MIT，保留原作者 hrygo 的版权声明及上游许可证。源自 hrygo 的 Gemini GitHub MCP Proxy，并结合 GitHub 官方 MCP、Octokit、Tree-sitter、Aider 等成熟项目。详细来源、移植与适配范围见 [上游清单](docs/UPSTREAMS.md) 与 [第三方许可证](licenses/)。

每位用户自行部署、使用自己的凭据。不要共享已经授权的 Worker 或将 PAT、PIN、签名密钥写入源码。
