# 修复记忆写入管道半双写、只能追加与跨构建政策分叉

状态：implemented

## 问题

2026-12-24 Memory V4.5 A 收拢了主 Code 的每轮自动召回（见 [memory-recall-unification](../architecture/2026-12-24-memory-recall-unification.md)），而写入到落库这一段仍存在多处可复现的客观故障（均在 `seed/scripts/` 权威源与 `~/.redcode/` 注入面实测）：

1. **全新库无法初始化、`--dry-run` 崩在不存在的新库上**：`add-memory.mjs` 在 `CREATE TABLE IF NOT EXISTS` 之前调用 `maxMemoryId(dbPath)`，后者以 `new Database(dbPath, { readwrite: true })` 打开库并直接查 `memories` 表。实测 `--db <新库路径>` 无论是否带 `--dry-run` 都抛 SQLite 异常、退出码 1。`maxMemoryId` 还以可写模式打开库并普通 `close()`，Windows 下句柄延迟释放。
2. **缺「新增暂存」节时必现半双写，退出码仍为 0**：`--index` 只往 `## 新增暂存` 追加，但本机全局 `~/.redcode/MEMORY.md` 与项目 `.redcode/MEMORY.md` 都没有这一节。旧脚本先 `INSERT` 入库成功，再写索引失败仅打印「⚠️ 请手动补」，进程退出码仍为 0。随后 `check-memory-dualwrite.mjs` 把这类库里有 `#N`、索引里没有的行归入「合法归档」提示分支并退出 0，半写失败被彻底洗白。
3. **政策要求「原处修订」，脚本只支持 `INSERT`**：`add-memory.mjs` 没有任何更新既有行的参数，也不更新 `updated_at`（表和 FTS 更新触发器都有，脚本从不触发 `UPDATE`）。同一事实修正只能再插新行，新旧全文并存。另外两个脚本 bug：从项目子目录运行不带 `--workspace` 时直接拿 `process.cwd()` 算 `ws:` 哈希，把子目录当成独立项目；`--id` 缺失时无法定位行。
4. **运行期生效护栏放错文件**：「口头承诺不等于已记录」只写在 `~/.redcode/memory/INDEX.md`，而 `instruction.ts` 只注入 AGENTS/MEMORY/config.instructions，**该文件从不进模型上下文**。真正注入的全局 `AGENTS.md`「记忆」节既没有要求「写完才准说记」，也没区分「本轮需求照办」与「持久记忆」。同时 `add-memory.mjs` 模板示例要求 `标题（YYMMDD）`，与库已有 `created_at` 重复，助长日期标签噪音。
5. **`memory-clause` 按构建形态双头分叉**：`prompt.ts` 中 `bundledResources()` 为 true（桌面打包版）时注入 `▸ MEMORY: For durable decisions... load the memory skill`，引导模型加载 skill；为 false（开发版/sidecar）时注入 `Follow the injected memory policy`。登记表注明政策 owner 是注入的 AGENTS，但打包版提示却指向 skill，两个运行形态拿到不同指令。

## 决策

### 脚本与存储契约（`seed/scripts/` 权威源，已同步 home）

