# Windows Git Bash 停止命令与后台作业管理

2026-12-23 · 两阶段已实现 · Windows 真机回归待验证

## 如何选择作业的退出行为

长时间构建、Godot 渲染等任务继续使用 `background: true`。临时预览服务、文件监视器可以再传 `keep_alive_on_exit: false`，让 RedSpace 在归档或删除会话、释放项目实例、宿主退出时停止它们。切换标签页或结束一轮对话不会触发会话清理。

| Shell 参数 | 工具返回时机 | 生命周期 |
| --- | --- | --- |
| 默认前台 | 命令退出、取消或超时 | 取消或超时触发停止，已有输出保留 |
| `background: true` | 启动后立即返回 | 默认允许作业在宿主退出后继续运行 |
| `background: true, keep_alive_on_exit: false` | 启动后立即返回 | 跟随会话、项目实例和宿主，三者任一结束即请求停止 |

后台命令沿用原有的日志和退出记录。启动结果含作业目录、PID、保留策略与轮询参数。以下操作使用 Shell 工具的 `command` 字段，保持前台调用。

| command | workdir | 用途 |
| --- | --- | --- |
| `redspace-jobs` | 默认 | 列出同一宿主、当前工作区和会话的活动作业。最多 32 条，描述最多 48 个 UTF-16 码元 |
| `redspace-poll output.log status.txt` | 启动结果的作业目录 | 增量读取日志，独立报告原始 Shell 退出状态 |
| `redspace-stop` | 启动结果的作业目录 | 经破坏性操作权限检查，停止由当前工作区和会话启动的指定作业 |

停止操作只使用本进程登记的作业和进程引用。并发停止共享同一次操作。宿主重启后仍可读取旧日志，旧目录和 PID 无法用于停止进程。没有 `status.txt` 表示未记录退出。Shell 退出后仍有可追踪的托管子进程时，列表显示 `descendants`，清理子进程会保留原来的退出码。

## 第一阶段　停止整条 Git Bash 命令

先前的 `taskkill /T` 依赖 Windows 父子关系快照。若等待中的 Bash 比子程序晚退出，它可能继续执行分号后的指令。MSYS 创建子进程的过程中也可能出现快照缺失。

[进程启动器](../../packages/core/src/cross-spawn-spawner.ts)从 `options.shell` 取得实际解释器。[Windows 清理模块](../../packages/core/src/windows-shell.ts)检查绝对路径、文件名和 MSYS 运行库，排除系统目录下的 WSL 启动器。PowerShell、cmd、普通子进程、交互式 PTY 和 MCP 沿用各自原有的前台路径。

1. 每次启动时生成独立的 `REDCODE_SHELL_ID`，覆盖插件提供的同名变量。明确停止、超时和作用域回收共享清理过程，宿主同步退出也使用同一套步骤。
2. 用同一个 Git Bash 检查 `/proc/*/environ` 的完整标记。按父子关系从上到下停止解释器，重新扫描，再按 Windows PID 处理叶子。清理进程关闭启动文件加载和 MSYS 路径转换。
3. 根进程仍存活时回退到 `taskkill /T /F`。最后用 PowerShell 检查父进程已消失且创建时间不早于任务启动的直接子进程。排除宿主和退化 PID，候选父进程最多 2048 个。
4. 三步分别限时 2300、900、1300 毫秒，前台等待清理与退出合计最多 5 秒。清理失败保留原有输出和中断提示。按时间筛选只能降低 PID 复用风险，命令清空环境、权限不足或系统工具不可用时仍可能残留进程。

## 第二阶段　跟踪后台作业

[作业登记](../../packages/redspace/src/shell/jobs.ts)发生在等待进程启动之前。启动失败、正常退出和已完成的清理都会移除相应记录。默认行为延续 [Windows 后台命令隔离决策](../notes/implemented/bug-fix/2026-11-26-windows-background-console.md)。显式托管的作业按平台使用不同的进程所有权依据。

