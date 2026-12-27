# ⚡ RedSpace

简体中文 · [English](README.en.md)

[![版本](https://badgen.net/badge/版本/1.3.8/blue)](CHANGELOG.md)
[![平台](https://badgen.net/badge/平台/Windows%2010%2F11/green)](https://github.com/JiaHuiRed/RedSpace)
[![TypeScript](https://badgen.net/badge/TypeScript/7.x/3178c6)](https://typescriptlang.org)
[![Bun](https://badgen.net/badge/Bun/1.4.5/fb6e19)](https://bun.sh)
[![许可证](https://badgen.net/badge/许可证/MIT/grey)](LICENSE)

RedSpace 是一个 AI 工作区。在 **Code** 里，你可以和编程搭档一起读代码、改文件、跑测试。想聊点别的，就切到 **Chat**，回伙伴小屋接着上次的话聊。

桌面工作台和终端共用一套执行引擎。你可以接入自己的云端账号或 API，也可以连接本机运行的模型。RedSpace 不附带模型额度。

<p align="center">
  <a href="docs/assets/screenshot.png"><img src="docs/assets/screenshot.png" width="920" alt="RedSpace 桌面工作台。左边是项目和工具，中间选择搭档、模型与工作树，右边查看用量，顶部切换会话。"></a>
</p>

<p align="center">
  <a href="#-安装与启动">安装与启动</a> · <a href="MANUAL.md">用户手册</a> · <a href="CHANGELOG.md">更新日志</a>
</p>

## 🖥 Code · 在项目里一起做事

> 把首页做成一个能直接打开的 HTML 原型，样式和脚本都写在同一个文件里。先别改正式页面。

在首页选好项目、搭档和模型，就可以发出第一句话。等 HTML 出现在「本轮产出」里，点开就能预览。对布局满意了，可以接着说「把这个布局用到首页，接上真实数据，再跑一遍相关测试」。

- **改之前**，选 Plan 先看方案，确认涉及哪些文件。准备动手时切到 RedMind，自己决定哪些操作需要授权。
- **进行中**，让子代理分头查代码、写测试。顶栏能看到哪些会话在工作、哪些在等你授权。想并行试两套方案，可以分别放在不同的 Git 工作树里。
- **改完后**，打开「最近修改」看搭档上一次改了哪些文件，逐行审查差异，把评论带回对话。接入 [WebQA](MANUAL.md#44-看网页直接在画面上说哪里要改) 后，还能在网页实况上框选问题，对照修改前后的画面。

想换个说法又保留刚改好的页面？在最后一条消息下点「编辑重发」，文件和输入框里的草稿都会保留。想保留讨论、撤掉某一轮的改动，就在那条消息下点「仅撤销文件」。

也可以把录屏交给搭档，问「旁白说到保存时，画面上哪个按钮变灰了？」在本地 Code 里选 GPT-6.3 Astra，默认由 FFmpeg 在本机提取原声和画面发给模型。使用 ChatGPT 订阅时，还可以选「Codex 云端」，单独确认后才上传整个视频。[听录音和看录屏](MANUAL.md#34-听录音和看录屏)

收尾时，若只有一项检查失败，且编译器把错误定位到本轮改过的文件，Code 主会话可以在权限范围内补改一次。文件内容变了才重跑失败项。你可以在「本轮验证」查看结果。若有一条能单独重跑的失败用例，空输入框里可能会出现重跑建议。按 `Tab` 只填入草稿，发不发由你决定。

Windows 10 22H2（19045）和 Windows 11 的 x64 桌面版内置[电脑操作](MANUAL.md#48-授权助手操作一个窗口)（实验）。点本机 Code 主会话输入框上方的显示器图标，选应用、核对窗口后点「授权此窗口」。在 Plan 模式下，再点同一图标，选「在窗口里找控件」，就能在本机搜索并标出按钮，自己动手点。这个查找过程不截图、不调用模型。让助手查看窗口时，截图和可见控件的名称可能发送给模型并存入会话，请先隐藏敏感内容。按 `Ctrl+Alt+F10` 暂停。

想在手机上接着看回复？在 Windows 桌面版打开「设置 → [局域网互联](docs/plans/lan-relay-v0.1.md)」，用同一可信局域网里的 Android 版 RedSpace Mobile 扫码，就能在选定的会话里读消息、发文字或中止任务。Code 主会话还可把[源码读取审批](docs/plans/lan-relay-v0.2.md)委托给一台手机 5 分钟，每次读取单独决定。命令、写入和电脑操作仍在电脑上审批。

读代码时可以直接在工作区检索源码、符号定义和引用，不用先建索引。长 PDF 可以指定页码，比如「只看第 12 到 15 页的接口说明」，每次最多读 10 页。经常做的事可以写成[技能](MANUAL.md#92-写一个自己的技能)，操作浏览器等任务可以按需[接入 MCP 服务](MANUAL.md#94-接入-mcp-服务)。首页能按模型查看用量，想知道一段对话的上下文花在了哪里，可以展开[上下文构成](MANUAL.md#63-看懂上下文和花费)。

想查内存花在哪儿？打开「飞行记录仪 → 运行状态」，可以查看服务器内存、后台任务和本机桌面进程。Windows 上还能对比两次采样，看看这次多了哪些进程、少了哪些。

习惯用终端的话，可以直接用 `@` 选文件、用 `!` 跑命令、用 `/background` 看后台活动。[终端命令速查](MANUAL.md#8-终端与命令)

## 💬 Chat · 回到伙伴小屋

> 叫我小林吧。今天想和你聊聊我在写的故事，先听我讲完，别急着帮我改。

每位伙伴都有自己的名字、说话方式、日记和长期记忆。新开一条会话，还是熟悉的那位伙伴。伙伴的日记和项目里的工程记忆分开保存。

聊到故事里的角色，接好[生图服务](MANUAL.md#33-生图与改图)就可以请伙伴画出来，再接着改图。在桌面上，还能为伙伴开启[梦境日记](MANUAL.md#53-梦境日记与微信)，或把这段对话接到微信上。

工作或聊天时，想听歌就打开侧栏的「音乐」，选本地目录或贴一条音频链接。还可以换上喜欢的壁纸，到「设置 → 通用」请出桌宠「赤」和「赤豆」：她们会住进伙伴小屋，在灵动岛陪你工作，闲时一起回顾最近任务，或留一张晚安纸条。点桌面侧栏里「音乐」下方的赤豆，就能翻开小本子，看成长进度和来信。

## 🚀 安装与启动

### 从源码启动

Windows 10/11 下准备好 Git、Node.js 24 和 [Bun](https://bun.sh)。Bun 版本见 [package.json](package.json) 的 `packageManager`。

```powershell
git clone https://github.com/JiaHuiRed/RedSpace.git
cd RedSpace
bun install
```

在仓库根目录选一个入口。

| 界面       | 启动命令              | 第一次使用                                                                      |
| ---------- | --------------------- | ------------------------------------------------------------------------------- |
| 桌面工作台 | `bun run dev:desktop` | 打开「设置 → 提供商」连接模型，再选「工作区」打开文件夹，或选「伙伴」新建伙伴。 |
| 终端 TUI   | `bun dev`             | 用 `/connect` 接入提供商，`/models` 选择模型，`/code` 选项目，`/chat` 选伙伴。  |

想让搭档在这个项目里接着上次的工作？首次运行 `bun dev "项目绝对路径" --partner` 启用[同行](MANUAL.md#47-自定义-code-搭档)。项目决定和进度由搭档共享，各自的经历分开保存。老项目可以先沿用旧索引，整理好交接后，新会话就读新稿。

界面支持中文和英文。终端以交互式 TUI 为主，脚本可通过 SDK 或 HTTP API 连接服务。

### Windows 安装包

如果 [Releases](https://github.com/JiaHuiRed/RedSpace/releases) 的附件中有 `RedSpace-Setup-<版本>-win-x64.exe`，可以直接下载安装，无需配置开发环境。安装版使用 `%USERPROFILE%\.redspace`，源码版使用 `%USERPROFILE%\.redcode`，两边的配置和会话各自独立。

[接入模型](MANUAL.md#21-添加-ai-模型) · [使用本地模型](MANUAL.md#32-本地模型-ollama) · [设置权限](MANUAL.md#72-权限门控) · [自定义搭档](MANUAL.md#47-自定义-code-搭档)

## 许可

本项目采用 [MIT 许可证](LICENSE)。

## 💙 致谢

RedSpace 的前身是本仓库早期的 RedCode。项目保留了上游 [OpenCode](https://github.com/anomalyco/opencode) 的代码、版权声明和贡献记录，感谢 OpenCode 的贡献者。

<p align="center">
  <img src="docs/assets/chi-portrait.webp" height="180" alt="项目看板娘「赤」">
</p>
