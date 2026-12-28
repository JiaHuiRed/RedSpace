# 主人格与工作区分支 · 主入口、连续记忆与按作用域召回

> 2026-12-28 落地选择见[同行 V2](../../implemented/architecture/2026-12-28-workspace-partner-v2.md)。首页继承伙伴档案，工作区独立初生，巡视按需读取。下文记录曾讨论的继承方案。

状态: proposed · 2026-12-28 · 范围: `packages/redspace` 会话归属、Soul 版本、记忆召回与主入口交互

提案依据　[同行 V1.1](../../implemented/architecture/2026-12-25-workspace-partner-v1-1.md) · [V1.2 沉淀](../../implemented/architecture/2026-12-26-workspace-partner-v1-2.md) · [V1.3 共写](../../implemented/architecture/2026-12-26-workspace-partner-v1-3.md) · [V1.5 分界与按需召回](../../implemented/architecture/2026-12-26-workspace-partner-v1-5.md) · [Soul V2](../../implemented/architecture/2026-10-07-soul-system-v2.md) · [Chat 两种产品模式](../../implemented/architecture/2026-11-17-redspace-companion-chat.md) · [Chat Soul 归属](../../implemented/architecture/2026-11-20-companion-soulid-binding.md) · [记忆召回统一](../../implemented/architecture/2026-12-24-memory-recall-unification.md) · [Soul V3](2026-12-24-soul-v3.md)

## 问题

### 1. 日常事务会话在底层没有独立归属

当前会话由 `mode`（`code` / `chat`）和 `projectID` 共同定位，三者绑定关系如下：

- [session.ts](../../../../packages/redspace/src/session/session.ts) `Session.createNext` 要求 `mode === "chat"` 必须携带 `companionID` 且 `ctx.directory` 等于档案目录（`Open Chat in the companion's personal workspace`）；`mode === "code"` 拒绝 `companionID`。fork 同样按这两个条件校验原目录。
- [project.ts](../../../../packages/redspace/src/project/project.ts) `Project.fromDirectory` 的 `unidentified` 分支（第 301–307 行）将非打包模式下无 `.git` 的普通目录和打包模式下的 HOME 目录归入 `ProjectID.global`（`worktree: "/"`）。`file/index.ts` 对 `project.id === "global"` 保留 HOME 目录的专属语义；非 HOME 的未识别 Git 目录与打包模式普通目录走 `pathFallbackId`（路径哈希 16 位）。
- [prompt.ts](../../../../packages/redspace/src/session/prompt.ts) 第 2079、2413 行按 `chatMode` 布尔值关闭工程记忆与 AGENTS 注入，并在第 2117 行要求同行会话运行目录等于原项目根。

由此产生两个产品后果：写年终总结、检查电脑磁盘占用这类非仓库任务，要么落进共享 `global` 会话池，要么进入被限制在个人档案目录 cwd 的 Chat 会话；想让 Chat 会话处理某个具体目录的任务时，其工程上下文与目录归属仍然绑定在档案目录上。

### 2. 主人格与分支的种子链被档案目录拆成两套

`companion-soulid-binding` 将 Chat 的活动 Soul 放在 `companions/<id>/souls/<soulID>.md`，[soul.ts](../../../../packages/redspace/src/session/soul.ts) `sessionSoul`（第 101–113 行）对 `chat` 会话只调用 `companions.getSoul`；同行分支在 `session.ts` 中仅从全局 Soul 注册表（`Soul.Service`）复制种子到 `.redcode/souls/<id>.md`，且 `sessionSoul` 只在 `!chat` 时恢复 `WorkspacePartner` 快照。

结果是：主入口（Chat）里长期相处的 Soul 与各工作区 `.redcode/souls/` 里的同名 Soul 分属两个互不相通的文件来源。主入口的人格底色无法直接充当工作区搭档的种子，「同一个主人格在不同工作区长出各自分支」缺少同源起点。

### 3. 同工作区跨会话召回在指代与时间场景断线

V1.5 之后，常驻前缀只注入 `RedSpace.md` 分界前的手写开头，技术正文依靠每轮词项检索按需召回。V1.5 决策记录中的离线小样已经测出：`run_code 子卡中断` 能命中，而 `接着查昨天那个中断`、`压完又压` 均未命中。

