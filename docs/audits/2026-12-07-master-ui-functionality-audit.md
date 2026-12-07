# RedSpace master 完整审计：GUI V2、功能链路与交付边界

审计日期：2026-12-07（Asia/Hong_Kong）。审阅：Kun。

**代码冻结：`d545708e2b83ee62a02e55d56cec0a3b16869bbf`。本文所有当前源码链接均指向该提交。** “完整”指覆盖本轮 GUI V2 的主要用户流程、相关宿主能力、旧审计关闭状态和交付验证边界；不代表对整个执行引擎、供应商实现或全部安全面重新审计。

## 1. 结论与行动摘要

**当前 V2 已形成可用的工作台主体，下一轮应集中补齐操作的连续性、失败恢复和文件归属。** 保留已经确认的首页大横幅、默认展开用量卡、炫彩磨砂侧栏、灵动岛和像素 Office；围绕这些设计完善成果取用、阅读导航、待处理事项与伙伴入口。[已确认的视觉方向][visual-plan]

本轮最重要的结论：

1. **旧审计两项遗留已关闭。** 同路由深链已接到已挂载草稿；数组压缩估算已使用完整输入的 selected-chain resolver。不得继续沿用旧文档的未关闭结论。
2. **最新合并确实增加了 Code 搭档设置卡片，并统一头像解析。** 设置导航、主题卡、输入区工具和开发指标入口也有实际变化，不能仍以此前的布局描述现状。
3. **远端附件和文件打开仍混用本机与服务端路径。** 在客户端、服务端不共享文件系统时，属于需要优先处理的功能正确性边界。
4. **Chat 伙伴设置页缺少连接门控和局部失败恢复。** 局部资源失败存在进入桌面根错误页的调用路径；新 Code 搭档页已经提供可复用的正确模式。
5. **回滚恢复栏仍与当前加载窗口耦合。** 边界不在窗口时，“全部恢复”入口随列表消失；原有防止错误恢复后缀的守卫仍然正确。
6. **大部分 UI 建议属于增强。** 整段回复复制、完整轮次入口、成果继续编辑、Office 待处理队列、Chat 伙伴入口和费用明细，应与缺陷分别排期。

### 1.1 当前发现总表

| 编号 | 级别 | 分类 | 当前结论 | 建议批次 |
| --- | --- | --- | --- | --- |
| A01 | P1，限远端场景 | 文件归属 | 远端 SDK 与本机附件写入／文件打开混用 | 使用远端时优先 |
| A02 | P2 | 错误隔离 | Chat 伙伴设置缺连接门控、列表与卡片就地恢复 | 第一批 |
| A03 | P2 | 入口可达性 | 回滚点不在窗口时恢复栏一起隐藏 | 第一批 |
| A04 | P2 | 恢复能力 | 终端断线后无恢复原 PTY 的入口 | 第二批 |
| A05 | P3 | 状态刷新 | 打开的文件树缺少刷新渠道，缓存可能陈旧 | 第一批，改动较小 |
| A06 | P3 | 操作反馈 | 成果“打开”在 Web 实际复制路径，失败反馈不足 | 第一批，改动较小 |
| A07 | P2 | 配置操作完整性 | 权限覆盖不能从 UI 恢复继承 | 第二批 |

P1 表示在明确适用条件下破坏核心流程或数据归属；P2 表示可恢复的流程中断、操作缺失或状态入口问题；P3 表示反馈、可发现性或刷新体验问题。级别不等于“最新提交引入”，也不表示所有用户都会触发。产品增强 B01–B09 不使用缺陷严重性评级。

## 2. 冻结基线与最新改动

| 对象 | 提交 | 审计用途 |
| --- | --- | --- |
| 上份书面复审基线 | `ef28335cd264b60ded35886406f95bc532d4d5a5` | 核对旧 R01–R09 及遗留 F01/F02 的后续状态 |
| 上次聊天内 UI 复审基线 | `62d08065538bfc84c0d489cb4b041d9d695c9280` | 精确识别此次新增合并，而非照抄上一轮建议 |
| 本次 GitHub master | `d545708e2b83ee62a02e55d56cec0a3b16869bbf` | 全部当前生产实现与 CI 状态的对象 |
| 取证时 GitHub dev | `8ddc013f472d415ef8835769326cd47d7bcb6535` | 已被当前 master 包含，不存在尚未纳入的该分支独有代码 |

master 冻结提交时间为 **2026-12-07 18:07:02，香港时间**。相对 `62d08065`，新增可达提交 3 个，差异为 17 个文件、491 行新增、179 行删除；相对上份书面复审的 `ef28335c`，新增可达提交 71 个，差异为 228 个文件、23,858 行新增、2,636 行删除。可达提交包含合并历史，差异统计包含文档和测试，均不用于推断运行性能或质量。[最新提交][head] · [最新增量][latest-compare] · [书面复审以来差异][previous-compare]

### 2.1 最近三个新增可达提交

| 提交 | 变化 | 复核结果与边界 |
| --- | --- | --- |
| `b7cc21b7` | 设置导航、主题预览、阅读区节奏与输入工具布局；开发指标移到页头 | 样式和交互接线成立；新增窄窗口／折叠测试，未据此宣称原生视觉验收完成 |
| `8ddc013f` | 设置增加 Code 搭档卡片，共用头像与 Code 名单 | 已实现；列表失败有错误态和重试；卡片不为初始展示逐个读取人设文件 |
| `d545708e` | 合并 dev，处理 Soul 头像冲突 | 采用共享 `resolveSoulAvatar`；直接内联图片的兼容差异是明确决策，见第 8 节 |

