# Code 首页：切换工作区后找回未发送草稿

状态：提案，未改代码。源码基线：`9f717bf`。

在 A 工作区写了一半，临时去 B 查东西，再点回 A。最省事的结果是原草稿就在输入框里，重启后也能按同一路径找回。**先验这条路；能顺手找回就不加功能。**

## 已有实现与缺口

- [首页选区和编辑器目录](https://github.com/JiaHuiRed/RedSpace/blob/9f717bff76ce730bd6319add81a69cfa01d15c5b/packages/app/src/pages/home.tsx#L111-L128)决定当前 composer scope；[点项目行](https://github.com/JiaHuiRed/RedSpace/blob/9f717bff76ce730bd6319add81a69cfa01d15c5b/packages/app/src/pages/home.tsx#L666-L686)会选中项目，鼠标或键盘触发后尝试把焦点还给重新排列的同一行。项目行现有头像、名称和状态，没有显示未发草稿。
- [HomeCompose](https://github.com/JiaHuiRed/RedSpace/blob/9f717bff76ce730bd6319add81a69cfa01d15c5b/packages/app/src/pages/home-compose.tsx#L23-L33)把目录交给会话 scope；[草稿持久化](https://github.com/JiaHuiRed/RedSpace/blob/9f717bff76ce730bd6319add81a69cfa01d15c5b/packages/app/src/context/prompt.tsx#L190-L235)按目录和可选会话 ID 取键，文本和附件分别存。切换首页所选工作区，与在当前输入框选择往哪个 worktree 发送，是两件不同的事，不能顺手合并。现有[关联工作树用例](https://github.com/JiaHuiRed/RedSpace/blob/9f717bff76ce730bd6319add81a69cfa01d15c5b/packages/app/e2e/smoke/code-home.spec.ts#L134-L173)从预填的浏览器存储和已知 URL 进入，另有[工作区搜索与 Skill Deck 用例](https://github.com/JiaHuiRed/RedSpace/blob/9f717bff76ce730bd6319add81a69cfa01d15c5b/packages/app/e2e/smoke/code-home.spec.ts#L306-L367)。它们没有代替一次从空输入框开始的可见导航与桌面重开。尚未实测，也没有证据表明这里会丢稿。

## 对照 OpenCode

[OpenCode 已合并的 Inbox 改动](https://github.com/anomalyco/opencode/pull/65525)补上了一个具体缺口：草稿有独立 tab ID，文本仍在存储里，Inbox 却没有入口回去。它加了 Drafts 分组。RedSpace 当前首页的目录草稿已经有工作区行可返回。值得借的是**从界面能否找回**这条验收，不是独立草稿 ID、全量列表和启动时逐项加载。

## 一次验收，按观察决定是否改

同一个桌面构建和独立测试配置，准备两个已登记工作区，不连付费模型，不预填草稿存储。

1. 在 Code 首页用可见入口点 A，输入「A：只检查文档链接」，不发。点 B，确认没有 A 的文本，再输入「B：核对构建产物」，同样不发。由侧边栏或「全部工作区」依次回 A、B，检查两份文本各归原处。不要手改 URL 或用开发者工具跳转。
2. 从托盘完全退出，确认桌面与 sidecar 已停止，再用同一配置重开。仍只用可见入口找到 A、B，验证原文；把「找不到返回路径」和「进入正确工作区但没有内容」分开记。全过程不点发送。
3. 若文本完好，但使用者不知道哪一行有草稿，优先在既有行或展开搜索结果给一个简短的「有草稿」提示；只消费已加载范围内的文本有无，不显示内容，不为全量装饰拉起其他工作区或读取附件。若走到正确行仍读错或读空，先比较切换前后的目录键与持久化就绪时机，只修第一个偏差。别用提示掩盖存储问题。

**停手条件：** 两份草稿换区和重开都能从现有入口直接找回，就记下结果并停。只有发现可重复失败才补一条对应的回归；不改存储格式，不加草稿中心，不增加模型请求。仍遵守[首页按需加载工作区的边界](https://github.com/JiaHuiRed/RedSpace/blob/9f717bff76ce730bd6319add81a69cfa01d15c5b/packages/app/src/pages/home.tsx#L130-L145)。
