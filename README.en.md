# ⚡ RedSpace

[简体中文](README.md) · English

[![Version](https://badgen.net/badge/Version/1.1.2/blue)](CHANGELOG.md)
[![Platform](https://badgen.net/badge/Platform/Windows%2010%2F11/green)](https://github.com/JiaHuiRed/RedCode)
[![TypeScript](https://badgen.net/badge/TypeScript/7.x/3178c6)](https://typescriptlang.org)
[![Bun](https://badgen.net/badge/Bun/1.3.x/fb6e19)](https://bun.sh)
[![License](https://badgen.net/badge/License/MIT/grey)](LICENSE)

RedSpace is an AI workspace for the terminal and desktop. You can connect it to a model provider of your choice or use a local model.

- **Code**: Ask the AI to explain code, edit files, or run tests in your project. You choose which actions need approval and can insert commands into your draft from the Skills menu. In the desktop workbench, you can review changes and open the current session’s execution history.
- **Chat**: Talk with an AI companion that has its own personality and memory. It can remember your preferences across conversations and use tools when you need a hand.

## 🚀 Install and run

### Windows x64 installer

When a release is available, download `RedSpace-Setup-<version>-win-x64.exe` from its assets. Open the installed app, connect a model under Settings → Providers and select a project folder in Code. Soul and Chat companions are optional. [GitHub Releases](https://github.com/JiaHuiRed/RedSpace/releases)

The installer uses `%USERPROFILE%\.redspace` for your profile. When there is a durable preference or project decision to record, the built-in memory skill can create the user’s `MEMORY.md` or the project's `.redspace/MEMORY.md`. Writing to the user directory may prompt for permission.

### From source

For source development on Windows 10 or 11, install Git, Node.js 24 and Bun.

```bash
git clone https://github.com/JiaHuiRed/RedSpace.git
cd RedSpace
bun install
```

From the repository root, run the command for the interface you want:

| Interface      | Command               |
| -------------- | --------------------- |
| Terminal (TUI) | `bun dev`             |
| Desktop (GUI)  | `bun run dev:desktop` |

**New workbench:** The desktop app opens the new workbench by default: start a conversation from Home, see usage and sessions that need your attention, and open HTML output or a subagent beside the conversation. See the [migration checklist](docs/plans/2026-12-04-gui-v2.md) for what has moved and what remains before the old interface is retired.

Before your first conversation, [configure a model](MANUAL.md#21-添加-ai-模型) (instructions in Chinese). RedSpace does not include model credits. If you use an API key, keep it in `~/.redcode/redcode.local.jsonc` on your machine and out of Git.

<p align="center">
  <img src="docs/assets/screenshot.png" width="760" alt="Desktop workspace with the file tree, message input, and context dashboard">
</p>

See the [user manual](MANUAL.md) for more ways to use RedSpace, or the [changelog](CHANGELOG.md) for release notes. Both are in Chinese.

## License

RedSpace uses the [MIT License](LICENSE).

## 💙 Acknowledgments

RedSpace was previously named RedCode in this repository. It retains code, copyright notices, and commit history from [OpenCode](https://github.com/anomalyco/opencode). Thank you to the OpenCode contributors.

<p align="center">
  <img src="docs/assets/chi-portrait.webp" height="180" alt="Chi, the project mascot">
</p>