Code 搭档与选择器复用 `codeSoulRoster`，排除绑定给 Chat 伙伴的 Soul；点击卡片目录时才调用 `soul.get`。新开发指标入口为 `details/summary`，Escape 收起并恢复焦点，仍只在开发构建挂载。主题按钮已有 `aria-pressed`，此次增加可见勾选。以上均记为已完成能力。[搭档页][partners] · [Code 卡片][code-card] · [开发指标][debug-disclosure] · [主题选中态][theme-gallery]

## 3. 方法、证据与限制

本轮执行了 GitHub 分支、提交差异和同 SHA 检查状态读取；在本地固定提交审阅生产实现、调用方、相关测试与既有计划；对最新合并、阅读器和产品／宿主链路进行了独立交叉复核。

证据按以下层次使用：

- **静态确认：** 条件、调用关系、状态分支或缺失操作可直接从当前代码证明。A 类发现属于此层，不等同于 Windows 原生复现。
- **现有覆盖：** 测试文件确实包含目标场景，记录其验证对象；是否在当前 SHA 通过，以第 9 节的 GitHub 结果为准。
- **产品建议：** 基于当前能力提出更顺畅的操作，明确标为 B 类增强，不算回归缺陷。
- **待定向验证：** 需要实际窗口、原生宿主、两台机器或后台任务时序才能确认的行为，单列场景及通过条件。

本轮没有重新运行全仓测试、调用真实模型、启动真实终端进程或执行 Windows Electron 安装包验收。没有取得新的生产界面截图、帧率、GPU、堆内存或输入延迟测量；因此不判断“灰屏已根除”“绝无闪烁”“磨砂无性能开销”，也不将 CSS 尺寸声明等同于实测无溢出。

## 4. 已完成能力与旧问题关闭状态

### 4.1 已具备的功能，不应继续列为缺失

| 范围 | 当前已有能力 | 本轮仍需区分的边界 |
| --- | --- | --- |
| Office | Code 名单工位、像素动画、已知项目／工作树与 Chat 活动聚合、未同步状态 | 仍缺默认待处理队列与可信终态结果集合 |
| 工程面板 | 文件树、工作树／会话／默认分支差异、行内批注 | 文件树刷新、快速查找与加入输入可完善 |
| 设置 | 分组搜索、主题预览、字体字号、声音、OAuth、MCP 即时连接、服务器管理 | 连接错误隔离、作用范围、权限恢复继承 |
| 阅读与输入 | 虚拟阅读、服务端搜索、旧消息定位、版本／回滚／分叉、工具分组、粘贴拖入附件、图片预览 | 完整轮次入口覆盖、整段回复复制／引用、回滚恢复栏 |
| 成果 | 每轮成果卡、来源定位、HTML 预览、多项分页 | 全会话成果集合、动作反馈、历史快照语义 |
| 伙伴／搭档 | Chat 伙伴设置卡、Code 搭档设置卡、共享本机头像、梦境日记、微信接力 | 日常 Chat 目录的身份呈现与连续聊天入口 |
| 宿主 | 桌面默认 V2、菜单／提醒／深链、服务器切换、飞行记录仪、发行说明 | 原生实测、远端文件能力、V1 退出条件 |

依据为当前实现与迁移账本；原有[第三方复审][old-audit]和[V1 退役检查][retirement]保留各自冻结时点，不改写为当前结论。Office 已实现，不能继续引用旧报告中“仅有计划”的描述。

### 4.2 关闭旧 F01：同路由深链草稿

`index.tsx` 在目标 hash 与当前相同时调用 `seedMountedDraft`；阅读器注册的交接器核对草稿桶、DOM、发送中、输入法组合、已有文本、附件、上传、批注及未确认发送。允许交接时直接更新编辑器与内存状态，再持久化，并非只写存储后等待路由重新挂载。[Shell 交接][deep-link-shell] · [草稿保护][mounted-draft]

现有 E2E 已补“同路由、仍挂载、空草稿收到暖深链”的断言，并保留已有文本不覆盖和不自动发送。**旧 F01 原始机制关闭。** 这不代替 Windows 注册协议的冷／暖启动验收。[同路由回归][deep-link-test]

### 4.3 关闭旧 F02：数组 token 估算入口

`MessageV2.filterCompacted(array)` 已排序完整输入，在需要补 selected child 时懒建按 ID 索引，并向有序投影提供 resolver。存储入口继续使用数据库 resolver，压缩估算继续调用已修复的数组入口。现有 queued-compaction 测试同时断言数组／存储消息序列一致，并检查保留工具结果进入估算。[数组入口][array-projection] · [存储入口][stored-projection] · [估算调用][compaction-estimate] · [回归断言][queue-estimate-test]

**旧 F02 原始机制关闭。** 不再列“数组估算偏低”为当前待办，也不能将其重新描述为模型主执行循环仍丢工具结果。

### 4.4 原 R01–R09 的口径

| 原项 | 当前处理 |
| --- | --- |
| R01 消息链丢工具结果 | 保持原 P1 已关闭；估算入口的次要遗留也已关闭 |
| R02 局部窗口被当作完整恢复后缀 | 原保护仍在；A03 是入口隐藏，机制不同，不重新打开原错误写入问题 |
| R03 切换会话销毁终端 | Shell 持有终端并通过 hidden 切换；A04 只讨论网络断线恢复 |
| R04 工作区文件引用丢失 | 新记录已有 source 分类；不能宣称无 source 的旧草稿已经迁移 |
| R05 继承／细则误显示 ask | 已能显示 inherit/custom；A07 讨论之后如何撤销覆盖 |
| R06 异步头像写入失去 context | 共享设置桥仍在；最新又统一卡片与选择器解析 |
| R07 fork 锁直接写 Solid Store | 已使用正确 setter；没有新证据重新打开 |
| R08 提醒无消费与管理入口 | 已接入；真实系统通知验收仍独立 |
| R09 深链无宿主监听与初始消费 | 原接线已修复，同路由遗留也关闭 |

