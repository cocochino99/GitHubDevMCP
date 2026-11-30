# 工具协议（V2.1）

五个工具名称、原有必填字段、原有返回字段与错误码保持兼容。V2.1 只新增可选参数与附加结果字段；Gemini 即使缓存旧 Schema，旧参数仍可正常调用。

## 读取与搜索

`owner`、`repo`、`path` 分别输入。读取可指定 `ref` 为分支、标签引用或完整 commit SHA，默认使用默认分支。首次可传 1 起算的 `start_line`，续页把返回的 `next_byte_offset` 填入下一次请求的 `byte_offset`，把首次返回的 `commit_sha` 填入 `ref`。保留 UTF-8 字符边界、BOM、LF 和 CRLF，长单行也能续读。文本上限 4 MiB，每页上限 250 行及 12 KiB，默认 80 行及 8 KiB。

V2.1 从 GitHub 以 `application/vnd.github.raw` 拉取 Blob，避免 base64/JSON 包装；同一 `ref` 的续页直接命中 Worker 内不可变对象缓存，实测第二页 0 个 GitHub 请求。返回新增 `stats`（`api_requests`、`cache` 命中/未命中/合并、`blob_downloads`）。

`v2_search_repository` 使用 `needle` 字面匹配，支持 `directory`、`suffix`、`case_sensitive`、`after_path`、`max_files`（1–30）与 `include_excluded`。续页把返回的 `next_after_path` 填入 `after_path`，把 `commit_sha` 填入 `ref`。非默认分支同样支持。

每页默认扫描 12 个文件，最多 30 个；单页候选总字节预算 2 MiB，超出时通过 `page_limited_by: "bytes"` 与 `next_after_path` 明确续页。默认跳过并在 `omitted` 中报告：

- 目录片段：`node_modules`、`dist`、`build`、`out`、`target`、`coverage`、`.venv`、`__pycache__`、`.yarn` 等（`reason: "excluded_path"`）。
- 文件名：锁文件、`*.min.*`、`*.map`（`reason: "excluded_name"`）。
- 二进制扩展：图片、字体、压缩包、可执行文件、数据库、模型权重等（`reason: "binary"`）。
- 超过 1 MiB 的文件（`reason: "file_size"`）；读取/解析失败（`not_text`、`integrity`、`fetch_error`、`request_limit`）。

显式搜索方式：`include_excluded: true` 关闭目录与文件名过滤；或把 `directory` 指向被排除的子树（例如 `node_modules`、`dist`），此时该子树内不再应用目录/文件名过滤。二进制与 1 MiB 上限仍生效，避免无收益下载。

小文件（≤256 KiB）按每批 10 个走 GraphQL `Blob.text`，并发 2 批；批次失败自动重试一次，仍失败则逐文件 raw Blob 回退并记录原因。大文件（≤1 MiB）直接 raw Blob 并发读取。相同 Blob SHA 只下载一次。返回匹配行号、字符列号与前三条片段，`matched_lines` 为命中行数。`omitted_total` 统计所有跳过项，`omitted` 最多列出 50 条；不会静默跳过候选文件。

递归树超过 4 MiB 或条目过多、或 GitHub 标记 `truncated` 时返回 `tree_too_large`/`tree_truncated`，提示缩小 `directory`，不伪造完整结果。

## 原子提交

使用未加 `refs/heads/` 的 `branch`、原分支头 `expected_head_sha`、`message` 和 1–32 个 `operations`。目标路径不能互相嵌套；同一路径可在事务内链式编辑。已有路径提供准确 `expected_blob_sha`，新路径用 `absent`；链式后续操作使用 `pending`（或当前暂存 Blob SHA）。所有操作以同一旧树为基准，分支 HEAD CAS 与旧文本精确匹配不变。

| 操作 | 字段与行为 |
| --- | --- |
| `patch` | 单文件统一 diff，最多 32 个 hunk；零 fuzz。文件不存在且 `expected_blob_sha: "absent"` 时创建新文本文件。冲突返回 `patch_conflict` 及 `hunk_index`、`hunk_header`、`nearest_lines`、`already_applied`。 |
| `replace` | 字面匹配 `old_text` 写入 `new_text`；`expected_occurrences` 默认 1。可改用 `replacements` 数组在同一操作内顺序执行多次精确替换。失败返回 `replace_count`、实际次数、相近行与 `already_applied`。 |
| `copy` | `from_path` 必填；默认需 `from_blob_sha`（旧树语义不变）。`from_transaction: true` 时复制本事务中较早操作产生的最终内容，此时省略 `from_blob_sha`/`from_commit_sha`；源必须已被本事务修改且未删除。 |
| `blob` | 使用同仓库现有 `blob_sha`，可选 `mode`；无需下载或上传内容。 |
| `upload` | 使用同 OAuth 客户端、同仓库的已封存 `upload_id`，可选 `mode`。 |
| `delete` | 使用既有目标 Blob 的准确 SHA；事务内删除后不可再编辑同一路径。 |

