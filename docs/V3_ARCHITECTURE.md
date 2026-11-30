# GitHubDevMCP V3.0 架构、WASM 兼容性与统一符号规范

## 1. 开源技术调研与裁决（2026-11-30，固定提交核查）

| 开源项目 | 固定提交 / 版本 | 许可证 | 裁决 | 源码核查依据与采用范围 |
| --- | --- | --- | --- | --- |
| [tree-sitter/tree-sitter](https://github.com/tree-sitter/tree-sitter) (`web-tree-sitter` 0.27.2) | `b5c74b4d907e2b9b8fdc88f914d7abe9144486a1` | MIT | **DIRECT_USE** | 运行 `Parser.init({ instantiateWasm })` 注入 wrangler `CompiledWasm` 预编译的核心模块，并用 `Language.loadSync(WebAssembly.Module)` 加载语法。五个 grammar 由官方 npm 包固定：tree-sitter-python 0.25.0 (ABI 15)、tree-sitter-javascript 0.25.0 (ABI 15)、tree-sitter-typescript 0.23.2 (ABI 14，含 tsx)、tree-sitter-rust 0.24.0 (ABI 14)。解析后强制 `Parser.delete()` / `Tree.delete()` / `Query.delete()`，`/health` 暴露 created==released 计数器。 |
| [ast-grep/ast-grep](https://github.com/ast-grep/ast-grep) (`@ast-grep/wasm`) | `57c4bef6ade910580e43caf04979def503bb4dde` | MIT | **DEFER** | 核查 `crates/wasm/src/lib.rs`、`crates/wasm/src/wasm_lang.rs`：`registerDynamicLanguage` 仅接收 `libraryPath: string` 并调用 `ts::Language::load_path(parser_path).await?`，不支持传入预编译 `WebAssembly.Module`。在 Cloudflare Workers (`workerd`) 中受动态 WASM 编译/文件系统限制，暂不引入，改用 Tree-sitter Query 与结构化选择器。 |
| [Aider-AI/aider](https://github.com/Aider-AI/aider) | `5dc9490bb35f9729ef2c95d00a19ccd30c26339c` | Apache-2.0 | **PORT** | 核查 `aider/repomap.py`（`get_tags_raw`、`get_ranked_tags`、标识符权重与个性化 PageRank）及 `editblock_coder.py`。完整移植 RepoMap 图构建、标识符乘数（关键词 `*10`、长蛇形/驼峰 `*10`、`_private *0.1`、多定义 `*0.1`、`sqrt(num_refs)`）及纯 TypeScript 个性化 PageRank 至 `src/v3/repomap.ts`，并移植多语言 `.scm` 标签查询至 `src/v3/queries.ts`。 |
| [scip-code/scip](https://github.com/scip-code/scip) | `9817180997026663a9d8a4e700867155574c86a9` | Apache-2.0 | **ADAPT** | 核查 `scip.proto` 的 `PositionEncoding`（UTF-8/UTF-16）、`SymbolRole` 位掩码、`SymbolInformation`、`Occurrence` 与 `enclosing_range`。采用其统一符号与范围数据模型至 `src/v3/types.ts`；本轮不部署常驻 SCIP 服务，并严格区分语法级/启发式结果与真正语义索引器结果。 |
| [BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep) | `3e85c6c148fdce38a99ceeb9d2780dc7b03b4a4f` | MIT / Unlicense | **ADAPT** | 复用上下文窗口合并策略（`context_lines` 0–5 行、相邻/重叠命中合并为统一 hunk、文件边界与 CRLF/Unicode 保护），实现于 `src/v2/files.ts`。 |
| [kpdecker/jsdiff](https://github.com/kpdecker/jsdiff) (`diff`) | `9.0.0` (`7aac04a`) | BSD-3-Clause | **KEEP / DIRECT_USE** | 继续复用 `parsePatch`/`applyPatch`，并直接调用 `createTwoFilesPatch` 生成 `dry_run` 预演的紧凑 unified diff 与增删行统计。 |
| `lru-cache` / `p-limit` / `@octokit/rest` / `zod` | 见 `package.json` | BlueOak-1.0.0 / MIT | **KEEP** | 保留全部 V2.1 成熟基础设施；`src/v3/index-cache.ts` 直接复用凭据隔离的 `ObjectCache`。 |
| [sourcegraph/zoekt](https://github.com/sourcegraph/zoekt) | `04fdd8c` | Apache-2.0 | **DEFER** | 需常驻 Go 索引服务与独立存储，不符合 Cloudflare Workers 免费环境零外部收费服务约束。 |

## 2. Cloudflare Workers 免费环境兼容与 WASM 边界

根据 [Cloudflare Workers Limits 官方文档](https://developers.cloudflare.com/workers/platform/limits/)（2026-09-04 更新，2026-11 实测确认）：
- **Worker 包体上限**：Free 与 Paid 统一为 **64 MiB 未压缩**（原 3 MiB gzip 上限已取消）。
- **CPU 时间上限**：Workers Free 仍为 **10 ms / HTTP 请求**（最核心约束）。
- **内存上限**：**128 MB**；**子请求上限**：**50 / 请求**；**并发外连**：**6**。

### 实测资源包络（2026-11-30，workerd 与线上部署）

| 项目 | 实测值 | 备注 |
| --- | --- | --- |
| 包体 | 6,256.88 KiB 未压缩 / gzip 839.61 KiB | 官方取消 gzip 上限，只计 64 MiB 未压缩包体 |
| Worker 启动 | 66 ms（staging）/ 54 ms（production） | `wrangler deploy` 实测 |
| 91 KB TypeScript（1,200 函数） | 54 ms 端到端，400 符号后截断 | workerd 探针 |
| 22 KB TypeScript（1,211 行） | 12–20 ms | 冷 grammar 首次实例化约 250 ms 一次 |
| 大型 Python / Rust / TSX | 均 < 5 s 测试上限，实测 10–60 ms 量级 | 见 `test/wasm-workerd.test.mjs` |
| RepoMap 30 文件 | 2,105 ms、4 个 API 请求、10 KB 响应 | 解析 41 个候选文件 + PageRank |
| 缓存命中 | 第二次大纲 0 个额外 Blob 请求 | 同一 Blob SHA + 语言 + grammar 版本 |

**计划门槛（必须诚实披露）**：官方 Free 计划单请求 CPU 仅 **10 ms**，Paid 默认 **30 s**。上表的大文件与 RepoMap 场景明显超出 Free 的 10 ms；这类调用在 Free 计划会返回 **1102 exceededCpu**。V3 的边界策略是"小文件按需解析 + 不可变 Blob 缓存"，而不是把大文件解析包装成免费可用。若连接器运行在 Free 计划，请把 `v3_code_outline` / `v3_repo_map` 限制在单文件 32 KB 以内；需要 1 MiB 上限与全目录 RepoMap 时必须使用 Paid 计划。本轮未升级套餐，也未读取账号计费信息。

工程应对策略（含 V3.0.1 稳定性加固）：
1. **按需加载与字节预算分页**：单文件结构提取上限 1 MiB（`V3_MAX_OUTLINE_BYTES`），单次 RepoMap / 符号导航最多扫描 30 个源码文件。V3.0.1 新增累计解析字节预算（冷缓存初始实验值 `V3_PAGE_PARSE_BYTES = 384 KiB`，热缓存 `V3_PAGE_CACHED_BYTES = 2 MiB`）；单文件超预算但 ≤1 MiB 时独立成页放行，保证游标始终推进、绝不永久跳过文件。分页严格按字典序路径绑定同一 `commit_sha`，关键词与 PageRank 仅作页内排序，消除关键词预排序与字典序游标混用导致的漏扫。
2. **AST 引用图替代全文重复扫描**：`parser.ts` 在一次 AST 遍历中缓存 `@ref.name` 频次（每文件上限 200 标识符）于 `FileOutline.references`（对外大纲响应剥离），`repomap.ts` 直接基于 AST 引用与静态导入构建 Aider 关系图（`reference_graph_tier: "syntax_calls_and_static_imports"`），热缓存命中时零 Blob 下载且零全文 `indexOf` 重扫。
3. **不可变 Blob SHA 增量缓存**：结构化大纲 JSON（不含 WASM `Parser`/`Tree` 或源码正文）缓存于 `ObjectCache`，键为 `tokenFingerprint | owner/repo | v3_outline | blob_sha | language | backend | grammar_version | query_version`（V3.0.1 升至 `v3.0.1-tree-sitter-wasm-1` 自动隔离旧缓存），TTL 5 分钟；任何文件修改自动产生新 Blob SHA 实现零延迟失效。
4. **WASM 预编译接入与实测边界**：`wrangler.jsonc` 的 `CompiledWasm` 规则把 `src/v3/wasm/*.wasm` 变成 `WebAssembly.Module`，`src/v3/wasm-bootstrap.ts` 在模块求值时注册全部语法，`src/v3/wasm-loader.ts` 懒初始化核心运行时。构建产物 6,256 KiB / gzip 839 KiB，低于 Workers 包体上限；单次解析实测：91 KB TypeScript 54 ms、22 KB TypeScript 12–20 ms、大型 Python/TS 冷启动 250 ms 内含首次 grammar 实例化。语法版本与 SHA-256 固定于 `src/v3/wasm-manifest.json`，构建前由 `scripts/vendor-wasm.mjs` 校验后才写入包体。
5. **不再保留启发式解析回退**：真实语法可用后，`parsePythonFallback` / `parseJsTsFallback` / `parseRustFallback`、花括号扫描、缩进块推断与自研定界符诊断全部删除。语法缺失时返回 `parser_unavailable` 明确失败，绝不把词法猜测冒充 AST。全部 AST 结论来自 Tree-sitter Query 捕获 + 语法树上下文（作用域、嵌套深度、签名、装饰器/导出范围）；V3.0.1 补齐 TS/JS 顶层 `const` / `export const` / 多声明 / 解构 / 类型标注 / JSX-TSX 识别并安全限定多声明编辑范围。
6. **结构化编辑发布前门禁**：V3.0.1 将诊断回归判定升级为行偏移感知的多重集差分（识别旧错消失+新错引入与 40 条诊断截断不确定性 `syntax_check_uncertain`），并将 `expectedBlobShas` 一致性校验前移至 `commitFiles` 的 `prepareTransaction` 之后、任何远端 GitHub 写入之前。

## 3. 统一符号、范围与置信度分级规范

1. **双编码位置语义（`SourcePosition`）**：同时输出 `line`（1-based）、`column_utf16`（0-based UTF-16 code units，兼容 JS/LSP）、`column_utf8`（0-based UTF-8 bytes，兼容 Tree-sitter/Rust）与 `byte_offset`（文件起始 UTF-8 字节偏移，可直接回传给 `v2_read_file`）。
2. **四级分辨率诚实分级（`ResolutionTier`）**：
   - `syntax_definition`：语法结构/AST 确认的定义节点。
   - `static_import`：可静态提取的导入/导出声明。
   - `heuristic_candidate_reference`：基于标识符、作用域或调用形态推断的候选引用。
   - `semantic_verified`：仅保留给语言专用语义索引器（如 `scip-python` / `rust-analyzer`），语法级分析永不输出此级别。
3. **动态语言不确定性披露**：`v3_code_outline(action="navigate")` 明确附带 `dynamic_uncertainty`，说明 Python 动态分发/`getattr`/依赖注入、JS/TS 动态属性/`Proxy` 与 Rust 宏展开/`dyn Trait` 无法由纯语法分析完备覆盖。
4. **单一写入事务路径**：`v3_structured_edit` 绝不建立第二套 Git 写入引擎——定位并校验 `expected_head_sha`、`expected_blob_sha`、作用域与 `expected_matches` 后，生成绑定原始 Blob SHA 的位置精确 unified patch，交给 `v2_commit_files` 执行 `dry_run` 或原子 CAS 提交；提交后的新 Blob SHA 必须等于语法检查时使用的文本 SHA。