该表是状态复核，不宣称本轮重新执行了每项历史探针。[旧复审证据][old-audit] · [终端拥有方][terminal-owner] · [本轮关闭修复提交][closeout-commit]

## 5. 当前功能发现

### A01 · P1（远端场景）：文件归属没有随活动服务端切换

**确认事实。** 桌面活动连接可为 HTTP 服务端，SDK 随该连接创建；但 `writeAttachment` 无条件绑定本机 `window.api.writeAttachment`。输入器传入当前会话目录，本机 IPC 在该目录下写 `.attachments`，发送时构造 `file://`，最终由服务端按自己的文件系统读取。[活动连接][desktop-connect] · [宿主能力注入][desktop-capabilities] · [附件调用][attachment-write] · [本机写入][local-write] · [发送引用][file-part] · [服务端读取][server-file-read]

**触发条件与影响。** 客户端 A 连接服务端 B，二者不共享同一文件系统。A 写入成功不能证明 B 能读取：可能本机目录不存在而失败，可能写到 A 的同名目录，或 B 读取到不同内容。同机及明确共享路径的部署不必然受影响。

服务端人设／成果路径直接交给本机 `openPath` 存在同类边界；最新 Code 搭档卡也沿用了该能力。此处统一计为一个文件归属问题，不重复认定多项独立高危漏洞。[设置文件入口][settings-files] · [Code 目录打开][code-card] · [成果打开][deliverable-open]

**建议。** 将连接身份和文件能力一并传入 UI；本机打开仅用于确认属于本机的路径。远端附件上传后返回服务端可读引用；远端成果使用服务端预览／下载，或明确命名的“复制服务端路径”。能力未支持时给出准确说明。项目或连接入口显示简短环境名。

**最小验收。** A/B 使用不同目录；上传文本与图片后校验 B 得到相同字节；两台机器故意放置同名不同内容文件，确认成果不会错误打开 A 的文件；本机连接仍保持正常。尚未执行该跨机器验收。

### A02 · P2：Chat 伙伴设置缺少连接门控和局部错误恢复

**确认事实。** 目录尚未加载或当前 owner 无效时，Shell 会给常驻侧栏传入 `undefined client`；设置的“伙伴”分支仍使用 `props.client!`，资源立即访问 `client.companion.list`。列表及单伙伴详情没有局部加载失败／重试分支。非空断言没有运行时保护，桌面最外层 ErrorBoundary 的兜底是“工作台未能加载”。[侧栏 client 条件][rail-client] · [设置分支][settings-guards] · [伙伴列表][chat-settings] · [伙伴详情][chat-card] · [桌面根错误页][fatal-boundary]

**触发条件与影响。** client 尚不可用时进入该页，或已连接时列表／单卡详情拒绝，存在局部失败扩大到整个工作台错误页的路径。该结论为静态调用链确认，不写成正常连接下必现，也不声称已经造成草稿丢失。此问题是既有边界，最新合并没有引入它。

**建议。** 与相邻新 Code 搭档分支统一连接门控；列表区分 loading/ready/error，提供重试；单卡失败仅影响该卡，仍能切换设置、关闭面板。不能把“加载中／失败”渲染为“没有伙伴”。新搭档页的实现可直接借鉴。[已有正确对照][partners]

**最小验收。** client 缺失时能切到服务器设置；列表 401/500 后能就地重试；仅一张卡详情失败不影响其他卡；关闭设置后原会话草稿仍在，未触发 fatal fallback。

### A03 · P2：回滚状态存在时，“全部恢复”可能随阅读窗口消失

**确认事实。** `rolled()` 在当前 `feed.rows` 找不到回滚点时返回空列表；父组件只传该列表，`SessionRevert` 又用 `items.length > 0` 控制整个 dock。“全部恢复”在 dock 内，虽然其实际操作只需 session ID，不依赖窗口中的条目。[条目计算][rolled-window] · [恢复栏条件][revert-dock] · [全部恢复操作][restore-all]

**触发条件与影响。** 已回滚的长会话加载另一个不含回滚点的历史窗口，或重开后的尾部窗口不含较早边界。用户失去回滚状态提示和全部恢复入口。不是服务端历史已删除，也不是旧 R02 的危险恢复写入重新出现。

**建议。** 用权威 session.revert 状态决定 dock 是否显示；列表独立按需加载。空列表时保留“已回滚／定位回滚点／全部恢复”。继续保留单条恢复的边界检查，以及等待停止后的二次核对。

**最小验收。** 回滚点不在窗口仍能全部恢复；一次点击只发一次 unrevert；未知边界的单条恢复继续被拒绝；失败保留可重试入口，成功后清除提示。无需为显示恢复按钮加载所有历史。

### A04 · P2：终端断线后缺少恢复原进程的入口

**确认事实。** WebSocket close 只进入 error；终端界面没有重连按钮；重新启动路径创建新的 PTY，真正卸载组件会回收旧 PTY。连接实现已有 PTY ID、cursor 和临时 ticket，可作为恢复基础。**切换会话通过隐藏保留终端的旧修复仍然成立。**[断线处理][terminal-disconnect] · [终端界面][terminal-ui] · [连接参数][terminal-connect] · [终端拥有方][terminal-owner]