代码层还有两个加剧因素：

- [partner-handoff.ts](../../../../packages/redspace/src/session/partner-handoff.ts) 的 `topicKey(root, content)` 把整段主题正文放进 SHA-256。主题正文每修订一次，条目标识就换一次，导致同一主题的历史版本与向量缓存难以追踪，也无法按稳定键维护「未结 → 已解」的状态流转。
- `splitDraft` 返回的 `topics` 只按文档顺序切分，现行写入习惯多为往后追加，缺少「最近活跃主题排在前面」的稳定约定。模型在未命中关键词时缺少一个低成本线索去知道「这个项目最近有哪些未结现场」。

## 决策

核心结构是一源多枝：**主人格住在全局、面向主入口；各工作区的搭档是主人格在该工作区分化出的分支，正身留在本工作区 `.redcode/souls/`，只承载本工作区的共同经历与磨合结果；工作区共享的 `RedSpace.md` 继续作为项目公共黑板。**

跨会话记忆联想严格发生在「同一工作区键」内部。主人格向各工作区传递底色与显式通用偏好，各工作区的个人经历与技术事实各自沉淀，通过窄通道按需同步。

### 1. 三层记忆与身份归属

| 层 | 物理位置 | 内容与职责 | 预算与可见范围 |
| --- | --- | --- | --- |
| 主人格（Root Soul） | `~/.redcode/souls/<soulID>.md`（全局 Soul 注册表） | 性格底色、思维方式、审美与语气，以及用户明确设定的跨场景通用偏好 | 含元数据 ≤16 KiB；主入口与新建分支种子读取 |
| 工作区分支 Soul | `<工作区>/.redcode/souls/<soulID>.md` | 由受管「底色段」与「工作区成长段」组成：前者记录底色来源，后者记录本工作区磨合出的默契、看法与共同片段 | 含元数据 ≤16 KiB；仅本工作区、本 Soul ID 的主会话装配 |
| 项目共享稿 | `<工作区>/.redcode/RedSpace.md` | `## 技术交接` 上方为用户手写开头，下方为按问题组织的主题段落（`###`） | 整稿 ≤12 KiB；手写开头常驻，技术主题按本工作区范围召回 |

不同工作区里的同一 Soul ID 拥有各自的 `.redcode/souls/` 分支副本，因此各分支可以保留不同的工作默契（例如 RedCode 分支偏向精简交付，游戏项目分支偏向视觉灵感碰撞），而底色始终可追溯到同一个主人格起点。

### 2. 主人格与工作区分支的生长规则

#### 2.1 同源种子与底色标记

工作区首次选定主人格时，从全局 Soul 注册表读取该主人格正文，按既有排他复制规则写入 `.redcode/souls/<id>.md`（沿用 `WorkspacePartner.open`），并在分支文件 frontmatter 中记录 `base_soul_hash`（种子来源的主人格式样哈希）与 `base_soul_id`。

新建分支的 Markdown 正文由一对受管标记划分两个区域：

```markdown
<!-- soul:base -->
（此处为种子时刻的主人格底色正文）
<!-- /soul:base -->

<!-- soul:growth -->
（此处为本工作区磨合出的默契、看法与共同片段，初始为空）
<!-- /soul:growth -->
```

两个标记块合计及 frontmatter 受 16 KiB 总上限约束。`soul:base` 区域内允许搭档在磨合中做个人化微调；`soul:growth` 区域由分支在工作过程中自然累积。没有标记的存量分支副本按整体独立文件处理，继续适用现行 V1.3 全文共写规则。

#### 2.2 主人格底色下行：显式同步，仅作用于受管区

主人格正文的后续编辑默认只影响主入口和之后新建的工作区分支，不改写已有分支。

需要把主人格的新变化带给某个工作区时，由用户显式触发同步（TUI 命令 `/soul sync`、GUI 搭档菜单「同步主人格底色」）：

