# Computer Use 1.0 参考调研：codex 与 deepseek-harness

日期：2026-12-17。只读调研，范围为两个参考仓的当前检出；未运行桌面实测，结论来自源码与仓内文档。

| 参考仓 | 路径 | HEAD |
| --- | --- | --- |
| codex | `E:\AI\codex` | `16dc7ef1e1e334790a685683969d64c4190d66e7` |
| deepseek-harness | `E:\AI\deepseek-harness` | `d87fa15ef2c744cab21b4684eb7bd3d882c36a39` |

本机 RedCode 0.8 基线见 [0.3](../notes/implemented/feature/2026-12-15-computer-use-03.md) / [0.4](../notes/implemented/feature/2026-12-15-computer-use-04.md) / [0.5 与 0.6](../notes/implemented/feature/2026-12-15-computer-use-05-06.md) / [0.7 与 0.8](../notes/implemented/feature/2026-12-15-computer-use-07.md)。1.0 已定方向：只做 Windows 10/11 客户端；延续固定高层工具；先做驱动、授权、体验三块；驱动形态（继续内嵌脚本还是独立 helper）待定。

## 结论先行

- **codex**：这个检出的仓库**没有桌面驱动实现**。它能提供的是宿主侧契约：按应用 allow/deny 配置、MCP 审批、Guardian 审查和证据预算。驱动细节（截图、输入、控件树、坐标）不在本仓，不可从 schema 反推。
- **deepseek-harness**：完整实现，含共享 `cua` 层、Windows C# helper、macOS Swift helper、JSONL native 协议、应用级授权、实时预览与屏幕动画。取舍激进（应用授权、部分路径走系统输入），安全与审计不如 RedCode 0.8 严，但驱动能力、坐标模型、失败分类和体验层值得吸收。

---

# 一、codex（`E:\AI\codex`）

> 仅验证本检出。索引只覆盖 7,997 个发现文件中的 3,000 个，其余以工作树内容搜索补查。未找到不等于产品其他分发物没有。

## 1.1 架构

```text
模型 / Code Mode
   ↓
Codex Core：MCP 工具动态发现、schema 装配、调用与结果转换
   │  callId、turn metadata、confirmation policies
   │  通用 MCP 审批 / MCP elicitation / Guardian 审查
   ↓
node_repl / cua_repl MCP server（插件提供，实现不在本仓）
   ↓
（仓外）桌面驱动
```

- `node_repl`、`cua_repl` 被归类为 Node REPL-backed MCP server；模型侧可用 namespace 或扁平名称调用，身份判定用注册信息，不信工具参数。`codex-rs/protocol/src/mcp.rs:40-64`
- MCP handler 从服务端工具信息构建 `ToolSpec`，是动态发现的外部工具，不是写死的桌面动作 schema。`codex-rs/core/src/tools/handlers/mcp.rs:106-107,142-155,188-195`
- 测试 fixture 展示 `mcp__cua_repl` 与 Code Mode 的 `tools.mcp__cua_repl__js({code})`；示例里的 `tab.screenshot()` 不能当真实驱动 API。`codex-rs/core/tests/suite/code_mode.rs:8270-8286`
- 插件与清理 hook 配对：`computer-use@openai-bundled` → `node_repl.turn_ended`；`unified-computer-use@openai-bundled` → `cua_repl.turn_ended`，Stop / Interrupt / SubagentStop 均允许。`codex-rs/plugin/src/bundled_hooks.rs:75-97`
- `computer-use@openai-bundled` 在可发现插件 allowlist 中。`codex-rs/core-plugins/src/discoverable.rs:18-49,70-78`
- 真实插件的 manifest、生产 MCP 命令/URL、驱动二进制路径：**仓内未找到**。测试里的 `plugins/cache/openai-bundled/...` 是临时 fixture。`codex-rs/core/tests/suite/hooks_mcp.rs:664-729`

## 1.2 配置与启用

