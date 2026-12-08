# ⚡ RedSpace

简体中文 · [English](README.en.md)

[![版本](https://badgen.net/badge/版本/1.1.2/blue)](CHANGELOG.md)
[![平台](https://badgen.net/badge/平台/Windows%2010%2F11/green)](https://github.com/JiaHuiRed/RedCode)
[![TypeScript](https://badgen.net/badge/TypeScript/7.x/3178c6)](https://typescriptlang.org)
[![Bun](https://badgen.net/badge/Bun/1.3.x/fb6e19)](https://bun.sh)
[![许可证](https://badgen.net/badge/许可证/MIT/grey)](LICENSE)

RedSpace 是一个 AI 工作区，终端和桌面都能用。可以接入自己的模型服务，也可以连接本地模型。

- **Code**：在项目里让 AI 解释代码、修改文件或运行测试。你可以设置哪些操作需要先确认，从「技能」菜单将命令插入草稿，在桌面工作台查看具体改动和当前会话的执行记录。
- **Chat**：和有自己性格的 AI 伙伴交谈。它可以记住你在以往对话里提过的偏好，也能按需调用工具。

## 🚀 安装与启动

### Windows x64 安装版

发行后，在对应版本的 Assets 中下载 `RedSpace-Setup-<版本>-win-x64.exe`。安装并打开 RedSpace，在「设置 → 提供商」连接模型，然后在 Code 中选择项目文件夹。Soul 和聊天伙伴都可以以后再设置。[GitHub Releases](https://github.com/JiaHuiRed/RedSpace/releases)

用户配置保存在 `%USERPROFILE%\.redspace`。有值得保留的内容时，内置 memory Skill 可创建用户目录下的 `MEMORY.md` 或项目的 `.redspace/MEMORY.md`。首次写入用户目录可能需要确认权限。

### 从源码启动

Windows 10/11 的开发环境需要 Git、Node.js 24 和 Bun。

```bash
git clone https://github.com/JiaHuiRed/RedSpace.git
cd RedSpace
bun install
```

装好依赖后，在仓库根目录任选一个入口：

| 界面        | 启动命令              |
| ----------- | --------------------- |
| 终端（TUI） | `bun dev`             |
| 桌面（GUI） | `bun run dev:desktop` |

**新工作台**：桌面默认打开新工作台——首页就能写第一句话、看用量和待办会话，网页产物和子任务在主对话右边打开。工作台的迁移记录见[工作台账本](docs/plans/2026-12-04-gui-v2.md)。

首次对话前，按手册[添加 AI 模型](MANUAL.md#21-添加-ai-模型)。RedSpace 不附带模型服务额度。如果用 API 密钥，把它放在本机的 `~/.redcode/redcode.local.jsonc`，不要提交到 Git。

<p align="center">
  <img src="docs/assets/screenshot.png" width="760" alt="桌面工作台的文件树、输入区与上下文看板">
</p>

更多用法见[用户手册](MANUAL.md)，各版本的变化见[更新日志](CHANGELOG.md)。

## 许可

本项目采用 [MIT 许可证](LICENSE)。

## 💙 致谢

RedSpace 的前身是本仓库早期的 RedCode。项目保留了上游 [OpenCode](https://github.com/anomalyco/opencode) 的代码、版权声明和贡献记录，感谢 OpenCode 的贡献者。

<p align="center">
  <img src="docs/assets/chi-portrait.webp" height="180" alt="项目看板娘「赤」">
</p>