1. 读取主人格最新正文作为新底色内容，同时读取分支磁盘最新稿并计算成长段哈希。
2. 写入沿用 [partner-guard.ts](../../../../packages/redspace/src/session/partner-guard.ts) 的工作区锁、Git 忽略与普通文件校验、历史归档（`partner-history`）及乐观并发核对。
3. 仅替换 `<!-- soul:base -->` 与 `<!-- /soul:base -->` 之间的文本，`soul:growth` 区域逐字节保留，并更新 frontmatter 的 `base_soul_hash`。超出 16 KiB 时拒绝落盘并提示先整理成长段；无标记的存量分支只展示新旧底色对比，由用户在编辑器中确认合并。
4. 同步结果只对新创建的主会话生效。既有会话沿用创建时冻结的 `soulBodyHash` 与 `session_partner` 快照，冷恢复、换模型与 PromptPin 重读均沿用原版本。

#### 2.3 通用偏好上行：窄通道、仅显式规则

分支向主人格传递信息的唯一自动候选是用户在当前消息中明确表达的跨场景通用规则，例如固定称呼、长期汇报习惯（「以后都叫我……」「以后汇报直接给结果」）。

- 上行目标为主人格 Soul 中独立的受管「通用偏好」小节（上限 1 KiB），或主入口已有的偏好存储；写入前展示原句与目标位置，经既有文件权限或确认流程落盘。
- 项目事实、工作区小名、个人经历片段和单项目内的技术教训留在原工作区分支与本工作区 `RedSpace.md`，不进入主人格正文，也不参与其他工作区的召回候选。

### 3. 主入口与个人空间 Project

#### 3.1 个人空间 Project 替代 `global` 杂物池

为日常事务主入口引入独立的个人空间归属：

- 新增固定项目标识 `ProjectID.personal`（字面量 `personal`），对应目录 `~/.redcode/personal/`（首次使用时创建，非 Git 仓库，`worktree` 等于该目录）。
- `Session` 在个人空间发起的会话其 `project_id` 固定为 `personal`、`directory` 为该目录，从而与任意 Git 仓库及 `ProjectID.global` 会话池分开，并拥有自己独立的 `workspaceScope` 键。
- 修改 `Project.fromDirectory`：非 HOME 的普通无 Git 目录在源码与打包模式下统一使用 `pathFallbackId(directory)` 获得独立 `path-<hash>` 标识，不再落入 `ProjectID.global`。HOME 根目录的 `global` 兼容行为保留在 `Project.fromDirectory` 显式 HOME 分支与 `file/index.ts` 现有判断内，维持文件索引旧契约。

#### 3.2 主入口会话与上下文包（Context Bundle）

主入口在现有产品形态上对应「主人格的主会话」。为把上下文与身份解耦，引入会话级挂载配置，保存在 `storage` 键 `session_context/<sessionID>`：

```ts
type SessionContext = {
  /** 挂载的工作区根目录；主入口默认态为空 */
  workspaceRoot?: string
  /** 该工作区上下文接入的时间戳 */
  mountedAt: number
}
```

配套调整 `session.ts`、`soul.ts` 与 `prompt.ts` 的装配规则：

1. **统一 Soul 来源**：主入口会话的 Soul 直接从全局 `Soul.Service`（`~/.redcode/souls/`）读取并冻结 `soulBodyHash`。存量 Chat 会话迁移时，将 `companions/<id>/souls/<soulID>.md` 的活动正文按原 `soulID` 注册回全局 Soul 注册表（同名不同内容时以 `<soulID>-migrated` 落新 ID 并更新对应会话绑定，保留原档案目录副本供追溯）；迁移完成后 `sessionSoul` 对 `chat` 会话同样支持 `souls.get`，后续新会话统一从全局注册表选择主人格。
2. **放开 Chat 目录硬锁**：`Session.createNext` 与 `fork` 保留 `companionID` 归属字段的兼容读取，新建主入口会话允许 `companionID` 为空（纯主人格会话）或保留旧档案标识，且 `directory` 取个人空间目录或用户指定目录，不再要求等于 `companion.directory`。fork 允许切换到调用方指定目录并重新解析该目录的上下文包。
3. **装配由上下文包驱动**：替换 `prompt.ts` 中单一的 `chatMode` 开关（第 2413 行 `instruction.system({ memory: !chatMode, agents: !chatMode, ... })`）与 `globalOnly` 判断：
   - `workspaceRoot` 存在时：加载该目录适用的项目 `AGENTS.md`（复用 `instruction.ts` 的来源发现与预算逻辑）；若该目录启用同行，同时加载其 `RedSpace.md` 快照与对应分支 Soul 快照；工程记忆召回包含该工作区键下的项目主题与既有全局通用经验。
   - `workspaceRoot` 为空时：加载全局 AGENTS、工具契约、Soul、个人上下文快照（`companion-continuity.ts` 的有界快照机制复用于主人格）与全局通用记忆；项目 `AGENTS.md` 与项目技术稿不参与本次请求。
