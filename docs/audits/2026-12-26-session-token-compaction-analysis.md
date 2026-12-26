# RedSpace 会话 Token 消耗与 Compaction 机制实证分析

**日期**：2026-12-26  
**数据窗口**：2026-12-10 10:21:49 ~ 2026-12-26 11:05:09（本地库最近 150 个 session）  
**口径声明**：本文所有数字来自本机 `~/.redcode/data/redcode.db` 与 RedSpace 现行源码，未使用估算替代实测；涉及因果推断处单独标注。

---

## 摘要

对最近 150 个会话（104 个主会话、46 个子代理）、16,934 条 `step-finish` 与 33 次 compaction 的逐笔核算表明：主会话累计 API token 的中位数为 **19.38M**，核心档位 **10M–50M**（占 50%），但其中 **97.5% 是 `cache.read`**，真正的新增输入与输出中位数仅 **456.8k**。压缩由上下文窗口驱动，而非累计消耗驱动：24 个触发过压缩的主会话首次压缩前累计 API total 中位 **39.23M**、触发时窗口上下文 `tokens_before` 中位 **281.2k**，压后 `tokens_after` 中位 **76.7k**，净减 **203.1k**。配置兜底线为 400k，与实测 281k–290k 的差额来自触发判据（provider 报告的单次请求 `tokens.total` / preflight 估算）与展示判据（历史正文本地估算）的口径差异。单次压缩的直接代价为**中位 44.5s 的模型调用**加**一次前缀缓存重置**；一条完整请求链实测到压缩调用 245.7k 全价 miss、压缩后首轮再付 99.8k miss，总计约 345.5k 全价 token。据此，本文提出按剩余工作预期分层触发、前置本地廉价裁剪、统一计数据口径、压缩后前缀定稿等改进建议。

---

## 1. 数据与方法

### 1.1 数据来源与校验

| 项 | 值 |
| --- | --- |
| 数据库 | `~/.redcode/data/redcode.db`（只读打开，未写入） |
| 样本 | 按 `session.time_created DESC LIMIT 150`：104 主会话（`parent_id IS NULL`）+ 46 子代理 |
| 明细 | `part` 表中 16,934 条 `step-finish`、33 条 `type='compaction'` |
| 交叉校验 | 逐会话 `step-finish.tokens.total` 累加与 `session` 表五项 token 合计 **`diff=0`**（全部 150 条一致） |
| 压缩事件校验 | `part.compaction` 的 24 会话 / 33 事件与 `context_compaction_block` 的 24 会话 / 33 块完全一致 |
| 子代理排除 | 46 个子代理均无 compaction；涉及压缩的结论等价于「主会话」 |

### 1.2 指标口径

- **累计 API total**：`Σ step-finish.tokens.total`。单次 `tokens.total = context + output + reasoning`，`context = input(未命中缓存) + cache.read + cache.write`。这是 API 报告的吞吐总量，缓存读也计入其中。
- **真实新消耗**：`Σ (input + output + reasoning)`，即排除 `cache.read`，近似实际需要模型重新计算与生成的部分。
- **`tokens_before` / `tokens_after`**：`part.compaction.data` 中回填的压缩前后上下文估算值，代表**历史正文视图**，不含系统提示词、工具定义与当轮输出。
- **缓存命中率**：`Σ cache.read / Σ tokens.total`。

复现脚本与完整明细见附录 A。

---

## 2. 现状：会话 Token 分布与缓存经济学

### 2.1 总体分布

150 个会话累计 API total **3,128.86M**，其中 `cache.read` **3,048.08M（97.4%）**，输出+推理仅 **12.56M（0.40%）**。

| 分位数 | 主会话累计 API total (n=104) | 主会话真实新消耗 (n=104) | 子代理累计 total (n=46) |
| --- | --- | --- | --- |
| min / p10 | 0.00M / 1.78M | 0.0k / — | 0.02M / 0.05M |
| p25 | 6.33M | 229.4k | 0.22M |
| **中位数** | **19.38M** | **456.8k** | **0.38M** |
| p75 | 42.47M | 1,005.3k | 0.87M |
| p90 | 69.58M | 1,857.1k | 2.79M |
| max | 148.99M | 3,420.0k | 9.63M |

主会话累计总量分档：`<1M` 6 个、`1–5M` 19 个、`5–10M` 8 个、**`10–50M` 52 个（50%）**、`≥50M` 19 个。**1–50M 覆盖 79/104（76%）**，即日常任务会话的主档位是 10–50M API token，折合真实新消耗约 0.23M–1.5M。