- Feature：`features.computer_use` 为 `Stable`、`default_enabled: true`。只证明开关默认开，不证明插件已装或驱动已启。`codex-rs/features/src/lib.rs:2440-2446`
- 按应用 allow/deny 的用户配置 `ComputerUseConfigToml`，字段全为 `Option`：`default_app_access`；macOS `bundle_ids`；Windows `aumids`；Windows EXE 的 `publisher_name`、`product_name`、可选 `binary_name`、`access`。`codex-rs/config/src/computer_use.rs:7-35`；枚举 `allow|deny` 见 `codex-rs/config/src/browser_computer_use_requirements.rs:6-11`
- 示例（序列化测试样例，**不是默认配置**）：

  ```toml
  [computer_use]
  default_app_access = "deny"
  [computer_use.macos.bundle_ids]
  "com.apple.Safari" = "allow"
  [computer_use.windows.aumids]
  "Microsoft.Paint_8wekyb3d8bbwe!App" = "deny"
  [[computer_use.windows.exes]]
  publisher_name = "CN=Google LLC"
  product_name = "Google Chrome"
  binary_name = "chrome.exe"
  access = "allow"
  ```

  来源：`codex-rs/config/src/computer_use_tests.rs:5-24`；app-server 用 snake_case 暴露同字段 `codex-rs/app-server-protocol/src/protocol/v2/computer_use_config.rs:8-40`
- 管理侧 requirements：`allow_locked_computer_use`、`allow_persistent_approval`、`default_app_access`、平台应用规则。`codex-rs/config/src/browser_computer_use_requirements.rs:95-120`；app-server 映射 `codex-rs/app-server/src/request_processors/config_processor.rs:777-820`
- 缺省是 allow 还是 deny、规则优先级、签名校验与执行点：**未知**，schema 不足以判断。

## 1.3 审批与安全

- 通用 MCP 审批：单次 Allow / Allow for this session / 可选 Allow and don't ask me again / Cancel。`codex-rs/core/src/mcp_tool_call.rs:1737-1759`
- 审批 key 含 server、plugin、connector、账户 link、tool 身份；持久 store 绑定已认证工作区成员，按 thread 与 key 存取。`codex-rs/core/src/mcp_tool_call.rs:1761-1785,1817-1876,1896-1938`。这是**通用 MCP 工具粒度**的记忆，不是窗口级授权。
- `node_repl` / `cua_repl` 归 `GuardianScope::ComputerUse`。`codex-rs/protocol/src/openai_models/guardian.rs:127-138,190-204`
- Core 把当前模型的 `browser_use` / `computer_use` 确认策略作为 `openai/confirmation_policies` MCP metadata 发给 actor server；无策略发空对象清除启动默认值。`codex-rs/core/src/mcp_tool_call.rs:1597-1603,1667-1700`
- 运行中 MCP elicitation 用 `callId` 关联原调用与权限上下文；敏感动作要求同步 review。`codex-rs/core/src/session/mcp.rs:1045-1078,1127-1160`
- 条件性快捷批准：普通 CUA JS preflight 或 Full Access 在特定空 schema elicitation 下自动批准；严格加密审查、敏感请求、要求用户输入的请求不适用。`codex-rs/core/src/session/mcp.rs:1065-1078,1208-1228`；`AskForApproval::Never` 也不是全批，仅特定权限与空 schema 条件接受，否则拒绝。`:1293-1328`
- Guardian 策略（`codex-rs/prompts/templates/guardian/node_repl_policy.md:1-11`）：递归审查嵌套调用；按界面实际状态而非 agent 自述；权限扩张、登录、重大外部效果、敏感数据外传需具体授权；未提交的普通草稿编辑通常不算高风险。**这是审查提示词策略，不是 OS 级确定性拦截。**

## 1.4 工具、图片与错误

- 已证实的工具只有 `cua_repl.js` / `mcp__cua_repl__js`（`code` 参数，测试 fixture）与 `node_repl`；截图、点击、输入、拖拽等真实 schema **未找到**，不补造。
- 模型不支持图像输入时，MCP 图片块替换为文本 `<image content omitted because you do not support image input>`。`codex-rs/core/src/mcp_tool_call.rs:1190-1225`
- Guardian 的 REPL 证据 thread-scoped、有界：总保留 8 MiB、文本工具结果上限约 6,000 token、保留 provenance、可启用图片捕获。`codex-rs/ext/guardian-reviewer/src/node_repl_review_evidence.rs:23-24,78-98,124-180`。该上限不是截图尺寸或驱动传输上限。
- MCP 结果区分 `is_error=true`、transport `Err(message)`、完成；映射到事件状态 `Failed` / `Completed` 并带 duration。`codex-rs/core/src/mcp_tool_call.rs:1256-1283`；用户拒绝映射为 `user rejected MCP tool call`（`:2801`）。
- 驱动特有能力（窗口发现、DPI、输入 API、UIA、密码字段、回执验证）：**仓内无证据**。

