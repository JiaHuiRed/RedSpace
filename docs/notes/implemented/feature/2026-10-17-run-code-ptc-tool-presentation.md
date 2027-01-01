# run_code：PTC 形态的工具呈现（实验，默认关闭）

状态: implemented

## 问题

RedCode 只有原生 function calling：每个工具调用是一轮 assistant 输出，工具结果再原样回到对话。
工具多、轮次多的任务里，这两笔成本都很实在——模型要多说几次"我要调什么"，中间结果也要整段
留在上下文里。

DeepSeek Harness 的 PTC（prompt tool calling）形态给了另一条路：模型只看到 `run_code` 加一份
按可见工具生成的 SDK，写一段程序一次调完多个工具；中间结果留在程序里，只有外层打印/返回值进
对话。官方 1017 公告说新模型针对这类 harness 形态做过优化，并把最低版本抬到 `0.2.1-rc.1`。
（本仓审计未发现 1017 专属代码分支；`1017` 在 Harness 里是展示角标，不改变请求。）

## 决策

- 新增工具 `run_code`，**默认不注册**：仅 `REDCODE_EXPERIMENTAL_RUN_CODE=1` 才进工具表，
  `REDCODE_EXPERIMENTAL=1` 不再隐式开启此执行面。关闭时工具表、固定前缀、KV 缓存布局全部零变化。
- SDK 由**本次请求真正可见的工具集合**生成（已过 agent 权限、model tools 开关、插件与 gate 过滤），
  所以模型不会看到调用不了的绑定。生成器按 id 排序：同一集合产出逐字节相同的声明。
- 执行放在 Bun 子进程：协议帧前缀 `\u001eRC\u001e` 与程序 stdout 分开；只有程序打印/返回进结果。
  子进程在临时目录里跑生成的程序，结束后删除。
- 嵌套调用桥回**同一张 AI SDK 工具表**（`src/session/tools.ts` 的 `dispatchRunCode`），因此
  `tool.execute.before` / `tool.use.pre` / explore capability / `ctx.ask` 权限 / truncate 全部照旧；
  程序默认拿到最终的 `output` 文本。部分内置工具也可以返回下文的结构化页。失败转成 `ToolCallError` 供程序 try/catch。
- 禁止 `run_code` 自调用；单程序最多 64 次调度；整体硬截止 120s，`ctx.abort` 监听直接杀子进程。
- SDK 整体（含代码围栏和省略说明）不超过 24,000 UTF-8 字节；程序输出整体不超过 64 KiB，
  错误、超时、截断说明也占此预算。单个 stdout 协议帧与宿主 stdin 回包不超过 1 MiB；
  不带换行的 stdout 也有界，控制帧超限明确失败而不是截断 JSON 后继续执行。

## 结构化读搜页

一次读文件仍直接用 `read`。跨文件筛选时，程序可以在同一轮里用 `tools.grep(input, "json")` 等拿到对象，不必从行号前缀、文件名里的冒号或输出提示里反推数据。第二个参数只在程序里使用，不加到工具的原生入参。单参数调用继续返回字符串。

| 调用 | 怎样使用这一页 |
| --- | --- |
| `tools.grep(input, "json")` | `files[].path` 按文件分组。内容模式只用 `lines[].match === true` 的 `line` 和 `text` 统计命中，邻行可能是下一页的命中。计数模式给 `count`，文件名模式只给路径。保持筛选条件不变，把 `nextCursor` 传给下一次的 `cursor`。`partial` 时总数只是下界。 |
| `tools.glob(input, "json")` | 精确与模糊查询都返回 `files[].path`。`inventory` 另给大小、时间和按当前页编号的候选组。`scanLimited` 表示候选池本身受限；没有续页游标，结果过多时缩小目录或范围。 |
| `tools.read(input, "json")` | 文本 `lines[0]` 对应 `offset`（从 1 开始），目录用 `entries`。有 `nextOffset` 才能向后续读；提前达到字节上限时不猜 `total`。图片、PDF、音视频和 Office 文档用直接读取。 |

`truncated` 不等于还有下一页。聚合时保留未完成的范围和 `warning`；`grep` 行的 `clipped` 和 `read` 的 `clippedLines`（文件行号）标明哪些不能当作完整原文。单文件超长命中的 `byteStart`、`byteEnd` 给出原文件字节区间 `[start, end)`。

