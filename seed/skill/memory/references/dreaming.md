# Dreaming：核对、整理、回放

用现有 Code 会话手动启动。首轮固定一个项目、一个主题，最近 7 天最多 5 个已结束会话、20 条已有记忆或路标、5 项候选。先用 session_query、context_search/read 和 Git/现行文件找证据。任务没变、没有可证实的新结论，可以零修改。工作区、工程指令和角色配置按原入口管理。

## 1. 固定证据和基线

记录代码提交、私仓插件版本、试验模型档位。留给验收者 24 道未见题，另用 6 道调试。先保留用户原话、代码行或会话片段的定位，再写候选：旧结论、现行事实、适用版本、应做的动作。与代码重复的条目可降为路标；有正文就原位修订。低频硬约束不能按命中次数删掉。

用已同步的 `memory-dreaming.mjs` 做本机副本。目录必须是新的私有目录，不能放进 Git 或共享目录。只传本轮要改的正文，路径相对于项目根。

```sh
bun memory-dreaming.mjs snapshot <试点目录> <现有DB路径> <全局MEMORY.md> <项目根> [docs/notes/…]
bun memory-dreaming.mjs inspect <试点目录> [选中的记忆ID…]
```

快照用 SQLite `VACUUM INTO`，把已提交的 WAL 一并纳入一致视图。全局/项目索引和选定正文原样保存。照 `inspect` 列的指纹填写候选：

```json
{
  "topic": "工具故障恢复",
  "sessions": ["会话ID/证据位置"],
  "edits": [
    {"id": 42, "before": "行指纹", "text": "核实后的正文", "evidence": "代码提交、测试或用户纠正"},
    {"file": "project/.redcode/MEMORY.md", "before": "文件指纹", "text": "修订后完整索引", "evidence": "现行正文位置"}
  ]
}
```

全局索引用 `home/.redcode/MEMORY.md`；正文用 `project/<已捕获的相对路径>`。DB 原 ID 和全局编号不变；剪枝只改正文/路标，不删 DB 行。没有候选用空 edits。

## 2. 在两个独立副本回放

```sh
bun memory-dreaming.mjs review <试点目录> <候选JSON>
bun memory-dreaming.mjs replay <试点目录> <候选JSON>
```

审阅 JSON 保存在试点内，有逐条修改前后内容和确认指纹。回放给出 A（原样）/B（整理后）的 project、home、config、db、audit 路径及各自项目范围；复制代码到两套 project 时用同一提交，例如解包同一个 Git archive，保留试点已有的索引和正文。开启两个全新 Code 进程：

- HOME、USERPROFILE、REDCODE_TEST_HOME 用对应 home，REDCODE_CONFIG_DIR 用 config；仅复制需验证的工程配置和相同插件到隔离目录。插件放在 `config/plugin/`，同版本 `memory-scope.mjs` 放在 `config/scripts/`。需要自定义入口时，清除继承的 REDCODE_CONFIG / REDCODE_CONFIG_CONTENT 或显式替换为此次配置。
- REDCODE_MEMORY_DB 用 arm 的 db，REDCODE_MEMORY_RECALL_AUDIT 用 arm 的 audit。关闭 su-prememory MCP；确需验证它时把 SUPERMEMORY_DIR 指到该臂数据库目录。普通 `export-memory-backup.mjs` 是本机滚动备份，不代替试点快照。
- 首轮用两条独有的合成哨兵验证：真实出站请求包含试点索引和自动召回，Chat/另一项目无项目哨兵；核对项目和全局索引、审计输出路径。如果安装或配置不明，先用回环 provider，不发真实数据。

A/B 固定模型、档位、权限和冷/暖缓存条件。每批建议累计输入 ≤100k、输出 ≤8k token；事先约定费用上限，每次调用前核对余量。先验证路径和请求；实际供应商只接收已获授权的脱敏证据，整理会话费用与普通请求分开统计。

按行为和来源判题：B 留出通过数不低于 A，关键约束和隔离零退化，有两个实际改善或可量化的效率改善。初始和后续请求核对固定指令、工具 schema 与 Prompt Pin，普通会话固定增量应为零。保留自动召回审计、p50/p95、实际用量和失败样本；没记录与没命中分开，不用手动 /recall 代替自动回放。审计用已有 `analyze-memory-recall-audit.mjs`；人工标签仅用于其对应主题，合法正文迁移按正确来源判定。

## 3. 审阅、演练、恢复

```sh
bun memory-dreaming.mjs apply <试点目录> <候选JSON> <已审阅指纹>
bun memory-dreaming.mjs rollback <试点目录> <候选JSON> <已审阅指纹>
```

apply 仅生成一次单独的演练副本；核对后再 rollback，原有快照不会被覆盖。候选、基线或演练副本后来发生变化时停下来核对。用实际演练配置运行 `check-memory-dualwrite.mjs --strict`（设置 REDCODE_MEMORY 和 REDCODE_MEMORY_DB），另按项目、原 ID、FTS 和正文路径核查。试点报告、审计和快照留本机。正式应用是单独的事务：用户批准具体改动并停其他写入，另留真实库和文件快照，按基线指纹逐项复核，正文先于索引，异常时停手恢复。

## 旧项目记忆的认领

项目写入用 `--workspace <项目根>`。Git linked worktree 共用归属；独立 clone 即使同名也不共用。移动工作树会改变本机路径身份。以前按目录名写入的条目仍可用 `/recall --all` 或明确按 ID 审阅，普通召回不推断它属于哪个仓库。本轮可在候选中使用 `{"id":42,"before":"行指纹","claim":"旧项目名","evidence":"该条归属的证据"}` 从指定旧名称向当前项目试认领：只改 project，ID、正文与索引不变。相同旧名分属多个 clone 时分别按 ID 整理，不能确认的先留旧范围。`ws:…` 已有归属不要用 claim。

更新时同时安装私仓插件和公仓 home scripts，再重启 sidecar/TUI。新插件遇到旧 scripts 会在日志提示暂时只召回 global；不要继续用旧插件做跨项目回放。
