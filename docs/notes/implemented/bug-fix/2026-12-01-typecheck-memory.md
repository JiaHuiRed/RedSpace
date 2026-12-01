# typecheck 默认改用 TS5 增量，压住 tsgo 的 24 GB 提交

状态：implemented

## 问题

本机 32 GB 内存 + 固定 32 GB 页面文件，提交上限只有 63.8 GB。12/01 系统日志连续记录
Resource-Exhaustion-Detector 2004（虚拟内存不足），同一时段 `NBA2K27.exe` 失去响应被关闭：

```
12/01 20:44  tsc.exe 25,812,688,896 字节（24.0 GB）
12/01 20:58  tsc.exe 18.1 GB + NBA2K27.exe 9.6 GB + explorer 4.1 GB
12/01 18:41  NBA2K27.exe 18.0 GB + msedge 8.2 GB + 4.2 GB
11/23 21:06  NBA2K27.exe 1002 挂起，同一分钟有 2004
```

实测（`packages/redspace`，同一工作区）：

| 编译器 | 耗时 | 工作集 | 提交 |
| --- | --- | --- | --- |
| tsgo（typescript 7.0.2） | 16.0 s | 4.8 GB | **24.3 GB** |
| TS5 冷跑 | 114 s | 4.3 GB | 4.4 GB |
| TS5 增量热跑 | 11.8 s | 2.7 GB | 2.7 GB |

问题不在工作集——tsgo 只实际用 4.8 GB 物理内存，但它提交了 24.3 GB 虚拟内存。
窗口显示「使用中 16.6 GB、已提交 35.1/63.8 GB」正是这个形状：物理看着宽裕，提交已被吃掉三分之一。
再叠加游戏的 9–18 GB，就会撞到 63.8 GB 的硬顶，Windows 诊断后关闭失去响应的程序。

尝试过 `GOMEMLIMIT`：12 GiB 和 8 GiB 都把提交压到约 19 GB，但耗时涨到 76–81 秒，
只换来 5 GB 下降，不划算。说明这部分提交不是 Go 堆能收缩的（大概率是映射的类型库/保留区）。

## 决策

`script/typecheck.ts` 默认改走 TypeScript 5.x + 增量缓存：

- `--incremental --tsBuildInfoFile <node_modules/.cache/redcode-typecheck/<cwd-hash>.tsbuildinfo>`。
  按 cwd 分桶，多包并发不互相覆盖；node_modules 已在 gitignore 内，不进仓库。
- 冷跑 134 秒，热跑 10 秒——热跑已经比 tsgo 快 6 秒，提交降到 4.35 GB。
- `REDCODE_TYPECHECK_TSGO=1` 显式开启 tsgo 快路径（16.8 秒，提交 23.6 GB），
  它崩溃仍回退 TS5，结论以后者为准。32 GB 以下机器依旧跳过 tsgo。
- CI 不改：`windows-latest` 内存有限，默认路径更安全；代价是 redspace 冷跑一次 134 秒。

## 备选与否决理由

- **继续用 tsgo 并接受偶发闪退**：否决——门禁白跑一次就可能关掉用户的游戏或大任务。
- **GOMEMLIMIT 限 Go 堆**：否决——提交只降到 19 GB，耗时翻 5 倍，收不抵支。
- **只检查 src、不检查 test**：否决——会削弱门禁，481 个测试文件的类型错误漏检。
- **拆 project references**：可行但改动大，本轮先解决资源问题；需要更快冷跑时再评估。
- **CI 设 REDCODE_TYPECHECK_TSGO=1**：否决——CI 机器内存更小，24 GB 提交更容易触发 OOM。

## 后果

- 本地日常 typecheck 从 16 秒变成 10 秒（缓存命中），内存提交从 24.3 GB 降到 4.35 GB。
- 首次或缓存失效时多等约 2 分钟；`node_modules` 被删、切分支大量改动都会触发冷跑。
- 缓存键包含 tsconfig 选项与文件哈希，TS 自身会判定失效，不额外维护。
- 只影响走 `script/typecheck.ts` 的包（当前只有 `redspace`）；其他包仍是 `tsc --noEmit`，
  若它们的 tsgo 提交也偏高，需要另行评估。
- 页面文件设置没有改动。别人若仍遇到提交耗尽，这个改动只算缓解其中一部分来源。