## 1.5 可借鉴

1. **应用身份策略**：Windows 用 AUMID、EXE 的 publisher/product/binary 做 allow/deny 与默认值，可作为 RedCode 1.0 授权上限的配置骨架。
2. **审批分层**：普通执行审批与敏感动作审查分离；持久批准受策略开关约束。
3. **有界证据**：按 thread 限字节/token、带 provenance 的审查证据。
4. 明确红线：真正驱动必须由 RedCode 自己定义显式契约，不能寄望上游 schema。

---

# 二、deepseek-harness（`E:\AI\deepseek-harness`）

> 覆盖范围为 `packages/computer-use/*`（cua、cua-windows、cua-macos、cua-mcp、computer-use、app-cast、cua-animations）与 experimental 的 cua-driver 适配包、profile 迁移；未逐文件读完所有 `src` 与 native 源码，未运行实测。

## 2.1 分层

```text
模型
 ├─ 普通 Agent：cua_run_code —— 持久 Node/TS 程序里的 cua 对象
 ├─ PTC preset：run_code 内 tools.cua（connectCua）
 └─ 外部 MCP：cua_get_api_reference / cua_run_code / cua_reset
          ↓
共享 cua：参数校验 → 应用授权 → 截图准入/附件 → 坐标转换
          每 Agent 独立 NativeClient / 句柄 / snapshot
          ↓ JSONL（非 JSON-RPC）
平台 helper（Windows C#/.NET 10、macOS Swift）
          ↓
窗口发现、AX/UIA、截图、后台或系统输入
旁路：cua/operation-* → app-cast 实时预览（不进模型上下文）
                    → cua-animations 桌面边框/虚拟指针
```

- `computer-use` 包只是 provider 独占注册槽，不定义操作接口与模型工具。`packages/computer-use/computer-use/README.md:10-12,34-36,74-81`
- 共享 `cua` 拥有授权、工具、截图准入与对象 facade；平台 provider 拥有操作与 native 生命周期。`CuaApp` / `CuaWindow` 共享按应用句柄维护的当前 AX snapshot；只有显式窗口对象能截图和指针输入。`packages/computer-use/cua/README.md:10-15,141-157`
- 工具注册：默认 PTC preset 注册 raw `cua`，其他 Agent 注册 `cua_run_code`，`agentPreset: false` 全局注册 raw `cua`，Chat preset 不暴露。`packages/computer-use/cua/src/tool-registration.ts:73-116,123-139,150-169`
- 独立 stdio MCP 服务：`dsh --profile cua-mcp` 暴露 `cua_get_api_reference`、`cua_run_code`、`cua_reset`；每连接一个 Agent，程序顺序执行；程序工具从注册动态投影并禁止 sandbox 提权字段。`packages/computer-use/cua-mcp/src/server.ts:51-55,61-98,112-147`

## 2.2 raw 工具 `cua` 契约

`{ method, params }` 严格判别联合，未知字段拒绝。方法组（精确字段以 `packages/computer-use/cua/src/protocol.ts:7-36,61-110` 为准）：

| 类别 | 方法 |
| --- | --- |
| 发现 | `getCapabilities`、`listApps`、`findApps({query})`、`getApp({selector})` |
| 应用/窗口 | `launchApp`、`activate`、`show`、`listWindows` |
| 状态 | `getState({appHandle, windowId?, includeMenus?, details?, showDiff?, maxElements?, maxDepth?})` |
| 元素 | `listActions`、`invoke`、`performAction`、`setValue`、`selectText`（带 `appHandle`、可选 `windowId`、`snapshotId`、`elementId`） |
| 鼠标 | `mouseMove`、`click`（元素或坐标，左右中键、单/双击、修饰键、`holdMs`）、`toggleMouse`、`drag`、`scroll`（每轴 −10…10） |
| 键盘/文本 | `typeText`、`paste({text, format?: text\|html})`、`pressKey({key, modifiers?})`、`sendKeyEvent` |
| 截图 | `screenshot({appHandle, windowId})` |

