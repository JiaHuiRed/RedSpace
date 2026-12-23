# Windows Git Bash/MSYS 进程树收尾调研

2026-12-23 · 来源：Kimi Code `#6766` / `#6808` / `#6788` · 状态：调研完成，待决定是否实施

## 结论

- RedCode 前台 Bash 在 abort/timeout 时并非不杀树：`handle.kill()` 在 Windows 走 `cross-spawn-spawner` 的 `taskkill /pid <pid> /T /F`。但 `taskkill /T` 只看 Windows 父子关系快照，且会先结束正在跑的程序再结束 shell；Git Bash/MSYS 命令会继续执行下一段，或留下 Windows 父进程已消失的 MSYS 进程。
- `packages/redspace/src/shell/shell.ts` 里的 `Shell.killTree()` 目前没有生产调用方，Windows 分支也只有同一句 `taskkill /f /t`，不能作为现成解法。
- Kimi 的三步组合可以吸收：唯一 shell id 注入环境变量 → 让 Git Bash 自扫 `/proc/*/environ` 按 id 找 MSYS 进程、自顶向下先杀 shell 再杀叶子 → PowerShell 按 `ParentProcessId` + `CreationDate >= startedAt` 兜底扫孤儿；异步与同步强杀路径共用。
- RedCode 的后台 Bash 更特殊：命令由 `CreateProcessW`/detached spawn 直接启动，`unref()` 后工具返回，不登记到会话清理，也没有 `keep_alive_on_exit`。这部分需先定产品语义（后台命令是否应随会话/宿主退出）。

## RedCode 现状

### 前台 Bash

- 入口 `packages/redspace/src/tool/shell.ts:517-538`：PowerShell 用 `ChildProcess.make(shell, ["-NoLogo","-NoProfile","-NonInteractive","-Command",...])`；Bash/cmd 用 `ChildProcess.make(command, [], { shell, detached: process.platform !== "win32" })`。
- abort/timeout 收尾 `packages/redspace/src/tool/shell.ts:779-792`：只调用 `handle.kill({ forceKillAfter: "3 seconds" })`，没有额外 MSYS 清理。
- `handle.kill()` 的 Windows 实现 `packages/core/src/cross-spawn-spawner.ts:297-327`、`:443-453`：`killGroup` 执行 `taskkill /pid <pid> /T /F`，失败后回退 `proc.kill()`；`forceKillAfter` 只是对同一路径超时后再发一次 `SIGKILL`（Windows 上仍走 `taskkill`）。命令非零退出时 `:400-405` 也会尝试 `killGroup` 清理子进程树。
- 重复实现 `packages/redspace/src/shell/shell.ts:28-57`：`killTree()` 的 Windows 分支 `taskkill /pid <pid> /f /t`，全仓无生产调用方；与 spawner 的 `killGroup` 重复，且同样不能处理 MSYS 漏网。
- 限制与 Kimi 记录一致：`taskkill /T` 基于快照，MSYS fork 出来、尚未恢复或父进程已退出的子进程不在快照里；MSYS 子进程在 Windows 侧父进程可能已不存在；Git Bash 下 `/T` 还有被 MSYS 参数转换改写的风险。

### 后台 Bash

- `packages/redspace/src/tool/shell.ts:842-954`：后台模式把 stdout/stderr 重定向到 job 目录日志，返回 `pid` 与 `status` 文件读取方式；Windows 且 Bun 可用时走 `./shell/background` 的 `CreateProcessW + CREATE_NO_WINDOW`，否则 `nodeSpawn(..., { detached: true })` 后 `child.unref()`（`:886-927`）。
- 工具返回后进程继续跑；`trackBackgroundShell`（`session/processor.ts` 的 exit 记录）只跟踪退出并回填工具输出，不负责在会话结束/宿主退出时清理。
- 没有 `keep_alive_on_exit` 这类显式声明：后台进程默认脱离工具调用，但会话/进程关闭后的去留未定义、也未做清理。

### 其他 taskkill 调用点

- PTY：`packages/redspace/src/pty/index.ts:76-99` 的等待式 `taskkill /pid /f /t`，用于伪终端进程收尾（`:261-274`），同样没有 MSYS 兜底。
- MCP stdio 子进程：`packages/redspace/src/mcp/index.ts:1084` 的 `ChildProcess.make("taskkill", ["/F", "/T", "/PID", ...])`。
- Desktop sidecar 有自己的 PowerShell 递归 `childrenOf` 清理（`packages/desktop/src/main/sidecar-registry.ts:90-134`），不在 Bash 工具主链路内。

## Kimi 参考实现

