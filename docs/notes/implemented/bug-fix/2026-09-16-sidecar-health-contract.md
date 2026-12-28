# Sidecar health wait has an explicit success/failure contract

状态: implemented

## 问题

`spawnLocalServer()` 原先返回一个 `health.wait` promise。轮询超过内部 deadline 后会正常 resolve，而初次启动又把 30 秒 timeout catch 掉，因此后续仍会记录 `sidecar healthy`，形成“未健康但走成功路径”的第三种状态。

## 决策

- `HealthCheck` 暴露 `waitUntilHealthy({ timeoutMs? })`，只有健康探针成功才 resolve。
- 探针 deadline 到达或 sidecar 已退出时 reject，并保留失败原因。
- 初次启动不再吞掉 rejection；它进入既有 `loadingTask` 失败处理并记录启动失败。
- 重启后健康探测仍失败时保留连续失败计数，由同一代的监督器统一决定下一次重试。

## 备选与否决理由

- **保留 `Promise<void>` 并让调用方自行猜状态**：否决——正是当前伪成功日志的来源。
- **顺手重写 sidecar supervisor**：否决——本次只修 health contract，避免扩大生命周期改动面。

## 后果

首次启动从收到就绪消息开始，30 秒仍未通过健康检查会明确失败并退出。自动恢复耗尽重试次数后显示手动重启按钮。

## 2026-12-27 补充

- 子进程启动时，只有阶段前进、数据库迁移百分比增加或首次报告完成，才重置 60 秒无进展计时。倒序阶段和重复百分比不续时。
- 收到就绪通知后进入独立的健康检查阶段。总时限覆盖正在等待的 HTTP 探测，单次探测仍以 3 秒为限。服务退出、主动停止和总计时到期都会取消等待。成功响应返回后再次检查服务状态与时限。即使探测忽略取消，也无法阻塞总时限。
- 退出时同时取消重试延迟。重试耗尽后，监督器把最后一次失败阶段、上一步和原因码传给界面。渲染层再次校验允许值，按语言显示，未知异常不透传。
- `server-health.test.ts` 覆盖迟到成功、探测挂起和中途停止。`sidecar-startup.test.ts`、`sidecar-supervisor.test.ts` 与 `host-bridge.test.ts` 验证进度、重试和诊断边界。

## 数据库诊断（2026-12-28）

临时 WAL 库由另一个连接持有写锁时，`Database.Client()` 迁移抛出的 `DrizzleQueryError` 自身没有 `code`，其 `cause` 才是 `ERR_SQLITE_ERROR`、`errcode: 5`。桌面启动按有界的异常链读取 SQLite 主错误码：5、6 表示忙或锁定，11、26 表示损坏或格式异常。跨进程只传原因码。错误码无法证明问题仅在普通索引，恢复边界见 [P2 验收](../../../plans/2026-12-27-zcode-v4.2.md#p2-验收记录2026-12-28)。