子代理与长任务主会话分属两个数量级：46 个子代理中位 0.38M、最大 9.63M，缓存命中率 93.7%，从不触发压缩。

### 2.2 缓存主导的成本结构

97.4% 的 token 是缓存读，意味着「会话总计消耗 19M token」并不等于烧掉 19M 的算力或费用。模型侧真正的边际成本集中在：
1. 新增输入（miss）与输出/推理，主会话中位 456.8k；
2. **前缀缓存失效后的重建**——每次压缩都会让既有前缀作废，是新消耗的主要突发来源。

因此讨论压缩经济性，必须以「全价 miss + 模型调用延迟」为成本，而不是以累计 total 为成本。

---

## 3. Compaction 机制（源码事实）

### 3.1 本机生效配置

`~/.redcode/redcode.jsonc:108-122` 与 `~/.redcode/redcode.local.jsonc:50-51` 一致生效：

```
compaction.auto = true, compaction.prune = false
native.enabled = true
trigger_tokens = 400_000   // 兜底触发线
target_tokens  = 110_000   // 压后目标
reminder_tokens = 220_000
soft_ratio = 0.85, prune_ratio = 0.925   // 340k 黄 / 370k 橙 / 400k 红
```

配置注释明确了设计定位：**400k 只作忘记手动压缩时的机械兜底，日常由输入框按钮在 ~340k 主动压缩**；target 从 120k 下调到 110k 的依据是长会话审计中「重建中位 149k、R/C 0.43」。

`packages/redspace/src/config/native-compaction.ts:23-25,163-195` 的默认值是 trigger 250k / target 130k / reminder 220k；`resolve()` 会按 `overflow.usable()` 把 trigger 夹到模型可用窗口，并等比缩放 target 与 reminder。

### 3.2 触发链与关键常量

| 环节 | 源码位置 | 机制 |
| --- | --- | --- |
| 可用窗口 | `session/overflow.ts:9-19` | `usable = model.limit.input - min(20k, maxOutput)` 或 `context - maxOutput`；`COMPACTION_BUFFER = 20_000` |
| 触发线 | `session/overflow.ts:57-66` | native 开启时 `ceiling()` 直接返回 `native.triggerTokens`（按 usable 夹取）；关闭时才走 `min(threshold, usable)` |
| 触发判据 | `session/overflow.ts:87-117` | `tokenCount = tokens.total \|\| (input+output+cache.read+cache.write)`，单次请求 `count >= ceiling`；`context===0` 时不自动压 |
| 请求前 preflight | `session/prompt.ts:2967` | `plannedTokens >= budget.triggerTokens` 时在发出请求前先触发 native 压缩，不等 provider 报溢出 |
| 分级预警 | `session/overflow.ts:35,69-85` | soft=0.6 / prune=0.8（legacy）或 0.85 / 0.925（native），只改颜色，不执行摘要；native 下 legacy prune 不运行 |
| 本地裁剪 | `session/compaction.ts:48-50,510-528` | `PRUNE_MINIMUM=20k`、`PRUNE_PROTECT=40k`，裁剪陈旧工具输出；当前配置 `prune=false` |
| 保留最近轮 | `session/compaction.ts:99-106,314-319` | `DEFAULT_TAIL_TURNS=2`，`preserveRecentBudget = min(50k, max(2k, usable*0.25))` |
| 估算方法 | `session/compaction.ts:432-442` | `estimateModelMessages`：文本按 chars/4、图片按路由投影计价，避免 data URL 被夸大 |
| 压缩请求前缀复用 | `session/compaction.ts:676-708` | `requestSnapshot` 复用已发主请求的 agent/system/tools，压缩调用尽量对齐主请求前缀；超限则逐级缩短本地视图 |
| 熔断 | `session/compaction.ts:55-61,84-98,944-967` | 连续 3 次在不足 3 个完整 tool turn 内回填则拒绝该轮自动压缩；状态在进程内 Map，重启清零，只在压缩成功后推进 |
| 标记回填 | `session/compaction.ts:797-808,1330-1346` | 压缩成功后回填 `tokens_before/after/duration_ms`；另有 `appendFileTags` 在摘要文本后追加读写文件清单 |

### 3.3 触发判据与展示判据的口径差