- **数据经过哪条路**：各工具在原权限、排序和分页逻辑内按 JSON 转义后的大小选行。结构化页仍走 `output`，不另存一份原始命中到 metadata。[嵌套分发](../../../../packages/redspace/src/session/tools.ts)只在截断和 `tool.execute.after` 之后用返回 schema 解码；被拦截、截断成无效 JSON 或类型不符时拒绝调用，不绕回旧数据。中间页不占用相邻项目规则的投递记录，写前仍检查规则。
- **模型看见什么**：[SDK](../../../../packages/redspace/src/tool/run-code-sdk.ts) 用同一份返回 schema 生成重载，只声明当前可见且实际支持的绑定。同名自定义工具按最后注册者处理，不继承内置返回类型。关闭实验不增加提示。开启后仅工具声明段随绑定改变，完整 SDK 上限 24,000 UTF-8 字节；支持按名查签名时超过 12,000 字节转紧凑声明。其余预算不变。
- **静态代价**：只取这三项内置定义，用 `RunCodeSdk.declaration` 分别省略和保留 `programResult`，未压缩的 SDK 从 876 B 到 2,356 B（+1,480 B）。这是声明字节数，不是线上 token 或成本测量。
- **验收**：[会话回归](../../../../packages/redspace/test/session/prompt.test.ts) 用本地模拟模型响应驱动真实子进程，逐页筛选并并发取行，核对下一轮请求和历史。另以插件改参、拒绝、遮盖正文和破坏返回格式，核对程序只收到最终允许的内容。

### 双模型读搜对照

2027-01-01，固定 `low`，分别用 `opencode-go/deepseek-v4.1-flash` 和 `openai/gpt-6.3-astra`。每格一次新会话、最多 6 轮，评测参数 `--tokens 2048`。三组都只提供 `run_code`：A 只声明文本，B 加 JSON 重载，由模型选用，C 在 B 上只改一行[工具说明](../../../../packages/redspace/src/tool/run-code.ts)，明确 `console.log` 和 `return` 都进会话，先在程序内筛选、核对。说明从 801 B 增至 811 B。

先用真实内置工具在临时项目里录制两种页，替换临时路径，固定文件与游标。在 [prompt-eval](../../../../packages/redspace/script/prompt-eval.ts) 的临时实验中用真实模型生成 TypeScript，转译后在无宿主接口的 QuickJS WASM 中运行，只能回放白名单上的合成页。这不是生产 Bun 子进程的速度或安全性测试。首次 B 组 DeepSeek 的 `D:\fixture` 根路径被回放器误拒；修正后原程序可读完五页，其他样本离线回放输出逐字相同。该格按修正后的新会话计，不把误拒算作模型返工。

单文件用 `known-file`，答案是 10。多文件沿用会话回归的三个文件和五条 `pick` 命中：先 `glob`，`grep` 每页一条，跳过每个文件的首行，按文件取第一条剩余命中，`read` 精确核对。只应交回 `a.ts:2 pick 甲`、`b.ts:2 pick 乙` 和未选的 `c.ts`。除最终答案，还检查每次程序输出有没有带回被排除的正文。

下表每格按 **A / B / C** 排列。「程序」为外层调用次数，「回传」只算程序输出 UTF-8 字节；未缓存输入与按当时价表估算的费用累计所有模型请求，不是订阅账单。GPT 没有可用单价。

| 模型与任务 | 程序 | 回传 B | 未缓存输入 token | 秒 | 估算元 |
| --- | ---: | ---: | ---: | ---: | ---: |
| DeepSeek 单文件 | 1 / 1 / 1 | 169 / 169 / 169 | 2,002 / 1,237 / 2,524 | 3.83 / 3.80 / 3.29 | 0.00512 / 0.00369 / 0.00627 |
| GPT 单文件 | 1 / 1 / 1 | 15 / 2 / 2 | 1,766 / 2,114 / 2,116 | 5.57 / 4.85 / 4.64 | — |
| DeepSeek 多文件 | 3 / 3 / 1 | 1,159 / 1,181 / 154 | 3,542 / 3,575 / 2,937 | 20.57 / 14.86 / 12.04 | 0.03141 / 0.02189 / 0.02178 |
| GPT 多文件 | 2 / 1 / 1 | 118 / 52 / 63 | 2,264 / 2,429 / 2,450 | 12.72 / 8.80 / 8.82 | — |

两家都找对了目标行。DeepSeek 的 A、B 将未选行送回会话，B 还在答复里列出一条未选行，并把末页的 `truncated: false` 说成每页都没有截断。GPT 的 A 为解析文本翻了两遍。C 中两家都只用一段程序、一次列举、五次搜索和两次核对，未回传被排除的正文。单文件没有少跑程序，DeepSeek 仍选文本。缓存命中不同，GPT 多文件少一轮也不等于输入更省。保留输出说明和可选重载，不改默认开关；一次通过不是硬性输出过滤保证。