4. **挂载入口与 cwd**：主入口会话的默认 cwd 为 `~/.redcode/personal/`。用户在 GUI/TUI 通过工作区选择器「挂载到当前会话」或在消息中点名项目目录触发挂载（例如「挂载 RedCode 工作区」），更新 `session_context/<sessionID>` 并仅对下一条用户消息起的装配生效；会话已经冻结的首轮固定前缀如需保留，可在挂载时采用分叉新主会话承接，UI 上呈现为同一主入口线程的连续上下文。首版实现选择：**挂载状态仅在新主会话或显式重开主会话时装入固定前缀；会话内临时查另一目录文件直接由工具带路径完成**。这样前缀冻结规则最干净。
5. **执行落点**：写年终总结、生成报表等产物保存路径由用户指定或当前任务上下文指定，工具按绝对路径写入并沿用既有 `external_directory` 与写入权限审批；bash、computer-use、搜索等工具在主入口完整可用。

### 4. 同工作区记忆召回：轻量目录 + 稳定主题键 + 三路检索

#### 4.1 稳定主题标识与文档排序约定

修改 `partner-handoff.ts`：

- `splitDraft` 在返回 `topics`（正文切片）之外，为每个主题额外解析出 `heading`（`###` 行原文去掉标记与首尾空白）与 `topicId`。
- `topicKey` 改为对 `[root, normalizeHeading(heading)]` 做 SHA-256（取前 16 位），其中 `normalizeHeading` 统一全半角空白并去除可选的状态前缀标记，使同一主题在修订正文后保持同一 `topicId`；正文哈希另存为 `contentHash` 供向量缓存失效判断。
- 旧格式 `topicKey` 生成的历史召回记录仅用于「仍在历史中不重复注入」的去重核对：装配时同时按新旧两种键比对一次，兼容存量快照与历史消息。

写入约定同步更新到记忆技能与固定提醒（实施阶段修改 `seed/skill/memory/SKILL.md` 与 `workspace-partner.ts` `reminder`，按仓库规则核对注入预算与模型可见字节）：

- 新主题插入 `## 技术交接` 正下方首位；修订同主题时原地更新该主题正文并将该主题移至首位。这样 `splitDraft().topics` 的数组顺序天然就是最近活跃顺序。
- 选题与段落聚焦「症状（下次如何认出同类问题）→ 已排除的假设 → 验证有效的做法与适用条件」；被证伪的旧结论在原处替换。已解决且证据已沉淀到 `docs/` 的主题，留下结论与相对链接或按容量整理，目录只反映当前稿中仍在前列的主题。

#### 4.2 常驻「未结与近期主题目录」（预算 ≤640 B）

从会话创建时冻结的 `WorkspacePartner.Snapshot.draft` 生成目录文本，新增函数 `WorkspacePartner.topicIndex(draft)` 并在 `WorkspacePartner.open` 时一并算好存入 `Snapshot` 的 `topicsIndex` 字段（`session_partner/<sessionID>` 持久化）：

- 取 `splitDraft(draft).topics` 前 12 个主题，每行只取该主题的 `###` 标题文本。
- 单行标题按 Unicode 码点截断至最多 32 个码点（超长加 `…`），格式为 `- <标题>`。
- 整段 UTF-8 硬上限 640 B（含段首标签 `项目主题索引：\n`）；超出时按整条丢弃末尾行，保证不截半行。
- 空白模板、旧稿未分界或主题为空时该字段为空字符串（0 B）。已有无 `topicsIndex` 字段的旧快照在恢复时按原规则装配（不注入目录），保证旧窗前缀逐字节不变。

目录放在 `WorkspacePartner.reminder` 对应的 `MEMORY` 提示位置（紧邻手写开头注入位），内容只来自本工作区冻结快照。模型据此直接识别「这个项目最近有哪些主题」，需要细节时再按标题读取原段落或调用 `partner_history`。

#### 4.3 作用域内三路召回

