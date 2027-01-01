# ⚡ RedSpace

[简体中文](README.md) · English

[![Version](https://badgen.net/badge/Version/1.4.7/blue)](CHANGELOG.md)
[![Platform](https://badgen.net/badge/Platform/Windows%2010%2F11/green)](https://github.com/JiaHuiRed/RedSpace)
[![License](https://badgen.net/badge/License/MIT/grey)](LICENSE)

**RedSpace is an open-source AI coding workbench for Windows.** Connect a cloud or local model of your choice. From the desktop or terminal, your AI coding partner can work directly in your project to track down bugs, implement features, and run tests.

**Keep each session focused on one task. Keep what you learn with the project.** Review the diff alongside the test output, then record decisions and their rationale in the workspace notes. In a new session, your partner can look up why you made a change.

[Quick start](#quick-start) · [User manual (Chinese)](MANUAL.md) · [Development and integrations](#development-and-integrations) · [Changelog (Chinese)](CHANGELOG.md)

<p align="center">
  <a href="docs/assets/screenshot.en.png"><img src="docs/assets/screenshot.en.png" width="920" alt="RedSpace desktop example: fixing a CSV export that turned a quantity of 0 into 1. The changed files and four passing tests appear on the left, with the code diff on the right."></a>
</p>

## Quick start

1. **Install RedSpace.** On Windows 10 or 11, download and run `RedSpace-Setup-<version>-win-x64.exe` from [Releases](https://github.com/JiaHuiRed/RedSpace/releases). If only source archives are available, follow the instructions below.
2. **Connect a model.** Open **Settings → Providers → Connect** and sign in or enter your API key. You can also use a [local model](MANUAL.md#32-本地模型-ollama). RedSpace doesn’t include model credits.
3. **Open a project.** On the home screen, choose **Workspace → Open folder** and select your project directory. Click the model name in the composer to pick a model.

<details>
<summary>Run the desktop app or terminal interface from source</summary>

Install Git, Node.js 24, and [Bun](https://bun.sh). Use the Bun version listed in the `packageManager` field of [package.json](package.json).

```powershell
git clone https://github.com/JiaHuiRed/RedSpace.git
cd RedSpace
bun install
bun run dev:desktop
```

For the terminal interface (TUI), replace the last line with `bun dev`. Use `/connect` to connect a provider, `/models` to choose a model, and `/code` to open a project. [Terminal commands](MANUAL.md#8-终端与命令)

The installed desktop app and source builds use [separate data directories](MANUAL.md#启动后发生了什么), each with its own settings and sessions.

</details>

To get your bearings in an unfamiliar project, select **Plan** and try:

> Find the entry point and walk me through the startup sequence. Show me the key files and line numbers, and tell me which tests to run if I change this code.

Once you’ve decided what to change, switch to **RedMind** to make and verify the edits. You can [choose which actions require approval](MANUAL.md#72-权限门控).

## Working in a project

**Run tasks in parallel.** Ask [subagents](MANUAL.md#45-任务跑着的时候) to trace calls, implement changes, or review code. To try two approaches at once, isolate them in separate [Git worktrees](MANUAL.md#41-选项目和工作树). Builds and tests can run in the background.

**Review the results.** On the desktop, inspect a single turn’s patch or [review the entire branch](MANUAL.md#43-看源码审差异写评论). Leave comments on specific lines and trace test results back to the original output. For web projects, annotate a [local preview](MANUAL.md#44-看网页直接在画面上说哪里要改) and compare the page before and after a change.

**Keep project knowledge across sessions.** Each workspace has a [RedSpace.md](MANUAL.md#47-自定义-code-搭档) file you and your partner maintain together. New sessions read your working agreements at the top and look up technical notes as needed. In the example above, the rule worth keeping is that zero is a valid quantity. Only a missing value should default to one.

**Find an earlier conversation.** Remember a phrase but not the session? Press `Ctrl+K` in a Code workspace and select **Workspace** to search messages in the current directory, including archived sessions. Click a result to jump to the original message or drag an excerpt into your draft. You can still search and resume sessions after [moving older content into separate volumes](MANUAL.md#历史分卷).

**Track usage and data sharing.** Inspect [context usage, cache hits, and costs](MANUAL.md#63-看懂上下文和花费) and set an automatic compaction threshold for each model. With a local server, sessions and settings stay on your computer. When you use a cloud model, the messages, code, and tool output in each request [go to the provider you choose](MANUAL.md#101-哪些内容会离开本机).

While the tests run, open [Side chat](MANUAL.md#24-在主会话旁侧聊) to pick up this morning’s conversation with a [companion](MANUAL.md#51-认识一位伙伴), even if you’ve switched projects. You choose each companion’s name and personality, and each has a journal and long-term memories of their own. If you have two companions, open **Us three**, share a screenshot, and see what they have to say to each other. In [RedMind](MANUAL.md#72-权限门控), your companion can look up release notes in another project you’ve worked on in Code without switching workspaces.

## Development and integrations

The desktop and terminal interfaces share the [same engine](packages/redspace/src/). The [desktop app](packages/desktop/src/) runs the [SolidJS interface](packages/app/src/) in Electron. See the [engineering notes](docs/README.md) for design decisions and verification records.

- **Extend the workbench.** Write [skills](MANUAL.md#92-写一个自己的技能) for repeatable workflows and connect external tools through [MCP](MANUAL.md#94-接入-mcp-服务).
- **Build an integration.** Use the [TypeScript SDK](packages/sdk/js/) or [HTTP API](packages/sdk/openapi.json) to create sessions, submit tasks, and read results.

## License and acknowledgments

RedSpace, formerly RedCode, is available under the [MIT License](LICENSE).

Thank you to the [OpenCode](https://github.com/anomalyco/opencode) contributors. RedSpace builds on their work as an independently maintained project and preserves the original copyright notices and contribution history.

<p align="center">
  <img src="docs/assets/chi-portrait.webp" height="180" alt="Chi, the RedSpace mascot">
</p>
