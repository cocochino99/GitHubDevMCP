# 开源选型与许可证（V2.1，2026-11-30）

每个项目都用 GitHub API/Git 获取固定提交的源码、测试与许可证后再裁决；运行时包由 lockfile 固定。许可证全文在 [licenses/](../licenses)。裁决含义：

- **DIRECT_USE**：作为运行时依赖直接调用。
- **PORT**：把具体实现移植进 V2 源码并注明来源。
- **ADAPT**：采用其设计或算法思路，按 Workers 约束重写。
- **KEEP**：沿用 V2 已采用的上游行为或源码快照，不重复改造。
- **DEFER**：不引入运行时，记录原因与后续设计。

## 运行时直接依赖

| 包 | 版本 | 许可 | 裁决 | 采用范围 |
| --- | --- | --- | --- | --- |
| `web-tree-sitter` | 0.27.2 | MIT | DIRECT_USE | Tree-sitter 官方 WebAssembly 运行时；`Parser.init({ instantiateWasm })` + `Language.loadSync(WebAssembly.Module)`，不 fetch、不 base64、不运行时编译。 |
| `p-limit` | 7.3.3 | MIT | DIRECT_USE | 搜索批次并发与 Blob 上传并发；16 KiB 包体，无 Node 内置依赖。 |
| `lru-cache` | 11.5.4 | BlueOak-1.0.0 | DIRECT_USE | Worker 隔离内的字节上限 LRU、TTL 与 `dispose` 统计；使用 browser 导出路径，dry-run 产物不含 `node:diagnostics_channel`。 |
| `diff` (jsdiff) | 9.0.0 | BSD-3-Clause | KEEP | `parsePatch`/`applyPatch` 与零 fuzz 精确上下文；新增冲突诊断与 `replacements` 顺序编辑。 |
| `@octokit/rest` | 22.0.1 | MIT | KEEP | REST/GraphQL 与 Workers `fetch`；新增 raw Blob、树大小守卫与请求预算。 |
| `zod` | 4.6.7 | MIT | KEEP | 输入校验与工具 JSON Schema。 |

`p-limit` 的依赖 `yocto-queue` 1.2.1（MIT）许可证同样归仓。V3.0 包体 6,256 KiB / gzip 839 KiB（build 实测，含 5 个 grammar + 核心运行时），远低于 Workers 限制。

语法来源（构建时由 `scripts/vendor-wasm.mjs` 复制并校验 SHA-256，许可证复制到 `licenses/`）：

| 语法 | 版本 | ABI | 字节 | SHA-256 前缀 |
| --- | --- | --- | ---: | --- |
| tree-sitter(核心) | 0.27.2 | — | 210,688 | `488beeff7adb7fd7` |
| tree-sitter-python | 0.25.0 | 15 | 457,883 | `16108b50df4ee9a3` |
| tree-sitter-javascript | 0.25.0 | 15 | 411,770 | `5fb488d0cabb4775` |
| tree-sitter-typescript | 0.23.2 | 14 | 1,413,849 | `778025db5a8be0e7` |
| tree-sitter-tsx | 0.23.2 | 14 | 1,445,638 | `79e5da75ea62855a` |
| tree-sitter-rust | 0.24.0 | 14 | 1,102,547 | `f65f354215611fd9` |

## 上游源码研究