坐标可 `relative: true`（0–999 整数），默认是最新交付截图像素。六类输入动作在支持能力时可带 `useSystemInput`。

## 2.3 授权与安全边界

- **授权粒度是应用，不是窗口**：首次选择应用请求授权（一次拒绝 / 当前会话允许 / 勾选记住永久允许或拒绝）；会话授权按「会话 + 应用身份」保存并可跨重启。子代理共享根会话已有授权，但不能发起新应用审批。`packages/computer-use/cua/README.md:52-54,91-95`
- 持久存储：`$DSH_HOME/storages/cua_permissions_<profile路径sha256>.json`，含 `always`、`alwaysDeny`、按会话 decision、撤销代数；每次操作新开域状态并加 profile 文件锁；无 profile 仅进程内，profile 缺 storageDomain 则拒绝。`packages/computer-use/cua/src/permission-store.ts:13-30,52-71,79-101,107-130`
- Windows 按 AUMID、可执行路径属性归组；**非签名/发布者认证，非签名环境下相同 AUMID 的其他程序会共享同一授权记录**。`packages/computer-use/cua-windows/README.md:45-71`；macOS 优先 bundle ID，否则规范化可执行路径，同样不认证发布者。`packages/computer-use/cua-macos/README.md:112-114`
- **系统输入单列一层**：`useSystemInput` 默认被设置阻止；打开后显式请求还需当前 live Agent 的会话授权；子代理直接拒绝；`WeakMap<Agent>` 绑定，不跨重启。`packages/computer-use/cua/src/system-input.ts:9-31,34-71`
- **固定路由要单独列权限矩阵**：Windows README 写 `scroll` 固定走系统指针却不请求系统输入授权；`typeText` 文档称系统输入，代码 `ResolveType` 实际是 `PostMessage(WM_CHAR)`（`packages/computer-use/cua-windows/native/entry/Input.cs:301-320`），完整调用链是否另有系统副作用待核实。`packages/computer-use/cua-windows/README.md:85,139-145`
- 审批默认超时 30 秒，超时不保存拒绝；实际倒计时由 `ui-cua` 挂载配置决定，其他组合可能无限等待。`packages/computer-use/cua/src/config.ts:42-50`
- **策略文本 ≠ 硬边界**：密码不读、危险操作确认、屏幕内容不当指令等在 `assets/computer-use.md:83-89,103-145`，README 明说工具不检查模型是否遵循。Windows UIA 只对 `IsPassword` 控件不读 Value/TextPattern（`native/entry/Accessibility.cs:113-125,137-155`），截图、输入、日志没有密码硬拦截证据。
- 活动监听避免抢用户：Windows `activate` 等键盘安静 1000 ms、最多 4000 ms；系统输入等全部输入安静 500 ms、最多 1000 ms；超时错误 `USER_ACTIVE`、`DESKTOP_QUEUE_TIMEOUT`、`INPUT_GAP_TIMEOUT` 表示第一项桌面效果尚未发生。`packages/computer-use/cua-windows/README.md:73-89`；macOS 类似 `cua-macos/README.md:90-104`
- 回执 `dispatched` 只表示已派发，不代表业务成功；`PostMessage` 可能被应用忽略。`cua-windows/README.md:91-101,143-149`
- **没有 RedCode 式 `textLength` 脱敏**：prepare 事件可携原始 `text`，会话 UI 显示输入文本首行及最多 200 字符。`packages/computer-use/cua/src/index.ts:143-152`、`cua/README.md:64-68,129-131`

## 2.4 窗口与身份

- Windows `listApps()` 基于当前会话可见顶层窗口；`findApps` 额外查 StartApps/AppsFolder 安装目录（可能不完整）。应用 ID 优先窗口 AUMID、包进程 AUMID、可执行路径；窗口 ID 为 opaque HWND 字符串；一个应用可跨多进程、多窗口。`cua-windows/README.md:35-55`
- **身份风险（明确取舍）**：Windows 首次准入检查归属，之后只要 HWND 仍有效，不再比较 PID、进程启动时间或应用身份。`cua-windows/README.md:53-55`。macOS helper 则绑定进程启动时间。`cua-macos/README.md:179-184`
- 前台激活与选窗分离；Windows 系统输入要求目标前台，macOS 系统指针还查遮挡。`cua-windows/README.md:91-101`、`cua-macos/README.md:144-154`