## 安全边界

这**不是沙箱**。子进程拥有当前用户的文件权限，能读写的东西与 bash 工具同级；模型写的代码可以
做任何 bash 能做的事。因此默认关闭，且由用户显式开启。编译版 RedCode 不是 Bun，子进程需要
PATH 上有 `bun`；找不到时工具返回明确错误而不是静默失败。

## 本地开发试用

- 从仓库根目录或 `packages/redspace` 执行 `bun run dev`，以及 `packages/desktop` 的 Electron Vite 开发模式，会显式开启 `run_code`。设 `REDCODE_EXPERIMENTAL_RUN_CODE=false` 可关闭。发布版和非开发启动默认仍不注册。
- 外层程序在启动前有独立的 `run_code` 审批，嵌套工具继续走原有审批。在禁用编辑或 shell 的角色/会话中不暴露该工具。批准程序并不意味着它在沙箱中运行。

## 已知限制

- 工具描述约定通过 `tools` 调用。“No imports”属于提示词约束而非安全沙箱——Bun 子进程在运行时具备系统能力，隔离边界由执行环境负责。
- 嵌套调用不生成独立工具行。权限询问仍挂在父调用的 messageID 下；[阅读器](../../../../packages/app/src/gui-v2/session-content.tsx)在外层 `run_code` 展开 `nestedCalls` 回执，分别显示父、子状态。脚本能捕获子调用失败，所以即使父调用成功，折叠的工具组也会提示子调用异常。
- 只有父调用成功、输出未截断、回执数量与实际调用数一致，且每项都已启动、完成并有内置只读凭据，才按活动汇总。`read` 算读取，`grep` 和 `glob` 都算搜索。混合活动和仅有同名工具的回执保留完成数，不从脚本或描述猜测。
- SDK 的类型只是提示，不参与校验；真实参数仍是 JSON 对象，由各工具自己的 schema 校验。
- 只有 `native` 形态的模型才能用；本仓没有实现 Harness 那套 preset 级 native/ptc 切换。

## 首次实现验证

- `test/tool/run-code.test.ts`：SDK 声明（排序、必需/可选、枚举、数组、`$ref` 退化、字节上限）、
  真实子进程执行（两次派发且只回传 curated output、中间大结果不进结果、工具失败转 ToolCallError、
  程序抛错与语法错误、abort 杀进程），10 pass。
- `test/tool/registry.test.ts`：默认隐藏 `run_code`；开启后描述里带 SDK 且不含自身绑定，2 pass。
- `test/tool/capability.test.ts` 7 pass；`bun run typecheck` 通过。

模型可见四问：

1. **变了什么**：开关关闭时零变化；开启时工具表多一个 `run_code`，其 description 追加生成的 SDK 文本。
2. **token 影响**：SDK 整体有 24,000 UTF-8 字节硬顶；开启后大致相当于把可见工具 schema 再呈现一遍（加两个参数项）。
3. **KV cache 影响**：切换开关会让工具表及其后的前缀作废；同一开关下，可见集合（权限/模型/插件）变化
   同样从该段起作废。默认关闭，现有会话不受影响。
4. **注入上限**：SDK 整体 24,000 UTF-8 字节、最终程序输出整体 64 KiB、调度 64 次、
   协议帧与宿主回包各 1 MiB；超限控制帧导致明确失败并终止直接子进程。

## 复审后的授权收紧

原实现与原决策都允许全局实验开关启用 `run_code`，不是实现偏离设计；但用户开启其它实验，
不应被视为同意新增当前用户权限的代码执行入口。因此改为专属 opt-in，专属开关为 false 时，
全局实验开关也不能将其开启。Explore 的默认工具过滤与执行期 capability 拒绝保持不变。

授权回归以隔离的 `ConfigProvider` 输入测试默认关闭、仅全局开启、全局开启加专属关闭、专属开启四态，
并检查开启实验后 Explore 仍不见 `run_code`、capability 层仍拒绝它。此前两条全局开关用例失败，
修复后这四态与三条 registry 边界共 7 项通过。

## 输出与协议边界