沿用 [memory-recall.ts](../../../../packages/redspace/src/session/memory-recall.ts) 的触发时点与历史固定机制：每条新的主用户请求首次发送时选取一次，写入该消息并参与历史去重；工具轮、冷恢复和压缩重放不重复追加。所有项目主题候选先按当前 `WorkspacePartner.Snapshot.root` 计算出的工作区键过滤。

候选池分为两个独立子池，共享原有总预算 `DEFAULT_MEMORY_RECALL.turnBudgetBytes = 3,072`：

- **项目主题子池**：上限 2 条、合计不超过 2,048 B（单条仍 ≤1,536 B），候选为本工作区快照的 `topics`。未挂载工作区或会话非同行时，该子池为空，额度释放给全局子池使用（总量仍 ≤3,072 B）。
- **全局通用经验子池**：上限 1 条（若项目子池为空则最多 3 条），使用剩余额度（项目子池满时最多 1,024 B），候选为现有全局记忆库中去除项目与个人细节的通用经验。

项目主题子池内部用三路信号打分合并：

1. **时间/近因信号**：先对本轮查询做一次本机时间解析（「昨天」「前天」「上次」「最近」「之前」映射到具体日期区间或近因权重；当前时间取自本机时钟）。命中文档主题顺序（越靠前越近因）与解析出的时间区间接近的主题加权；纯指代词查询（如「接着查昨天那个中断」）由此直接命中最近更新的未结主题。
2. **精确词项信号**：复用 `memory-recall.ts` 现有的分词、查询长度与词项匹配逻辑（`MIN_QUERY_CHARS`、`MAX_QUERY_CHARS` 规则沿用），对路径、错误码、专有标识符与主题标题精确命中给予更高权重。
3. **语义向量信号**：为本工作区主题的标题与正文前 1 KiB 预计算 embedding，持久化在 `supermemory.db` 新表 `partner_topic_embedding`：

   | 列 | 类型与约束 | 说明 |
   | --- | --- | --- |
   | `topic_id` | TEXT，与 `model` 联合主键 | 稳定主题标识 |
   | `workspace_key` | TEXT，非空，建索引 | 所属工作区键；查询首条件 |
   | `model` | TEXT，非空 | 生成该向量的模型标识，换模型自然隔离 |
   | `content_hash` | TEXT，非空 | 正文指纹，用于判断是否需要重算 |
   | `vector` | BLOB，非空 | float32 向量字节 |
   | `updated_at` | INTEGER，非空 | 向量生成时间 |

   向量查询流程：
   - 查询 SQL 固定带 `WHERE workspace_key = ? AND model = ?`，在数据库层排除其他工作区及其他模型的向量。
   - 候选向量与当前查询向量的余弦相似度在内存中对候选集（单工作区主题数 ≤200 个，超出时先取最近更新的前 200 个参与语义检索）计算。
   - 生成时机：主题向量在写入 `RedSpace.md` 完成或新会话创建后的后台空闲任务中补齐（复用既有有界任务队列与超时参数），`content_hash` 未变直接复用。查询向量在请求前同步计算一次并设 800 ms 超时，超时、未配置 embedding 模型或预算未授权时，本轮自动退化为「时间/近因 + 精确词项」两路召回，主链路不因此报错或重试。

最终排序采用倒数排名融合（RRF，三路名次加权相加），取前 2 名装入项目子池字节预算。条目在请求中的标注与现行召回一致：标明来源路径与主题标题，附低信任历史背景属性，不授予写权限。

### 5. 模型可见四问与缓存纪律

1. **模型实际看到的内容**
   - 主入口未挂载工作区：统一基础契约（含工具使用与边界规则）+ Soul + 主人格个人上下文快照 + 工具说明 + 全局 AGENTS；挂载工作区的新会话额外带上该工作区 `AGENTS.md`、手写开头（常驻）与主题目录（≤640 B）。
   - 每个请求中 Soul 正文只有一份来源：主入口取主人格版本快照；工作区分支会话取该工作区 `.redcode/souls/<id>.md` 对应 `soul_version` 的快照（沿用现行快照存储，正文更新只在新会话读取）。