## 2.5 截图、预览与动画

- **Windows 截图 = Windows Graphics Capture + D3D11**：对窗口捕帧复制到 CPU `SoftwareBitmap`、编码 PNG/Base64；不捕鼠标；最小化拒绝；前后核对尺寸与 DPI。此实现里**没有 PrintWindow/BitBlt 回退**。`packages/computer-use/cua-windows/native/entry/WindowCapture.cs:16-51,55-99`
- macOS：ScreenCaptureKit `SCScreenshotManager`，窗口 points × `pointPixelScale` 得像素；禁鼠标；14.2+ 排除 child windows；校验 PID 与 geometry。`cua-macos/native/Sources/CuaNative/WindowCapture.swift:86-141`
- native 截图 = PNG Base64 + 像素尺寸 + 窗口 bounds + 坐标空间；host 经附件准入，可投影 PNG/JPEG/WebP/GIF；模型拿到 durable attachment，Base64 不进历史。`cua/src/protocol.ts:174-183`
- 尺寸：普通模式模型 route 选目标尺寸，无图像能力拒绝；可显式 `screenshotTarget {longEdge, maxBytes}`；MCP profile 固定 2048 长边、2 MiB。`cua/src/config.ts:27-39`、`cua-mcp/README.md:107-114`
- **app-cast**（用户看，不进模型上下文）：监听授权后的 `cua/operation-submit`，每查看连接独立捕获与通道；默认 15 fps、每 Session 最多 3 窗、空闲 60 s、回合结束 10 s。macOS 由有录屏权限的 CUA helper app 拉起预览子进程；Windows 直接启动。Windows 用 WGC/D3D11，macOS 用 ScreenCaptureKit/Metal；GPU 共享纹理走 video element，持续像素不走 JSON/React state。`packages/computer-use/app-cast/README.md:24-93`、`app-cast/src/host/protocol.ts:1-18`
- **cua-animations**：独立 native animator 画可点击穿透的授权边框与虚拟指针；`operation-prepare` 可让动作短暂等待反馈，之后 helper 再校验窗口与用户活动；协议 JSONL，与 CUA native 协议不同。`packages/computer-use/cua-animations/README.md:35-65,89-123`

## 2.6 坐标与输入

- Windows helper 清单声明 `PerMonitorV2`，操作中 `GetDpiForWindow`，缩放改变使 observation 失效。`cua-windows/native/entry/app.manifest:9`、`Windows.cs:11,75-88`。macOS native 用 points，交付图片用像素。`cua-macos/README.md:216-219`
- **坐标以最终交付模型的图片尺寸映射到窗口 native 坐标**：绝对坐标必须已有截图、越界拒绝；`relative: true` 在有效观察后按千分比换算并夹在窗口内；尺寸改变使截图映射失效，单纯移动保留窗口内坐标。`packages/computer-use/cua/src/coordinates.ts:13-32,35-75`
- Windows 后台走 `PostMessage`，系统路径走 `SendInput`（处理已按修饰键、部分派发、释放）。`cua-windows/native/entry/Input.cs:18-53,192-209,220-260,265-297`；后台路径对 UWP/WPF/WinUI 有兼容限制。`cua-windows/README.md:139-149`
- `typeText` 逐 UTF-16 code unit 发 `WM_CHAR`；macOS 普通 Unicode scalar 走 `keyboardSetUnicodeString`，换行/Tab 用物理键——支持直接投 Unicode（含中文）但不等同中文 IME 组合与候选选择。`Input.cs:301-320`、`cua-macos/native/Sources/CuaNative/KeyboardInput.swift:157-195`
- 剪贴板：Windows `paste` 清空并替换剪贴板、发 Ctrl+V、内容留在剪贴板；macOS 临时发布并在仍拥有剪贴板时恢复，强杀不可恢复。`cua-windows/native/entry/ClipboardPaste.cs:1,27-54`、`cua-macos/README.md:154-158`
- 持续输入（`toggleMouse`、`sendKeyEvent`）down 可跨程序/回合；释放时逆序尝试，可能失败或无法保证原应用收到；cleanup ≠ 回滚。`cua/README.md:123-125`、`cua-windows/README.md:115-119,143-149`

