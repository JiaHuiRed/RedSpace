# Chat 从同一伙伴的持久会话召回原话

状态：implemented

## 问题与决策

个人日记是精选内容；没有进入日记的原话仍由 Session 持久化，但此前 `session_query` 默认排除当前会话，并允许按工程目录扩大范围。Chat 需要在压缩后、新会话中查询同一伙伴的经历，不能把不同伙伴、Code 或子任务的内容混成个人记忆。

复用 `session_query` 的有界数据库读取，直接查询现有消息表（精选片段仍由日记机制维护）。工具执行时读取调用会话的持久绑定并强制限定查询条件：`mode=chat`、相同 `companion_id`、根会话（包含当前会话）；目录、会话 ID、part ID 和游标参数均只在该范围内生效，仅向 Chat 主会话开放此工具。返回字段仅包含有原始 text 的消息（过滤 ignored、synthetic、压缩摘要与工具结果 part），保留角色、时间和原文 ID。Code 的工程查询行为保持原样。

使用既有 `session_query` 权限键，Chat 的范围为 `companion:<id>`。`companion_memory` 描述补充：日记缺少细节且有 `session_query` 时，检索短语并回读原文；空页带游标时继续查，不能以一页未命中推断用户没说过。既有 `read`、精选 `remember` 与保存权限不变。

RedClaw 的参考机制是 `memory_search` → `memory_get` 和 `sessions_history`，参考版本 `49ccafcabfce4252eec93f6c67b2950cab096ede`；本实现复用 RedSpace 正典库，没有复制其独立索引或运行时。

## 验证与限制

- 定向查询测试 8 项通过：原有 Code 行为、分页、中文字面搜索、预算、权限与取消；新增同伴作用域覆盖当前/旧会话、跨身份/Code/子任务拒绝、摘要/注入/回显排除、角色归属及空页续查。
- 实际 SessionPrompt → provider fixture 1 项通过：用户谈到的细节没有写入日记，也不在新 Chat 的启动快照中，经工具查询后原话进入下一次请求；期间 system 和工具表不变，Code 不携带该细节。
- 包级 typecheck 通过。合成 provider 验证请求链路，不是对真实模型永不遗忘、人格不漂移的承诺。
- 沿用原查询预算：每页最多扫描 1000 个 part，结果默认 8 KiB / 2048 估算 token，硬顶 16 KiB / 4096；多页低命中查询需要继续检索，底层 SQL 元数据排序没有固定时延保证。
- 本提交解决 RedSpace 已持久化聊天的召回；旧 OpenClaw JSONL 的语义导入曾另行实现，该入口现已退役。

## 模型可见四问

1. **内容**：`session_query` 描述由“other sessions in cwd”补充为 Chat 固定同伴范围、包含当前会话且仅原始对话；`companion_memory` 增加日记之外的聊天召回说明。工具 schema、system、原始消息和结果结构不变。
2. **token**：描述分别由 492 → 674 字节、1569 → 2063 字节，按仓库 `Token.estimate` 增加约 45 / 124 token；Chat 合计约 169，Code 约 45。没有逐轮新增固定前缀或额外模型调用。
3. **KV cache**：发布后的工具描述段一次性变化；之后同一会话的工具表和 system 保持稳定。命中原文只作为本次工具结果进入历史。
4. **硬上限**：声明是固定源码；输入沿既有 schema 限额，结果沿原查询字节/token/扫描上限。游标绑定同伴 ID 与筛选条件，不引入整库注入。

## 2026-12-01 精确锚点的相邻原话

搜索「还是第二个吧」只能找到选择本身，单独回读这条消息仍不知道前一条给了哪两个选项。沿用现有 `read`，新增可选 `include_neighbors: true`，在精确校验 `session_id + part_id` 后读取同会话前后各最多两条原始消息。省略该参数时维持原行为；Code、搜索操作和非绑定主 Chat 不能启用它。

- 邻居沿用同伙伴、主 Chat、目录和分支约束，排除摘要、synthetic、ignored 及所有工具结果。未知、错会话或范围外的锚点直接报未找到，不近似匹配，也不跳到另一会话。
- `role`、`after`、`before` 只筛选锚点，邻居可跨角色和时间边界，否则用户回复会丢掉前一条助手给出的选项。过滤结果始终限定在已绑定的伙伴与根会话集合内。
- 按消息创建时间、消息 ID、part ID 排序；同一消息的多个文本 part 合并归属为该消息的一条邻居记录。返回原始角色、时间和 ID 原文。
- 保留原有锚点字段，额外返回正序的 `neighbors`；整包共享原有的字节/token 总预算，按返回邻居条数在总预算内分配。预算或扫描上限导致省略时以 `neighborsTruncated` 明示，文本切片仍用码点 `nextOffset` 续读。小预算优先保证锚点完整返回，邻居在剩余预算内按序装入。

没有增加搜索索引、配置项、模型调用或常驻 system 提示。选择显式参数而非所有回读自动扩窗，是为了保留原单片读取和续读成本；原文只在请求邻居时进入工具结果。旧会话工具 pin 不主动刷新，在加载新代码后新建 Chat 使用新声明。

模型可见变化限于工具声明和按需回读结果。工具描述开头从 `Search stored history or read a hit by session_id + part_id.` 改为 `Search by case-sensitive literal or read by session_id + part_id.`，缩短其余说明给新参数腾出空间。用实际生成的 JSON Schema 序列化 `{name, description, parameters}`，1,781 → 1,779 字节，按 `Token.estimateReporting` 均为 445 token。工具声明从首处差异起可能影响供应商缓存；同一新会话后续请求的 system 和工具表稳定。整包输出默认 8 KiB / 2,048 估算 token，硬顶 16 KiB / 4,096；不按邻居数倍增。这些数字不是供应商计费或命中率实测。

验收用归档的旧 Chat 排除启动回忆的干扰：新 Chat 先搜到用户的「还是第二个吧」；mock provider 在回读前看不到选项，回读后收到带助手角色的原话「第一个选山间木屋，第二个选海边灯塔。」。另测跨伙伴、错会话、权限拒绝、多 part、同时间排序、截断续读偏移及共享扫描/输出上限。验证的是可读到的原话，不是模型能否每次主动召回。
