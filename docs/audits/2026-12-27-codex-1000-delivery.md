# Codex 近期 1,000 次提交对照表 · RedSpace 开发分支

2026-12-27 · 按香港时间取样，范围从 [66f3af35](https://github.com/openai/codex/commit/66f3af35d5e18e41631233ac3ba71e31c6907561) 到 [4d322304](https://github.com/openai/codex/commit/4d32230489316df6b9faeff3d30bcadbabecdc75)。RedSpace 基于 [4e46c5af](https://github.com/JiaHuiRed/RedSpace/commit/4e46c5afed0a4ce52956461e4bd81bf54c1be7e4)。下表使用原审查编号，按优先级排序。编号链接到代表性的上游提交，方便对照问题来源。相近变更合并成问题，按本仓现有实现重新设计。

五个最先修的点均可在本地重现。其中同名服务的风险由不同配置产生同一目录键证实，未观察到真实账号串用。预检修正与同行分段共同影响长会话成本，实际使用量仍以服务回执为准。

- [MCP 服务绑定与授权](../notes/implemented/architecture/2026-12-27-mcp-catalog-identity.md)
- [请求前缀和预检](../notes/implemented/architecture/2026-12-27-request-prefix-usage.md)
- [同行 V1.5 分段与迁移](../notes/implemented/architecture/2026-12-26-workspace-partner-v1-5.md)
- [会话重连与窗口版本](../notes/implemented/architecture/2026-12-27-live-session-window.md)
- [第二轮的请求计时、队列与子调用回执](../notes/implemented/architecture/2026-12-27-attempts-and-tool-receipts.md)

## 交付范围

落地 26 项、部分 16 项、复核 4 项、暂缓 4 项。落地表示已交付该项的主要行为，部分表示只改了明确列出的路径，复核表示沿用现状并作回归检查，暂缓表示没有改动。不能把后面三类算作完整交付。

| 编号 | 优先级 | 原建议 | 进度 | 行为和限制 |
| --- | --- | --- | --- | --- |
| [01](https://github.com/openai/codex/commit/2e4282a37de6ef1857af8109d929c70062d5e9f1) | P0 | 日志只记录状态与计数 | 落地 | 问答、权限、MCP 与 OAuth 的敏感字段在日志入口裁去，工具和界面仍收到原始业务结果。 |
| [02](https://github.com/openai/codex/commit/d9658ce5b515569638b8188af654f99de1939d6a) | P0 | 隔离远程 MCP 目录与资源来源 | 落地 | 公开远程目录绑定目标和配置域。无法证明同源的认证服务等待实时发现，旧名称缓存失效。 |
| [03](https://github.com/openai/codex/commit/34eea345e066522630127a1fa7ce9e2fa549871e) | P0 | 同名工具变更时校验参数兼容性 | 落地 | 动态声明与静态工具分开。包装执行函数后继续保留真实服务与声明身份，旧会话保存的参数表无法覆盖实时工具。执行与重试仍核实连接、参数和幂等条件。 |
| [04](https://github.com/openai/codex/commit/78fb2490c045b88c7be636db00fe31c466488cbf) | P0 | 压缩预检补上新增的前缀开销 | 落地 | 同次请求的前缀估值跟随步骤回执，压缩前按差额修正，保留已到线的延后压缩。 |
| [05](https://github.com/openai/codex/commit/5771018022bea56d50ba58ca514c206c0a21bf25) | P0 | 管道关闭时结束等待写入的请求 | 落地 | 管道写入统一处理排空、关闭、错误、完成与中止，及时解除监听。 |
| [06](https://github.com/openai/codex/commit/853a5d775879be6b0d2414d7bbded0ee92f01480) | P1 | 把一次请求的等待时间与缓存变化对齐 | 落地 | 飞行记录拆出准备、响应头和首段有效文本等阶段，模型响应与界面绘制分开解释。 |
| [07](https://github.com/openai/codex/commit/798d8a3b69f322a65c8ec2481338b15d265ef325) | P1 | 复用工具声明，执行时重新绑定 | 落地 | 按 MCP 实时声明与模型复用只读参数投影。已识别的动态工具可复用前缀序列化和单项成本。每次重做可见性筛选和执行绑定，其他形状走完整计算。 |
| [08](https://github.com/openai/codex/commit/d66344e076a485a3e2097364a365dd93a22a14e0) | P1 | 续发前再检查一次插话 | 落地 | 续发出站前复核输入版本，发现插话时释放未发出的占位，限制重建次数，保留排队输入。 |
| [09](https://github.com/openai/codex/commit/2224f455515c1d6d524b6595f6f033ebcf1aafd0) | P1 | 让旧执行无法结束新任务 | 落地 | 每次领取同一条排队消息也会得到独立凭据。旧执行的回执、释放、重试、空闲通知和取消不能结束新执行。重启后从持久队列重新领取。 |
| [10](https://github.com/openai/codex/commit/853a5d775879be6b0d2414d7bbded0ee92f01480) | P1 | 用最终发出的请求核对提示词预算 | 落地 | 请求详情同时显示本地分段、插件处理前后大小、第一处变化和最终发送的系统、工具、历史证据。同行交接单列为指令的子集。没有增加模型提示词。 |
| [11](https://github.com/openai/codex/commit/751c474bc91888d214dc2c9af3a8a8cd1bae1b5e) | P1 | 接通同行 V1.5 的按需交接 | 落地 | 同行 V1.5 固定手写开头，按新用户请求挑技术主题。旧稿和已开窗口保留原语义。 |
| [12](https://github.com/openai/codex/commit/1a9bbd441d6c2a3b5701cfe4df7717597a49e665) | P1 | 压缩后保留增量与真实指令来源 | 落地 | 真实用户纠正和合成续写混排时保留用户消息。沿用既有摘要边界。 |
| [13](https://github.com/openai/codex/commit/77ddaaf11869615f5ac5adcdd829a6bca12fecd8) | P1 | 读取模型历史时跳过纯界面数据 | 落地 | 模型读取历史时去掉大型已完成编辑的展示字段，完整历史和界面仍保留原始数据。 |
| [14](https://github.com/openai/codex/commit/2c501b73b50519be1eb95238e163755393878787) | P1 | 减少只读步骤的 Git 进程与快照工作 | 落地 | 同一工作树参数一致的在途只读查询合并，文件变化后重查。快照只读一次排除规则，同树跳过差异计算。保留写入前的撤销基线。 |
| [15](https://github.com/openai/codex/commit/0f2f1d2c848b00d98373915bbeed986f4df56438) | P1 | 用服务端版本验证会话预览 | 落地 | 完整、未修改的末页只在服务返回匹配的空闲窗口版本时复用。其他情况照常读取。 |
| [16](https://github.com/openai/codex/commit/1e1d715641cf0f54eb2b7cc6402b5e4d6fc9027f) | P1 | 断线续接先补在途内容，再收增量 | 落地 | 进行中的正文和待调用输入有界保存在内存，按部件、版本和偏移补齐。超限等待完整更新。 |
| [17](https://github.com/openai/codex/commit/7ada251c7e56079db6bebf1bb572e997ae440deb) | P1 | 将等待首包、流中静默与重试分开 | 落地 | 按请求尝试独立看守响应头、首个有效事件和流中停顿。保留错误体上限与本地执行、权限等待豁免。桌面分别显示等响应头和首字耗时。 |
| [18](https://github.com/openai/codex/commit/da3ed39d0f1d20c2f1a517aeb119213b9ad7ad05) | P1 | 目录刷新合并同代请求，拒收过期结果 | 落地 | 同连接合并目录刷新，连接替换后忽略过期结果。 |
| [19](https://github.com/openai/codex/commit/fb328fdc8255b2faf2154814b4543858e5b8c6d0) | P1 | 统一工具终态与父子调用回执 | 落地 | 按父子调用 ID 分开保存工具回执。脚本中断后，已完成、拦截、排队取消和待核实可在父卡逐项查看。复用恢复日志，子调用参数与输出不重复发送。 |
| [20](https://github.com/openai/codex/commit/e9beb27cb011c8ec0496266b30e61a2a915317d5) | P2 | 按总字节预算渲染技能目录 | 落地 | 技能目录分详细说明与名称两档，按 UTF-8 字节限制为 48 KiB 和 12 KiB，优先项目技能。 |
| [21](https://github.com/openai/codex/commit/df2b8094829c2417ceefeff4a79f193d9be1d5d0) | P2 | 让延迟工具仍然可搜、可用、可恢复 | 落地 | 工具搜索按预算选取，跳过过大的候选，复用声明体积计算。相同参数对象换了包装时直接复用，跳过重复序列化。 |
| [22](https://github.com/openai/codex/commit/49f90c0444d93352a54c69bc9c0537495ca58a3c) | P2 | 限定技能、指令与插件发现耗时 | 部分 | 技能读取并发上限为 8，区分发现和读取时长。没有全局硬截止时间。 |
| [23](https://github.com/openai/codex/commit/6c669883341a8f8e8cfd9a5c35c134708d660a82) | P2 | 大结果走单遍截取，独立保存全文 | 落地 | 按原比例扫描首尾，避免为整份长输出创建行数组，保留全文引用。 |
| [24](https://github.com/openai/codex/commit/228aae5e05dec4fc82fef2cac39c74659d197b25) | P2 | 降低变更索引写放大，分开测量空库启动 | 落地 | 在同一写事务内合并重复的留存清理，保留插入、水位和回滚语义。没有跨事务延迟持久化。 |
| [25](https://github.com/openai/codex/commit/60ea19649f5e2fe4b3dadc145b9c5994b063ec07) | P2 | 预热让位于首条真实请求 | 暂缓 | 先获得可控路由下的握手次数和耗时，再考虑连接池。没有额外常驻连接。 |
| [26](https://github.com/openai/codex/commit/6925d03c7eeb18d9fbaa6f0821f101043c23f3a1) | P2 | 会话切换保留草稿、滚动位置和回调归属 | 部分 | 沿用既有会话、目录和视图代次校验，补充窗口版本。未改变后台页面的调度策略。 |
| [27](https://github.com/openai/codex/commit/a67574a9447e0b3aef3b2e3d4e476c3727f64faf) | P2 | 输入、绘制与后台任务分开调度 | 部分 | 只合并可证明连续的同一部件增量，不跨过完成事件。没有引入全局帧调度器。 |
| [28](https://github.com/openai/codex/commit/a4acc23fb48a9fb75dd4e4321933a6fe0cb78f68) | P2 | 命令、提问和审批按请求保留草稿 | 复核 | 问答、权限与 GUI 控件走现有路径，验证请求归属。多端草稿同步不在这批改动内。 |
| [29](https://github.com/openai/codex/commit/44a0abce8a464da69b3e470f2301dc825b499aee) | P2 | 模型和额度按账号刷新，保留每条消息选择 | 部分 | 区分精确用尽、极小余量和接近满额，窄窗分行。没有重做所有账号目录的版本协商。 |
| [30](https://github.com/openai/codex/commit/bf481e98b430e6f7ca14e2b7f5afcddecea57611) | P2 | 把账号、授权与工作目录绑定到具体请求 | 部分 | MCP 更换 OAuth 目标时隔离凭据，拒绝迟到的登录写入和清理，同进程串行写入。其他账号体系沿用现状。 |
| [31](https://github.com/openai/codex/commit/2d15844bf101a72a081941f3e004cac2ee098e75) | P2 | 任务分派时冻结模型档位、预算与工作区 | 部分 | 记录直接父会话及消息、派发依据、工作区、档位和回退，未新增跨多代的根调用查询。 |
| [32](https://github.com/openai/codex/commit/fb14bc4c0c2b1efced20db43222b42a312b6ad16) | P2 | 跟踪长工具进度，区分停止与已执行 | 落地 | 数值进度按会话、消息和调用号投递，限频更新运行中卡片，结束后丢弃。 |
| [33](https://github.com/openai/codex/commit/18ef51af2661c13add448cd01b2a5d502ec5b7bc) | P2 | 文件预览和跳转保留来源与位置 | 复核 | 验证已有导航和搜索。暂不引入跨项目文件身份与完整前后跳转栈。 |
| [34](https://github.com/openai/codex/commit/2cfd9a8b0782f959386a4b797a65f954f628ffdf) | P2 | 把搜索取消传到实际扫描，改善结果排序 | 复核 | 回归 RCI 引用解析，未改扫描调度。需单独量化索引版本复用和取消成本。 |
| [35](https://github.com/openai/codex/commit/7ca549b7d73e51e4d4dce0a64580d6d227a9d511) | P2 | 用屏障和事件代替固定等待 | 部分 | 用显式关闭、中止和完成事件验证顺序。未批量迁移其他测试的计时夹具。 |
| [36](https://github.com/openai/codex/commit/142cc38efcfeaf5fe46a4856ee42996d47e2c2b7) | P2 | 管道和子进程按资源保序与回收 | 部分 | 修复标准输入背压与退出竞态。没有在缺少 Windows 现场的情况下更改进程树管理。 |
| [37](https://github.com/openai/codex/commit/80ac8ce66b7d05b5a5d1a7cad476f58f9f86b423) | P2 | 让错误、进度和副作用在界面上可区分 | 落地 | 核心与 GUI 共享回执解释，区分未执行、失败和结果待核实。 |
| [38](https://github.com/openai/codex/commit/a4acc23fb48a9fb75dd4e4321933a6fe0cb78f68) | P2 | 写入和授权前重新核对当前作用域 | 部分 | 审批绑定最终工具参数，同行改稿在锁内比对原文。通用文件身份校验仍沿用原机制。 |
| [39](https://github.com/openai/codex/commit/f12b2a89fd3044bae94badbae16c3b1872f661c0) | P2 | 按引用复用附件，恢复时校验所有者 | 暂缓 | 尚缺同一授权域内的图片重复率和回收收益，未迁移历史附件。 |
| [49](https://github.com/openai/codex/commit/254fb6369c0ee81c68cdcf0c996116e7156410a4) | P2 | 归档与删除采用服务端确认 | 落地 | 删除应答不明时只读复核原会话一次，仅明确不存在才确认已删除，不重复发删除请求。 |
| [50](https://github.com/openai/codex/commit/f2af789f615894a3b9c7b4b61a2b844a3e773ab6) | P2 | 标出桌面后台服务卡在哪一步 | 部分 | 启动失败标明失败阶段与最后完成的阶段，使用受限分类。未重写其余运行时错误处理。 |
| [40](https://github.com/openai/codex/commit/b603c70cda4dfe5fb9b303030305120c4751533b) | P3 | 集中维护快捷键与多语言终端排版 | 暂缓 | 需要 Windows 终端与中英文混排的实机样本，再调整测宽和重绘。 |
| [41](https://github.com/openai/codex/commit/b6d79d35458fa40a3050b3f62ba783f997ec13d2) | P3 | 改善链接、粘贴及长对话阅读 | 复核 | 回归终端粘贴路径和附件处理。未改鼠标选择、拖拽与系统剪贴板协议。 |
| [42](https://github.com/openai/codex/commit/711e56a739beca199635c346f8ccb76af6b3b432) | P3 | 语音在休眠、切换账号和断流时安全结束 | 部分 | 桌面锁屏或休眠时结束录音与播放，保留可编辑文字草稿。切换身份沿用原有逻辑。 |
| [43](https://github.com/openai/codex/commit/a79e1654f52d06f11ad738689077bf53a3e96237) | P3 | 小窗与后台任务的轻量导航 | 暂缓 | 保留已有会话定位。未增加跨设备的置顶和未读状态。 |
| [44](https://github.com/openai/codex/commit/e527da4f1058ba5d224f774bc75787e50ffe712c) | P3 | 插件安装版本、来源和设置反馈 | 部分 | MCP 按来源变化更新连接与目录。设置页未新增全量配置来源查看器。 |
| [45](https://github.com/openai/codex/commit/aee23615b2f34195963ea818dcc1661c00c9ea11) | P3 | 收敛命令行、SDK 与导出接口 | 部分 | 同步导出窗口、进度和前缀字段，更新 OpenAPI 与 TypeScript SDK，旧字段保持兼容。未重做 CLI 格式。 |
| [46](https://github.com/openai/codex/commit/a7bb0088b71ee078364f8c5a94bfb3596878019d) | P3 | 给诊断导出增加显式预览与范围选择 | 部分 | 已有飞行记录补充阶段与体积，默认不记录正文。未新建一套导出界面。 |
| [47](https://github.com/openai/codex/commit/ae869789b465aa894bfcfde1cf6b5e9c9e69b30e) | P3 | 为多工作区文件和远程操作保留来源 | 部分 | 窗口与工具缓存作用域包含工作区相关信息。未引入统一的远程文件系统身份层。 |
| [48](https://github.com/openai/codex/commit/083b585a92bd1e2c719045bb36e63b91fb6fb8ef) | P3 | 可复现的界面回归与发布检查 | 部分 | 用实际界面组件检查窄窗、深浅色与输入草稿，未创建常驻截图 CI。 |

## 第二轮实测

第二轮处理了仍标为部分完成的六项 P1。第一轮的范围和结果保留在 [89eda79a](https://github.com/JiaHuiRed/RedSpace/commit/89eda79ac4544b0995434a3c0eae0febc684dc28)。[实现与边界](../notes/implemented/architecture/2026-12-27-attempts-and-tool-receipts.md) 说明了哪些数据能用于恢复，哪些指标仅用于定位问题。

| 验证对象 | 观测结果 | 适用范围 |
| --- | --- | --- |
| 固定工具声明的前缀诊断 | 8 个工具从 0.282 ms 降到 0.108 ms，256 个从 12.57 ms 降到 5.27 ms | Bun 1.4.5 同机合成样本，每个工具 18 个字段。相同的捕获函数分别用新建和可复用的声明，预热后交替 9 组，每组各 300 次或 14 次，取单次耗时中位数。仅含诊断计算 |
| 重叠的 Git 读取 | 同一工作树同时查 8 次 HEAD，探测子进程从 8 个减为 1 个，结束后的新请求另起进程 | 本机真实 Git，单工作树，独立检查不同目录、失效与取消 |
| 回执和恢复 | 旧执行收尾期间新执行重新领取同一条消息，旧回执、释放、取消和状态更新均不能干扰新执行 | 同一进程内的交错执行。另测真实 `run_code` 读文件并核对持久化父卡与下一次模型输入 |
| 本机 HTTP | 无响应头和收到响应头后无正文分开超时。429 错误体不结束时保留状态与 `Retry-After` | 回环服务使用缩短的时间窗。没有调用付费模型 |
| 定向验证 | 核心 29 个文件中 535 项、桌面应用组件 53 项通过，按最终用例去重 | 包含队列、提示词装配、MCP、传输、工具、快照与恢复。未跑全仓套件 |
| 界面 | 展开脚本卡的真实组件输出用 Chromium 检查了 320、340、520、570 像素宽度和深浅配色，长工具名可换行 | 独立组件检查。未测 Windows 安装包 |

## 第一轮复核口径

- 用相同的合成历史和用量回执模拟动态工具扩容。原实现的预检仍为 395,008，修正后增加 6,158，得到 401,166。这里只验证阈值判断。
- 合成问答标记在原有 INFO 日志能检出。修正后同一调用仍有一条状态记录，标记未检出。
- 仓内 13 个种子技能的两段目录合计仍为 3,752 B。256 个长描述的压力样本中，详细段 47,400 B、名称段 4,115 B，133 项省略了详细展示。目录预算只影响展示。
- 同机 Node 24.24.0，输入为重复 500,000 次的短行加换行，含末尾空行。纯截取函数各测 9 次，旧版中位数 48.51 ms，新版 7.76 ms。另有 5,000 个定种子样本逐项比对。未计入文件 I/O、模型等待或整条工具链。
- SQLite 使用独立临时库，Bun 1.4.5，基线与改后交替各跑 5 次。单会话先写 10 个标记，再在 25 个事务中各写 40 个。清理 DELETE 语句从 3,000 条减少到 75 条，两个版本都保留序号 755 至 1,010 的 256 条标记。1,000 次记录中位耗时从 460.69 ms 降到 168.50 ms。逐条独立提交的场景不享受这项合并。
- 同一实验单独记录新空库迁移及重开中位耗时。基线分别为 106.08 ms 和 15.07 ms，本次分别为 89.19 ms 和 17.61 ms。启动数据有波动，未据此判断冷启动提速。
- 定向测试按文件取最终一次运行，核心包 1,136 项、GUI 203 项、桌面 17 项均通过。另有会话变更 HTTP 场景 1 项通过。内核、共享库、应用、桌面和 SDK 的类型检查，以及 OpenAPI 漂移与子进程超时检查均通过。没有跑全仓 CI。
- 针对会话、MCP、历史、存储、GUI 与桌面做定向验证。组件在 328 和 680 像素宽的 Chromium 页面中检查深浅色、额度显示与语音草稿。没有接入真实计费账号，也没有在 Windows 上做真实锁屏与唤醒测试。

## 继续推进时的顺序

1. 用脱敏请求记录分解真实工作负载中的等待时间，优先查仍在首条请求之前的发现、握手和 Git 工作。不为没有证据的瓶颈增加预热或全局缓存。
2. 复现跨账号刷新和超长流断线，检查过期结果是否有机会替换当前视图。恢复验收同时看重复、缺口和最后的权威消息。
3. 用实际大项目分别测 RCI 扫描取消、真实会话库启动和重复附件占比，再决定是否增加索引、迁移和清理负担。Windows 终端与进程树变更单独做平台验证。
