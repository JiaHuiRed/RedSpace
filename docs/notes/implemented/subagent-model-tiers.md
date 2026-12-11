# Explore / Execute 模型档位

在 GUI V2「设置 → 工程 → 子代理模型档位」为两个角色分别选择轻量、更强模型。也可在 RedSpace 配置中写入：

```json
{
  "subagent_models": {
    "explore": { "light": "fast-provider/fast-model", "strong": "other-provider/deep-model" },
    "execute": { "light": "fast-provider/fast-model", "strong": "other-provider/deep-model" }
  }
}
```

这里的 ID 是示例。每个角色独立配置，未配置时沿用原有模型。主代理派发新任务时可传 `model_tier: "light" | "strong"`，省略用轻量档。续跑保留该任务最近用过的模型。两档只决定模型，不改变工具权限、隔离方式或角色。

仅当新任务首次请求明确报额度耗尽、尚未产生输出或任何工具步骤时，才切到另一档一次。两档供应商相同则不自动切，以免重复撞额度；不同供应商若实际共用同一账户额度，请不要把它们当作独立备选。后台面板显示实际模型与切换原因。

前台和后台使用相同的换档条件。OpenCode Go 订阅额度或 OpenCode 免费额度耗尽时，当次请求立即结束。普通短期限流仍在原模型重试。TUI 在父会话本轮的侧栏显示成功接手的模型，新一轮用户输入会收起提示。恢复继承只影响新派发，已存在的 execute 任务按子会话里保存的模型续跑。