**影响。** 短暂断线后，用户难以继续观察仍在运行的 shell，只能关闭并新建，失去原进程的连续操作。UI 文案已说明重开会启动新 shell，因此这是恢复能力缺口，不是隐瞒了重开语义。

**建议。** 区分连接断开、进程退出和创建失败；断线时以原 PTY ID、新 ticket 和当前 cursor 恢复；进程已不存在才提供新建。多终端标签后置，先保证现有终端可恢复。

**最小验收。** 持续输出任务短暂断网后 PID 不变，输出不重复且恢复范围符合协议，cwd 保留；进程退出时提供新建；会话／模式导航仍不终止进程。真实 Windows PTY 尚未实测。

### A05 · P3：文件树打开期间缺少刷新渠道

**确认事实。** 同一目录再次展开仅在无缓存时加载；关闭面板或切换上下文会清理缓存，但文件 tab 自身没有刷新入口。变更 tab 的刷新不能更新这一交互缺口。[目录缓存][tree-cache] · [文件页][file-panel]

**场景与影响。** 面板保持打开，模型或外部编辑器新增／删除文件；再次收展同一目录仍可使用旧缓存。当前关闭重开是可用绕行，不涉及数据破坏。

**建议。** 先加显式刷新，更新已加载分支，保留展开、选中和滚动位置；以后再接有界文件事件。避免通过定时扫描全仓解决局部刷新。

**最小验收。** 打开面板时新增／删除后刷新可见；失败时保留旧列表及重试；一次刷新不遍历所有目录；已选文件被删除时给明确状态。

### A06 · P3：成果“打开”与 Web 实际动作不一致，失败反馈不足

**确认事实。** 成果卡有宿主时调用 openPath，无宿主时复制路径，两类拒绝结果被吞掉，按钮仍显示“打开”；HTML 有 inspector 时走独立预览。当前单测覆盖系统打开和 HTML 预览，未覆盖 Web 复制成功／拒绝反馈。[打开分支][deliverable-open] · [按钮文案][deliverable-button] · [现有测试][deliverable-test]

**建议。** 按能力显示“预览／打开文件／下载／复制路径”，其中下载只在真实能力已接入后显示；给轻量成功／失败反馈，并保留可重试操作。远端归属在 A01 处理，不重复计数。

最新伙伴／搭档卡打开目录失败已具有 inline 错误，不能把“失败都吞掉”推广到所有卡片；它的 Web 成功复制仍缺反馈，且文案仍叫“打开目录”，可一并统一。[卡片打开反馈][card-open-feedback]

**最小验收。** 无宿主时文案准确；剪贴板成功、拒绝、不可用均有反馈；系统打开失败可重试；HTML 继续用已有预览。

### A07 · P2：权限覆盖不能从 UI 恢复继承

**确认事实。** 工程设置读写 `client.global.config`；inherit/custom 可显示但选项 disabled。用户选择 allow/ask/deny 后，不能通过同一 UI 删除该覆盖恢复继承。[权限实现][code-permissions]

现有说明已写“这个工作区里的默认行为，全部写入全局配置”；问题是范围混合，不是完全没有告知全局写入。当前页面也没有计算所有配置层的最终有效权限。[范围文案][code-scope-copy]

**建议。** 明确标注“此服务器全局”及当前层覆盖；提供真正删除覆盖字段的“恢复继承”，不写入伪 `inherit` 值；自定义细则至少可查看摘要。若要展示最终有效权限，应复用后端已有配置合并语义。

**最小验收。** 继承→ask→恢复继承后重开仍正确；删除单工具覆盖不误删其余细则；改变全局配置的范围能够在保存前理解。

## 6. 产品与 UI 改进建议

以下为产品增强，不能作为“这些功能全部坏了”的证据。工作量仅作相对比较，未承诺工期。

### B01 · 高收益／小到中：回复复制与选段引用

当前消息动作主要是版本、回滚与分叉；代码块已有复制，整段助手回复没有同等直接的入口。[消息动作][message-actions] · [现有代码块复制][code-copy]

建议在完成回复底部提供正文复制，支持 Markdown；选中文字可引用到输入框。复制不混入工具日志／思考内容，引用可移除且保留草稿、附件。悬停与键盘聚焦均可发现操作。验收覆盖多段文字、代码与列表，以及已有草稿的保留。

### B02 · 高收益／中：完整轮次导航覆盖普通窗口

独立 rail 请求完整 outline，但会话容器小于 1560px 或打开右面板时隐藏；胶囊大纲主要来自当前加载窗口。胶囊已有服务端搜索，因此旧历史并非完全不可达。rail 高亮目前也主要在点击跳转后更新。[完整 outline][turn-outline] · [隐藏条件][turn-rail-css] · [胶囊大纲与搜索][capsule-outline]

建议共享完整 outline：宽屏 rail，窄窗／预览侧栏场景用浮层；高亮跟随视口。保留局部模式时标“已加载 N 轮”。验收普通 1280 窗口、右栏开启、字体放大时均能定位未加载轮次，跳转后正确还原正文与工具展开状态。

### B03 · 高收益／先小后中：最近图片和会话成果可继续使用

