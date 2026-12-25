# 工具描述散在 schema 里的代价审查：一条规则应该住在哪一层

状态:implemented（源码预算门禁与 edit 格式引用落地；规则上提方案因模型覆盖回归已撤回，恢复原描述，见文末。已提交：`9f708820`）

## 问题

起因是一个直觉性的疑问：「工具用法散在 schema 里有什么不好的吗」。散着放看起来很方便——就近、自解释、改工具时顺手改描述。但本仓已经因为「同一条规范三层各说一遍」栽过一次（`prompt.ts:1778` 的 P21 记录：「重复没换来遵守」）。所以值得把这件事量一遍，而不是凭感觉判断。

**第一条判据：删掉这个工具之后，这条规则还成立吗？**

- 成立 → 它是全局规则或跨工具路由规则，放在单个工具的 schema 里是**寄居**——载体错了。
- 不成立 → 它是工具自描述（「这个参数是干嘛的」「本工具的前置条件」），schema 就是它的正确归宿。

这条判据的作用是：它把「散着放好不好」这种口味问题，变成一个可以逐条核对的事实问题。

**第二条判据：搬走之后，谁还看得到它？** 第一条只决定是否属于工具自描述，不决定搬迁后的覆盖面；本仓 `default.md` 不是全模型共享层。下文原提案的上提部分已据此撤回，详见 [第三方复核](../../archived/architecture/2026-10-13-tool-description-change-audit.md)。

## 原始盘查（顶层口径漏计 shell.md，更正见文末）

体量：`packages/opencode/src/tool/*.md` 共 **24 个文件、24,555 字节、422 行**，由各自的 `*.ts` 以 `import DESCRIPTION from "./x.md" with { type: "text" }` 静态引入，进 system prompt 的工具定义区。

按判据过一遍，落到五类问题。前三类是载体错误，第四类是漂移，第五类是缺预算。

### A. 全局规则寄居在工具 schema 里

「不要随便建文件、优先改现有文件」是一条**与工具无关**的工作规范——删掉 `edit` 和 `write` 工具，这条规则依然成立。但它现在有 **5 处副本、3 种措辞**：

| 位置 | 原文 |
| --- | --- |
| `tool/edit.md:51` | `ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.` |
| `tool/write.md:7` | 与上一行**逐字相同** |
| `session/prompt/default.md:30` | `Never create a file unless it is necessary for the goal — including markdown. Prefer editing an existing file. No summary documents unless asked.` |
| `session/prompt/hy.md:38` | 与 `default.md:30` 逐字相同 |
| `session/prompt/sensenova.md:13` | `NEVER create files unless they are necessary for the goal. Always prefer editing an existing file over creating a new one — including markdown files. Do not write a summary document unless asked.` |

同一判据下更干净的一个例子是 emoji 规则——它**只存在于工具层**，两处，且已经漂移：

- `tool/edit.md:52`：`Avoid adding emojis to files unless asked.`
- `tool/write.md:9`：`Avoid writing emojis to files unless asked.`

「用户没要求就别往文件里塞 emoji」是一条用户偏好，不是 `edit`/`write` 的工具属性。它现在没有全局主人，于是只能靠「两个碰巧都要写文件的工具各自记得说一遍」来维持。**新增第三个写文件的工具（比如 `apply_patch`）时，这条规则不会跟过去。** 这就是载体错误的具体代价——不是理论上的重复，是**规则覆盖会漏**。

### B. 跨工具路由指令写在单工具描述里

「什么时候该用别的工具」是路由决策，需要全局视野；写在单个工具的描述里，等于让模型从某一把锤子的视角去理解整箱工具。

- `tool/grep.md:7`：`If you need to identify/count the number of matches within files, use the Bash tool with rg (ripgrep) directly. Do NOT use grep.`
- `tool/grep.md:8` **和** `tool/glob.md:5`：`When you are doing an open-ended search that may require multiple rounds of globbing and grepping, use the Task tool instead`——**同一句话复制在两处**。
- `tool/read.md:10`：`If you are unsure of the correct file path, use the glob tool to look up filenames by glob pattern.`
- `tool/write.md:6`：`If this is an existing file, you MUST use the Read tool first...`

