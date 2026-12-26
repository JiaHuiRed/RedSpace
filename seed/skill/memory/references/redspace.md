# RedSpace 本机索引与记忆库

## 工作区同行（主 Code 会话的固定提示已绑定）

- 用项目根的 `.redcode/RedSpace.md` 交接，最多 12 KiB。个人经历写固定提示指定的 `.redcode/souls/<id>.md`，全文含元数据最多 16 KiB。按 UTF-8 计算，接近上限先合并。正文各处都能修改，保留稳定 ID，尊重用户刚写的内容。别枚举其他档案或凭称呼猜路径。
- 写前重读最新稿，确认仍是 Git 忽略且未跟踪的本机文件。只改相关段落；有冲突先核对，不重建丢失档案，不提交。新主会话读新稿，旧窗的固定前缀不会跟着变。
- `First handoff` 时旧项目索引只供参考，超过 12 KiB 的部分按需读原件。查旧库用实际 `memory_recall.db_path`（默认 `~/.redcode/supermemory.db`）与 `~/.redcode/scripts/memory-scope.mjs` 的 `workspaceScope(项目根).key`。只读 `memories` 中 `project` 精确匹配此键的相关行，先看少量标题再按需看正文。不按目录名认领，不自动迁移其他工作区、旧版手工档案或 Chat 数据。

## 手工同行（仅已明确参加的主 Code 会话）

- 共享项目稿用已指定的 `RedSpace.md` 或 `.redcode/RedSpace.md`，只改一份。仅限本机的项目先核对 Git 忽略和跟踪状态。直接修订相关段落，不用下方项目写库命令回写旧索引。
- 私人交接在本机数据目录 `partners/<工作区键去掉 ws:>/<当前 Code Soul ID>/handoff.md`。数据目录通常是 `~/.redcode/data`；键取 `~/.redcode/scripts/memory-scope.mjs` 的 `workspaceScope(项目根).key`。用已核实的会话绑定，不用显示名、署名或目录名猜，不枚举其他身份找替代。
- 只在授权范围内读写已确认的目标，确认实际路径仍在本机对应目录内。没有绑定或档案时继续做项目交接，不自行初始化或迁移。个人经历不写库。

## 工程索引与写库

普通项目索引在 `.redcode/MEMORY.md`，全局索引在 `~/.redcode/MEMORY.md`；分别超过 4800 / 8800 个 UTF-16 字符时先剪枝。较长的项目记录沿用 `.redcode/docs/`。已有文档承载正文时，索引指向该文档即可。直接编辑只改项目稿或项目索引；不要自写脚本改全局索引。

需要独立召回的条目存于 `~/.redcode/supermemory.db`（`memories`，`source='manual'`）。写入与修订统一用 `~/.redcode/scripts/add-memory.mjs`（用 Bun 运行）：

- **新增全局**：`bun ~/.redcode/scripts/add-memory.mjs --index "触发词：动作" "<触发条件、动作与一句边界>"`。脚本按库与 MEMORY 的最大编号加一，给正文和独立索引行加 `#NN`；不用另加 `（YYMMDD）` 日期标签（库里有 `created_at`）。
- **新增项目**：`bun ~/.redcode/scripts/add-memory.mjs --workspace "<项目根>" --index "触发词：动作" "<触发条件、动作与边界>"`。项目条目正文不编号；从子目录执行也会向上解析 git 根作用域。
- **指定索引落点**：默认追加到 `新增暂存` 节（没有该节会自动新建，不会只入库不写索引）；加 `--section "<已有二级节名>"` 可写入指定节。显式指定的节不存在时**整批失败、退出码 1、不写库也不改文件**。相同独立索引行在目标节已存在时不重复插入。
- **原位修订（同一事实更新，不另插新行）**：先核对 `memories` 行的 `project` 和正文。`bun ~/.redcode/scripts/add-memory.mjs --id <db行id> "<修订后全文>"` 用整数行 `id`，不是正文里的 `#N`。项目修订加 `--workspace "<项目根>"` 校验归属，省略会沿用旧行所属项目。修订保留全局原 `#N` 编号、刷新 `updated_at`。同时传 `--index` 时，若目标节里有唯一的 `- #N ` 独立索引行就原位替换，否则追加；不会改 `- **标签**：…` 这类合并行。
- **原子性**：索引内容先算好，文件写入放在 SQLite 同一事务里；任一步失败（包括 MEMORY 写盘报错）回滚 DB 写入并以退出码 1 报错，不留半双写。`--dry-run` 只做预检（含 `--section` 是否存在），不创建或修改任何文件与库。
- **核对与备份**：全局 `#N` 编号一致性用 `check-memory-dualwrite.mjs` 核对（合法移出索引的归档条目只提示不阻断）；项目条目按 `project` 与 `row id` 查库核对。一批写库完成后用 `export-memory-backup.mjs` 做滚动备份。

移出索引后正文仍可通过 `/recall` 或查库取回。用户明确要求删除库正文时，按确认的 ID 清单先留独立备份，再删除并核对索引和全文检索。

项目归属取决于本机规范路径。搬迁前先核对条目，另一个仓库复用旧路径可能召回原项目记录。迁移、认领旧记忆、取证和快照回放见 [Dreaming](dreaming.md)。
