# 后台隔离任务可取消并在保留期后回收

状态: implemented

## 问题

`task_status` 之前只有轮询和等待参数，等待超时只是返回结果，后台任务仍继续运行；而
`BackgroundJob.cancel()` 已存在却没有工具入口。错误委派或卡住的隔离子代理因此会持续占用模型、
MCP/LSP 子进程和 worktree。

成功任务的 worktree 仅在下一次创建 worktree 时顺手扫描过期目录。实际 `data/worktree` 已有
21 份、约 2.45 GiB；sidecar 若之后不再创建 worktree，超过七天的目录也不会被主动处理。

## 决策

- `task_status(cancel: true)` 经 `BackgroundJob.cancelTree()` 取消目标 job 及按 session 关系匹配的
  嵌套 background job；`SessionRunState.cancel()` 复用同一棵取消树。它不把单纯 `wait` 超时视为取消。
- 隔离任务失败或被中断时，`runIsolated` 先释放实例和子进程，然后立即检查是否可以移除工作树。任务失败前也可能已写入成果。启动失败走同一检查。
- 成功时保留工作树七天供检查和手动合并。完成后在父实例作用域安排一次 `Worktree.removeIfSafe`，进程重启后由创建路径的 `reap()` 补扫。

`task_status` 的模型可见变化只有一个固定的可选 `cancel` 布尔参数和一行说明；固定 system prefix
不变，工具定义的既有尾部增加该参数，因而不移动其他工具或注入段。没有新增模型可见数据源，
也没有无界输入。

## 备选与否决理由

- **把 `wait` 超时改为自动取消**：否决——轮询者经常只是暂时不等待，自动中断会破坏仍在执行的合法任务。
- **只调用 `BackgroundJob.cancel()`**：否决——不会按 session 关系收口嵌套 job。
- **成功后立即删除**：否决——`task` 输出的 worktree 路径是检查和合并子代理产出的通路。
- **仅保留创建时的 opportunistic reap**：否决——没有后续创建时，过期目录没有回收时机。

## 后台子代理在等什么（2026-12-27）

[后台子代理](../../../../packages/redspace/src/tool/task.ts)每次执行都有独立的依赖集合。子代理启动的一次性后台命令默认属于本次任务，嵌套的后台任务绑定到该次执行的完成回执。模型说「已启动」不表示工作完成：仍有依赖时，任务在 `task_status` 中保持运行，允许补充和取消。已轮询到的退出结果还须与宿主实际观察到的退出一致，才能省去重复唤醒。父代理只接收最终交付。

长期服务显式设 `keep_alive_on_exit: true`，不加入等待，也不随该次任务退出而停止。主会话和前台子代理的默认值不变。取消以捕获的执行代次为准，清理等待期间 ID 即使复用，也不再按同一 ID 二次停止新执行。

`bash` 参数说明注明新的默认值。[唤醒回执](../../../../packages/redspace/src/tool/task-dependencies.ts)作为合成消息写入子会话，元数据带 `background-exit` 来源、版本和字节数。每批最多 16 条、每条最多 96 个 ASCII 字符，加固定说明共不超过 1,699 B。不复制命令、路径和日志，结果详情由原轮询入口读取。

## 自动回收的条件

[工作树服务](../../../../packages/redspace/src/worktree/index.ts)在自动回收前按以下条件判断。任一项无法确认时，保留工作树。

1. 规范化目录后确认它位于当前项目的受管目录下，仍在 Git 注册列表内。Windows 先统一短路径与长路径。
2. Git 状态干净，索引不含 gitlink，`HEAD` 可读，至少还有一个自身分支以外的引用包含该提交。[自动查询](../../../../packages/redspace/src/git/index.ts)按有效配置的键名逐次隔离外部过滤器，不修改用户配置。状态检查不递归读取拥有独立配置的子模块，因此不能据此推断子模块是干净的。即使 gitlink 没有初始化，目录下的本地文件也可能同时被 `status` 和 `ls-files --others` 遗漏。索引模式列表截断或读取失败时同样保留。
3. 通过 `git ls-files --others -z` 检查普通状态可能遗漏的本地文件。省去标准忽略规则，仅排除 `node_modules/`、`.turbo/`、`.vite/`、`__pycache__/` 和 `*.tsbuildinfo`。输出超过 1 KiB、扫描出错或有警告时保留工作树。
4. 项目根的 `.redcode/` 中只有与[初始化模板](../../../../packages/redspace/src/project/scaffold.ts)一致的 `.gitignore`、`MEMORY.md` 和 `docs/README.md` 可随副本删除。安装版的 `.redspace/.gitignore` 也比较原文。两种目录均允许仅含默认插件依赖的 `package.json` 和配套 `package-lock.json`。模板或清单超过 4 KiB、无法读取或为符号链接时保留。其他本地文件无论是否被忽略都保留。
5. 同一运行时内，工作树目录及子目录均没有 `busy` 或 `retry` 会话。只读已加载实例的状态，避免检查本身触发项目初始化。

自动移除采用 `git worktree remove`，拒绝后不强删残留目录。清理分支使用 `git branch -d`，Git 拒绝删除的分支会保留。用户主动调用 `remove` 时仍沿用原先的受管目录检查和强制删除语义。

## 后果

取消会等待清理检查，耗时受各 Git 命令的超时约束。被跳过的副本会占用空间，后续创建副本时可再次检查。
会话检测覆盖当前运行时，无法阻止其他进程在检查结束后写入新文件。目录改名复用和持久化重试仍未覆盖。
复现步骤与验收见[补丁收尾验证与工作树自动回收](../../../plans/2026-12-21-verification-worktree.md)。
