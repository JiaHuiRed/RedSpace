# 补丁收尾验证与工作树自动回收

2026-12-21 · dev · [1.3.2 基线](https://github.com/JiaHuiRed/RedSpace/tree/03792a23a152934ad49624a30b5f2ce69751123f)

基线上这两项问题均可复现。第一项检查改过的文件有没有进入验证报告，第二项检查自动清理会不会把只存在于本地的成果一起删掉。两项都沿用现有服务和权限，不调整版本、模型指令或压缩策略。

## P0 · 没有快照时也能核对补丁

在基线上关闭快照，在带有定向检查的项目里仅用 `apply_patch` 修改文件。[收尾逻辑](../../packages/redspace/src/session/prompt.ts)只看到快照差异和成功的 `write`、`edit`。没有快照差异时，单独的补丁会导致收尾提前返回，混用工具时则可能只检查部分包。

采用[补丁工具](../../packages/redspace/src/tool/apply_patch.ts)完成后返回的 `metadata.files`。从每项取原路径和移动目的路径，与快照、写入和编辑结果合并。统一按工作树根目录归一化、过滤越界路径并去重。无 Git 项目使用实例目录作为检查根目录。只认实际完成的操作，拒绝、失败和无效记录不能触发检查。不解析模型提供的补丁文本，也不从回复里推断修改成功。

[原有验证策略](../notes/implemented/feature/2026-11-09-task-end-verification-report.md)继续决定检查脚本、权限、数量上限及报告显示时机。子会话保持原行为。Shell 写入推断、跨轮复用检查和新一轮自动修复另行评估。

| 验收场景 | 必须观察到的结果 |
| --- | --- |
| 无快照，仅用补丁新增、修改或删除 | 实际路径进入报告，定向命令执行，受保护路径仍提示 |
| 跨包移动，混用其他写入工具 | 新旧包都可定位，同一路径只报告一次 |
| 开启快照，工具与快照同时报告 | 文件和检查去重 |
| 操作失败、被拒绝、路径越界 | 不误记为本轮改动，其他有效改动不丢失 |

## P0 · 自动清理前核对本地成果

在临时仓库忽略 `.redcode/`，新建工作树，只写入 `.redcode/plans/demo.md`，并让主分支保留同一提交。普通 Git 状态为空，旧的[七天回收策略](../notes/implemented/bug-fix/2026-09-18-background-task-cancellation-and-worktree-cleanup.md)允许删除。安装版的 `.redspace/` 和[图片工具](../../packages/redspace/src/tool/image.ts)默认输出也可能遇到同样问题。

[工作树服务](../../packages/redspace/src/worktree/index.ts)的到期任务、创建时补扫、启动失败、任务失败或取消共用删除前检查。保留受管目录、Git 注册、工作区干净和其他引用仍保留提交的要求。追加以下约束。

- 检查 Git 忽略的本地文件。计划、图片、用户报告及无法确认可以重建的产物都保留。仅有明确可重建的依赖或缓存时允许回收。空目录不作为成果。
- 对照[项目初始化模板](../../packages/redspace/src/project/scaffold.ts)核对记忆和进度文档，用户编辑后保留。默认插件清单只允许一个插件依赖，含自定义脚本时保留。缓存范围与读取上限见[回收条件](../notes/implemented/bug-fix/2026-09-18-background-task-cancellation-and-worktree-cleanup.md#自动回收的条件)。
- 核对当前进程中该工作树及其子目录的运行中和重试中会话。检查失败或状态不确定时保留目录，日志只说明跳过原因。
- 自动删除若被 Git 拒绝则保留现场并记录原因。用户主动删除沿用原有语义，保留天数与现有触发时机保持不变。

| 验收场景 | 必须观察到的结果 |
| --- | --- |
| 已过期，只有 Git 忽略的计划、图片或其他本地文件 | 保留文件内容、工作树注册和分支 |
| 已过期，只有可重建缓存或空目录 | 正常回收 |
| 会话仍活跃、存在未提交修改或分支有唯一提交 | 跳过回收 |
| 未过期、受管目录外、显式删除 | 保持既有行为 |

测试只用隔离目录和临时 Git 仓库。检查后到实际删除之间仍有外部进程写入的可能，单进程会话检查不能保证跨进程互斥。

## 2026-12-21 验收记录

在 Linux x86_64、Bun 1.4.5、Git 2.56.1 上使用隔离配置。会话测试由本地模拟服务返回工具调用，实际执行补丁、文件读写、Git 命令和检查脚本。

| 用例 | 1.3.2 基线 `03792a2` | 修复后的观察 |
| --- | --- | --- |
| [关闭快照，跨包移动并增删改](../../packages/redspace/test/session/prompt.test.ts) | 移动成功，报告列表为空 | `b30a312` 记录 5 个路径和 2 个包，检查通过，提示移动两端的受保护路径。失败补丁未计入 |
| [过期工作树中只有被忽略的计划](../../packages/redspace/test/project/worktree.test.ts) | 补扫后读取计划返回 `ENOENT` | `2f73af5` 保留原文、工作树注册和分支。对照副本只有缓存和未改模板，正常回收 |

8 个相关测试文件共 304 项通过，0 项失败。Linux 跳过 1 项仅在 Windows 运行的 fsmonitor 测试。核心包类型检查、OpenAPI 一致性、注入登记表、入口依赖检查均通过。没有调用外部模型，未验证跨进程并发写入。

在 `packages/redspace` 下复查本次范围。

```sh
bun test --timeout 30000 ./test/session/prompt.test.ts
bun test --timeout 30000 ./test/session/verification.test.ts ./test/tool/apply_patch.test.ts ./test/tool/task.test.ts ./test/project/worktree.test.ts ./test/project/worktree-remove.test.ts ./test/project/instance-bootstrap.test.ts ./test/project/dedupe-worktree.test.ts
NODE_OPTIONS=--max-old-space-size=5200 bun run typecheck
```
