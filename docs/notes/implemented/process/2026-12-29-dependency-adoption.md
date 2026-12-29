# 新依赖调研：哪些手写逻辑可以交给库

状态：implemented

调研基线是 `0699d7b6` 合并后的 [RedSpace 1.4.0 依赖升级](../../proposed/process/2026-12-28-dependency-upgrades.md)。对照锁定的新旧版本、实际调用者和离线样本，分四批落地。库接管通用协议解析和诊断，项目保留会话恢复、费用和重试策略。

## 1. 主题、资源与公共进程

**主题故障只发生在 Bun 测试环境。** `packages/ui/src/theme/context.tsx` 静态导入默认主题 `oc-2`，其余用带排除项的 `import.meta.glob`。预加载器原先只匹配旧的单字符串调用。挂载 `ThemeProvider` 后，读取 `theme.ids()` 报 `import.meta.glob is not a function`。现在 `packages/app/solid-jsx-preload.ts` 通过已有 Babel 转换读取模块自身的包含和排除模式，不改生产代码。`theme-catalog.test.tsx` 对照真实目录，验证默认主题只出现一次、其他主题可以异步加载。

**Vite 8.4.6 可以推断 URL 类型。** 对同一份 `{ query: "?url", import: "default" }`，TypeScript 5.9.3 在 Vite 7.3.7 推断为 `Promise<unknown>`，新版本为 `Promise<string>`。`packages/app/src/utils/sound.ts` 按文件键直接查找，不再扫描路径构造第二张映射表。保留按需加载、Promise 缓存和未知 ID 不播放的语义。隔离构建后逐一核对 45 个 URL，内联和独立文件的内容都与源 AAC 一致。

**Effect 4.2.2 能把信号当作终态读取。** `packages/core/src/process.ts` 的 `run` 和 `runStream` 跟前台 Shell 一样使用 `exitStatus`。原先 `exitCode` 读到信号会直接失败，并发收集的输出随之丢失。现在信号仍返回错误，但带上信号和按调用者上限保留的输出；合流时 stderr 只有一个读者。Git 无退出码时返回 `null`，不会伪装成 `git check-ignore` 的正常退出码 1。文件搜索收到信号时不能报告「没有匹配」。超时、取消、信号终止、程序自行退出和[后台主动停止](../bug-fix/2026-11-26-windows-background-console.md)是不同事实，详见[进程约定](../bug-fix/2026-08-21-subprocess-timeout-git.md)。

## 2. 工具配对与压缩边界

`ai` 7.1.3 起提供 `validateModelMessages`、`groupMessageExchanges`、`splitMessages` 和 `mapToolResults`。用 7.1.20 离线验证：重复结果、工具名不匹配、历史改写丢失待处理调用都有不同的问题码；尾部尚未执行的调用默认合法。两项并行调用与两条返回能作为完整的一组处理。

`message-v2.test.ts` 在实际净化、缓存拼接后验证待处理调用不被改写；恢复完成后不允许悬空调用。`context-compaction.test.ts` 经过提交、原生投影和模型消息转换，比较压缩前后的完整并行调用组。SDK 不负责修历史，不用它替换 `MessageV2` 的恢复规则，也不在每次请求中多扫一遍长历史。`ModelMessage` 分组没有 RedSpace 原文 ID、保护记录、撤销关系和 Codex 账号作用域，不能直接替换[压缩账本](../feature/2026-10-10-native-compaction.md)。

## 3. 缓存未命中与排队时间

**服务端解释和本地推断分开。** `@ai-sdk/openai` 4.0.59 没有 `promptCacheDiagnostics`，4.0.144 能把 Responses 的 `prompt_cache_diagnostics` 带到 `finish.providerMetadata.openai`。模拟 SSE 经过真实 SDK 和会话适配器后，`step-finish` 仍有这份数据，`usage.raw` 里没有。选择更早的 `finish` 是因为此时仍能确定实际请求 ID，失败重试后迟到的结果不会串到下一条。

SDK 允许任意字符串，[OpenAI 的响应定义](https://github.com/openai/openai-python/blob/main/src/openai/types/responses/response.py)则列出四种状态和九种未命中原因。只保存这些枚举及两项非负整数。首处分歧后预计受影响的量不是计费量。界面、存储和归因边界见[飞行记录仪](../feature/2026-11-26-flight-recorder.md#fr-02-缓存诊断)。[上游对比功能](https://github.com/vercel/ai/commit/5a645e92d2efc4563ae0dd7c6375327f61f4d271)通常需要显式指定 `comparisonResponseId`；这里不自动选取或发送响应 ID，不承诺每次都能收到诊断。

**排队与执行分开。** `Semaphore.withPermitsTraced` 只在实际排队时创建子 span，获得许可或等待被中断即结束。后台压缩准入用 `SessionRunState.compactionAdmission.wait`，写文件用 `FileLock.wait`，不记录路径、会话内容或锁键。`run-state.test.ts` 用真实竞争与中断检查等待范围及互斥。其他按键加锁的调用保留原行为；追踪不改变锁的粒度或并发数。

## 4. 两条模型路径共用重试时间解析

原先 `packages/redspace/src/provider/error.ts` 使用 `parseFloat`，`packages/llm/src/route/executor.ts` 使用 `Number`，`10junk` 会被前者当成十秒。现在两处都走 `RequestExecutor.retryAfterMs`：合法的 `retry-after-ms` 优先，标准秒数和 HTTP 日期交给 Effect 的 `Headers.parseRetryAfter` 和 `retryAfterDelay`。供应商扩展的小数秒向上取整到毫秒；无效值不触发立即重试。明示零等待与过期日期分开处理。

原生传输使用 Effect 时钟，过期日期等待零毫秒，单次最多等 10 秒。会话忽略过期日期，按原退避策略等待；有效提示的等待上限是 5 分钟。终止型 429 和订阅额度提示使用未封顶的原始时间，不改变重试资格。`executor.test.ts`、`retry.test.ts` 和 `provider/error.test.ts` 分别覆盖传输时序、退避分支和显示时间。

## 暂不采用

- Electron 的 `windowStatePersistence` 和 `protocol.registerSource` 在 44 已存在，还是实验接口。当前没有证据证明它们能保持多窗口恢复、资源路径限制和响应头策略。
- 模型相关的 `providerOptions` 推断适合已知模型字面量，不能替代运行时解析的兼容网关和自定义模型。Solid 运行时未升级，不迁移组件体系。
- 不为用上新库改写已有的 Windows 进程树回收、请求级图片总预算、流式超时或跨模型压缩回退。这些行为需要调用者掌握的业务事实。