首页图片已有 source 后点击直接返回；记录只有 directory/path/bytes，未保留会话、消息与 part 来源。每轮成果卡已经存在，采集完成的 write/edit/image/apply_patch 结构化结果，并按当前已加载轮次呈现。[首页图片动作][home-image-action] · [读取边界][home-image-bounds] · [成果识别][deliverable-collect]

先补已加载图片打开大图、准确来源跳转，以及“继续修改”写入可编辑草稿。保留当前最多 3 张、最近有限会话／消息的读取上限。随后做“本会话成果”汇总，按文件／类型／轮次筛选；服务端有界取数，脚本成果通过结构化登记扩展，避免抓取自由文本或一次拉全历史。

路径打开的是当前文件，不代表生成当时的快照。历史版本如需支持应独立定义存储和清理策略。验收图片自动／按需加载、被删除、被替换、来源定位，以及继续修改不覆盖草稿、不自动发送。

### B04 · 高收益／中：文件查找、加入输入与附件辨识

文件面板点击主要执行 readFile，尚无直接加入 composer 的回调；已有 `attachPath` 包含路径范围、类型、数量与去重限制，可复用。附件记录已有 path/mime/source，但列表主要显示文件名。[文件面板契约][file-panel-contract] · [已有引用能力][attach-path] · [附件呈现][attachment-list]

建议文件页提供快速查找、预览顶部“加入当前输入”；附件显示相对路径与“工作区引用／上传附件”，重名时展示父目录。引用记录的 size=0 是标记，不能显示成真实 0 字节。验收同名文件可区分、跨目录引用被正确限制、刷新后草稿引用保留。现有 `@` 搜索、图片缩略图和大图预览继续复用。

### B05 · 高收益／中：Office 默认“待我处理”队列

Office 已接权限／提问事件并归并子任务状态；首次 selected 为 undefined，选工位后才出现会话列表。列表只有状态、标题、项目及会话链接，覆盖当前连接的已知工作区。灵动岛仍按当前 project／companion 取 scope。[请求事件][office-events] · [Office 列表][office-list] · [灵动岛范围][island-scope]

保留像素场景，下面默认展示“待我处理 N”：请求类型、摘要、项目、助手和准确请求 ID；工位作为过滤入口。“去处理”定位具体权限／问题，必要时展开子任务；处理后返回保持位置。复用已有授权控件，不另造批量授权语义。

验收两个项目与工作树并行，根／子任务请求均能准确定位；其他客户端已处理的请求及时移除；断网显示未同步，不显示无待办。

### B06 · 高收益／中到大：Office 承接近期结果

当前状态是 pending/busy/retry/idle/unknown，idle 事件移除活动状态，默认过滤非 active。系统完成／错误通知已经存在，但 Office 没有“结束后待查看”的结果集合。[Office 状态][office-state] · [活动过滤][office-active] · [已有通知][task-notifications]

增加有限的“刚完成／需要关注”，区分成功、失败和主动中断，记录结束时间、已确认的成果数、已看过状态，并定位最新结束轮次。不能把 idle 推断为成功。先确定终态和未读信息归属，再考虑重启持久化。

验收错过系统通知仍能找到结果；三类终态准确；保留与清理策略明确；不用拉取所有会话全文或额外调用模型做摘要。

### B07 · 中高收益／中：Chat 日常入口体现伙伴身份

Chat 目录目前使用统一气泡、名字和 soulID；设置中的伙伴／搭档卡已具头像，梦境与微信接力在已有会话菜单。改进对象是日常入口，不能再要求重复建设设置卡片。[Chat 目录][chat-directory] · [Chat 工具][chat-tools]

建议目录呈现真实头像、名字、一行简介和最近聊天时间；主操作继续上次聊天，副操作新对话；新梦境／接力状态可直达已有界面。soulID 与文件管理放详情。Code 突出任务进展，Chat 突出伙伴身份和聊天连续性。

验收无历史时入口合理；头像与选择器一致；梦境／接力保持原伙伴、根会话、桌面及归档条件；状态展示使用轻量元数据，不逐卡读完整日记。

### B08 · 中高收益／先小后中：用量按费用构成展开

用量卡已有今日／区间费用、缓存命中、热力图与模型视图。模型页按输出 token 排序和计算占比，这是现有产出视角，不是算错费用；相同数据结构已保留 cost。[用量视图][usage-view] · [模型口径][usage-model-data]

保留大卡展开；增加“产出／费用”切换，日期点击展开当日模型构成，说明币种和折算口径。按会话钻取后续由服务端聚合，避免客户端扫描所有消息。验收不同 token／费用排序、同名不同供应商、混合币种及旧服务缺字段时的准确回退。

### B09 · 小改动：头像操作文案与能力反馈统一

“移除头像”实际清除当前 Soul 的本机覆盖，之后可能回退到逻辑资源或导入头像。建议改为“移除自定义头像／恢复默认头像”，必要时显示来源。当前本机头像按 soulID 共享属于已有个性化约定，不能仅凭不同服务器同 ID 共用头像就认定串号漏洞。[头像回退][avatar-fallback]

将剩余文件路径提示、复制成功和错误重试逐步统一到 V2 提示样式。最新侧栏已经改用 V2 气泡，不应将这一已完成工作重复安排。

## 7. 性能、响应式与可访问性审计

### 7.1 已有约束应继续保留

