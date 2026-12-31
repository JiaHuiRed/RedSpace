# ⚡ RedSpace

[简体中文](README.md) · English

[![Version](https://badgen.net/badge/Version/1.4.4/blue)](CHANGELOG.md)
[![Platform](https://badgen.net/badge/Platform/Windows%2010%2F11/green)](https://github.com/JiaHuiRed/RedSpace)
[![TypeScript](https://badgen.net/badge/TypeScript/7.x/3178c6)](https://typescriptlang.org)
[![Bun](https://badgen.net/badge/Bun/1.4.5/fb6e19)](https://bun.sh)
[![License](https://badgen.net/badge/License/MIT/grey)](LICENSE)

Open RedSpace to pick up your daily conversation or choose a workspace to read code, edit files, and run tests. The desktop app and terminal share an engine. Connect your own model account or API, or run a model locally.

- **Code**: Ask the AI to read code, edit files, and run tests in your project. You decide which actions need approval; skills load on demand, and large tasks can go to subagents or run in the background. It can search workspace sources, symbol definitions, and references directly without building an index first. The desktop workbench shows the file tree, the current session's changes, and what is occupying the context.
- **Chat**: Talk with a companion backed by a fixed Soul. Identity, tone, and forms of address live in the Soul file; long-term memories are kept per companion and stay out of Code's project memory.

## 🚀 Install

### Windows installer

Download `RedSpace-Setup-<version>-win-x64.exe` for the release you want from [Releases](https://github.com/JiaHuiRed/RedSpace/releases). After installing, open Settings → Providers to connect a model, then select **Workspace** below the composer to open a project folder.

The Windows release keeps configuration, Souls, skills, memory, and sessions in `%USERPROFILE%\.redspace`. Store keys locally in `redspace.local.jsonc`. Source builds use `%USERPROFILE%\.redcode` and `redcode.local.jsonc`. Keep keys out of Git and sync services.

### From source

Source development on Windows 10 or 11 needs Git, Node.js 24, and Bun 1.4.5. Windows build scripts check the version and build the application. Run `script/sync-home.bat` separately to update built-in resources in your development profile. Back up local edits to built-in files before syncing.

```bash
git clone https://github.com/JiaHuiRed/RedSpace.git
cd RedSpace
bun install
```

From the repository root, pick an entry point:

| Interface      | Command               |
| -------------- | --------------------- |
| Terminal (TUI) | `bun dev`             |
| Desktop (GUI)  | `bun run dev:desktop` |

Your first Code session in a workspace automatically opens or creates its [RedSpace.md](MANUAL.md#47-自定义-code-搭档). You and your workspace partner can edit the whole note. Each new session reads the opening for names and working preferences, then recalls relevant topics under `## 技术交接` as needed.

**Upgrading from an earlier version?** Starting with 1.4.4, identical inline attachments can share one stored copy. Older servers cannot read these references. Make a full backup before upgrading and restore it if you roll back. In **Settings → [Storage](MANUAL.md#74-查看存储空间和整理历史附件)**, you can scan older attachments for duplicates. Nothing is merged until you confirm.

Existing sessions keep their original identity. To carry a familiar voice and working habits into new Code sessions, copy the parts you want from the old Soul into the opening of the workspace note before starting a new session. [Where to find older files](docs/plans/2026-12-28-workspace-partner-v2-handoff.md#2-本地档案和旧项目)

The interface supports English and Chinese. Use the interactive TUI in a terminal or the SDK or HTTP API for scripts.

Before your first conversation, [configure a model](MANUAL.md#21-添加-ai-模型) (manual in Chinese). RedSpace does not include model credits.

## 🖥 Desktop workbench

Chat and projects share the same Home screen. Select **Workspace** below the composer to choose a project and branch, or **Chat** to return to your daily conversation. Each working directory and your daily chat keep separate drafts and attachments.

On Windows, right-click the [RedSpace tray icon](docs/notes/implemented/feature/2026-12-29-daily-handoff.md) to add text, a screenshot, or a file to your Chat draft. Pick a PPTX and ask, “On slide 5, change 100 tons to 118 tons and save a copy.” Your companion can also read Word comments, check Excel formulas, and [make targeted edits](docs/notes/implemented/feature/2026-12-29-office-edit.md) without overwriting the original.

Try “Remind me to send my weekly report every Friday at 4 pm.” Check the time and time zone below the message, then open the reminder to adjust or pause it.

In Chat on Windows, with an audio-capable GPT-6.3 Astra or Fast model, record a message to preview the original audio or review the local transcript before sending. Sent voice messages can be played back from the conversation history.

In a project, you can review sessions and usage, inspect the file tree and diffs, or preview HTML alongside your conversation.

In a local desktop Code session, open [**Web preview**](MANUAL.md#44-看网页直接在画面上说哪里要改) in the sidebar and pick a local address from the terminal output. Right-click an element to add its details to your draft. With WebQA connected, choose **Allow WebQA** to let the assistant inspect and operate that same page, including signed-in content. Choose **Take over** to stop sharing.

The workbench also works from the keyboard: press `Ctrl+Shift+P` for the command palette, `Ctrl+'` to search providers or models, or `Ctrl+Shift+K` to search the transcript. Arrow keys move through sessions and turns, and `Ctrl+Alt+N` opens a new draft in the current project. Pin up to four frequently used projects in the sidebar, or click the plus beside a project to prepare its draft. Question and approval cards accept keyboard input while keeping explicit confirmation.

While tests run, open [**Side chat**](MANUAL.md#24-在主会话旁侧聊) to continue the conversation from Home. Ask “How far along are we?” and your companion can check the workspace session you had open when you sent the question. For a separate discussion, select a passage and open a **Temporary** tab.

Open **Latest edits** to review the last set of files the agent changed. **Edit & resend** on your last message keeps your files and draft intact. To undo a turn’s changes without losing the conversation, choose **Undo files** on that message.

For a long PDF, ask for just the pages you need, for example, “Check the API details on pages 12–15.” RedSpace can read up to 10 pages at a time.

With GPT-6.3 Astra in a local Code session, you can [ask about a recording](MANUAL.md#34-听录音和看录屏): “Which button turned gray when the narrator said ‘save’?” By default, FFmpeg extracts audio and sampled frames locally and sends them to the model. With a ChatGPT subscription, you can choose **Codex Cloud** instead. Uploading the entire video requires separate confirmation.

If just one check fails and the compiler points to a file edited during that turn, a main Code session can try one fix within its existing permissions. It reruns only the failed check, and only if the file contents changed. You can review the results in the verification panel.

If one failing test can run on its own, the empty composer may suggest rerunning it. Press `Tab` to put the suggestion in your draft. You decide when to send it.

The x64 desktop app includes experimental [Computer Use](MANUAL.md#48-授权助手操作一个窗口) on Windows 10 22H2 (19045) and Windows 11. In a main Code session on the built-in local service, click the monitor icon above the composer, select an app and a window, then click **Allow access**. In Plan mode, open the same panel and choose **Find a control in the window** to highlight a button and click it yourself. This local search takes no screenshots and makes no model calls. Hide sensitive content before asking the assistant to inspect the window: screenshots and visible control names may be sent to the model and saved in the conversation. Press `Ctrl+Alt+F10` to pause.

To follow a session on your phone, open **Settings → [LAN relay](docs/plans/lan-relay-v0.1.md)** on Windows and scan the QR code with RedSpace Mobile for Android on the same trusted network. You can read replies, send text, or stop a task in the selected session. In a top-level Code session, you can also [delegate source read approvals](docs/plans/lan-relay-v0.2.md) to one phone for five minutes. You decide each request separately. Commands, edits, and desktop control still need approval on the computer.

When working across projects, you can see up to four session cards at once. Click any card to switch sessions, or use the arrows to preview without switching. **Background tasks** lists tasks and terminals for the selected project or worktree.

If responses stream quickly but a step takes a long time, click the context ring to compare [estimated generation speed, tool time, and total step time](MANUAL.md#63-看懂上下文和花费). The agent can keep working while tests run in the background. Once a command exits, its status travels with the next request in that turn.

Open **Flight recorder → Runtime** to check server memory, background jobs, and local desktop processes. On Windows, compare two snapshots to see which processes appeared or disappeared. If [cache hits suddenly drop to zero](docs/notes/implemented/feature/2026-11-26-flight-recorder.md#缓存突降怎么查), switch to **Actual requests** to check for retries and changes to the outbound endpoint or session headers. When OpenAI returns a cache comparison, the request details also show any reported reason for a miss.

Open **办公室** (Office) in the top bar to play Gomoku or read the interactive story *开门以前*. Choose **自由开篇** to start your own story and let the default model write the next page. Bookmarks and games last only for the current connection and stay out of chat history and companion memory.

In **Music**, you can queue local tracks, direct audio links, and public audio from web pages together. Links stay in the current window only. Pick a wallpaper, or adopt the desktop pets from **Settings → General**: they move into the companion cottage, join you on the activity island, revisit recent tasks together, and leave good-night letters. Click the puppy below **Music** in the desktop sidebar to open the notebook, track growth, and read letters.

In Settings → Engineering → [Subagent model tiers](docs/notes/implemented/subagent-model-tiers.md), set the model and reasoning effort for each tier. `explore` offers Light and Strong. For `execute`, the main agent generally picks Standard when the approach is clear, even across modules. It can choose Complex directly for a difficult problem. Resumed tasks keep their previous model and effort.

<p align="center">
  <img src="docs/assets/screenshot.png" width="760" alt="V2 workbench with navigation and project folders, the composer, and the usage dashboard">
</p>

See the [user manual](MANUAL.md) for more ways to use RedSpace, and the [changelog](CHANGELOG.md) for release notes. Both are in Chinese.

## License

RedSpace uses the [MIT License](LICENSE).

## 💙 Acknowledgments

RedSpace was previously named RedCode in this repository. It retains code, copyright notices, and commit history from [OpenCode](https://github.com/anomalyco/opencode). Thank you to the OpenCode contributors.

<p align="center">
  <img src="docs/assets/chi-portrait.webp" height="180" alt="Chi, the project mascot">
</p>