新内容由 Worker 计算 Git Blob SHA，同批相同内容只上传一次。文本改动总计 ≤512 KiB 时通过 `createTree.content` 一次内联创建（真实 GitHub 已验证），不再逐个 `createBlob`；超出部分或二进制内容走并发 `createBlob`。单文件上限 4 MiB，每批新内容共最多 16 MiB。

Git Database 创建树与提交后，先验证候选提交的父提交、树和文件 SHA；GitHub GraphQL `updateRefs` 以精确 `beforeOid` 发布。发布后重新读取远端提交、分支 HEAD，并确认分支可达。`publication` 表示发布确认状态，`verification` 含 `parent_verified`、`tree_verified`、`files_verified`、文件模式与 `verified`；`stats` 新增 `blobs_uploaded` 与 `inline_blobs`。

遇到 `publication_unknown`，先用候选提交 SHA 调用 `v2_verify_commit`；`head_conflict`、`blob_conflict`、`source_conflict` 时先重新读取 SHA。旧分支 SHA 重试不会产生覆盖提交。

## 分块上传

1. 发 `begin`，提供 `owner`、`repo`、总字节数和整文件 SHA-256 十六进制。
2. 用 `upload_id` 发从 0 起算的 `chunk`。每块可用标准有填充 `base64`，也可用 `text` 直接发送 UTF-8（省去 base64 膨胀）；最后一块可短。相同字节可重试，`status` 返回 `next_index` 与 `received_bytes`。
3. 用 `seal` 验证完整 SHA-256，然后将 `upload_id` 放入原子提交。上传从创建起一小时过期，由 Durable Object alarm 清理。

## 缓存与授权

- 仅缓存不可变对象：Blob SHA、Tree SHA、Commit SHA；分支 HEAD 与 `ref` 解析永不缓存。键包含配置凭据的 SHA-256 指纹、规范仓库名和对象 SHA，只在当前 Worker 隔离内存中，不写 KV/R2/Durable Object/日志。
- TTL 5 分钟（仓库元数据 60 秒），总量 32 MiB，单条目 4 MiB。缓存命中发生在连接器 OAuth Bearer 校验之后；撤销 GitHub 权限后最长 5 分钟内仍可能命中旧对象，之后重新读取 GitHub。
- 不把私有仓库源码写入任何公开缓存，也不跨仓库/跨凭据复用。

## 兼容性

- 五个工具名称、必填字段、原有响应字段与错误码保持；新增字段均可忽略。
- `max_files` 上限从 12 提升到 30，`operations` 上限从 12 提升到 32；旧客户端只传原范围仍有效。
- 官方 GitHub Remote MCP 工具继续由上游提供；V2 只在自己的五个 `tools/call` 上本地处理。
- 未改动 OAuth、DCR、PKCE、PIN、HTML 中转、签名密钥或 MCP 协议版本。工具新增可选参数在客户端刷新 `tools/list` 后可见，旧 Schema 不影响旧调用。

## 权限故障诊断（V2.1 后续）

错误额外返回 github_stage、github_method、github_path、github_status、github_auth_type（仅前缀推断）、github_headers（请求 ID、所需权限、scope、限流）、github_message、github_errors 与 github_failure_kind。仅返回允许字段，不返回认证头、请求体或 Octokit options。publish_rejected / publication_unknown 保留候选 SHA 和原始 GitHub 诊断；先验明候选可达性再重试。HTTP 200 GraphQL errors 不是成功。verified 要求候选提交匹配且分支包含候选。写入仍使用单次 updateRefs CAS；不会自动降级成逐文件或无精确 CAS 的 REST updateRef。

### 追加兼容性修复

Octokit 请求 hook 解包自定义 fetch 的可信 cause，REST 403 不再被 SDK 包装成 500 后丢失阶段。只有确定的 400/404/422 才尝试 inline Tree 的 Blob 回退；网络未知状态不盲目改走另一条写入路径。发布恢复仅在确证候选不可达或 HEAD 仍为原值时作拒绝/冲突裁决。v2_verify_commit 支持最多 MAX_OPERATIONS 个文件（当前 32，与提交一致）；同路径已修改后可用 pending 做 delete。验证错误附带脱敏 verification_error。

## V3.0 升级与 V2.2 完整纳入

现有 5 个 V2 工具名称、必填参数、原有返回字段与错误语义保持向后兼容，新增以下可选能力与 3 个扁平 V3 工具：