### #6766（`29aa5a365`）：补 PowerShell 孤儿清扫

- 只对 Windows 上的 POSIX shell（命令路径匹配 `(?:ba)?sh(?:\.exe)?`）开启 `sweepOrphans`。
- 强杀先执行 `taskkill /T /F /PID <rootPid>`，并捕获 stdout 中的 PID；`killedPidsFrom` 去掉宿主自身 PID、补回 rootPid。
- 随后执行 PowerShell：`Get-CimInstance Win32_Process`，筛出 `ParentProcessId ∈ killedPids` 且该父进程已不在存活列表、且 `CreationDate >= startedAtMs`（`Date.now() - 1000` 容差）的进程，逐个 `taskkill /T /F /PID`。
- `runBounded` 统一 5 秒超时并捕获输出；异步 `forceKill` 与同步 `forceKillSync` 都接入同一套逻辑。

### #6808（`bbeb3fe68`）：按 shell id 自顶向下结束整条 Git Bash 命令

- 启动 Git Bash/sh 时注入唯一环境变量 `KIMI_CODE_SHELL_ID=<uuid>`；只在该 shell 进程的后代环境里继承，用户进程可见该变量（可接受）。
- 停止时不再只靠 `taskkill /T`：用同一个 shell 可执行文件运行内置 `STOP_SHELL_SCRIPT`，参数带 `KIMI_CODE_SHELL_ID=<id>` 与 root winpid；环境设 `MSYS2_ARG_CONV_EXCL=*`、`MSYS_NO_PATHCONV=1`、`BASH_ENV=""`，避免 MSYS 改写 `/T` 和加载用户启动脚本。
- 脚本循环最多 5 轮：扫描 `/proc/[0-9]*/environ`（NUL 分隔条目）按 id 收集 MSYS pid、父 pid、winpid；按进程树分层：
  - 顶层但有子节点的 shell 层先 `kill -KILL`，并轮询 `kill -0` 直到确认退出（上限 3 秒），防止先杀程序后 shell 继续执行下一段；
  - 叶子层按 winpid 汇总后 `taskkill /T /F /PID ...`，再对 MSYS pid `kill -KILL`；
  - 重复扫描直到没有成员；一个都没结束则回退 `taskkill /T /F /PID <rootPid>`。
- 调用方仍给 stop 脚本 5 秒超时：非 0 退出时回退 `taskkill` 并合并输出，最后无条件跑 #6766 的 PowerShell 孤儿清扫。`forceKill` 和 `forceKillSync` 两条路径都使用同一 `stopShellCommand`。
- 实质：把“谁能找到真正的 MSYS 后代”交给拥有 `/proc` 的 Git Bash 自己，而不是靠 Windows 的父 pid 快照；PowerShell 只兜底极端竞态。

### #6788（`0d0afdc38`）：会话结束清理遗留 Bash 进程

- 把 Bash 启动的后台/遗留进程登记到会话生命周期，会话关闭或进程退出时同步强杀；同步退出钩子沿用 `forceKillSync`。
- 增加 `keep_alive_on_exit` 语义：显式声明需要保留的后台 Bash 命令不随会话结束清理；其余默认回收。
- 涉及 CLI、desktop、server 多端和 `tests/scenarios/process-cleanup.test.ts`，不只是 shell 进程树函数本身。

## 对 RedCode 的建议方案

分两阶段，先解决前台 Bash 的 MSYS 漏杀，再决定后台命令生命周期。

### 阶段 1：前台 Bash 的 MSYS 收尾（建议直接做）

1. 在 RedCode 包装 Bash 命令的启动点（`tool/shell.ts` 的 `cmd` 与可能的 PTY/后台链路按需）为 Windows Git Bash/sh 注入 `REDCODE_SHELL_ID`（或复用同名前缀），不伪造 Windows 父 pid 关系。
2. 在 `packages/redspace/src/tool/shell.ts` 或共享 shell helper 中实现可等待的 stop：
   - 仅当 Windows 且 shell 为 Git Bash/sh 时走 MSYS stop 脚本；PowerShell/cmd 保持现有 `taskkill /T /F`；
   - 用同一个 bash 路径运行脚本（避免依赖 PATH 里另一个 bash）；设置 `MSYS2_ARG_CONV_EXCL=*`、`MSYS_NO_PATHCONV=1`、`BASH_ENV=""`；
   - 5 秒超时 + 失败回退 `taskkill /T /F /PID rootPid`；
   - 合并 taskkill 输出后跑一次 PowerShell `Win32_Process` 孤儿清扫；若 `powershell.exe` 不可用或超时，只记日志，不阻塞工具收尾（失败不能吞掉已有输出/中断语义）。
