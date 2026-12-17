---
name: goal-automation
description: 大型多步任务可建议用 /goal 固定目标，由用户决定是否启用。测试先行见 tdd-flow。
---

# Goal Automation

Use /goal to keep a substantial task aligned with its intended outcome. Suggest it once per session when at least two of these signals apply:

- The task will likely span more than 3–4 turns.
- It touches multiple files or discrete implementation steps.
- The completion condition is clear.
- The user requests implementation, building, refactoring, fixing, adding, redesigning, or migration.

Use judgment: quick fixes, lookups, exploration, an already pinned goal, and a user who prefers to keep moving are better served by direct execution.

Suggest it in one short line in the current Soul's voice, with a concrete goal if useful. For example: “这事挺大，要 /goal 钉住吗？— /goal 修 GUI 三栏宽度 bug”

Continue authorized work immediately. The user chooses whether to invoke /goal and a declined suggestion closes the topic for this session.
