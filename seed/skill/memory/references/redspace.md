# RedSpace 本机索引与记忆库

项目索引在 `.redcode/MEMORY.md`，全局索引在 `~/.redcode/MEMORY.md`；分别超过 4800 / 8800 个 UTF-16 字符时先剪枝。较长的私有交接沿用项目 `.redcode/docs/`。已有文档承载正文时，索引指向该文档即可。

需要独立召回的条目存于 `~/.redcode/supermemory.db`（`memories`，`source='manual'`）。新增使用 `~/.redcode/scripts/` 下的 `add-memory.mjs`：

- **全局**：`bun ~/.redcode/scripts/add-memory.mjs --index "触发词：动作" "标题（YYMMDD）…"`。脚本按库与索引的最大编号加一，两处都自动加 `#NN`。
- **项目**：`bun ~/.redcode/scripts/add-memory.mjs --workspace "<项目根>" --index "标题：动作" "[项目名·技法] 标题（YYMMDD）…"`。分类用「踩坑」「决策」或「技法」，项目条目不编号。

索引追加到「新增暂存」；缺少此节时脚本仍写库，手动把入口放到对应主题。修订保留原记录 ID 和全局编号。全局编号改动用 `check-memory-dualwrite.mjs` 核对，项目条目按项目与标题查回；一批写库完成后用 `export-memory-backup.mjs` 做滚动备份。两脚本均在上述目录，用 Bun 运行。

移出索引后正文仍可通过 `/recall` 或查库取回。用户明确要求删除库正文时，按确认的 ID 清单先留独立备份，再删除并核对索引和全文检索。

项目归属取决于本机规范路径。搬迁前先核对条目，另一个仓库复用旧路径可能召回原项目记录。迁移、认领旧记忆、取证和快照回放见 [Dreaming](dreaming.md)。
