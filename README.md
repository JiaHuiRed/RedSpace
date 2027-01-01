# ⚡ RedSpace

简体中文 · [English](README.en.md)

[![版本](https://badgen.net/badge/版本/1.4.7/blue)](CHANGELOG.md)
[![平台](https://badgen.net/badge/平台/Windows%2010%2F11/green)](https://github.com/JiaHuiRed/RedSpace)
[![许可证](https://badgen.net/badge/许可证/MIT/grey)](LICENSE)

**RedSpace 是一款面向 Windows 的开源 AI 开发工作台。** 接入你选择的云端或本地模型，就能在桌面或终端里让 AI 直接读写项目文件、排查问题、实现功能和运行测试。

在 RedSpace 里，**一次会话可以只管一个任务，经验则留在项目里。** 你可以对照代码差异和测试输出验收这次改动，把重要的决定和理由写进工作区笔记。下次开新会话，搭档也能查到当初为什么这么改。

[快速开始](#快速开始) · [用户手册](MANUAL.md) · [开发与扩展](#开发与扩展) · [更新日志](CHANGELOG.md)

<p align="center">
  <a href="docs/assets/screenshot.png"><img src="docs/assets/screenshot.png" width="920" alt="RedSpace 桌面工作台示例：修复订单导出时把数量 0 写成 1 的问题。左侧列出修改的文件和 4 项通过的测试，右侧显示代码差异。"></a>
</p>

## 快速开始

1. **安装。** 在 Windows 10/11 上，从 [Releases](https://github.com/JiaHuiRed/RedSpace/releases) 下载并运行 `RedSpace-Setup-<版本>-win-x64.exe`。如果只有源码，按下方步骤启动。
2. **接入模型。** 打开「设置 → 提供商 → 连接」，按提示登录或填写 API 密钥，也可以使用[本地模型](MANUAL.md#32-本地模型-ollama)。RedSpace 不附带模型额度。
3. **打开项目。** 在首页点「选择工作区 → 打开文件夹」，选中项目目录，再点输入框里的模型名选择模型。

<details>
<summary>从源码启动桌面工作台或终端</summary>

准备 Git、Node.js 24 和 [Bun](https://bun.sh)。Bun 版本见 [package.json](package.json) 的 `packageManager`。

```powershell
git clone https://github.com/JiaHuiRed/RedSpace.git
cd RedSpace
bun install
bun run dev:desktop
```

使用终端界面（TUI）时，把最后一行换成 `bun dev`。输入 `/connect` 连接提供商，`/models` 选择模型，`/code` 打开项目。[终端命令速查](MANUAL.md#8-终端与命令)

源码版和正式桌面安装版使用[不同的个人目录](MANUAL.md#启动后发生了什么)，配置和会话各自独立。

</details>

第一次打开一个项目，可以选 **Plan**，先让搭档带你读代码：

> 找到这个项目的启动入口，顺着调用关系讲讲它是怎么跑起来的。标出关键文件和行号，告诉我改完这里该跑哪些测试。

想好要改什么，再切到 **RedMind**，让搭档动手并验证结果。你可以[设置哪些操作需要先征得同意](MANUAL.md#72-权限门控)。

## 在项目里工作

**并行处理任务。** 让[子代理](MANUAL.md#45-任务跑着的时候)分头查调用关系、实现改动或审查代码。想同时试两套方案，用不同的 [Git 工作树](MANUAL.md#41-选项目和工作树)隔离改动。构建和测试可以在后台跑。

**审查和验收。** 在桌面端，你可以只看这一轮的补丁，也可以[审查整条分支](MANUAL.md#43-看源码审差异写评论)，直接在代码行上留评论。测试结果能追到原始输出。做网页时，还可以在[本地预览](MANUAL.md#44-看网页直接在画面上说哪里要改)里标出问题，对照修改前后的画面。

**积累项目经验。** 每个工作区有一份你和搭档共同维护的 [RedSpace.md](MANUAL.md#47-自定义-code-搭档)。新会话会读到开头的协作约定，遇到相关问题再查技术交接。比如上图里的修复，值得记下的是业务规则：订单数量可以是零，只有没填时才默认为一。

**找回旧对话。** 只记得一句话，想不起在哪次会话里说过？在 Code 工作区按 `Ctrl+K`，选「工作区正文」，就能搜索当前目录下的对话，包括已归档的会话。点结果回到原文，或把片段拖进草稿。启用[历史分卷](MANUAL.md#历史分卷)后也能照常搜索和续聊。

**掌握模型用量和数据去向。** 你可以查看[上下文构成、缓存命中和花费](MANUAL.md#63-看懂上下文和花费)，也可以为不同模型分别设置自动压缩阈值。使用本机服务时，会话和配置保存在本机。使用云端模型时，请求中包含的对话、代码和工具输出会[发给所选提供商](MANUAL.md#101-哪些内容会离开本机)。

等测试的时候，打开[侧聊](MANUAL.md#24-在主会话旁侧聊)，换了项目也能和[日常伙伴](MANUAL.md#51-认识一位伙伴)接着聊早上的话题。名字和性格由你定，每位伙伴都有自己的日记和长期记忆。两位伙伴都在时，点「我们仨」发张截图，听听她们怎么聊。用 [RedMind](MANUAL.md#72-权限门控) 时，伙伴还能帮你查阅之前用过的 Code 项目里的发布说明，不用切换工作区。

## 开发与扩展

桌面和终端共用[执行核心](packages/redspace/src/)。[桌面应用](packages/desktop/src/)用 Electron 加载 [SolidJS 界面](packages/app/src/)。设计取舍和验证记录见[工程文档](docs/README.md)。

- **扩展工作台：** 把常用的工作流程写成[技能](MANUAL.md#92-写一个自己的技能)，通过 [MCP](MANUAL.md#94-接入-mcp-服务) 接入外部工具。
- **集成到自己的应用：** 通过 [TypeScript SDK](packages/sdk/js/) 或 [HTTP API](packages/sdk/openapi.json) 创建会话、提交任务和读取结果。

## 许可与致谢

RedSpace 原名 RedCode，采用 [MIT 许可证](LICENSE)。

感谢 [OpenCode](https://github.com/anomalyco/opencode) 的贡献者。RedSpace 在其开源代码的基础上独立发展，保留了原有的版权声明和贡献记录。

<p align="center">
  <img src="docs/assets/chi-portrait.webp" height="180" alt="RedSpace 看板娘「赤」">
</p>