2. **Token 用量**
   - 同行新会话固定前缀净增仅为目录段，最坏 640 B（按 `estimateReporting` 估算约 200–250 token；空主题时为 0 B）。
   - 召回部分总预算维持单轮 3,072 B、单条 1,536 B、会话累计 24 KiB（`sessionBudgetBytes = 24 * 1024`）不变，项目子池与全局子池只是内部分配。
   - 底色同步只替换既有 Soul 位置内的文本，不增加重复段落。
3. **KV Cache**
   - 目录与手写开头一样来自创建时冻结的 `WorkspacePartner.Snapshot`，同一会话内逐字节稳定；冷恢复、换模型、compaction 后按 `session_partner` 快照重建。
   - 主人格编辑、分支 `soul sync` 与工作区挂载切换全部只影响新创建的主会话；运行中会话沿用既有 `pinnedSystem` / PromptPin 快照。
   - 召回条目在新用户消息上持久化，后续轮次按既有历史回放顺序与字节发送，不改变已缓存前缀。
4. **硬上限与降级**
   - Soul 单文件（含 frontmatter）≤16 KiB；`RedSpace.md` ≤12 KiB；目录段 ≤640 B。
   - 向量表单主题只保留每个模型一行，主题从 `RedSpace.md` 移除后由下次索引维护删除对应 `topic_id` 行，表规模随主题数有界。
   - embedding 不可用或未授权时召回走两路降级；Soul 底色标记损坏（缺失闭合标记或多个同名开标记）时拒绝自动同步并保留磁盘原文件。

## 迁移与兼容

- **存量分支 Soul**：无 `soul:base` 标记的 `.redcode/souls/*.md` 保持原格式读取，`base_soul_hash` 为空。用户主动执行一次「同步主人格底色」时，生成标准双标记副本，原正文全部放入 `soul:growth` 区、新主人格正文放入 `soul:base` 区；转换前先归档原文件到 `partner-history` 并展示预览，用户确认后落盘。
- **存量 Chat 档案**：保留 `companionID` 与会话列表筛选，老会话继续按原快照与原档案 Soul 运行。首次将某档案主人格升级为主入口默认人格时，把 `companions/<id>/souls/<soulID>.md` 导入全局 Soul 注册表并记录来源映射；用户之后新建的主入口会话统一走全局注册表版本。
- **同行启用方式**：`.redcode/.partner` 标记与 Git `check-ignore` 校验继续作为工作区共享稿与分支 Soul 的启用前提，避免预览临时目录时自动生成本地人格副本。主入口挂载某目录时，若该目录未启用同行但有 `AGENTS.md`，仅挂载 `AGENTS.md` 与普通文件上下文，不复制 Soul 私稿。

## 落地次序

每个阶段独立交付、独立可回退；涉及 OpenAPI schema 的改动同步跑 SDK 与 OpenAPI 生成，涉及提示词/技能正文的改动按仓库规则核对装配与注入预算。

1. **阶段一：主入口归属与上下文包解耦**
   - 新增 `ProjectID.personal` 与个人空间目录；统一非 HOME 普通目录 `pathFallbackId` 行为。
   - 扩展 `session_context/<sessionID>` 存储、`instruction.ts` 装配参数（以挂载上下文替代单一 `chatMode` 开关）、放开 Chat 目录硬锁；完成存量档案 Soul 到全局注册表的导入映射。
   - 验证：`test/session/session.test.ts`、`prompt.test.ts`、`soul.test.ts`、`test/project/` 定向用例，`bun run typecheck`，HTTP API 场景同步补 `httpapi-exercise`。
2. **阶段二：主人格—分支生长契约**
   - 实现双标记解析、新分支种子写入 `soul:base` / `soul:growth`、frontmatter `base_soul_hash` 记录。
   - 实现 `/soul sync` 命令与桌面「同步主人格底色」入口，接入 `partner-guard` 锁与历史归档。
   - 验证：双窗并发同步、用户手改成长段保护、超限拒写、旧窗快照不变等用例（扩展 `test/tool/partner-guard.test.ts`）。
3. **阶段三：主题目录与两路召回**
   - 落地稳定 `topicId`、`WorkspacePartner.topicIndex`（640 B）与新旧 `topicKey` 去重兼容；上线「时间/近因 + 精确词项」两路召回与 2,048 B / 1,024 B 子池分配。
   - 更新 `seed/skill/memory/SKILL.md` 的写入约定（顶部插入、同主题原地修订）。
