# 旧插件退役与内核接替

状态：implemented（2026-12-29）

## 范围

五个私仓运行时插件的 30 天使用情况审计后，把仍有价值的能力并入主仓，私仓不再保留无用实现：

| 插件 | 结论 | 去向 |
| --- | --- | --- |
| `snip.js` | 退役 | 本机 PowerShell / Node PATH 都没有 `snip`，纯内存调用也没有改写命令 |
| `ecc-shell-stub.js` | 退役 | 只有 `git-summary`，30 天用了 1 次，原生 Git 已覆盖日常查询 |
| `token-compressor.js` | 并入内核 | Shell 成功输出的可恢复压缩，见下 |
| `redline-guard.js` | 并入内核 | 通过真实命令节点扫描 + 原生权限层单独审批，见下 |
| `memory-recall.js` | 由内核接管 | `experimental.memory_recall` 默认开启；新旧握手沿用 `kernelMemoryRecall` |

## 输出压缩

`packages/redspace/src/tool/shell/output.ts` 只压缩完整成功、未超过硬限制的输出。完整原文先写盘并校验大小，成功后才把回执替换为摘要；摘要保留首尾、Git 文件边界、常见中英文诊断及上下文，每段注明省略行数并指向原文路径。诊断或内容验证异常时回退原文；失败、未知退出和中断保持原样。它不改变上下文 compaction 的触发、选段或摘要。

同批 5,039 份新实现的成功样本回放：原文 13,563,093 B，旧插件 5,625,911 B，新实现 8,823,596 B（比原文少约 35%，比旧插件多保留约 58% 的字节）；1,972 份被缩短，原文路径或大小校验异常 0。带诊断信息的失败输出旧插件丢了 74 份，新实现丢 0；249 份失败输出新旧完全一致。

## 高风险命令与敏感路径

`packages/redspace/src/tool/shell/redline.ts` 和 `packages/redspace/src/tool/shell.ts` 检查实际命令参数（含 `sh -c`/`pwsh -Command`/`cmd /c` 嵌套和 Git 参数边界），覆盖擦除类 Git 操作（`reset --hard`、`clean -f`、`checkout --`、强推、`branch -D`、`stash drop/clear`、跳过 hooks、`add .` 等）、递归强删、杀进程和破坏性 SQL。引用、搜索串和提交消息不被当作命令。

权限层对高风险 Shell、敏感文件（`.env*`、私钥、证书、`credentials`）的 edit、write 和 delete 要求单独审批：保留显式 deny；不提供「始终允许」；一次审批不写入持久规则；敏感 edit 的 diff 不广播、不落日志；并发普通 `always` 也不能顺带批准保护请求。PowerShell 写入中文但未指定 UTF-8 编码会在执行前明确报错。

TUI/ACP 只有非空 `always` 才显示「始终允许」与快捷键，展示真实目标或命令；ACP 的无 diff 敏感 edit 只交给审批，不读取文件，回执会核对。

## 旧版本兼容

私仓删除了 `snip.js` 和 `ecc-shell-stub.js`。`redline-guard.js`、`memory-recall.js`、`token-compressor.js` 仍保留在私仓与 `~/.redcode/plugin/`，供尚未升级的旧二进制继续使用。

新内核在 `packages/redspace/src/config/plugin.ts` 的全局自动发现阶段跳过这三个旧插件以及两个已退役文件的**未改动副本**：按文件名 + SHA-256（统一 CRLF）比对，最多 32 KiB。项目目录里的同名文件或用户改过的同名自定义插件仍会被发现；显式配置引用也不会被隐式忽略。

## 验证

- `packages/redspace`：Shell、权限、补丁、TUI 审批等最终回归 269 项通过；配置、Shell 提示词和代理模式 165 项通过；`bun run typecheck` 通过；工具描述预算检查通过。
- `packages/app`：测速与消息用量界面单测 221 项、会话读取相关 181 项通过；Playwright 真实消息回放、窄屏布局与输入栏 dock 3 项通过；`bun run typecheck` 通过。
- 隔离 home 下 `ConfigPlugin.load` 对空目录返回空列表；当前真实目录的新发现结果为空，原始扫描仍看到留给旧版的三个文件。
- 旧版本未改动的插件分别作为 CRLF 副本与旧种子格式验证豁免；同名但改过内容的自定义插件在全局与项目内都会被加载。
