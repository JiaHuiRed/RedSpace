# 灵动岛的短时提醒和伙伴互动

状态　implemented · 2026-12-23

## 问题

用户可能一边听歌或写草稿，一边等另一个项目的回复。直接切换面板会打断当前操作，提醒一直展开又会遮挡对话。赤和赤豆也需要沿用[伙伴小屋的养成状态](2026-12-23-gui-v2-visual-polish.md)。

## 决策

[灵动岛](../../../../packages/app/src/gui-v2/workbench-activity-island.tsx)把短时提醒、待授权列表和用户打开的面板分开处理。

- 前台收到主会话的回复完成事件时，短暂显示会话标题。遇到新授权时优先提示授权。提醒持续 2.8 秒，原有歌词或会话按钮留在原位。鼠标移入后即可操作。
- 其他会话的新授权可以自动展开列表。鼠标进入或用户接手后停止自动收起。音乐模式或已有面板时保留原界面。授权数量随实际请求更新，重连补回的请求只更新数量。当前会话沿用对话内的授权入口。
- 展开时先显示外壳，再显示内容。收起时立即移除控件，只播放空壳回缩动画。系统开启减少动态效果时跳过动画。窄窗口把文字标签收为图标，保留数量和无障碍名称。

## 取舍与维护

[任务通知](../../../../packages/app/src/gui-v2/workspace-task-notifications.ts)复用全局事件订阅和会话查询。完成提醒遵循通知设置，忽略子会话、归档会话和出错后的空闲事件。开始下一轮、删除会话或断线会使尚未返回的旧结果失效。桌面系统通知和声音仍遵循原有设置。

[伙伴互动](../../../../packages/app/src/gui-v2/island-companions.tsx)读取现有会话状态和本机成长记录。孵化前显示当前温度对应的蛋，暂停养育、读档中或读档失败时收起互动。网页和未领养时可见两位来做客。摸摸只播放本地动作和对白，不请求模型，也不写入养成进度。

灵动岛常驻顶部，单独使用小尺寸透明图集以减少首次加载量。原图变动时，在仓库根目录保持帧顺序重新导出。

```sh
ffmpeg -i packages/app/public/pet/bean-duo.png -vframes 1 -vf scale=576:576:flags=lanczos -c:v libwebp -quality 86 -compression_level 6 packages/app/public/pet/bean-duo-island.webp
```

## 验证

[浏览器用例](../../../../packages/app/e2e/smoke/gui-v2-island-approvals.spec.ts)覆盖跨项目提醒、自动收回、草稿焦点、320px 按钮命中、伙伴对白和歌词恢复。[通知单测](../../../../packages/app/src/gui-v2/workspace-task-notifications.test.ts)覆盖失败、重连和事件到达顺序。使用本地测试接口在 Chromium 检查中英文与深浅背景，原生桌宠窗口独立运行。