其中 `grep.md:7` 尤其微妙：它是**唯一一处「本工具不推荐用」的自贬说明**。这种「否定式路由」按说该由全局层统一裁决（本仓已有 `default.md:57` 的「Use dedicated code-navigation, search, and file tools... Use shell for terminal-native work」这条总纲），现在被下沉到 `grep` 一个工具的角落里。

### C. 生产者 / 消费者格式契约分裂在两处

`read` 产出带行号前缀的内容，`edit` 消费它。同一条契约写在两端：

- 生产端 `tool/read.md:11`：`Contents are returned with each line prefixed by its line number as <line>: <content>.`
- 消费端 `tool/edit.md:50`：`The line number prefix format is: line number + colon + space (e.g., 1: ).`

两处用的是**不同的记法**（`<line>: <content>` vs `line number + colon + space (e.g. 1: )`）。契约的单一真源不在任何一处，而是隐含在「两端碰巧描述一致」里。任一端单独改，另一端静默失配——而失败模式是模型照旧用错误格式去编辑，`edit` 报 `oldString not found`，排查时没人会想到是 `read.md` 的描述没跟着改。

### D. 同一条规则多处措辞漂移

跨文件做精确行比对：`tool/*.md` 与 `session/prompt/*.md` 两个集合的**非空行精确交集为 0**。

这个 0 是关键证据：规则明明是重复的（A 类 5 处、emoji 2 处），但**没有一处是逐字复制过来的**——全被各自改写了一遍。也就是说漂移不是「可能发生」，是**已经发生，且是这个仓库的默认演化方式**。行级去重抓不到语义重复，所以人工抽查前它一直是隐形的。

### E. 固定工具定义不限制源码体量