`isOverflow` 比较的是**单次请求**的 `tokens.total`（含 `cache.read`、系统提示词、工具定义、当轮输出与推理）或 preflight 估算；而 `part.compaction.tokens_before` 是压缩后对**active 历史正文视图**的本地 `estimateModelMessages` 估算（`compaction.ts:801-808`、`1337-1345`）。二者不是同一个量。

**推断（未逐请求核对）**：本机实测 `tokens_before` 中位约 284k、配置 trigger 400k，约 116k 的差额主要来自系统提示词、工具定义、当轮输出/推理、已折叠块，以及 provider 报告值与本地 chars/4 估算的方法差异。这也解释了「面板显示的历史正文不到 400k 就自动压缩」的表面矛盾。

---

## 4. 实测结果

### 4.1 首次压缩前与压缩间隔（主会话，n=24）

| 指标 | 中位 | 均值 | p25–p75 | min–max |
| --- | --- | --- | --- | --- |
| 首次压缩前累计 API total | **39.23M** | 43.01M | 35.05M–47.94M | 24.42M–101.64M |
| 首次压缩前真实新消耗 | **587.5k** | 817.7k | 550.8k–833.2k | 376.5k–2,831.5k |
| 首次压缩 `tokens_before` | **281.2k** | 319.5k | 267.7k–301.1k | 207.5k–931.6k |

全部 33 次压缩：
- `tokens_before` 中位 **289.8k**（p25 270.2k / p75 307.4k，p90 340.2k）；
- `tokens_after` 中位 **76.7k**（p25 70.5k / p75 100.2k）；
- **净减中位 203.1k**（均值 209.6k，min 104.7k / max 512.1k）；
- 距 `target_tokens=110k` 仍有余量，说明压缩后正文视图低于含系统/工具的目标预算；
- 24 个有压缩会话累计 1627.19M / 33 次 ≈ **49.31M API total/次**；相邻压缩间隔（n=9）累计 total 中位 **27.12M**、均值 30.94M（p10 19.39M / p90 47.31M）；
- 33 次中 auto 26、手动 7、overflow 0；压缩耗时**中位 44.5s**、均值 51.1s、p90 87.4s、max 156.9s。

104 个主会话中仅 24 个（23%）触发过压缩，压缩次数分布：0 次 80、1 次 17、2 次 5、3 次 2。

### 4.2 模型维度

| 模型 | 主/子会话 | 压缩会话/次数(auto) | 主会话 total 中位 | 新消耗中位 | cache 占比 | tokens_before 中位 |
| --- | --- | --- | --- | --- | --- | --- |
| `opencode-go/deepseek-v4.1-flash` | 76 / 3 | 22 / 30 (25) | 24.66M | 544.8k | 97.6% | 283.9k (268.6k–298.5k) |
| `opencode-go/hy4-flash` | 23 / 0 | 1 / 1 (0) | 4.66M | 220.2k | 96.8% | 557.1k（手动） |
| `openai/gpt-6-luna` | 1 / 3 | 1 / 2 (1) | 53.22M | 1,569.5k | 96.6% | 675.6k (419.5k–931.6k) |
| `openai/gpt-6.3-astra` | 3 / 6 | 0 / 0 | 15.59M | 253.4k | 97.9% | — |
| `deepseek/deepseek-flash` | 1 / 0 | 0 / 0 | 19.33M | 327.3k | 98.3% | — |
| `openai/gpt-6.1-terra` / `gpt-6.2-sol` | 0 / 34 | 0 / 0 | — | — | 85.5% / 94.5% | — |

结构非常清晰：
- **30/33 次压缩、22/24 个有压缩会话集中在 `deepseek-v4.1-flash`**，它是长任务主力，主会话步数中位 130、时长中位 70 分钟，触发水位极稳定（268.6k–298.5k 覆盖 75%）。
- `hy4-flash` 承担轻量短任务：23 个主会话中位 4.66M、步数中位 59、峰值上下文中位 103.3k，唯一一次压缩是手动在 557.1k 触发。
- `gpt-6-luna` 的大窗口会话手动在 931.6k 与 419.5k 压缩，说明手动路径不受 400k 兜底限制，也说明不同模型的实际可用窗口差异显著。
- OpenAI 子代理峰值上下文中位 43.9k / 108.3k，无压缩需求。

### 4.3 一次压缩的完整请求链（实证案例）

会话 `ses_ffe5d5ee66d30ffeFnQBkC4xiTnGOr`（主会话，仅以 ID 标识），时间 1798000611326–1798000746296：