- **`next-memory-id.mjs`**：`maxMemoryId` 在文件不存在时直接返回 `0`；打开库用 `{ readonly: true }` 并在 `finally` 中 `close(true)` 立即释放句柄；查询加 `GLOB '#[0-9]* *' AND instr(content, ' ') > 2`（单数字编号 `#1`–`#9` 空格恰在第 3 位，必须计入），无表或查询失败回退 `0`。编号计算全程只读，不触发文件或表创建。
- **`add-memory.mjs` 预检前置、原子写入**：
  - 先计算索引计划再碰库：默认往 `新增暂存` 节追加，**没有该节时自动在文件末尾新建 `## 新增暂存` 节**；显式传 `--section "<已有二级节名>"` 时按二级标题精确匹配，节不存在**直接退出码 1，不写库也不改文件**。目标节已有完全相同的独立索引行时不重复插入。
  - 新增：全局自动分配 `#N`（`max(db 最大编号, MEMORY 最大编号) + 1`），项目条目不编号；从子目录传入 `--workspace`/`--project` 时先向上定位 `.git` 根目录再算 `ws:` 作用域，避免子目录哈希隔离错误。
  - 修订：新增 `--id <db行id>`（整数主键，非正文 `#N`）。修订前只读核对行存在且属于目标 `project`（未显式传 `--workspace`/`--project` 时强制继承该行所属 project，将修改锁定在原项目内）。全局行保留原 `#N ` 前缀并刷新 `updated_at`，触发既有 `memories_au` FTS 同步；同时传 `--index` 时只原位替换目标节内唯一的 `- #N ` 独立索引行（多条匹配报错，`- **标签**` 合并行跳过）或追加。
  - **同一事务保证**：文件写入放进 SQLite `db.transaction` 内执行；MEMORY 写盘抛错则 DB `INSERT`/`UPDATE` 一并回滚。脚本外层统一捕获错误，向 `stderr` 输出原因并以 `process.exit(1)` 退出——成功路径 `stderr` 为空（保持现有 `recall-memory.test.ts` 断言）。
  - **纯入库不强求 MEMORY 存在**：只有带 `--index` 需要写全局索引时才要求全局 MEMORY.md 已存在。`--dry-run` 只做预检（同样校验 `--section` 合法性），不打开写库连接、不创建或修改任何文件。
- **保留 `check-memory-dualwrite.mjs` 现有语义**：库有编号而索引没有时仍按「合法归档」提示不阻断（既有测试与 V4 删索引留正文的约定），本批保持既有归档判定规则不变，从上游写入脚本侧消除非预期半写。

### 提示与政策归属

- `prompt.ts` `memory-clause` 统一为单一固定文本（195 UTF-8 B）：`▸ MEMORY: Persistent project (\`.redcode/MEMORY.md\`) and global (\`~/.redcode/MEMORY.md\`) memory is available. Follow the injected memory policy when a durable lesson or decision needs recording.` 打包与开发形态同一句，政策 owner 均为注入的 AGENTS。
- `seed/skill/memory/references/redspace.md` 同步新脚本用法与原子语义，去掉示例里的 `（YYMMDD）` 日期标签模板；`SKILL.md` 正文不动。已拷入 `~/.redcode/skill/memory/references/redspace.md`；`seed/scripts` 已通过 `script/sync-home-scripts.bat`（孤儿检查通过后）镜像到 `~/.redcode/scripts/`。
- 私仓 `~/.redcode/AGENTS.md`「记忆」节（真正注入的政策 owner）把原一条 `写入` 拆成两条现行规则：① 写入条件与动作（用户明确要求持久记住或长期成立教训时先用脚本一次落库+索引、`--id` 原位修订，写完报 db 行 id 或节名）；② 「记」只指持久写入（有成功工具回执才准说「记住了/已记入记忆」，仅本轮口径说「本轮按 X 处理」，不混称记忆、不入库事故桥段/态度检讨/git 已有细节）。`~/.redcode/memory/INDEX.md` 标注「不进注入面、口径以全局 AGENTS 记忆节为准」，消除把规则写进死文件的错觉。

## 备选与否决理由

- **改 `check-memory-dualwrite.mjs` 把库有索引无的一律判失败**：否决——V4 明确允许把条目标为「只留库召回、不进常驻索引」，既有测试钉死「孤儿仅提示」，改它会把合法归档全打成错误。
- **脚本自动根据标题做语义合并 / 自动重写存量 MEMORY 全部索引格式**：否决——字符串相似度判断合并容易误改相邻教训；存量 MEMORY 重排会一次性重建新会话 system 前缀并放大差异面，修订走显式 `--id` 才可控。
- **给「说了记却没写」加硬编码输出拦截器**：暂不做——先用 AGENTS 最小规则消歧「记」的动词含义，若后续审计发现仍高频违规再单独评估输出侧门禁，避免再叠一层提示补丁。

## 后果与验证