- **`v2_read_file`**：新增 `ranges`（`[{ start_line, end_line }]`，单次最多 16 段、总计 32 KiB，仅下载一次 Blob 并复用行偏移索引）与 `with_line_numbers`（保留原始 `text` 不变，附加 `numbered_text`）。V3.0.1 统一 V2 与 V3 的 `total_lines` 口径（空文件为 0，末尾 LF/CRLF 不产生幽灵行），单页读取同步返回 `total_lines`。
- **`v2_search_repository`**：新增 `needles`（最多 16 个字面量单遍同扫，返回每词计数 `needle_counts`/`needle_totals`）、`context_lines`（0–5 行 ripgrep 风格重叠/相邻上下文合并 `context_hunks`，零额外 Blob 下载）与 `list_only`（仅读 Git Tree 元数据、零正文下载，明确标记 `filtered`、`omitted`、`has_more` 与 `recursive`）。V3.0.1 修复 `list_only` 指定 `suffix` 时排除目录项占用分页容量，新增 `recursive: false` 支持大仓根目录非递归浏览；递归树超限时无 `suffix` 自动回退非递归并明确标注 `fallback_non_recursive: true`，带 `suffix` 时拒绝静默改写语义并返回 `direct_directories` 引导分层遍历。
- **`v2_commit_files`**：新增 `dry_run`（与真实提交共用 `prepareTransaction` 校验 HEAD、Blob SHA、上传内容与编辑前置条件；`dry_run=true` 时零 GitHub 写入、不消费上传会话，通过 `jsdiff` `createTwoFilesPatch` 返回预期旧/新 Blob SHA、增删行统计、紧凑 unified diff 与截断状态）。V3.0.1 支持内部 `expectedBlobShas` 发布前门禁。
- **`v3_code_outline`**：支持 `action: "outline"`（提取 Python/TS/TSX/JS/JSX/Rust 的函数、类、方法、参数签名、导入/导出、类型/接口、顶层 `const` 常量、作用域、嵌套、UTF-8/UTF-16 双编码精确范围及语法诊断，绑定 `commit_sha` + `blob_sha`，经凭据隔离的 Blob-SHA LRU 缓存；V3.0.1 新增向后兼容可选参数 `include_exports`、`compact_imports`、`max_symbols`）与 `action: "navigate"`（跨目录定位语法定义、静态导入与启发式候选引用，V3.0.1 增加累计解析字节预算与显式 `omitted`/`has_more`/`page_limited_by` 报告，明确附带 `resolution_taxonomy` 与 `dynamic_uncertainty`）。
- **`v3_repo_map`**：移植 Aider `RepoMap` 个性化 PageRank 算法，V3.0.1 强制按 `commit_sha` 绑定字典序路径确定性分页（关键词与 PageRank 仅作页内排序），基于 AST `@ref.name` + 静态导入构图（`reference_graph_tier: "syntax_calls_and_static_imports"`），实行冷/热缓存字节预算（384 KiB / 2 MiB）并显式返回 `inspected_files`、`parsed_files`、`cached_files`、`cold_parsed_bytes`、`omitted`、`has_more`、`next_after_path`、`page_limited_by`。
- **`v3_structured_edit`**：`mode: "search"` 按 `symbol_name`/`symbol_kind`/`enclosing_scope`/`contains_text` 返回真实 AST 匹配；`mode: "edit"` 的行为边界如下：
  - `expected_matches` 是**真实的多目标语义**：N 个匹配必须全部命中且源码范围互不重叠，随后一次性原子提交；数量不符返回 `structured_match_conflict` 与候选列表，重叠返回 `structured_overlap`，绝不只改第一个。
  - 编辑被转换为绑定 `expected_blob_sha` 的位置精确 unified patch，复用 `v2_commit_files` 事务引擎；V3.0.1 将 `expected_new_blob_sha` 门禁前移至任何远端 GitHub 对象创建与分支发布之前，不匹配立即零写入拒绝（`blob_sha_mismatch`）。
  - `syntax_check`（默认开启）用同一个固定 grammar 解析**将要提交的完整文本**；V3.0.1 采用行偏移感知的多重集诊断差分，能识别旧错消失同时引入新错的场景，并在触发 40 条诊断截断上限时返回 `syntax_check_uncertain` 而非静默放行。确认要写入不完整代码时显式传 `syntax_check: false` 或 `allow_syntax_regression: true`。
  - `dry_run: true` 走同一套真实预检（HEAD、Blob SHA、匹配、语法），不创建 Blob/Tree/Commit、不更新分支，返回与真实提交一致的新 Blob SHA。