4. **阶段四：语义向量召回与同题验收**
   - 接入 `partner_topic_embedding` 表与异步预生成队列，开启第三路 RRF 合并。
   - 跑第 6 节同题对照验收，依据总任务成本数据决定是否默认开启语义通道。

## 验收

### 1. 程序可核对的行为

- 主入口归属：在个人空间新建主会话后，`project_id === "personal"`，`directory` 等于个人空间目录；在该会话中让模型读取桌面文件并把汇总保存到桌面指定路径，工具正常完成权限审批，文件落点与目标路径一致，会话列表出现在主入口而非任一 Git 项目下。
- 主人格同源：主入口选定主人格 `karina` 后，在两个启用了同行的测试工作区分别新建分支会话，两份 `.redcode/souls/karina.md` 的 `soul:base` 初值哈希均等于主人格当前版本哈希；各自写入不同的成长段后互不影响。
- 底色同步边界：分支在 `soul:growth` 写入独有片段并由用户手动修改一句后执行 `/soul sync`，同步后 `soul:growth` 区间正文的 SHA-256 与同步前一致，旧会话 `soul_body_hash` 与 `session_partner` 快照不变，新会话前缀包含新底色。
- 工作区隔离：在 A 工作区写入个人片段与标题主题（含专属小名），在 B 工作区提相同查询并检查请求证据与 `partner_topic_embedding` 查询日志：项目主题候选与向量 SQL 均只带 B 的 `workspace_key`；主入口未挂载工作区时请求中项目主题召回条数为 0。
- 字节与缓存：主题数 0、12、30 三档快照下目录均 ≤640 B 且不截半行；同一会话首轮与后续工具轮、压缩后重放的固定前缀字节完全一致。

### 2. 同题效果对照（沿用 V1.5 方法）

同一模型、同一份工作区与预置 `RedSpace.md`，比较三组新窗：A 为现行 V1.5（仅手写开头常驻），B 为「手写开头 + 主题目录常驻 + 两路召回」，C 在 B 上加语义向量通道。每组换 3 种说法重复测试：

| 试题 | 观察指标 |
| --- | --- |
| 只说「接着查昨天那个中断」「上次没弄完的那个」 | 首轮是否定位到正确主题；补读次数与是否让用户重述 |
| 换说法描述旧症状（词面与交接标题不重叠） | B 与 C 的首次定位率；无关主题误注入次数 |
| 纯改侧栏等无关小任务 | 目录与召回是否干扰交付；总输入 token 与缓存命中量 |
| 制造一次误判纠正后继续推进 | 同主题段落是否原地更新；下一次新窗是否复现旧误判 |
| 连续积累 30 个主题并跨两周模拟更新 | 目录是否稳定反映近期主题；前缀字节是否封顶在 640 B |

比较整项任务的误判率、返工次数、补读往返、用户重复交代次数与总输入 token（区分缓存命中与未命中）。C 相对 B 只有在提升首次定位率或降低返工的前提下才保留默认开启。

## 备选与否决理由

- **个人 Soul 正身收归全局、项目目录只放共享稿**：未采纳——各工作区任务性质不同，搭档在各处磨合出的相处方式与局部判断值得保持差异；全局单一正身会把各分支重新压平，也容易把工作区私人片段带入其他工作区。本方案保留 `.redcode/souls/` 作为分支正身，只统一其种子来源与主入口 Soul 注册表。
- **全量技术交接常驻固定前缀**：未采纳——项目积累后前缀线性膨胀，无关任务也会被大量排查细节占据上下文；常驻 ≤640 B 目录加按需召回在成本与现场可达性之间更稳。
- **纯语义向量单路召回**：未采纳——文件路径、错误码、两人约定的专有名词强依赖精确词项匹配，单路向量在罕见标识符上稳定性弱；三路合并（或首版两路）兼顾精确命中与跨说法联想。
- **主人格修改后每次新窗自动覆盖分支全文**：未采纳——会覆盖分支在本工作区磨合出的成长内容，使各工作区的搭档趋同；改为受管底色段显式同步。
- **挂载工作区在运行中会话热改固定前缀**：未采纳——中途改写系统段会击穿 KV cache 并改变 PromptPin 语义；首版保持会话内前缀冻结，挂载关系在新主会话生效，会话内跨目录任务由工具直接按路径完成。
