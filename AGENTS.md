# 职责

本文件负责 RedSpace 的项目结构、命令、接口与发布约定。通用授权和协作规则沿用全局 AGENTS.md，包内实现细节见对应包级指南。

# 项目路由

| 目录 | 职责 | 包级指南 |
| --- | --- | --- |
| `packages/redspace/` | 共享执行核心、TUI、CLI、plugin、MCP、Effect、session | `packages/redspace/AGENTS.md` |
| `packages/desktop/` | Electron GUI、main/renderer、sidecar | `packages/desktop/AGENTS.md` |
| `packages/app/` | SolidJS Web UI、组件、路由、i18n | `packages/app/AGENTS.md` |
| `packages/plugin/` | Plugin SDK 类型定义 | — |
| `seed/` | skill、command、agent、配置与工具的种子目录 | — |

改动 package 前先读对应的 AGENTS.md；包级规则补充并优先于根目录的代码细节。

`seed/` 由 `script/sync-home.bat` 同步到 `~/.redcode/` 后生效：

- `seed/scripts`：由 `sync-home-scripts.bat` 镜像同步，以 seed 为准；仅修改 home 中的脚本会在下次构建时丢失。
- `seed/{skill,command}`：镜像同步，seed 是内置 13 个技能与 12 个命令的唯一权威；直接改 `~/.redcode/` 副本会在下次 `sync-home` 或构建时被覆盖。仅存在于 home 的自建技能与私有命令不受影响。
- `seed/tool`：只同步 `sqlite.ts`。

# 验证

同一逻辑改动完成后，按受影响范围验证一次；相关输入或判断依据变化时再重跑。使用项目已有检查，增加测试须覆盖具体行为或回归风险。

| 改动 | 验证 |
| --- | --- |
| 生产 TS 实现或类型、纳入 tsconfig 的测试类型与服务装配 | 对应 package 的 typecheck |
| 行为、测试 | 对应测试文件 |
| 提示词、模型可见内容 | 核对装配、工具契约与文本变化；行为调整选受影响模型的代表性任务核验 |
| 版本号、徽章、发布清单 | `script/check-version-consistency.ts` |
| 构建路径 | 对应 package 的 build |

仅改测试样例或断言无需额外 typecheck；`packages/app/e2e/` 与 `packages/desktop/src/**/*.test.ts` 不在各自默认 typecheck 范围内。全量套件仅在用户要求或改动涉及全仓时运行。

- **类型检查**：在受影响的 package 目录运行 `bun run typecheck`。核心包默认用 TypeScript 5.x 增量检查；仅在 `REDCODE_TYPECHECK_TSGO=1` 且满足内存门槛时尝试 tsgo。tsgo 启动失败或崩溃时回退，类型错误直接报出。
- **单测**：从 package 目录运行，使用完整文件路径过滤并隔离 live 配置。核心包 `bun test` 加 `--timeout 30000`；各包命令见包级指南。
- **子进程**：新增 `appProcess.run` 调用显式传 `timeout`；确实无需超时，在上一行注明 `// subprocess-timeout: none — <理由>`。pre-push 门禁：`bun run check:subprocess-timeout`。
- **HTTP API**：新增端点同步补 `httpapi-exercise` 场景；pre-push coverage 核对路由与场景。
- **OpenAPI 与 SDK**：修改进入 OpenAPI 的 schema 出口，commit 前运行 `bun run check:openapi-drift`；有差异时在根目录依次运行：

  ```bash
  bun ./packages/sdk/js/script/build.ts
  bun run gen:openapi
  ```

  两条命令分别更新 SDK 和 OpenAPI。`script/generate.ts` 会触发全仓 prettier `--write`。

核心包全量测试、HTTP API 定向验证、慢测定位与性能预算见[核心包测试命令](packages/redspace/AGENTS.md#核心包测试命令)。

# 本仓工程原则

- **共享契约**：修改同族函数的共同契约时核对相关实现与调用方，保持输入、输出和时序一致。
- **配置报错要响**：在加载时或最早可解析处报告误配置，无法解析的引用显式报错。
- **按需 diagnose**：未知根因、回归、跨模块或时序异常、同方向连续失败、高风险行为变化或证据不足时加载 diagnose skill；根因明确的局部问题直接修改并验证。
- **配置归属**：沿用拥有方的配置入口、默认值和校验；内部实现细节不另造一套配置协议。

# 模型上下文

新增模型输入复用现有有界诊断与请求证据，记录来源、版本、大小和装配位置，秘密不进入明文日志。动态来源必须有确定的字节或 token 上限。

模型可见改动在提交说明中交代：改变的行为、受影响的模型或工种、大小变化和前缀最早变化位置。大小使用实测单位；估算 token 标明估算方式。超出既有注入预算时说明理由和处理方式。

运行时保持稳定装配顺序；版本化修订直接合并、移动或删除原段落。模型专属纠偏在 `docs/prompt-patches.yml` 维护适用范围和复核记录。

# Git、版本与决策记录

- **Commit scope**：按改动所属包或领域取值，常用 `core` `redcode` `tui` `app` `desktop` `ui` `sdk` `plugin` `seed` `notes` `agent` `skill` `mcp` `config` `prompt` `session` `tool` `provider` `script` `ci` `changelog` `version`。
- **随提交记账**：每个实质提交收尾时，先核对本次 diff，再把值得用户知道的功能、修复、性能或兼容变化写入 [CHANGELOG.md](CHANGELOG.md) 顶部的 `### [Unreleased]`；缺这一段就建在最新编号版本上方。能随实现提交就同提；实现已提交则补一个 changelog 提交，推送前一起完成，不改写提交历史。一个变化多次修正时更新原条；仅测试、纯内部整理或 changelog 本身不另开条目。
- **版本归属**：编号版本段落按该版发布提交的范围封存。后续提交只写 `[Unreleased]`，即使包版本还没变、也没有创建下一版 tag。同步分支遇到冲突时，按发布提交核对哪些变化已经收编，仅保留仍未发布的条目；不把新条目挪进旧版本。
- **正式升版**：沿用单一版本线与 bump-version skill，把本次实际随包发布的 `[Unreleased]` 条目移入新版本；未纳入的留在顶部。用 `git log <上一版 bump>..HEAD` 查漏和去重，不从零重写。按发布流程同步版本号、README 徽章、运行 `script/check-version-consistency.ts`，并打本地 annotated tag `v<版本号>`。 版本号、徽章、CHANGELOG、README 可随对应任务直接修改。
- **决策记录 `docs/notes/`**：按目录 README 维护关键架构、取舍和行为边界；先查现有主题，优先更新现行记录，普通局部修复写进提交说明。沿用代码或 CHANGELOG 回链。

# 代码约定

沿用所在包的代码风格、平台 API 和错误处理方式。注释解释长期有效的约束与原因；作者和日期由 Git 记录，保留已有有用注释。
