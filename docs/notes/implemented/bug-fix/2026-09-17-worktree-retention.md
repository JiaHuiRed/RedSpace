# 隔离 worktree 的副本不回收

状态: implemented

## 问题

`task` 工具的 `isolation: "worktree"` 每跑一个子代理就建一份 git worktree，位置在
`~/.redcode/data/worktree/<projectID>/<随机名>/`。每个副本是**完整仓库检出（含 node_modules）**，
体积从几十 MB 到 1.5 GB。

而清理只发生在一条路径上：`worktree/index.ts` 的 `bootWithCleanup` 在 bootstrap 失败或返回空时调
`cleanupFailed` → `remove`。**成功跑完的副本没有任何人删**——`session/prompt.ts` 的 `runIsolated`
（205-225）跑完后只做 `store.value.dispose(ctx)`（释放 InstanceStore 缓存，让该 worktree 的 LSP 子进程
退出），不碰目录。

实测后果：本机 `~/.redcode` 共 11.6 GB，其中 `data/worktree` 占 9.5 GB / 36 个副本（6 个项目，最早可追到
6 月底），且没有任何上限——除了一次 `git worktree list` 之外毫无可见性。

## 决策

在 `worktree/index.ts` 的 `createFromInfo` 与 `createAndWait` 开始时，后台执行 `reap()`。
它扫描 `<data>/worktree/<projectID>/` 下的子目录。目录修改时间早于七天的副本进入候选列表，
逐一交给 `removeIfSafe` 核对。仅在检查通过后停止 fsmonitor、请求 Git 移除工作树并尝试删除已合并的分支。
未注册的残留目录保留给用户处理。

## 备选与否决理由

- **跑完立刻删**：会丢掉子代理的产出。`task` 的输出里会带上 worktree 路径（`isolatedOutput`），使用者
  可能回去检查或手动合并；立刻删等于把这个通路废掉。
- **进程启动时全量扫一遍**：需要新的启动钩子，而 server 的启动路径已有多个 init 竞争者；挂在"创建时"
  上零额外钩子，且触发频率天然与副本增长速度匹配。
- **只按数量上限（每项目 N 个）**：需要排序依据，做得并不比时间窗简单，且"最近 N 个"在慢项目上可能
  把还有用的删掉。
- **不回收、只加文档提醒用户手删**：私仓膨胀是持续性的，人不会记得；且用户无从知道 `data/worktree`
  的存在（`git status` 里看不到，它不在任何仓库里）。

## 后果

七天是成功任务的保留窗口。存在改动或本地成果时，副本会保留更久，磁盘占用没有固定上限。
创建时的扫描在后台串行执行，避免阻塞新任务。失败的清理留待后续检查或手动处理。

## 后续更新

[任务结束后的回收](2026-09-18-background-task-cancellation-and-worktree-cleanup.md)在成功七天后与失败、取消时触发检查。
重启会中断尚未到期的延时任务，下一次在同项目创建副本时会补扫。所有自动入口均遵守[本地成果保护规则](../../../plans/2026-12-21-verification-worktree.md)。