## 2.7 UIA / AX snapshot

- Windows 用 UI Automation，**仅窗口级**树；macOS 用 Accessibility API，可应用级/窗口级。显式树读取才建 snapshot；`elementId` 为 opaque 字符串，每次新读取替换同一 app handle 的当前 snapshot，失败也失效，旧 ID 可被复用。`cua/README.md:153-159,225-226`、`cua-macos/README.md:253-263`
- 规模：Windows 默认 2000 节点/深度 25，macOS 默认 5000/50，可单次覆盖；不可读子树附带权限受限标记返回，与空子树区分。`cua-windows/README.md:30,53-58`、`cua-macos/README.md:79-86,116-120`
- `showDiff` 两平台格式不同：Windows 用 UIA 通知摘要，过大或不可比较回退全树；macOS 有序 `~` 修改、`+` 插入、`>` 移动、删除范围。`cua-windows/README.md:56-58`、`cua-macos/README.md:33-36`
- 支持按元素 `invoke`、`setValue`、动作 schema 查询、`selectText`（macOS 用 UTF-16 range 并验证结果，不支持不回退打字）。`cua-macos/README.md:116-120,156-158`

## 2.8 Native 协议与恢复

- wire = **UTF-8 JSON Lines，不是 JSON-RPC 2.0**（无 `jsonrpc` 字段）：
  - 握手 `{type:"hello", protocol:1, runtimeKey, config}` → `{type:"ready", protocol:1, runtimeKey, pid, instanceId}`
  - 请求 `{id, method, params, prepare?: true}`；结果 `{id, result}` 或 `{id, error:{code, message}}`
  - 控制 `{type:"cancel", id}`、`{type:"dispatch", id}`、`{type:"close"}`；中间帧 `prepare`、截图 `diagnostic`
  - 证据：`cua-windows/native/entry/NativeServer.cs:111-164,193-215`、`native/protocol/NativeControlFrame.cs:6-23`、`cua/src/native-client.ts:11-31,179-207`
- JSON 拒绝重复 key，按共享 schema 严格校验，限制未结束帧字节；一连接同时一个活动请求。`cua-windows/native/protocol/NativeRequest.cs:15-45,48-68,71-99`、`NativeServer.cs:148-164`
- 默认值：操作 30 s、截图 5 s、单 AX 调用 3 s、取消清理 grace 3 s、请求 1 MiB、响应 32 MiB。`cua/src/config.ts:59-75`
- 超时先发 cancel 等 native ack；grace 内无确认则 `NATIVE_CLEANUP`，关连接并要求重新获取句柄与观察；普通 native 拒绝保留连接；`STALE_SNAPSHOT` 重新观察，`WINDOW_CHANGED`/`SCREENSHOT_REQUIRED` 更新截图，`SESSION_LOCKED` 停止输入；**不确定输入仅挂起等待用户确认**。`cua/src/native-client.ts:157-176,193-220`、`cua/assets/computer-use.md:83-89`
- macOS 截图回调超时仍占 capture slot，之后返回 `CAPTURE_BUSY`；晚到结果丢弃；AX/输入仍可用。`cua-macos/native/Sources/CuaNative/WindowCapture.swift:47-85,148-152`

## 2.9 打包与实验 provider

