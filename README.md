# ⚡ RedSpace

简体中文 · [English](README.en.md)

[![版本](https://badgen.net/badge/版本/1.2.0/blue)](CHANGELOG.md)
[![平台](https://badgen.net/badge/平台/Windows%2010%2F11/green)](https://github.com/JiaHuiRed/RedSpace)
[![TypeScript](https://badgen.net/badge/TypeScript/7.x/3178c6)](https://typescriptlang.org)
[![Bun](https://badgen.net/badge/Bun/1.4.5/fb6e19)](https://bun.sh)
[![许可证](https://badgen.net/badge/许可证/MIT/grey)](LICENSE)

RedSpace 是一个面向项目工作的 AI 工作区，终端和桌面共用同一套后端和配置。它不绑定模型服务：接自己的云端 API，或者跑本地模型。

- **Code**：在项目里让 AI 读代码、改文件、跑测试。哪些操作需要先确认由你定；技能按需加载，大任务可以派子代理或放后台。桌面工作台能看文件树、当前会话的改动和上下文构成。
- **Chat**：和一份固定 Soul 的伙伴聊天。身份、语气和称呼写在 Soul 文件里，长期记忆按伙伴分开保存，不混进 Code 的工程记忆。

## 🚀 安装

### Windows 安装包

到 [Releases](https://github.com/JiaHuiRed/RedSpace/releases) 下载对应版本的 `RedSpace-Setup-<版本>-win-x64.exe`。安装后打开「设置 → 提供商」接入模型，再在 Code 里选项目文件夹。Soul 和 Chat 伙伴都可以以后再配。

正式安装版的配置、Soul、技能、记忆和会话库保存在 `%USERPROFILE%\.redspace`。API 密钥放在本机的 `redspace.local.jsonc`。源码环境沿用 `%USERPROFILE%\.redcode` 与 `redcode.local.jsonc`。两个目录独立，密钥不要提交或同步。

### 从源码启动

Windows 10/11 的开发环境需要 Git、Node.js 24 和 Bun 1.4.5。Windows 构建脚本只做版本核验和构建。要更新个人目录里的内置资源，先阅读[同步说明](MANUAL.md#启动后发生了什么)。

```bash
git clone https://github.com/JiaHuiRed/RedSpace.git
cd RedSpace
bun install
```

在仓库根目录任选一个入口：

| 界面        | 启动命令              |
| ----------- | --------------------- |
| 终端（TUI） | `bun dev`             |
| 桌面（GUI） | `bun run dev:desktop` |

首次对话前按手册[添加 AI 模型](MANUAL.md#21-添加-ai-模型)。RedSpace 不附带模型额度。

## 🖥 桌面工作台

桌面默认打开 V2 工作台：首页直接开始第一句话，能看用量和需要处理的会话；网页产物、子任务和上下文在对话右侧打开，可以并排看文件树和改动。V1 界面已在 1.1.2 退役。

同时处理多个项目时，点任意一张会话卡片就能切换，左右箭头只翻卡预览。「后台任务」按所选项目或工作树列出任务和终端。

在「音乐」里可以把本地歌曲、音频直链和网页公开的音源放进同一个播放队列。链接只在当前窗口保留。

在「设置 → 工程 → [子代理模型档位](docs/notes/implemented/subagent-model-tiers.md)」里，可以给 `explore` 和 `execute` 各配轻量、更强两档模型，分别设置推理强度。主代理按任务选档，续跑时沿用上次的模型和强度。

<p align="center">
  <img src="docs/assets/screenshot.png" width="760" alt="V2 工作台：左侧导航与项目目录、中间输入区、右侧用量看板">
</p>

更多用法见[用户手册](MANUAL.md)，版本变化见[更新日志](CHANGELOG.md)。

## 许可

本项目采用 [MIT 许可证](LICENSE)。

## 💙 致谢

RedSpace 的前身是本仓库早期的 RedCode。项目保留了上游 [OpenCode](https://github.com/anomalyco/opencode) 的代码、版权声明和贡献记录，感谢 OpenCode 的贡献者。

<p align="center">
  <img src="docs/assets/chi-portrait.webp" height="180" alt="项目看板娘「赤」">
</p>