| 当前实现 | 作用 | 新功能需要遵守的约束 |
| --- | --- | --- |
| 阅读器按消息窗口挂载，测量高度并保留定位锚点 | 限制长历史 DOM 成本 | 大纲与成果不能通过挂载全部历史实现 |
| 首页图片只读有限会话和消息，最多 3 张，大图片按需加载 | 限制首页请求与图片开销 | 来源／继续修改沿用该上限 |
| Office 复用事件源，卸载时取消加载和监听 | 控制弹层生命周期 | 待办队列复用订阅，不为每个工位建立流 |
| 服务器健康检查在页面隐藏时停止，卸载时清理 | 限制无效轮询 | 错误详情使用现有健康请求，不另加高频查询 |
| Code 卡片初始使用摘要，目录操作按需读取详情 | 避免逐卡人设读取 | Chat 入口摘要也采用轻量字段 |
| Office 尊重减少动画，侧栏／设置有减少透明效果分支 | 提供降级呈现 | 新状态不能只靠颜色、动画或磨砂表达 |

依据：[阅读窗口][reader-window] · [图片读取][home-image-bounds] · [Office 清理][office-lifecycle] · [健康检查][server-health] · [Code 卡片][code-card] · [减少动画][office-reduced-motion] · [侧栏透明降级][rail-reduced-transparency]

这些是实现机制，不是性能实测结果。开发指标折叠主要改变显示，其采样仍受原生命周期管理；因为只在开发构建挂载，不能据此认定生产性能退化。

### 7.2 下一次原生视觉验收的最小覆盖

| 维度 | 代表场景 | 观察结果 |
| --- | --- | --- |
| 普通与窄布局 | 1280 宽桌面；390／340 CSS 像素浏览器夹具；打开右栏 | 输入、发送、附件工具、轮次入口均可达，无横向裁切 |
| 字体与系统缩放 | 默认字号及放大字号；Windows 常用缩放 | 控件不互相覆盖，长路径仍可查看 |
| 主题与背景 | 浅色、深色、壁纸、减少透明效果 | 正文、选中态、错误态和焦点清楚可辨 |
| 键盘与输入法 | Tab／Shift+Tab、Escape、中文候选时 Enter | 焦点可见、关闭弹层回原控件、候选确认不发送 |
| 长会话 | 流式生成时滚动历史、展开工具、搜索跳转、调整右栏 | 无强制拉回底部，锚点稳定，输入不中断 |
| 宿主窗口状态 | Code↔Chat、遮挡恢复、最小化／托盘后返回 | 记录是否出现灰屏、闪烁、重载或草稿丢失 |

窄浏览器夹具用于布局压力，不表示当前桌面安装包支持相同最小窗口尺寸。需要测量的输入延迟、长帧、内存与首屏时延，应固定同一机器、同一会话和相同窗口设置比较；本报告不虚构通过阈值或测量数字。

## 8. 兼容性、待验证时序与 V1 退役

### 8.1 最新头像合并的明确兼容差异

Soul 选择器现在使用共享解析器，解析本机受控头像与逻辑资源 key，最终接受受大小限制的 PNG base64。注册表中直接写 URL、文件路径或任意 data:image 不等于合法本机头像；对于注册表直接内联图片、且未在客户端保存有效头像的 Soul，选择器会回退为首字。该行为已在合并提交披露，与既有解析约定一致，不作为无意回归，也不建议放宽解析器。[头像解析][avatar-resolver] · [选择器接线][soul-mark] · [合并说明][head]

需要兼容存量内联图片时，通过现有头像处理流程导入受控存储。代表验证包括已保存 PNG、逻辑 key、无头像、直接 data URL 和过大图片；现有单测与新增 smoke 是可用验证资产。[头像单测][avatar-test] · [搭档 smoke][partners-smoke]

### 8.2 梦境日记打开期间的刷新疑点

弹层初次打开读取 detail 和正文，之后监听 detail.dream.lastDreamAt 重读正文；文件内未见后台完成事件更新 detail 的入口。持续打开时后台产生新梦境，状态和正文可能保持旧值直到重开。此项为时序疑点，未实机复现，不列为阻断缺陷。[梦境读取与观察][dream-refresh]

定向验证：打开日记，后台完成一次梦境，观察日期与正文是否更新。若确认，优先接已有变更事件或重新可见刷新，不增加高频整文件轮询。

### 8.3 当前仍不宜直接删除 V1

| 退役条件 | 本轮核对 | 最小完成标准 |
| --- | --- | --- |
| 旧草稿取回 | V1 与 V2 草稿命名空间不同；返回 V1 是交接，不能等同迁移 | 正文和图片可恢复；V2 已有内容保留两份；幂等且不发送 |
| Web 默认入口和旧链接 | 桌面默认 v2.html；Web index.html 仍指向原 entry | 独立／内嵌 Web 默认一致；旧会话链接准确映射，失效目标有解释 |
| 共享模块拆分 | 既有退役检查记录静态依赖风险 | 先拆确实共享的渲染／格式化／宿主模块，再用构建证明待删目录无引用 |
| 原生升级与回退 | 本轮没有 Windows 安装包证据 | 隔离 profile 下升级、回退、再升级，草稿／附件／回执完整 |

依据：[V1 退役检查][retirement] · [V2 草稿][v2-draft] · [Web 入口][web-entry] · [桌面默认入口][desktop-entry]。

旧退役文档中的“88 个静态可达文件”是其当时扫描的拆除风险清单；本轮未重算，不把该数当作当前生产包加载量。伙伴导入、手机伴侣配对与跨会话后台管理是否继续支持，应逐项确定最小入口或替代路径，避免为字面 1:1 迁移整个 V1。

## 9. 当前提交的 CI 与验证证据

**取证快照：2026-12-07 18:18:22，香港时间；对象为 `d545708e`。** 随后读取已完成任务日志／步骤，核对下列结果。E2E 当时仍在执行测试步骤，不写作通过，也不因本次文档任务重触发工作流。