| 源码快照 | 许可 | 裁决 | 研究与采用边界 |
| --- | --- | --- | --- |
| [sindresorhus/p-limit a8a6fbe](https://github.com/sindresorhus/p-limit/tree/a8a6fbec4e0e866d6d779b10889bb4f5567e70eb)（npm 7.3.3） | MIT | DIRECT_USE | 检查 `index.js` 的队列、并发数与 `queueMicrotask` 行为；仅用纯 Promise 并发，不使用 Node 专属能力。 |
| [sindresorhus/p-queue 7f272ab](https://github.com/sindresorhus/p-queue/tree/7f272ab5ff2254c0dc2537b7977e88ede1cd55e8)（npm 10.0.0） | MIT | DEFER | 源码含优先级队列、速率限制、超时与可选 `async_hooks`。V2 只需固定并发，p-limit 包体约为其 1/6，故不引入；许可证仍归仓。 |
| [isaacs/node-lru-cache 2056b03](https://github.com/isaacs/node-lru-cache/tree/2056b03da35a12d3a234ce1984202de6e3cadbf3)（npm 11.5.4） | BlueOak-1.0.0 | DIRECT_USE | 检查 `dist/esm/browser/*` 与 `sizeCalculation`/`dispose`/TTL 语义；按不可变 SHA 缓存 Blob/树/提交，上限 32 MiB。 |
| [Aider-AI/aider 5dc9490](https://github.com/Aider-AI/aider/tree/5dc9490bb35f9729ef2c95d00a19ccd30c26339c) | Apache-2.0 | ADAPT | 阅读 `aider/coders/editblock_coder.py`、`patch_coder.py`、`tests/basic/test_editblock.py`。仅移植“失败后展示最相近的真实行 / 已应用提示”的诊断思路与多编辑顺序执行语义；不采用其模糊/缩进匹配，当前源码本身也在模糊匹配前返回。 |
| [sourcegraph/zoekt 04fdd8c](https://github.com/sourcegraph/zoekt/tree/04fdd8c03837bb4bc5f4b725da751d6fa4d8cad0) | Apache-2.0 | DEFER | 阅读 `doc/design.md`、`doc/indexing.md`、`doc/query_syntax.md`。位置三元组索引约为语料 3 倍，需要常驻 Go 服务与 SSD；未启用付费存储。V2.1 改用 GitHub 树 + GraphQL 批量 Blob，后续可在 Durable Object SQLite 上评估增量索引。 |
| [tree-sitter/tree-sitter b5c74b4](https://github.com/tree-sitter/tree-sitter/tree/b5c74b4d907e2b9b8fdc88f914d7abe9144486a1)（web-tree-sitter 0.27.2） | MIT | DIRECT_USE | 重新核查 `lib/binding_web/src/{parser,language,query}.ts` 与 README：`Language.loadSync` 接受预编译 `WebAssembly.Module`，`Parser.init` 支持 `instantiateWasm` 钩子。语法采用官方 npm 包内的 .wasm（ABI 14/15），固定版本与 SHA-256 见 `src/v3/wasm-manifest.json`。旧结论（DEFER）已被实测推翻：真实 workerd 中 91 KB TypeScript 解析 54 ms，包体 gzip 839 KiB。 |
| [kpdecker/jsdiff 7aac04a](https://github.com/kpdecker/jsdiff/tree/7aac04ae161c290e5b025ac9b056de24e086d0f0) | BSD-3-Clause | KEEP | `src/patch/{parse,apply}.ts` 与换行测试；零 fuzz 精确上下文，新增 hunk 级诊断。 |
| [octokit/rest.js 8537cf4](https://github.com/octokit/rest.js/tree/8537cf478f5591a630d11140b99f91da987c264b) | MIT | KEEP | Core/REST 组合与 GraphQL；请求经 Worker `fetch`，新增 raw Blob 与尺寸/预算守卫。 |
| [github/github-mcp-server 1a3b6a7](https://github.com/github/github-mcp-server/tree/1a3b6a7a9151343200f3566ac24ea5db29f7319e) | MIT | KEEP | 官方工具留在上游运行；V2 只补充 Workerd 侧 Git 读写。 |
| [cloudflare/agents b271929](https://github.com/cloudflare/agents/tree/b27192958983a7f5c8ffcf42feccbe5adc4e99d4) | MIT | KEEP | 沿用 SQLite Durable Object + alarm 的暂存模式。 |
| [nemolize/remote-mcp-github 3be2cac](https://github.com/nemolize/remote-mcp-github/tree/3be2caccad3daa3d5bd4d2908d82a93d18724445) | MIT | PORT | `src/tools/files.ts` 的 Blob/树/提交组装；发布继续用 `updateRefs` 的 `beforeOid` CAS。V2.1 在事务层扩展链式编辑与内联 Blob。 |
| [XaviACLM/mcp-filestore fb0efee](https://github.com/XaviACLM/mcp-filestore/tree/fb0efeedef5fea381269355f31aee01ca36edc22) | MIT | KEEP | 精确旧文本替换语义；V2.1 增加 `replacements` 数组与失败诊断，仍不做模糊匹配。 |

## V2.1 关键裁决说明

- **搜索调度**：并发由 `p-limit` 管理；GraphQL 每批 10 个 Blob、并发 2 批、失败重试一次，仍失败则逐个 REST raw Blob 回退并记录原因。30 文件页实测 10 个 GitHub 请求（含 2 个大文件 REST）；V2.0 同任务的 3 页共 42 个请求。
- **对象缓存**：`lru-cache` 以 `token SHA-256 指纹 + owner/repo + 不可变对象 SHA` 为键，只在 Worker 内存中保存 Blob/树/提交；TTL 5 分钟、元数据 60 秒、总量 32 MiB。分支 HEAD 永不缓存。缓存命中不绕过连接器 Bearer 校验。
- **提交事务**：文本改动以 `createTree.content` 内联（真实 GitHub 验证：`content` 与 `sha` 不能同时出现），单次最多 512 KiB；超出或二进制走 `createBlob`。提交后重新读取远端提交、分支 HEAD 与可达性。
- **V2.1 历史裁决（已被 V3 Tree-sitter 实现更新）**：两者都不进入运行时；原因分别是 CPU/WASM 成本与常驻索引/存储成本。保留可复现的源码与许可证记录，避免以后重复调研。

## 研究环境与复现

调研日期 2026-11-30；使用 GitHub API 固定提交读取源码、测试目录与许可证；npm 包用 `npm pack` 解包检查 `package.json`、导出映射与实际源码。复现命令：`npm view <pkg> version license engines`、`npm pack <pkg>@<version>`，以及 GitHub `git/trees/<sha>?recursive=1` 列出测试文件。

私有部署验收记录不随公开源码分发。

## Batch 69 权限调查

- [GitHub 官方 MCP 固定源码](https://github.com/github/github-mcp-server/blob/1a3b6a7a9151343200f3566ac24ea5db29f7319e/pkg/github/repositories.go#L1680-L1850)：PushFiles 使用 CreateTree、CreateCommit、UpdateRef(force=false)。ADAPT 其按阶段报告错误思路；不复制其无 beforeOid 的发布逻辑。许可证 MIT（已读取该固定提交的 LICENSE，Copyright (c) 2025 GitHub）。
- [Git GraphQL](https://docs.github.com/en/graphql/reference/git) updateRefs beforeOid 是精确 CAS；[Commit GraphQL](https://docs.github.com/en/graphql/reference/commits) createCommitOnBranch expectedHeadOid 支持文件增删，但不直接表达已有 Blob SHA、Git mode 和预验证树，暂不引入不透明降级。
- [REST refs](https://docs.github.com/en/rest/git/refs) 非 force 更新保证 fast-forward，不能等价于服务端 beforeOid（分支被回退时尤其重要）。KEEP 原 CAS。
- [REST trees](https://docs.github.com/en/rest/git/trees)、[REST 权限矩阵](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)、[REST 故障排查](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api)、[GraphQL 认证](https://docs.github.com/en/graphql/guides/forming-calls-with-graphql)；fine-grained、classic 与 GitHub App 可调用 GraphQL，但具体权限与策略仍须按实际凭据、端点测试。403 也可能为限流。

### Octokit 传输兼容性补强

固定 lockfile @octokit/request 10.0.19 / @octokit/core 7.0.8。读取 [request fetch-wrapper.ts](https://github.com/octokit/request.js/blob/v10.0.19/src/fetch-wrapper.ts) 实现：自定义 fetch 抛错会包装 RequestError(500)，并保留 cause；[core index.ts](https://github.com/octokit/core.js/blob/v7.0.8/src/index.ts) 支持 request hook。采用 KEEP + ADAPT：在 hook 边界恢复本项目已知 ToolError/GitHubRequestError，不引入依赖、不复制上游实现、不信任任意 cause 的 HTTP 状态；故障诊断辅助函数也能读取受信任 cause。新增独立无依赖 Node 回归测试与现有真实 workerd 集成断言。

## V3.0 开源选型升级（2026-11-30）

完整固定提交核查、Cloudflare Workers 64 MiB 未压缩 / 10 ms CPU 边界分析及统一符号规范见 [V3_ARCHITECTURE.md](V3_ARCHITECTURE.md)：

- **`tree-sitter/tree-sitter` (`b5c74b4`, MIT)** -> **ADAPT / DIRECT_USE**：确认 `Language.loadSync(WebAssembly.Module)` 适配 Workers 预编译模型；在 `src/v3/wasm-loader.ts` 实现可插拔预编译适配器与强制 `finally` `.delete()` 释放。待联网环境执行 `npm install web-tree-sitter` 与 `.wasm` 语法构建后启用 `backend: "tree_sitter_wasm"`；未加载前诚实标注 `structural_fallback`。
- **`ast-grep/ast-grep` (`57c4bef`, MIT)** -> **DEFER**：核查 `crates/wasm/src/wasm_lang.rs`，`registerDynamicLanguage` 仅支持 `ts::Language::load_path(parser_path)`，与 Workers 预编译 `WebAssembly.Module` 不兼容。
- **`Aider-AI/aider` (`5dc9490`, Apache-2.0)** -> **PORT**：移植 `aider/repomap.py` 标识符权重、图构建与个性化 PageRank 至 `src/v3/repomap.ts`，移植 `.scm` 标签查询至 `src/v3/queries.ts`。
- **`scip-code/scip` (`9817180`, Apache-2.0)** -> **ADAPT**：采用 `scip.proto` 的 `PositionEncoding`、`SymbolRole`、`enclosing_range` 模型至 `src/v3/types.ts`，严格区分语法定义、静态导入、启发式候选引用与语义索引器引用。
- **`BurntSushi/ripgrep` (`3e85c6c`, MIT/Unlicense)** -> **ADAPT**：采用上下文窗口合并逻辑至 `src/v2/files.ts`。
- **`kpdecker/jsdiff` (`diff` 9.0.0, BSD-3-Clause)** -> **KEEP / DIRECT_USE**：新增复用 `createTwoFilesPatch` 生成 `dry_run` 紧凑 unified diff。