| 阶段 | input | cache.read | cache.miss | 耗时 |
| --- | --- | --- | --- | --- |
| 压缩前最后一次主请求 | 400,834 | 397,824 (99.2%) | 3,010 | 6.86s |
| 压缩调用本身 | 256,732 | 11,008 | **245,724** | **36.02s** |
| 压缩后首轮主请求 (`compressed=1`) | 125,864 | 26,112 | **99,752** | 4.46s |
| 再下一轮 | 126,260 | 125,696 | 564 | 3.13s |

一次压缩的直接代价可量化为：**~36s（样本中位 44.5s）的模型调用 + 约 345.5k 全价 cache miss**；收益是把后续每轮输入从 ~400k 降到 ~126k、每轮耗时从 ~6.9s 降到 ~3.5s。按此案例粗略估算，需要后续约 10 轮以上才能靠缓存读省回这次重建成本；若会话只剩两三轮，这笔账是亏的。

---

## 5. 讨论

1. **压缩是窗口管理，不是总额管理**。累计 API total 中位数 19.38M，但 97.4% 是廉价缓存读；触发压缩的 24 个会话首次压缩前中位 39.23M，与 `tokens_before` 281.2k 之间存在稳定的结构性换算关系。按累计 total 设定压缩策略没有意义，应按「单次请求预计触及的窗口」与「剩余轮次预期」决策。
2. **400k 兜底线与 ~284k 实测水位并不矛盾**，而是两套口径（见 3.3）。当前缺少把两者关联起来的落盘证据，导致参数调优时难以从数据直接反推。
3. **压缩频率低是合理结果，但存在可优化的边际**。23% 的主会话触发压缩，且 30/33 来自单一模型；多数会话在窗口内自然结束。真正值得优化的不是「多压几次」，而是**避免低收益压缩**与**降低每次压缩的重建代价**。
4. **前缀缓存是主要杠杆**。系统提示词与工具定义已被 `prompt-caches.ts:38-50,63-69` 稳定缓存；但压缩本身必然让历史前缀失效。压缩后首轮仍有 99.8k miss，除新摘要与 tail 的首次写入外，`compaction.ts:1319-1329` 在压缩结果返回后又把文件清单追加到摘要文本，可能贡献了一次额外前缀改写（**推断，未逐请求验证**）。

---

## 6. 改进提议

按「证据强度 / 改动成本 / 风险」排序：

### P1 · 统一并记录压缩触发计数（低风险、高诊断价值）

在 `part.compaction` 中额外落盘 `trigger_count`、`budget.triggerTokens`、`source`（`provider` / `preflight` / `manual`），并在设置/会话面板中与 `tokens_before` 并列展示。  
**依据**：3.3 节的口径差使 400k 配置与 284k 实测看起来互相矛盾，当前只能靠推断解释。  
**验证**：下一批压缩事件中 `trigger_count` 与 400k 的关系可逐条对账，调参不再靠猜。

### P1 · 按剩余工作预期做分层触发（中收益、中风险）

当前 340k 手动甜点位 + 400k 机械兜底对所有模型一视同仁。建议提供会话级/任务级策略：长任务在 340k 附近主动压缩，短任务与即将收尾的会话延后到 400k 兜底，避免尾段低收益压缩；对大窗口模型（如 `gpt-6-luna` 的 931.6k 手动案例）单独给更高档位。  
**依据**：压缩中位 44.5s + ~345.5k 全价 miss；24/104 主会话才触发，短会话占相当比例。  
**风险**：「即将收尾」难以可靠预测，误判可能导致溢出失败；应先只做按模型/任务长度的分层，保持 400k 硬兜底。  
**验证指标**：每会话全价 `cache.miss` 总量、p95 单轮延迟、压缩次数/会话、溢出失败率。

### P2 · 付费摘要前先做本地廉价裁剪（中收益、中风险）

`redcode.jsonc:110` 目前 `prune: false`，而 `compaction.ts:48-50,510-528` 已有裁剪陈旧工具输出的能力（`PRUNE_MINIMUM=20k`、`PRUNE_PROTECT=40k`）。在触及 400k 前先执行有界本地裁剪，争取回收 20–50k，推迟或直接省掉一次付费压缩。  
**依据**：`overflow.ts:21-35` 的三档设计初衷就是「廉价手段先上」，但 native 模式下 legacy prune 被关闭。  
**风险**：裁剪可能丢证据；须保留 `protected_tools` 与 `PRUNE_PROTECT` 下限。  
**验证**：对同一批长会话做 A/B，对比压缩次数、全价 miss 总额与任务完成质量。

