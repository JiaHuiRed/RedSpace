# Nearby instructions obey the instruction budget

状态: implemented

## 问题

`Instruction.system()` 已经对固定前缀来源应用 `max_source_bytes`，但 `Instruction.resolve()` 会在 `read` 工具读取子目录文件时追加附近的 `AGENTS.md` / `CLAUDE.md`。该路径既不检查单来源大小，也不限制本次 read 的累计注入量，且追加发生在 read 的普通输出上限之后。

这使模型可见输入可绕过 `instruction_budget`。另一个语义偏差是字段名使用 bytes，原实现却以 JavaScript 字符数计量，CJK 内容会少算 UTF-8 字节。

## 决策

- `max_source_bytes` 统一按 UTF-8 字节计量，固定前缀和 nearby instructions 使用相同的单来源规则。
- 新增 `instruction_budget.max_resolved_bytes`，默认 32 KiB，限制单次 read 追加的所有 nearby instructions。
- 超限时整份跳过并记录 warning；不截断规则内容。
- 先遇到的最近目录指令优先保留，后续不再适配预算的祖先指令跳过。

## 备选与否决理由

- **在 read 工具末尾截断字符串**：否决——会把指令切成语义残片，也把预算规则分散到工具层。
- **只增加 read 输出总上限**：否决——工具正文与 nearby instruction 的责任不同，且不能阻止多份 nearby 文件累计膨胀。
- **继续只 warning**：否决——模型可见输入无硬上限违反仓库不变量。

## 后果

含附近指令的 read 可能少附带祖先目录规则；warning 会给出路径、实际字节和触发的配置阈值。配置的 `max_total_bytes` 仍保持既有的固定前缀观测阈值语义，不在这次修复中变为硬上限。

## 符号定位和写入前复查

[模型可见性审查](../../../plans/2026-12-30-model-visibility.md)在同一函数上复现了路径差异。通过 `code_symbol` 定位函数后，`apply_patch` 只需匹配上下文就可以更新文件。原来挂在 `read` 上的目录规则在这条路径缺席。

一次定位能确定目标文件时，符号结果在源码片段之外附上适用规则。广域搜索不展开整棵目录。规则和源码分别受已有预算约束，最终结果仍走工具输出裁剪。源码折叠只比较原来的可见行，定位成功不会签发文件已读凭据。

内置 `edit`（含行标签）、`write` 和 `apply_patch` 在写入前按目标目录核对。移动包含两端，批量补丁每个目录只查一次。只要本次有可投递的新规则，就先走读取授权，返回 `blocked` 和正文。整次调用没有写入，不自动重放。模型在下一步决定如何修改，编辑和删除授权仍由执行工具处理。

同一消息的并发读取可去重，但不能证明模型发起并行写入时已知规则。写入复查只承认本会话较早、未压缩且含当前完整正文的结果。读过规则文件本身也可以。复查在工具调用时执行，没有后台扫描。超出单份规则预算的文件沿用跳过并告警的策略。外部进程、任意 shell 和用户自行修改文件不经过这层检查。