首步缓存 `description` 和 `inputSchema` 能减少会话内的变化，却挡不住后续版本不断加长说明。原始盘查时没有静态预算，现已加上[源码门禁](#32kib-源码预算门禁)。

## 原提案（上提部分已撤回）

**核心动作是把三层拆清楚，各归其位**：

| 层 | 装什么 | 载体 | 单一所有者 |
| --- | --- | --- | --- |
| 工具自描述 | 本工具的语义、参数含义、本工具特有的前置条件与失败模式 | 工具 `.md`（schema） | 各工具自己 |
| 跨工具路由 | 什么时候用 A、什么时候用 B、什么时候别用 | system prompt 的工具总纲段（**一处**） | 全局提示词 |
| 全局策略 | 与工具无关的工作规范（建文件纪律、emoji 偏好、密钥、审批） | system prompt | 全局提示词 |

尝试把建文件纪律、emoji 偏好和搜索路由上移到 `default.md` 后，独立提示分支失去了这些规则。因此撤回上移，只保留 `edit` 引用 `read` 的行号格式。见[覆盖恢复决策](#覆盖恢复决策)。

## 备选与否决理由

- **备选 A：维持现状，不动**。否决——但理由要说清：不是「重复本身有害」。如果这些副本能保持同步，重复的代价只是多付几百 token，可以忍。**否决的真实理由是 D 类证据——精确行交集为 0，说明这个仓库的演化方式就是「复制后改写」，同步从来不会自发发生。** 在已经观察到漂移的前提下保留重复，等于把「下次不一致」排进日程。
- **备选 B：全部下沉到工具 schema，让每个工具自足**。否决——与判据直接冲突。删掉工具后仍成立的规则不该住在工具里；且 emoji 这类全局偏好在「新增工具」时会漏（A 类已给出具体失败路径）。
- **备选 C：全部上提到 system prompt，工具描述只留参数说明**。否决——过度纠正。工具特有的前置条件与失败模式（如 `edit.md:53-54` 的 fuzzy match / multiple matches 错误语义、`edit.md:41` 的缩进计数陷阱）**必须**留在 schema：它们只在用这个工具时才成立，且 schema 天然提供「工具被禁用则描述随之消失」的自动门控。判据的「不成立」分支就是为这类内容留的。
- **备选 D：写脚本做语义去重，自动合并**。否决——语义重复没有可靠的机械判据（D 类正是「精确比对抓不到」），自动合并会误伤 C 类那种**看起来重复、实则两端语义不同**的契约。这一步只能人工，判据就是那一句问话。

## 32KiB 源码预算门禁

[预算脚本](../../../../script/check-tool-description-budget.ts)使用 `MAX_TOOL_DESCRIPTION_BYTES = 32 * 1024`，即 **32,768 字节**。`bun run check:tool-description-budget` 接入 `.husky/pre-push`，扫描失败即停止推送。

- **口径**：递归统计 `packages/redspace/src/tool/**/*.md` 的原始字节，含换行和 `shell/shell.md`。字符数和估算 token 数不能代替字节数。
- **边界**：等于上限通过，超过 1 字节也失败；扫描不到任何描述时失败，避免路径错误变成假绿。脚本路径锚定 `import.meta.dir`，不依赖调用目录。
- **策略**：仅报错，不删除、改写或运行时截断描述；后续要增加预算须显式修改该常量并审查理由。预算变更不随部署自动调整。
- **范围限制**：这只是仓库内静态描述源码的预算，不包含 MCP、插件或运行时动态描述，也不包含参数 schema；不能宣称整个模型工具表已受此上限约束。

2026-10-13 复核：顶层统计 `24,555 → 23,650` 漏计 `shell/shell.md` 的 1,293 字节；试改时递归统计 25 个文件为 `25,848 → 24,943` 字节。恢复覆盖后为 25,841 字节。当前余量以脚本输出为准。

验证：`test/script/tool-description-budget.test.ts` 7 pass / 0 fail，覆盖递归扫描、中文 UTF-8、上限前/正好上限/超 1 字节、空扫描失败、超限进程退出码及文件不被改写；根 `typecheck:scripts` 与 opencode `typecheck` 通过（后者由 tsgo 回退 TypeScript）。

模型可见四问（仅本次门禁）：

1. **模型看到什么变了**：提示词、工具 schema 与工具输出均未修改；新增内容只供开发期检查。
2. **token 影响**：固定前缀零变化；32KiB 是源码字节限制，不是实测 token 数。
3. **KV cache 影响**：门禁本身不改变模型输入，不使前缀失效；此前重排的影响须独立验收。
4. **硬上限**：递归静态描述源码总量为 32,768 字节，由 pre-push 执行；不是运行时全工具表的硬上限。

## 覆盖恢复决策

`system.ts` 的独立模型分支不加载 default.md。只把全局规则移到 default.md，会让原本随工具描述可见的规则在这些分支消失。用户选择先恢复覆盖，不为本次重排新增共享产品提示词层。

- 恢复 edit/write 的建文件纪律和 emoji 句，恢复 grep/glob/read 的原路由句。
- 撤销 default.md 的两句新增内容；模型分支及原有提示词不改。
- 保留 edit 对 Read 格式的引用及“不把行号写进匹配内容”的行为要求。
- write 的 Read-first 前置门及文档创建纪律不动。

模型可见四问：

1. **内容**：撤回上提试改，回到原工具覆盖；与原 dev 相比，仅 edit 的行号格式句由重述改为引用 Read 定义。
2. **token**：静态描述总字节 `25,848 → 25,841`，净 −7B；未做 tokenizer 或真实请求 token 对照，不声称每请求节省固定 token。
3. **KV cache**：源码需新进程加载；edit 描述变化可能使该工具区开始的缓存前缀一次失效，不改变运行时每轮固定机制。本会话现有缓存数据不能归功于尚未重编的改动。
4. **上限**：32KiB 门禁约束递归静态 Markdown 源码；其他工具表来源及 schema 不在此范围。

验证：compaction、system、system-prompt-routing 三文件 87 pass / 0 fail，opencode typecheck 通过。GPT 测试的旧声线句在 HEAD 中已经缺失，本批将断言对齐当前公共提示词与 Soul 的归属，不修改 GPT 提示词来迁就测试。