- Web composition `cuaEnabled` 控制 provider、frame forwarding、app-cast、动画；`packages/bundle/web-app/cua.patch.yml:1-32`；旧 `dsh-cua-bundle` 由 `packages/boot/app-boot/src/migrate-cua.ts:8-19,41-76` 在 profile 加载时迁移（临时文件 + rename）。
- Windows 安装包自带 win-x64 helper，源码启动需 .NET 10 SDK；ARM64 需显式匹配 helper；共享服务以 Job 管理生命周期。`cua-windows/README.md:23-30,139-144`
- macOS 14+ 独立签名 helper app 持有 Accessibility 与 Screen Recording；开发可 ad-hoc 签名，发布 Developer ID/公证；Electron 从 `app.asar.unpacked` 取。`cua-macos/README.md:23-29,33-46`
- experimental 两包不是共享 helper 的另一种 transport：`cua-driver-mcp` 启动外部 `cua-driver mcp` 动态发现工具（前缀 `mcp__cua-driver-mcp__`），`cua-driver-native` 同进程加载 npm SDK（崩溃可终止 host）。`packages/experimental/computer-use-cua-driver-mcp/README.md:25-55`、`computer-use-cua-driver-native/README.md:25-43,59-70,112-120`
- `cua-mcp` 默认 MCP elicitation 同意；`DSH_CUA_CONSENT=allow` 可自动授权无需人确认。`cua-mcp/README.md:92-114`

---

# 三、对照 RedCode 0.8 与 1.0 建议

## 3.1 RedCode 0.8 现状（保留项）

- 固定六个高层工具：`computer_status`、`computer_observe`、`computer_click`、`computer_scroll`、`computer_type`、`computer_key`；Plan / RedMind / Auto 与工具权限取交集。
- Windows 原生 PowerShell 5.1 + C# 5 内嵌脚本；PrintWindow 单窗截图、UIA 控件树（256 节点/24 层/96 项/64 KiB）、后台模板消息派发；禁用 SendInput、鼠标移动、抢焦点、剪贴板、组合键透传与拖拽。
- 观察 ID 60 s 一次性、局部区域观察（千分比）、动作后 100/200/350/350 ms 取样验证、重复动作拦截、预算（每轮 8 图、纯观察 40 / 有输入 60、累计 32 MiB Base64、10 分钟 / 50 次）、暂停/恢复/两步结束、会话级撤销、`textLength` 脱敏、精确控件身份与句柄/进程/几何复核。

## 3.2 可吸收进 1.0

| 维度 | 1.0 方向 |
| --- | --- |
| 驱动 | persistent helper + JSONL 握手/请求/结果/错误码 + cancel/ack/grace + `prepare` 帧；WGC 截图替换 PrintWindow；保留每次动作前句柄 + 进程 + 几何复核（比 DH 强，不能退） |
| 授权 | 三层：应用 allow/deny 策略（codex 式 AUMID / EXE publisher 作上限）→ 单窗口会话授权（现状）→ 系统输入/前台/剪贴板单独一层，默认关、逐次确认；固定路由逐个列权限矩阵 |
| 坐标 | 以模型最终交付图片尺寸为坐标空间，千分比兜底；尺寸变化失效、移动不失效 |
| 失败分类 | 未派发 / 已派发未验证 / 可观察到效果；超时、取消及断连后清理未确认的情况单独归类报告，由上层决定是否重试 |
| UIA | 分页/按需超过 96 项；支持 invoke / setValue 类语义动作，减少坐标点击风险 |
| 体验 | 授权窗口高亮边框 + 虚拟指针/落点动画 + 用户侧实时预览（不进模型上下文），复用当前桌面 UI 的信任感 |

## 3.3 1.0 已定方向

- 只做 Windows 10 / 11 客户端。
- 延续固定高层工具，不引入 `cua({method})` 大联合或代码模式。
- 先做 **驱动 + 授权 + 体验**。
- 驱动形态（继续内嵌脚本升级，还是打包独立 .NET helper）待定；决定因素：WGC 截图是否必需、.NET 运行时打包体积与构建签名成本、C# 5 老语法与 PowerShell 启动开销。

2026-12-17 落地选型：内嵌 C# 5 双通道、WGC 优先，按应用限制单窗授权。具体取舍与实际边界见[电脑操作 1.0](../notes/implemented/feature/2026-12-17-computer-use-10.md)。

## 3.4 待核实项

- deepseek-harness Windows `typeText` 的完整路由（README 称系统输入，`ResolveType` 代码为 `PostMessage(WM_CHAR)`）。
- macOS 密码控件过滤、敏感窗口截图遮罩、IME 候选、混合 DPI 多屏、高权限窗口表现（1.0 暂不做 macOS，留作记录）。
- codex bundled 插件的真实 manifest、MCP 启动命令与驱动二进制位置（需运行环境取证）。