| 检查 | 快照结果 | 证据与解释 |
| --- | --- | --- |
| typecheck | 成功 | 类型检查与工作流内契约检查步骤均成功；[任务记录][ci-types] |
| Windows smoke | 成功 | 日志汇总 411 项：399 通过、12 跳过、0 失败；[任务记录][ci-smoke] |
| smoke results 发布检查 | 成功 | 同一 smoke 的结果发布，不是另一套独立测试；[结果记录][ci-smoke-report] |
| secrets scan | 成功 | [任务记录][ci-secrets]；成功不等于本报告完成全仓安全审计 |
| Windows Chromium E2E | 运行中 | 测试步骤尚未结束，最终通过数、失败及重试情况未确认；[任务记录][ci-e2e] |

该表是固定时点的证据。E2E 的最终结果应在发布候选验收时补看同一任务；不拿其他提交的绿色状态代替本 SHA，也不等待全量套件才交付已完成的文档。

合并提交记录“app typecheck 通过、22 个相关测试文件同进程运行 265 pass”，并明确两个新增 E2E smoke 未在提交者本机执行。这是**提交者记录**，本轮没有重跑或将其包装为审计者实测。[合并提交说明][head]

当前仓库 E2E 工作流明示使用 Vite + mock HTTP，不启动引擎或 Electron；Windows runner 上的 Chromium 测试也不等于原生安装包验收。[E2E 范围][e2e-workflow]

### 9.1 现有定向验证资产

| 主题 | 现有文件／覆盖 | 尚需补充的最小场景 |
| --- | --- | --- |
| 深链 | 同路由空草稿、保护已有文本、零发送 | 系统协议冷／暖启动原生验证 |
| 消息投影 | queued-compaction 的数组／存储一致与工具结果 | 本报告没有新机制需要扩大重测 |
| Code 搭档 | 名单过滤、按需详情、头像刷新／移除和选择器同步 | 当前 CI 是否执行成功；默认头像回退语义 |
| 输入工具与 HUD | 1280/390/340 宽度；Escape 收起、焦点恢复 | 原生缩放／字体组合与实际渲染 |
| 成果 | 本机打开、HTML inspector | Web 复制成功／拒绝、无剪贴板、远端归属 |
| 回滚 | 恢复边界安全守卫 | revert 存在但窗口不含边界时 dock 可见 |
| 文件树 | 已有面板与侧栏入口测试 | 面板打开期间的新增／删除与显式刷新 |
| 伙伴设置 | 正常卡片与头像流程 | 缺 client、列表失败、单卡失败的局部恢复 |

源文件：[深链 smoke][deep-link-test]、[queued 回归][queue-estimate-test]、[搭档 smoke][partners-smoke]、[输入区 smoke][composer-smoke]、[成果测试][deliverable-test]、[恢复守卫测试][rewind-test]。

### 9.2 验证原则

本轮文档交付核对固定 SHA、引用路径、发现分类、文档链接和差异，不因文档更新重跑生产套件。后续修复按条目选择最小行为回归；改生产 TS 时执行受影响包 typecheck；只有具体剩余风险或既定门禁要求时再扩大范围。[仓库验证约定][repo-rules]

## 10. 建议实施路线

### 第一批：流程正确性与每天可见的改进

- 远端用户先处理 A01；以本机为主时并行设计能力分界，不用拖慢独立 UI 改进。
- A02 伙伴设置错误隔离、A03 稳定回滚恢复入口。
- A05 文件树刷新、A06 成果动作与反馈。
- B01 回复复制／引用、B02 普通窗口完整轮次、B03 首页图片打开／来源。

完成标准：局部失败不要求重载整个工作台；回滚状态始终可见；用户能直接找到、打开并再次引用已生成的结果。

### 第二批：跨任务、伙伴连续性与配置恢复

- B04 文件加入输入与附件路径辨识。
- B05 Office 待处理队列，精确定位请求。
- B07 Chat 伙伴入口与继续聊天。
- A04 终端重连、A07 恢复继承。
- B08 日期／模型费用明细及 B09 头像文案。

完成标准：并行任务的等待事项可直接处理；Chat 返回后能继续原对话；断线与配置修改都有清楚的恢复路径。

### 第三批：先确定数据归属，再扩展汇总

- B06 Office 可信终态、近期结果与未读状态。
- B03 会话级成果汇总，必要时引入明确版本语义。
- B08 按会话费用聚合。
- 完成第 8 节的旧稿、Web 链接、共享模块与原生回退条件，再删除旧壳。

这些增强必须保留现有有界读取、共享事件、草稿隔离和显式发送语义。此次审计没有证据支持为了继续打磨 UI 再做一轮整体推倒；当前更有价值的是将已有能力的入口、操作、状态和恢复方式接完整。

## 11. 证据索引

下列当前源码链接固定到审计 SHA；历史报告保持原有时点。后续修复应在新记录中引用相应提交，避免直接把本文的冻结结论改成实时状态。

