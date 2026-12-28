# RedSpace 个人 Harness：从源码工作区到 Windows 独立发行

2026-12-08 · 施工计划，尚未发布。核对基线：RedSpace `master@5b1d79ee`；全局配置私仓 `master@18a55d8e` 及其未提交工作树。本文把《RedSpace 1.x：内置能力、独立发行与私仓收口》的设计按当前代码、GitHub 发行情况和两仓差异排成实施顺序。

**结论：保留 GUI V2 和现有执行核心。第一批同时交付一个本地安装 EXE 和一项带附属文件的内置 Skill，在陌生机器上走到第一次文件修改。** 单加 NSIS 只解决“能安装”；单搬 `seed/` 容易在开发者已有配置的机器上得到假阳性。两者打通后再迁其余公共能力，最后清私仓。

## 1. 什么算「下载就能干活」

首发面向 Windows 10/11 x64 桌面用户。**一个 EXE 是一个下载物（安装程序），不是要求 Electron 安装后仍只有一个文件。** 从 [RedSpace Releases](https://github.com/JiaHuiRed/RedSpace/releases) 下载、双击安装、打开自己的文件夹，通过 GUI 连接自己的模型，让 Code 找到并修改一个文件、运行验证，退出再回来还能继续。用户提供模型账号、密钥或可访问的本地服务；不提供模型额度。项目本身用到的 Git、编译器等按需安装，不能成为打开一个普通目录的前提。

产品负责执行核心、通用工具、内置 Skill/Command 和安全默认值；用户拥有凭据、配置增量、Soul、记忆和扩展。无源码、无全局私仓、未安装系统 Node/Bun、没有预热工具缓存，也应能完成上述任务。CLI/TUI 用同一套公共资源另验；不要求桌面先装 CLI。便携版、其他架构、V1 退役、重做 Memory、把 `~/.redcode` 改名均不挡首发。

## 2. 现在能复用什么，哪里还断着

| 用户走到哪一步 | 已有证据 | 距离正式交付还差什么 |
| --- | --- | --- |
| 找到下载 | 公共仓实际为 `JiaHuiRed/RedSpace`；12 月 8 日 `gh release list -R JiaHuiRed/RedSpace --limit 5` 返回空。本机有 `v1.1.1` tag，桌面包版本也是 1.1.1。[README](../../README.md#-安装与启动) 和[手册](../../MANUAL.md#1-快速启动)教的是 clone、装依赖。 | tag 不是 Release。需要一个普通用户认得出的 Windows x64 安装资产、同版本元数据和中英文下载入口；源码启动说明另留给开发者。 |
| 安装并打开 | [桌面 prebuild](../../packages/desktop/scripts/prebuild.ts#L6-L10) 构建 Node 服务；[Vite](../../packages/desktop/electron.vite.config.ts#L68-L98) 带入 bundle、WASM 和 Windows x64 原生文件；[主进程](../../packages/desktop/src/main/server.ts#L84-L96) 启动包内 utilityProcess。[V2 账本](2026-12-04-gui-v2.md)已有桌面 exe 工程会话记录。 | [builder](../../packages/desktop/electron-builder.config.ts#L48-L108) 的 Windows target 只有 `dir`，会重排 `win-unpacked`；裸拷 `dist/win` 中的主 EXE 不是安装。没有当前版本从 Release 安装到空机器的证据。 |
| 选项目、配模型 | [桌面选目录](../../packages/desktop/src/renderer/v2.tsx#L94)、[V2 打开目录](../../packages/app/src/gui-v2/index.tsx#L316-L375)、[模型选择和设置入口](../../packages/app/src/gui-v2/session-model.tsx#L184-L232)、[供应商认证](../../packages/app/src/gui-v2/workspace-settings-oauth-panel.tsx#L322-L381)和[会话首发](../../packages/app/src/gui-v2/session-reader.tsx#L1523-L1565)均有生产路径。默认 Agent 是 `redmind`；[首次启动](../../packages/redspace/src/project/bootstrap.ts#L53-L81)已内嵌缺省 Soul/记忆模板，不用搬私人 Soul。 | 用安装版测**无账号、无 recent、无私仓**的初始画面，直接从 GUI 完成连接。错误密钥、不可达地址、无模型要能定位并修正；不能把配置写入成功当成模型已连通。先验证现有入口，断在哪里才补哪里。 |
| 使用日常工具 | [Skill 注册](../../packages/redspace/src/skill/index.ts#L293-L305)已有内置先例，但 `location` 是 `<built-in>`；[Skill 工具](../../packages/redspace/src/tool/skill.ts#L39-L49)对它取目录、用 `rg` 枚举附件。[运行时 bootstrap](../../packages/redspace/src/project/bootstrap.ts#L89-L130)还会从当前项目或 EXE 邻近的 `seed/skill` 复制到 home。 | 需要**真实的发行资源路径**，不能从用户打开的项目猜产品根。`rg` 目前先查 PATH、再查缓存、最后[从另一 GitHub 仓下载](../../packages/redspace/src/file/ripgrep.ts#L296-L329)。首发建议随包携带对应许可与固定版本 `rg.exe`，让基础搜索、Skill 不依赖第二次下载。 |
| 获得相同的公共能力 | [构建 BAT](../../packages/desktop/build-and-package.bat#L1-L6)先改构建者的 home；[同步脚本](../../script/sync-home.bat#L15-L61)合并配置，Skill/Command 只补缺、SQLite 每次覆盖，辅助脚本另行镜像。 | 开发机的菜单并不是安装包清单。移除构建与运行两处公共播种；保留用户模板、用户扩展及项目配置的现行用途。构建新版不应改动正在使用的安装版或个人 home。 |
| 升级 | [updater](../../packages/desktop/src/main/updater.ts#L29-L37)和[下载后停止侧车并安装](../../packages/desktop/src/main/updater.ts#L119-L137)已实现；仅[打包且非 dev](../../packages/desktop/src/main/constants.ts#L21-L25)启用。 | [beta/prod](../../packages/desktop/electron-builder.config.ts#L128-L145)仍指向 `RedCode/latest`；Vite 接受 `latest` 作为 prod，builder 却回退 dev。Windows 更新签名校验关闭，[签名脚本](../../script/sign-windows.ps1#L12-L26)缺配置也成功跳过。当前工作流没有发行 job，更新界面不能证明两个正式包能相互升级。 |

## 3. 下午从哪里动手

| 顺序 | 工作与归属 | 交付后怎样判断可以继续 |
| --- | --- | --- |
| **① 第一个可安装样本**（desktop + core） | 在保留开发 `dir` 的同时增加本地 prod NSIS 候选包，先不上传。统一构建、打包和运行时渠道；保留 utilityProcess。取 `frontend-design` 连同一份真实 reference，从公共资源根进入现有 Skill loader。桌面用 `extraResources` 的真实目录；开发态指向同一份源码；CLI 发行目录携带同一资源，若承诺单文件则嵌入并仅按版本解出必要文件。 | 干净 Windows 从安装 EXE 打开非 Git 测试目录，连接一个真实模型，读取 Skill 附件、搜索和修改文件，用系统自带 shell 验证结果。离开源码目录仍可用；记录 EXE 版本、摘要、实际资源路径与落盘修改。**不以能看见窗口或列出 Skill 名称结项。** |
| **② 公共能力归产品**（core + 对应资源拥有者） | 按下节逐类迁移；先完成一类、验证一类，再移除其同步分支。Desktop、CLI/TUI 共用引擎与一份资源，不建第二套 registry；本机新增与项目级扩展继续可用。 | 空 home 得到预期公共清单；安装目录只读时用例仍通过。另在旧 home 副本测用户同名覆盖和显式禁用；确认配置、权限及模型前缀差异符合预期。 |
| **③ 可以交给别人下载**（desktop + 发行维护者） | 确定稳定渠道为 prod、发布仓为 `JiaHuiRed/RedSpace`，beta 隔离或暂不发。统一产品名/文件名、版本、tag；核对安装 EXE、`latest.yml` 引用、校验值及所需 blockmap。正式签名和更新来源校验通过才标稳定；证书不可用时只交付明确标记的测试候选。 | 先在受控发行源完成 N → N+1 实装演练，再经授权发 GitHub Release；用普通用户身份从公开下载页重验首装和升级。可先人工发布，可复现后再自动化；仓库写权限、签名凭据及对外发布单独授权。 |
| **④ 两台旧机器与私仓收口**（个人配置维护者） | 两机先保全本地差异，再分别升级；只移走已被产品替代且与历史公共内容相符的磁盘副本。最后收窄私仓跟踪，退役失去调用者的同步入口。 | 两机各自保留个人扩展、配置、记忆和会话；同一公共 Skill 的新版只改产品一次即可生效。迁移失败能回到原包、原数据与原私仓状态。 |

### ② 的具体迁移边界

- **Skill。** 迁 `seed/skill` 的 13 个顶层 Skill 及实际需要的 references、schema、脚本；`seed/skills/improve-codebase-architecture` 单独核对用途，嵌套样例不注册。内置为最低优先级，沿用现有发现顺序、同名裁决、路径及权限过滤。模型只收有界名称/描述，正文按需取。对照[发现与覆盖](../../packages/redspace/src/skill/index.ts#L175-L263)和[工具测试](../../packages/redspace/test/tool/skill.test.ts)。私仓独有 Skill 按可移植性决定：通用发版/文档流程可归产品；配置编辑与既有内置项去重；依赖外部应用的 Skill 在使用该技能时才检查对应应用是否存在。
- **Command、工具、脚本。** 12 个公共 Command 接现有[命令表](../../packages/redspace/src/command/index.ts#L77-L151)：配置可覆盖默认项，MCP prompt 有自身同名优先级，Skill 只补空位。先用 [`/recall`](../../seed/command/recall.md) 验真实调用：它今天写死系统 `node` 和 home 脚本，迁到已有应用运行时/子命令，不能只移 Markdown。[SQLite 工具](../../seed/tool/sqlite.ts#L56-L84)在 Electron Node 和 Bun CLI 分别验，保留工具名和写库权限。`docs_lookup` 是[项目工具试点](../../seed/tool/docs_lookup.ts#L7-L15)，不整目录注册 `seed/tool` 或测试插件。
- **Plugin、主题与外部 MCP。** `token-compressor` 两份实现先按真实行为和原生压缩对照；记忆召回、redline、snip 等有独有行为才迁，测试随同唯一实现。主题走现有内置主题入口。需要另装服务器的索引、浏览器或业务 MCP 留作可选扩展；未配置时基础 Code 仍可工作。构建脚本、Git hooks、审计夹具不进应用运行清单。
- **配置和工程规则。** 把已验证为通用的缺省放在现有 [config 合并](../../packages/redspace/src/config/config.ts#L836-L959)最底层，已有代码默认不再抄一遍；不要把两仓恰好相同的模型、代理、机器命令、权限升级为所有人的默认。保留 local、项目及受管层原有次序；[全局写回与删除 MCP](../../packages/redspace/src/config/config.ts#L1181-L1238)分别验“保存个人增量”“禁用后重启”“恢复默认”，不能将合并后的整份配置写回或让删除的服务悄悄复活。全局 AGENTS 只抽取去重后的通用工程规则，进入 Code 指令链一次；用户/项目规则保留、Chat 不吃工程规范。用 [instruction 测试](../../packages/redspace/test/session/instruction.test.ts) 和实际请求核对顺序、固定前缀字节与 Skill 描述预算。
- **拆同步。** 先切换消费方，随后删对应的 BAT 和 bootstrap 公共复制分支；[脚本镜像](../../script/sync-home-scripts.bat)涉及整个目录，不能用于迁移保有用户脚本的旧 home。所有调用者迁完才删除总入口；版本一致性检查归构建，不随同步脚本删除。

## 4. 全局私仓：按工作树迁，不按原案数字删

本机私仓有 **95 个跟踪文件**；本地的 `origin/master` 跟踪记录领先两次提交，净新增一个 `redgd` Skill。原案的 96 个文件不是当前 checkout。对两仓同路径的 **47 个候选**（33 个 Skill 文件、12 个 Command、SQLite、一个主题）按 Git 内容标识重比：私仓 HEAD 有 46 个相同，另一个 `goal-automation` 逐行相同；**看当前工作树，只剩 44 个 Git 内容标识相同**，另有两份 Skill 正在修改。这个清单用于识别历史来源，不是删除许可。

| 当下的实际差异 | 处理方式 |
| --- | --- |
| `skill/frontend-design/SKILL.md` 已改，另有未跟踪 `references/redspace.md` | 通用的设计系统勘察规则并到产品候选；RedSpace 专属设计事实留项目文档，去掉机器绝对路径。两者一起审，更新相互引用，不能按旧 hash 判整目录重复。 |
| `skill/visual-prototype/SKILL.md` 已改 | 保留新增的评审稿用途、缺陷与建议分组、可交互标注等；与上项对齐触发边界后纳入公共版本。 |
| 一份历史 Soul 从 `souls/` 移至未跟踪的 `backup/souls/` | 已核对备份与 HEAD 中原文件的 Git 内容标识相同。这是位置调整（内容哈希未变）；备份文件留在本机个人目录，活动 Soul 目录与发行包内容均不受影响。 |
| 跟踪分支多出的 Skill；共享配置与模板只差三个键 | 先备份含未跟踪文件的工作树，再以保留本机修改的方式对齐 `redgd`。JSONC 解析后差异为 `mcp.jcodemunch.command`、`mcp.web-search.environment`、`disabled_providers`；机器命令/环境进 local 或凭据存储，用户主动选择的 provider 偏好可留共享层。按**生效行为**比对后才精简。 |

两机分别做一次带未跟踪文件的可恢复备份；按资产逐个标记“历史同版 / 用户修改 / 私有独有”。候选包读到正确内置版本后，先把同版副本移出发现目录再复测，再更新 Git 跟踪。只 `git rm --cached` 会让旧文件继续遮住新版；只在一台机器验证后推删除，则另一台拉取可能丢失唯一副本。数据库、凭据、机器配置和记忆留本机；个人 Soul、自定义扩展和共享偏好可留私仓，不 blanket-ignore 整个 `skill/`。旧用量面板先核常用统计是否有替代，旧 CLI 启动器等独立入口可用再退。数据目录改名另行施工，届时备份并选择单一活动根，不合并两份数据库。

## 5. 稳定版放行清单

以下是**待验收项**，不是本次源码盘点的测试结果。

- [ ] **首装和真实任务**：全新 Windows 普通用户，无私仓、源码、系统 Node/Bun/Git/rg 或预置模型变量。从下载页只取安装 EXE，默认打开 V2。选一个含空格或中文路径的非 Git 小项目，连接模型；让 Code 搜索约定文字、加载带 reference 的 Skill、修改文件，用系统命令验证磁盘内容；触发一次需确认的操作分别测拒绝和允许。缺项目专用工具时只报该能力不可用。
- [ ] **失败与重启**：无模型仍能进设置；无效认证或不可达端点有可恢复错误，不显示假成功；更正后可发首条消息。重启能打开原项目、会话并复用已配置模型，日志和公开产物不含密钥或私人资产。
- [ ] **内置与扩展**：空 home 不产生公共镜像；用户和项目同名扩展仍按现有顺序生效。GUI 与发行 CLI/TUI 均可读附属文件、调用公共命令。无系统 Node 的 `/recall` 和 SQLite 读写权限在隔离测试库验，不动真实用户库。
- [ ] **更新与恢复**：记录 N/N+1 版本、SHA-256、签名发布者、更新元数据与实际安装版本；新版公共 Skill 生效、退役项消失，用户自定义 Skill/Soul、配置、会话和数据库仍可读。断网或下载失败不误报最新、不损坏在用版本；卸载保留个人数据。涉及数据库升级时先用副本演练恢复，不以旧程序强开新库作为回退。
- [ ] **独立开发**：用安装版打开 RedSpace 源码、修改并构建到独立输出目录，哪怕构建失败，已安装程序仍能继续会话，构建不改其公共资源或个人配置。两个版本并行验证使用独立测试数据，不并写生产库。

首个公开 **Release** 以“别人从 GitHub 下载的那份 EXE 确实完成了文件修改”为准；日常维护的终点是“下一版只更新 RedSpace，就能拿到公共能力更新”。这两条分别验，不让私仓清理或品牌改名挡住第一条。