- **Windows Bun**　保留 `CREATE_NO_WINDOW` 和标准句柄白名单。托管模式下先挂起新进程，加入单独的 Windows Job Object 再恢复。最后一个 Job 句柄关闭时系统终止整组进程。绑定或恢复失败会清理挂起的进程及句柄。
- **Windows Node 桌面后端**　沿用 detached 启动。根进程仍在时可以主动停止或随会话、宿主正常退出清理。根进程已退出后，缺少 Job 句柄，停止跟踪。后端异常退出时，桌面主进程按下述登记记录补清理。
- **Linux 和 macOS**　后台进程拥有独立进程组。主动停止先发 TERM，300 毫秒后按需升级到 KILL。对托管作业，组长退出后继续监视同组后代，发现组号失效或组长 PID 被复用时解除登记。已自行创建新会话的后代可能脱离进程组。

### Windows 桌面退出和恢复

桌面只登记通过私有进程通道上报的本地 MCP 服务与 `keep_alive_on_exit: false` 命令。默认保留或显式保留的后台作业都不入清理名单。[登记文件](../../packages/desktop/src/main/sidecar-registry.ts)保存进程号、类别及启动前后的时间，不保存命令行、参数或环境变量。

- 正常退出先请求后端自行停止。启动失败、超时强停和主进程退出时只操作当前后端的进程句柄。后端异常退出时先清理旧记录，再启动下一代。
- 若整台桌面程序崩溃，下一次启动先确认旧桌面进程已经退出。对仍存活的旧后端，核对父进程号及创建时间，只结束后端自身。
- [回收进程](../../packages/desktop/src/main/sidecar-process.ts)前，核对登记的子进程号、父进程号和创建时间，并持有进程句柄再次核对开始时间。只有确认归属的 MCP 和托管根进程会按树回收。缺少时间、旧版仅记录 PID、登记尚未送达、根进程已经退出或查询失败时都可能漏清，禁止仅凭父进程号扩大终止范围。

## 回归检查

从各自的包目录运行。Windows 实机需要 Git for Windows。重点核对取消和超时是否阻止了后续写入、另一条并行命令能否继续，以及默认的后台渲染能否在宿主退出后完成。

- `packages/core`　`bun test --timeout 30000 ./test/process/windows-shell.test.ts ./test/process/process.test.ts`
- `packages/redspace`　`bun test --timeout 30000 ./test/tool/shell.test.ts ./test/shell/jobs.test.ts ./test/shell/windows-background.test.ts ./test/tool/shell-prompt.test.ts`
- `packages/desktop`　`bun test --preload ./bun-preload.ts --timeout 30000 ./src/main/sidecar-registry.test.ts ./src/main/sidecar-process.test.ts ./src/main/sidecar-supervisor.test.ts`。Windows 下额外启动真实子进程，核验同一父进程下的保留任务和错误创建时间。

Windows 整体验收时同时运行一个本地 MCP、一个托管临时服务和一个持续写入的保留渲染。分别正常关闭、强制停止后端、结束主程序后重启。检查前两者是否在相应清理点退出，渲染能否写出最终文件，并确认其他进程未受影响。

## 上游参考

- [Kimi Code #6766](https://github.com/MoonshotAI/kimi-code/commit/29aa5a365cdee09a6516398da615a9dd1d59b193) 补查 Windows 快照遗漏的子进程。
- [Kimi Code #6808](https://github.com/MoonshotAI/kimi-code/commit/bbeb3fe68c524557531b5eedcbcb4dd0aefb3a10) 按命令标识自顶向下停止 MSYS 进程。
- [Kimi Code #6788](https://github.com/MoonshotAI/kimi-code/commit/0d0afdc3855c13008947433a995ccea04bce7ca7) 将作业绑定到会话。其 `signalLeftovers` 在 Windows 上直接返回 `false`。RedSpace 保留原来的后台默认行为，托管按次选择。
