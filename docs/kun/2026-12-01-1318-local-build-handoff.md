# Code 交付：从「本轮成果」找到本地试玩包

状态：提案，未运行导出或 Windows 界面。源码基线：`9cad47d`。

Code 说「打包完成」之后，审阅者应该能从那一轮找到**这次**的包，而不用重翻终端，或者在两个同名 EXE 里猜。先用一份现有成果卡能打开的交接单验证这条路。能顺畅走通就别新增产物系统。

## 现状

[本轮成果的归集](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/packages/app/src/pages/session/turn-deliverables.ts#L22-L96)只接受同一轮已完成的 `write`、`edit`、`apply_patch` 和 `image` 所提供的文件记录；[设计文档](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/docs/notes/implemented/feature/2026-11-16-turn-deliverables.md)明确不解析终端输出，也不扫描目录。因此，Godot 命令导出的 EXE 不会自动变成一张卡。「卡能打开一份交接单」也不代表 EXE 还在，或已经启动过。

[点击成果](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/packages/app/src/pages/session/message-timeline.tsx#L2057-L2069)把工作区相对路径送给现有文件查看入口；[桌面接口](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/packages/app/src/context/platform.tsx#L67-L75)已经区分预览、打开与在文件管理器中定位。先试这两个入口能否让人从交接单找到正确文件，不增加终端回捞、瀑布式预加载或新列表。

## 从上游借什么

[OpenHands 的文件交付接口](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/workspace/remote/base.py#L208-L224)在远端下载时显式传递源和目标。这里借的是**用完整路径交接**，不借上传、下载或副本管理。同一台电脑上的 RedSpace 和构建目录，不需要把二进制再搬一遍。

## 最小实验

1. 在一次性 Godot 工作区，用已配置的 Windows 导出预设和一个新的输出目录，按[官方命令行用法](https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html)导出，例如 `builds/review-02/Demo.exe`。保留 `builds/review-01/Demo.exe` 作为同名干扰项。核对退出状态、新目录里的完整启动文件及预设要求的伴随文件。若没有真正开到游戏画面，只写「已导出，未启动」，不要写「试玩通过」。
2. 用现有 `write` 在同一轮写唯一文件 `handoffs/review-02.md`，只记产物目录、确切入口、构建标识（例如源码提交）和做过的检查。给新交接单用新文件名，避免重开旧轮时读到被覆盖的说明。切走再回到该轮，从「本轮成果」打开交接单。让一个不知道文件位置的审阅者用现有文件界面或资源管理器找入口，记录是否走到了 `review-02`，以及是否必须翻终端。需要试玩时由审阅者手动启动。
3. 若现有界面找文件费劲，才试一个小入口：在已经定位到工作区内具体文件的视图里复用桌面 `revealPath`，显式跳到该文件。不从终端日志猜路径，不把同名另一份当后备，不自动运行。对已经移走的目标，应提示找不到，不能打开旧包或工作区根目录冒充成功。

**停手条件：** 重开旧轮仍能看出构建身份，审阅者未翻日志、未打开同名旧包，就留下交接写法，不改产品。只有实际发现定位问题，才补一条「同名两目录 + 目标缺失」的定向回归。无需新增模型提示、产物库或发布流程。