### P2 · 压缩后前缀定稿，减少二次改写（中收益、低风险）

把摘要阶段的文件清单（`appendFileTags`，`compaction.ts:1306-1329`）合并进摘要生成时一次性定稿，避免压缩成功后再次修改摘要文本导致首轮缓存前缀变化；同时评估 compression part 回填（`updatePart`）是否影响消息序列化稳定性。  
**依据**：案例中压缩后首轮出现 99.8k 全价 miss，紧接下一轮即回落到 564。  
**风险**：需确认文件标签合并不会让摘要模型调用超预算；`requestSnapshot` 已复用系统/工具前缀，不要重复建设。  
**验证**：对比压缩后首轮 `cache.miss` 中位数与 `compressed=1` 标记后的第二轮命中率。

### P3 · 快速回填熔断持久化与模型自适应（预防性、低优先级）

`rapidRefill` 目前是进程内 Map、固定 `3 次 / <3 tool turns`，重启清零。建议按模型窗口或用户配置调整，并考虑持久化到会话级状态。  
**依据**：`compaction.ts:51-61` 的设计意图明确，但 150 个样本中未观察到熔断触发，当前不是实际痛点。

---

## 7. 局限

- **单一本机、单一时间窗**：16 天、150 会话，其中 30/33 次压缩来自 `deepseek-v4.1-flash`，跨模型结论样本不足；`gpt-6-luna` 仅 1 个主会话、`hy4-flash` 仅 1 次手动压缩。
- **指标口径差异**：`tokens_before/after` 为本地估算（文本 chars/4、图片投影计价），非 provider 精确计费；`step-finish.tokens.total` 为 provider 报告值。
- **未纳入价格**：不同模型单价不同，本文以 token 计，未折算 `cost_cny/cost_usd`；「345.5k 全价 miss」的价值随模型变化。
- **未覆盖失败路径**：未统计压缩失败、中断、用户切换模型与手动取消；`rapidRefill` 熔断在样本中零触发。
- **因果边界**：3.3 节口径差、4.3 节案例中「文件标签追加贡献二次前缀改写」均为基于源码与请求链的推断，需专门对照实验证实。

---

## 附录 A · 复现材料

配套脚本与明细随本文一同入库，位于 [2026-12-26-session-token-compaction-analysis/](2026-12-26-session-token-compaction-analysis/)：

| 文件 | 内容 |
| --- | --- |
| [session-token-analysis.ts](2026-12-26-session-token-compaction-analysis/session-token-analysis.ts) | 最近 150 会话的 `step-finish` / `compaction` 逐笔统计脚本（只读） |
| [session-token-report.txt](2026-12-26-session-token-compaction-analysis/session-token-report.txt) | 与本文数字逐项对齐的 150 会话逐行明细、分位数、分档与补充口径 |
| [session-token-model-analysis.ts](2026-12-26-session-token-compaction-analysis/session-token-model-analysis.ts) | 按 `providerID/model.id` 分组、压缩耗时与离群案例脚本 |
| [session-token-model-report.txt](2026-12-26-session-token-compaction-analysis/session-token-model-report.txt) | 模型维度结果与压缩前后请求链案例数据 |

复现：脚本默认只读 `~/.redcode/data/redcode.db`，可用 `REDCODE_DB` 指定其它库。本文与所附报告对应 `REDCODE_MAX_CREATED=1798254309426`（锁定 2026-12-26 11:05:09 前的 150 个会话）。入仓报告默认以会话 ID 代替会话标题（避免带出业务项目名），**所有 token 数值未改动**；本机核对可设 `REDCODE_REDACT_TITLES=0` 显示完整标题。在该配套目录内运行：

```bash
REDCODE_MAX_CREATED=1798254309426 bun session-token-analysis.ts > session-token-report.txt
REDCODE_MAX_CREATED=1798254309426 bun session-token-model-analysis.ts > session-token-model-report.txt
```

活跃会话在快照后仍会继续结算，因此以当前实时库重跑时，压缩统计（33 次 / 24 会话、水位、耗时）完全稳定，而会话累计 token 的均值、分位数会有小幅上浮；与本文对账以所附静态报告为准。

关键源码索引：`packages/redspace/src/session/overflow.ts`、`compaction.ts`、`prompt.ts:2967`、`config/native-compaction.ts`、`session/prompt-caches.ts`；本机配置 `~/.redcode/redcode.jsonc:108-122` 与 `~/.redcode/redcode.local.jsonc:50-51`。