复审前用真实 `runProgram` 子进程复现：10 万字符 return 返回 100,000 字节，中文打印返回
90,000 字节，4 万字符 console 加 4 万字符 return 返回 80,002 字节，三者 `truncated` 都为 false。
根因是 console 按 UTF-16 字符裁切且漏报，return/error 绕过裁切，最终拼接没有统一预算。
统一按 UTF-8 裁切后，截断标记也占 64 KiB 输出预算，确保错误标识在写入输出预算内完整保留，先于上层工具截断生效。

stdout 在解帧前受字节上限约束，普通打印保留有界前缀，协议帧超限或畸形则失败并停止进程。
宿主回包同时限制单帧与管道积压，不能靠回写巨型工具结果绕过入站限制。1 MiB 是协议安全边界，
不是新的性能调节项；这仍不是 OS 沙箱，也不承诺终止模型自行创建的孙进程。

`blocked:true` 与普通 rejected Promise 都让程序收到 `ToolCallError`；合法输出里出现“denied”
不会被字符串匹配误判。预取消在创建临时目录或子进程前返回，创建期间的取消在异步边界再次检查。

模型可见四问补充：

1. **原文差异**：工具描述与参数 schema 不变；原先正常 resolve 的 blocked 调用改为
   `ToolCallError`，原 `[run_code output truncated at 65536 bytes]` 改为预算内的
   `[run_code output truncated]`，畸形/超限协议新增有界 `run_code protocol error: …`。
2. **token 影响**：没有新增固定提示段；默认关闭仍为零。开启且 SDK 未超预算时维持原声明，
   超预算时按真实字节省略声明，不能把减小字节数直接当成实测 token 收益。SDK 本身超过 1K token，
   本次不新增第二份声明。
3. **KV cache**：正常未超预算的 SDK 与工具描述不变；超预算工具集合的 SDK 变化从该工具段起重建。
   仅开全局实验而没有专属授权的会话会移除工具，工具表及其后前缀因此改变一次；不改逐轮缓存机制。
4. **硬上限**：沿用上述 UTF-8 总预算与协议限额。截断/诊断文本不在总预算之外追加，
   子进程中间结果仍不回灌模型；不宣称 PTC 已有性能收益。

复审后验证：

- `run-code.test.ts` 新增回归首轮 12 pass / 5 fail；补齐协议、stderr 和 SDK 临界后，
  23 pass / 0 fail、103 assertions。真实子进程覆盖超长 console/return/error、混合与中文/emoji、
  跨 chunk、坏 JSON/非对象帧、超大帧/回包/积压、终止帧后不再派发、blocked 与预取消。
- 坏帧与超限用例核对本次程序文件和临时目录已经删除；清理结果以测试后的磁盘文件实际检查为准。
- 主线合跑 `run-code`、`registry`、原有 `soul` 三个测试文件：60 pass / 0 fail，216 assertions。
- 独立终审无重大残余；极端 stderr 先输出超过 8 KiB 空白再输出有用错误时，前缀可能被判作空，
  导致缺少该 stderr 的截断提示。此诊断边界未在本轮继续扩展，不影响总字节上限。

## 261018 只读姿态准入（第三方审计 RC-01）

审计指出 `run_code` 与 `edit` 的权限不等价：程序内可直接调 `Bun.write` / `fs` 落盘，
不经过 `edit` 的授权链，而 `edit` 全 deny 正是只读姿态表达「不改文件」的唯一方式。
与 `bash` 的差别也在这里——shell 的破坏性命令有 `destructive` 检查兜着，程序内的写盘
没有任何信号。

结论与落实：

- **explore 早已安全**：`definition/explore.md` 的 `"*": deny` 白名单没有 `run_code`，
  既有测试 `keeps run_code unavailable to explore` 覆盖。
- **plan 与只读自定义角色此前不设防**：`plan` 只 deny `edit`，`run_code` 落在 defaults 的
  `"*": allow` 里。现在 `tool/registry.ts` 的工具过滤阶段加一条准入：
  `Permission.evaluate("edit", "*", agent.permission).action === "deny"` 时不暴露 `run_code`。
- **这不是沙箱**：它只保证受限角色看不到这个工具，程序本身仍以与 `shell` 相同的 OS 权限
  运行。工具描述里已如实写明「same file permissions as the shell tool」，不宣称只读隔离。
  要让受限角色真正安全地跑代码，需要 OS/容器级隔离，不在本轮范围。
- **回归**：`test/tool/registry.test.ts` 新增两条（plan 不可见、追加 edit 全 deny 后不可见），
  文件内 30 pass / 0 fail。

待办（本轮未做）：判断是否需要把 `bash` 的 `destructive` 检查同样套到程序内的写盘操作——
那属于执行环境设计，不是可见性守卫能解决的。
