# Explore / Execute 模型档位

在 GUI V2「设置 → 工程 → 子代理模型档位」为两个角色分别选择轻量、更强模型和推理强度。工程页复用输入框的可见模型目录、供应商菜单和强度滑杆，不提供管理和连接入口。搜索可跨供应商匹配名称和 ID；浏览供应商不会提交选择，也不改主会话最近使用的模型。每个角色单独保存。也可在 RedSpace 配置中写入：

```json
{
  "subagent_models": {
    "explore": { "light": "fast-provider/fast-model", "strong": "other-provider/deep-model" },
    "execute": {
      "light": "fast-provider/fast-model",
      "light_variant": "low",
      "strong": "other-provider/deep-model",
      "strong_variant": "high"
    }
  }
}
```

这里的 ID 和强度是示例，以模型实际提供的档位为准。主代理派发新任务时可传 `model_tier: "light" | "strong"`，省略用轻量档。换档使用目标模型自己的强度，续跑保留该任务的模型与强度。工具权限、隔离方式和角色不变。

`light_variant` 和 `strong_variant` 可省略，未指定时沿用既有代理规则。主动选择「模型默认」写入 `"default"`，与省略不同。每个角色的两档作为完整配置一起替换，防止换模型后从旧配置或低优先级文件合并回不再适用的强度；另一角色的配置不受影响。恢复继承写入该角色的 `"inherit"`。

仅当新任务首次请求明确报额度耗尽、尚未产生输出或任何工具步骤时，才切到另一档一次。两档供应商相同则不自动切，以免重复撞额度；不同供应商若实际共用同一账户额度，请不要把它们当作独立备选。后台面板显示实际模型与切换原因。

前台和后台使用相同的换档条件。OpenCode Go 订阅额度或 OpenCode 免费额度耗尽时，当次请求立即结束。普通短期限流仍在原模型重试。TUI 在父会话本轮的侧栏显示成功接手的模型，新一轮用户输入会收起提示。恢复继承只影响新派发，已存在的 execute 任务按子会话里保存的模型续跑。