[head]: https://github.com/JiaHuiRed/RedSpace/commit/d545708e2b83ee62a02e55d56cec0a3b16869bbf
[latest-compare]: https://github.com/JiaHuiRed/RedSpace/compare/62d08065538bfc84c0d489cb4b041d9d695c9280...d545708e2b83ee62a02e55d56cec0a3b16869bbf
[previous-compare]: https://github.com/JiaHuiRed/RedSpace/compare/ef28335cd264b60ded35886406f95bc532d4d5a5...d545708e2b83ee62a02e55d56cec0a3b16869bbf
[old-audit]: ./2026-12-07-gui-v2-third-party-followup.md
[retirement]: ./2026-12-07-gui-v1-retirement.md
[visual-plan]: ../plans/2026-12-07-gui-v2-visual-review.md
[closeout-commit]: https://github.com/JiaHuiRed/RedSpace/commit/2bdfe27fbc6f8f57d53c9d155d1ee6cdd78d687d
[partners]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-settings-souls.tsx#L44
[code-card]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/companion-cards.tsx#L62
[debug-disclosure]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/gui-v2-debug-bar.tsx#L461
[theme-gallery]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-theme-gallery.tsx#L49
[deep-link-shell]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/index.tsx#L645
[mounted-draft]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-reader.tsx#L2056
[deep-link-test]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/e2e/smoke/gui-v2-deep-links.spec.ts#L27
[array-projection]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/redspace/src/session/message-v2.ts#L1791
[stored-projection]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/redspace/src/session/message-v2.ts#L1893
[compaction-estimate]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/redspace/src/session/compaction.ts#L1010
[queue-estimate-test]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/redspace/test/session/prompt.test.ts#L2246
[terminal-owner]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/index.tsx#L429
[desktop-connect]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/desktop/src/renderer/v2.tsx#L70
[desktop-capabilities]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/desktop/src/renderer/v2.tsx#L265
[attachment-write]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/composer-files.tsx#L269
[local-write]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/desktop/src/main/ipc.ts#L318
[file-part]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-reader.tsx#L278
[server-file-read]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/redspace/src/session/prompt.ts#L1053
[settings-files]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-settings-files.tsx#L12
[rail-client]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/index.tsx#L1077
[settings-guards]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-settings.tsx#L575
[chat-settings]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-settings-souls.tsx#L11
[chat-card]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/companion-cards.tsx#L29
[fatal-boundary]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/desktop/src/renderer/v2.tsx#L317
[rolled-window]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-reader.tsx#L1220
[revert-dock]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-revert.tsx#L38
[restore-all]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-reader.tsx#L1175
[terminal-disconnect]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/v2-terminal.tsx#L124
[terminal-ui]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/v2-terminal.tsx#L222
[terminal-connect]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/v2-terminal.tsx#L81
[tree-cache]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/project-panel.tsx#L748
[file-panel]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/project-panel.tsx#L879
[deliverable-open]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/turn-deliverables-panel.tsx#L29
[deliverable-button]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/turn-deliverables-panel.tsx#L137
[deliverable-test]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/turn-deliverables-panel.test.tsx#L42
[card-open-feedback]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/companion-cards.tsx#L96
[code-permissions]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-settings-code.tsx#L9
[code-scope-copy]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/strings.ts#L514
[message-actions]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-content.tsx#L717
[code-copy]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/ui/src/components/markdown.tsx#L453
[turn-outline]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-turn-rail.tsx#L24
[turn-rail-css]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-turn-rail.css#L91
[capsule-outline]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/reader-insights-view.tsx#L987
[home-image-action]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workbench-home-images.tsx#L227
[home-image-bounds]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workbench-home-images.tsx#L13
[deliverable-collect]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/turn-deliverables.ts#L73
[file-panel-contract]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/project-panel.tsx#L21
[attach-path]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/composer-files.tsx#L291
[attachment-list]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/composer-files.tsx#L496
[office-events]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/office-preview.tsx#L268
[office-list]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/office-preview.tsx#L628
[island-scope]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/index.tsx#L696
[office-state]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/office-data.ts#L25
[office-active]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/office-preview.tsx#L451
[task-notifications]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-task-notifications.ts#L7
[chat-directory]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/index.tsx#L243
[chat-tools]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/chat-companion-tools.tsx#L30
[usage-view]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workbench-home-usage.tsx#L333
[usage-model-data]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/pages/home-usage.data.ts#L61
[avatar-fallback]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/companion-cards.tsx#L93
[reader-window]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/reader-window.ts#L18
[office-lifecycle]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/office-preview.tsx#L383
[server-health]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-settings-servers.tsx#L54
[office-reduced-motion]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/office-preview.css#L354
[rail-reduced-transparency]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/workspace-rail.css#L73
[avatar-resolver]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/utils/soul-avatar.ts#L8
[soul-mark]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-soul.tsx#L507
[avatar-test]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/utils/soul-avatar.test.ts#L13
[partners-smoke]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/e2e/smoke/gui-v2-souls.spec.ts#L160
[composer-smoke]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/e2e/smoke/gui-v2-composer-dock.spec.ts#L42
[dream-refresh]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/dream-diary.tsx#L128
[v2-draft]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/session-draft.ts#L6
[web-entry]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/index.html#L19
[desktop-entry]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/desktop/src/main/renderer-url.ts#L4
[e2e-workflow]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/.github/workflows/e2e.yml#L3
[rewind-test]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/packages/app/src/gui-v2/rewind-window.test.ts#L1
[repo-rules]: https://github.com/JiaHuiRed/RedSpace/blob/d545708e2b83ee62a02e55d56cec0a3b16869bbf/AGENTS.md#L23
[ci-types]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47797042791/job/146553298187
[ci-smoke]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47797042851/job/146553298862
[ci-smoke-report]: https://github.com/JiaHuiRed/RedSpace/runs/146557279982
[ci-secrets]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47797042851/job/146553299339
[ci-e2e]: https://github.com/JiaHuiRed/RedSpace/actions/runs/47797042766/job/146553298695