3. 统一入口：让 `tool/shell.ts` 的 abort/timeout 调用该 stop（而不是直接 `handle.kill()`），注意仍要等待进程退出与现有 `forceKillAfter` 语义兼容；`cross-spawn-spawner` 的通用 `killGroup` 可保持不动，避免影响所有非 shell 子进程。
4. 清理或改造无调用方的 `Shell.killTree`：要么删除死代码，要么让 Bash 工具/PTY 复用它并接入 MSYS stop，避免再保留两套不一致实现。
5. 测试：
   - 纯函数单测：`killedPidsFrom` 去除宿主 PID、保留 root 与子 pid；环境变量过滤/路径匹配；停止脚本在临时目录不误伤其它 shell；
   - Windows Git Bash 集成测试：命令类似 `for i in ...; do sleep 1; echo ... & done; wait` 或 `bash -c 'sleep 30 & sleep 30'`，abort/timeout 后断言 MSYS pid 与 winpid 均消失、无在 `taskkill` 之后继续产生输出；
   - 回归：PowerShell/cmd 命令、正常退出、非零退出清理、宿主自身 PID 不被加入 kill 列表、无 PowerShell 时的降级。

### 阶段 2：后台 Bash 的会话级清理（需先确认产品语义）

- RedCode 当前后台 Bash 是“工具返回后继续跑、日志/状态文件轮询”，与 Kimi 的 `keep_alive_on_exit` 类似需求但缺登记与默认回收。
- 选项 A（推荐，显式语义）：新增 `keep_alive_on_exit`（或沿用现有字段名）并默认 false；后台进程登记到会话/实例作用域，桌面端退出、会话删除时按同一套 stop 强杀；用户要求保留时跳过并写进 job 元数据。
- 选项 B（保守）：保持现有 detached/unref 行为，只修前台 Bash；后台命令由用户/脚本自行管理，文档明确说明不会随会话退出。这会留下开机/长期残留风险。
- 需同步确定：GUI sidecar 与 TUI 的宿主退出钩子、子代理 worktree 后台命令是否跟随子会话清理、已退出但孙进程仍在的情况。

## 风险与待决定项

- PowerShell 每次强杀都要起一个进程（`Get-CimInstance` 可能 300ms+）；仅对 Git Bash 命令触发，PowerShell/cmd 不增加开销。可先用 `taskkill` 输出快速判断，仍有遗留再跑 PowerShell；或只在 stop 脚本返回失败/仍检测到成员时跑。
- `CreationDate >= startedAt` 只防 PID 复用，不能保证 100% 区分同一时刻启动的无关子进程；因此 stop 脚本优先于 PowerShell，PowerShell 只兜底 `killedPids` 的直接子进程。
- `KIMI_CODE_SHELL_ID`/`REDCODE_SHELL_ID` 会传给用户命令；若命令清理环境变量（`env -i`），脚本扫描不到该 shell 分支，会走 taskkill + PowerShell 兜底。
- `/proc` 扫描循环 5 轮与 3 秒等待会给 abort 增加最多数秒延迟；需要确认工具取消的可接受时延，必要时把 stop 放到超时等待之外/异步收尾但保证退出前完成。
- 后台任务阶段 2 涉及行为变化（默认杀后台进程可能破坏长构建）；需要产品确认默认值与迁移方式，stdout 日志/状态文件仍要保留以便事后查看。
- WSL bash（System32\bash.exe）与 Git Bash 的 `/proc` 语义不同；RedCode 的 `Shell.gitbash()` 已排除 WSL，但环境变量/路径匹配要保留这层限制，避免误判。

## 来源

- Kimi Code 仓库：`E:\AI\kimi-code`
  - `#6766` `29aa5a365cdee09a6516398da615a9dd1d59b193`（fix forked shell children that survive taskkill on Windows）
  - `#6808` `bbeb3fe68c524557531b5eedcbcb4dd0aefb3a10`（end the whole command when a shell is stopped on Windows）
  - `#6788` `0d0afdc3855c13008947433a995ccea04bce7ca7`（end leftover Bash processes with the session and honor keep_alive_on_exit）
- RedCode 当前实现：
  - `packages/redspace/src/tool/shell.ts:517-538`、`:779-792`、`:842-954`
  - `packages/core/src/cross-spawn-spawner.ts:297-327`、`:400-453`
  - `packages/redspace/src/shell/shell.ts:28-57`
  - `packages/redspace/src/pty/index.ts:76-99`、`:261-274`
  - `packages/redspace/src/mcp/index.ts:1084`
  - `packages/desktop/src/main/sidecar-registry.ts:90-134`
