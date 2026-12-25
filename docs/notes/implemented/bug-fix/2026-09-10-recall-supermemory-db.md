# /recall 换数据源：从 MEMORY.md 正文块改到 supermemory.db

状态:implemented

## 问题

260910 实测 `/recall MCP` 输出「(没搜到与「MCP」相关的教训)」，而库里（`~/.redcode/supermemory.db`）有几十条 MCP 条目。

旧脚本只解析 `MEMORY.md` 中以 `### ` 开头的正文。索引化后文件里不再有这种块，解析器对任何词都返回空数组，与正常的「没搜到」无法区分。

## 决策

[手动检索](../../../../seed/scripts/recall-memory.mjs)只读本机 `supermemory.db`，默认查全局和当前项目。优先用 `REDCODE_PROJECT_ROOT`，未提供才用进程工作目录。GUI 切换项目后，两者可能不同。

[项目键](../../../../seed/scripts/memory-scope.mjs)由本机规范路径生成，不是目录名。只有 Git 双向登记一致的 linked worktree 才复用主目录的键。不能确定工作区时只搜全局；`--all` 才包含其他项目。

FTS5 trigram 至少需要三个字符，手动查询「代理」直接走 LIKE。命中后复核原文子串，按票数、ID 降序[装入完整条目](2026-09-15-recall-token-packing.md)。[自动召回](../architecture/2026-10-19-memory-v4-batch-a-b.md#自动召回)要先确认主题相关，再排序、去重和检查预算。手动查得到的内容不一定会自动带入。

## 备选与否决理由

- **改回「### 教训块」格式**：否决——索引行是对的方向（索引行进注入面、全文按需取），落伍的是脚本；为保脚本而回退数据模型是本末倒置。
- **保留 Ollama embedding 语义路**：否决——它的缓存键基于 MEMORY.md 的块（`blockKey = header + body 前 200 字`），与新数据源不兼容；且 Ollama 常年不在线，实测每次都降级。真要语义检索应在 db 上加 vector 列，而不是维持这套。
- **读备份快照**：否决——恢复点可能滞后于库，不应作为第二个查询源。

## 后果

- `/recall` 恢复为可用通道（260910 实测五种路径：FTS、2 字 LIKE、`--all`、未命中、无参数用法）。`--index` 只剩废弃提示。
- `MEMORY-archive.md` 不在召回范围。改库路径用 `REDCODE_MEMORY_DB`；`REDCODE_MEMORY` 不控制手动查询。
- 库中有记录却搜不到时，核对工作区键、库路径、FTS 和实际执行的脚本。[命令](../../../../seed/command/recall.md)和脚本都以主仓 seed 为准，按[显式同步约定](../process/2026-12-13-source-home-sync.md)更新开发副本。
