# RedSpace Shell 输出写放大审计与回归方案

2026-12-14 · [JiaHuiRed/RedSpace @ af73bc34](https://github.com/JiaHuiRed/RedSpace/commit/af73bc341abcb7698445c3c73e1e5df0e2b19a15) · 检查时 `master` 与 `dev` 指向同一提交

**先修 TUI 的 `!` 命令，再收紧 Agent 前台进度写入与后台查日志。** 现有后台命令直接把输出交给文件句柄。真正会在每次输出后重写全部历史的路径，是手动执行的会话命令。下列数据来自隔离回放，反映软件写入请求和 SQLite 日志量，不能用于推断用户设备的 SSD 损耗。

## 1. 一条命令为什么会反复写入

[TUI 行首按 !](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/cli/cmd/tui/component/prompt/index.tsx#L1154-L1171) 后，[提交逻辑](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/cli/cmd/tui/component/prompt/index.tsx#L1492-L1501) 调用 `session.shell`。[运行中](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/session/prompt/shell.ts#L148-L158)每块文本都拼到 `output`，随后把累计全文放入 `state.metadata.output` 并调用 `updatePart`。[命令结束](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/session/prompt/shell.ts#L110-L130)时，记录在 `state.output` 和 `state.metadata.output` 各含一份全文。

[会话层](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/session/session.ts#L1048-L1056)复制整个 part，[存储转换](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/session/message-v2.ts#L770-L784)只对特定编辑结果去重，[数据库投影](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/session/projectors.ts#L216-L245)整列替换 `part.data`。即使数据库最终只留一行，前面的写入成本仍然存在。[实验性工作区同步](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/sync/index.ts#L361-L392)开启时还会写完整事件，以下回放没有计入该项。

### 相同的 1 MiB 输出，分得越细，重复写得越多

| 每块大小 | 块数 | 运行中累计输出字段 | 完成时输出字段 | SQLite WAL 增量 |
| ---: | ---: | ---: | ---: | ---: |
| 64 KiB | 16 | 8.5 MiB | 2 MiB | 10.84 MiB |
| 16 KiB | 64 | 32.5 MiB | 2 MiB | 35.74 MiB |
| 8 KiB | 128 | 64.5 MiB | 2 MiB | 68.93 MiB |

以上表最后一行为例，SQLite 收到的输出正文累计为 64.5 + 2 = **66.5 MiB**。每块大小为 B、共 n 块时，运行中的正文累计为 B × n × (n + 1) / 2。若先有 1 MiB，再分 32 次各追加 1 字节，仅这 32 次更新就会再次提交约 32 MiB 正文。单纯降低刷新频率仍会让每次保存的成本随历史长度增长。

**对照试验。** 每 16 毫秒模拟一块 8 KiB 的输出。原文顺序写入一个文件，会话保留末尾 8 KiB，首块立即保存，此后有变化时每秒最多保存一次，结束时立即保存。共 5 次 part 写入，WAL 增量约 0.10 MiB，另有 1 MiB 原文文件，逐字节核对一致。该对照只验证存储策略，未改动产品。

## 2. Agent 的两条路径

| 场景 | 当前行为及证据 | 建议 |
| --- | --- | --- |
| 前台执行 | [Shell 工具](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/tool/shell.ts#L846-L892)超过[默认 50 KiB](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/tool/truncate.ts#L134-L141)后追加到同一个文件。每块仍会提交末尾约 3 万个字符，经[工具上下文](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/session/tools.ts#L153-L166)和[处理器](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/session/processor.ts#L398-L412)更新会话。1 MiB 按 8 KiB 分块时，进度预览累计 3.62 MiB。改成 1 KiB 分块，累计 28.90 MiB。 | 与手动命令共用按字节限长的预览和合并写入逻辑。不要让高频输出反复重置工具开始时间。 |
| 后台执行 | [Node / Unix](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/tool/shell.ts#L1029-L1066)和[Windows Bun](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/tool/shell/background.ts#L99-L107)都在启动时打开日志。[Windows 计时器](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/tool/shell/background.ts#L172-L202)只检查退出状态。 | 保留现有进程隔离与宿主退出后继续运行的能力。单独关注日志持续增长和已结束作业的清理。 |
| 后台查进度 | [返回给 Agent 的轮询命令](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/tool/shell.ts#L604-L614)在 Bash 和 PowerShell 中只取末尾 80 行，cmd 使用 `type`。只有执行查询才触发。 | 从文件末尾按字节读取，再取行，状态单独返回。以文件身份和偏移识别新增内容，处理截断或替换。无变化时不创建新的全文副本。 |
| GUI 内置终端 | [GUI](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/app/src/gui-v2/v2-terminal.tsx#L129-L149)使用 PTY，[输出回调](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/pty/index.ts#L479-L503)向客户端转发增量并淘汰早期内容。 | 本轮无需改动 PTY。不要把手动会话命令的结论扩大到所有终端。 |

**后台复现。** 对同一份无换行的 1 MiB 日志连续执行 3 次 Bash 查询，每次都能取回全文。把结果送入前台输出处理逻辑后，一共生成 3 份副本，合计 3,145,749 字节，含退出状态。先取末尾 8 KiB 再取 80 行的对照共返回 24,597 字节，退出状态仍在，没有生成副本。该实验只实跑了 Bash，Windows 两种命令依据源码判断。

## 3. 实施顺序与验收

1. **先限制手动会话命令。** 小输出保持原样。超过已有工具预算后把已收集内容写一次，其余增量追加。会话保存有限预览、截断标记和原文路径。取消、失败、磁盘写满时要保留可用的预览和真实状态，不能把不完整文件标为完整。写入速度跟不上时限制队列，等待可继续写入。
2. **分开处理显示和持久化。** 第一块立即可见，后续仅在有变化时合并保存，退出或取消强制收尾。保留[现有运行中预览测试](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/test/session/prompt.test.ts#L5472-L5499)和[取消测试](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/test/session/prompt.test.ts#L5710-L5751)。如改走增量事件，先让客户端识别工具预览字段，[现有 GUI 增量处理](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/app/src/gui-v2/session-feed.ts#L441-L464)不会自动更新嵌套的 `state.metadata.output`。
3. **限制后台查询和超长单行。** 查询先限字节再限行，按 UTF-8 字符边界裁切。[内置搜索](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/file/ripgrep.ts#L409-L425)在[显示截断](https://github.com/JiaHuiRed/RedSpace/blob/af73bc341abcb7698445c3c73e1e5df0e2b19a15/packages/redspace/src/tool/grep.ts#L128-L137)前已经分行和解析 JSON，另需限制单条记录的内存开销。测试中，约 1 MiB 的单行 JSON 产生一个 1,048,767 字节的匹配事件。这里主要是内存风险。

| 新增回归场景 | 通过条件 |
| --- | --- |
| 固定 1 MiB 输入，改变分块粒度和发送频率 | 原文可恢复且只存一份。首块后，单次进度写入大小有界，次数受时间和状态变化约束。 |
| 长输出后每次只补一个字节 | 写入成本不随此前历史长度增长。静默期没有重复进度写入。 |
| 同一超长单行连续查询、中文与表情跨块、日志被替换 | 每次读取有字节上限，不复制整份日志，能识别替换并保留退出状态。 |
| 取消、异常退出、写盘失败、慢盘 | 及时收尾，状态不倒退，临时文件正确关闭，未保存的内容有明确提示。 |

**测量口径。** Linux 内存盘，Node.js 24.24.0，SQLite 3.54.1。抽取该提交的输出处理片段，固定输入块并替代进程调度与服务依赖。用简化的 `part` 表、对应索引和逐次 UPSERT 回放。为累计观察 WAL 暂停自动检查点，未模拟完整事件总线、其他表、操作系统缓存或真实磁盘。表中输出字段统计仅计正文，WAL 列是同一批操作的另一个观测指标，二者不能相加。8 KiB 和 1 秒是实验参数，正式阈值应结合交互延迟与恢复需求确定。