- 固定前缀变化仅来自两处：私仓全局 `AGENTS.md`（6065 → 6824 UTF-8 B，+759 B）和 `memory-clause`（非打包形态文本未变、0 B；桌面打包形态收敛为同一 195 B 固定文案）。影响的是**新会话/超窗冷恢复**的首次前缀；老会话仍走 `pinnedSystem` 与 PromptPin 快照，不被热改写。存量两份 `MEMORY.md` 未做任何批量重写。
- 脚本改动对**新执行**的 `add-memory.mjs` 立即生效（home 副本已同步一致）；写入 MEMORY.md 会改变文件内容，但该会话 system 快照按 pin 机制保持不变。
- 识别签名：若再次出现「写入脚本退出码 0 但库或索引缺一半」，先查调用的是否为 `~/.redcode/scripts/add-memory.mjs` 最新副本（`cmp seed/scripts/add-memory.mjs ~/.redcode/scripts/add-memory.mjs`），以及是否有外部包装脚本吞掉了退出码。
- 验证记录（2026-12-25）：
  - 新增 `test/seed/add-memory.test.ts` 5 项覆盖：fresh DB dry-run 零文件副作用与首次真实初始化、防撞号从 `#2` 起算与自动新建暂存节、CRLF 保留、显式缺 `--section` 预检失败零写入（含 dry-run）、MEMORY 路径为目录导致写盘 EISDIR 时 SQLite 事务回滚 INSERT、子目录调用解析仓库根作用域与重复索引幂等、`--id` 原位修订保留 `#N`/刷新 `updated_at`/FTS 同步、跨项目显式作用域拒绝与省略 `--workspace` 时按行继承归属。
  - 与既有 `test/seed/` 全部测试及 `test/session/prompt.test.ts`（含改造后的召回 pin 用例新增 `memory-clause` 系统段断言）合跑：**6 文件 218 pass / 0 fail（13 skip 为既有 shell 平台跳过）**。`packages/redspace` `bun run typecheck` 通过。
  - 通过官方 `script/sync-home-scripts.bat` 同步，`cmp` 核对 `add-memory.mjs`、`next-memory-id.mjs` 与 `redspace.md` 在 seed 与 home 完全一致；用真实全局/项目 `MEMORY.md` 跑 `--dry-run` 通过且未写盘。

## 模型可见改动四问

1. **行为与适用对象**：① 主 Code 非 Chat 会话的 `memory-clause` 在桌面打包形态由「load the memory skill」统一为「Follow the injected memory policy」，开发形态文本不变；② 全局 `AGENTS.md`「记忆」节（`~/.redcode`，属私仓本机配置）明确「先写入回执再称记、报落点、`--id` 原位更新、本轮口径说本轮按 X」的口径，影响加载该全局配置的 Code 会话；③ skill `references/redspace.md` 只在模型调用 `memory` skill 并读取该引用时进工具结果，不在固定前缀。
2. **字节或 token 变化**：`memory-clause` 非打包形态 **0 B**（仍 195 B），打包形态由原先含两条动态绝对路径的文案收敛到固定 195 B（旧字节数随路径长度变化，方向为变短）。私仓全局 `AGENTS.md` 实测 **6065 → 6824 UTF-8 B（+759 B）**，按本仓 `Token.estimateReporting`（`len/4`+CJK 加权）估算 **1023 → 1153（+130 诊断 token，非精确 tokenizer 或账单实测）**。召回 `memory-recall.ts` 逻辑本批未改。
3. **首个缓存变更位置**：`memory-clause` 位于 system 后段（`memory-clause` 原有位置不变，打包形态从该句起前缀变化）；全局 `AGENTS.md` 经 `instruction.ts` 注入在 system 前中段，新会话在全局 AGENTS「记忆」段起失效重建。均已发送会话沿用 `pinnedSystem` / PromptPin，不做会话中热替换。脚本文件与 skill 引用文件不属于 system 前缀；MEMORY.md 被写入更新后同样只在新会话或超 72h pin 过期后重组前缀。
4. **注入上限和超限处理**：`memory-clause` 固定 195 B（登记表已改精确上限）。全局 AGENTS 沿用 `instruction_budget`（单源默认 1 MiB、总量默认 64 KiB 整源丢弃并留声明，本次 +759 B 远低于阈值）。skill 引用文件按需 read，工具结果沿用既有截断预算。脚本层上限：显式 `--section` 标题按全等匹配，`--id` 必须为正整数且校验作用域一致，任何预检或写盘错误整批回滚且退出码 1。
