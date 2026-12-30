// 只有内容与空模板完全相同的文件可随临时工作树回收。
export const projectScaffold = {
  ".gitignore": "*\n",
  "RedSpace.md": "# RedSpace\n\n## 我是谁\n\n## 技术交接\n",
} as const

// 老版本创建的空文件仍可识别。
export const legacyScaffold = {
  "RedSpace.md": "# RedSpace\n\n## 技术交接\n",
  "docs/README.md":
    "# 私有进度文档\n\n本机私有的任务进度、待办和环境资料放这里；在项目 MEMORY.md 的「当前进度」保留相关入口。\n\n- 按主题维护一份文档，标注进行中、已完成或已搁置及更新日期。\n- 记录当前状态、已完成结果、下一步与阻塞；状态变化时更新同一处。\n- 续接时沿索引读取相关文档。\n- 已有项目文档或决策约定可承接的内容写回原处。\n",
  "MEMORY.md":
    "# 项目记忆\n\n> 当前进度与教训索引；详细资料放 `.redcode/docs/` 或已有项目文档，维护方式见 memory skill。\n\n## 当前进度\n\n- [当前目标、已完成结果、未完成事项和下一步入口]\n\n## 项目入口与约定\n\n- [路径或工具入口：用途与项目特有约束]\n\n## 教训索引\n\n- [触发条件：行动 → 正文路径或库条目标题]\n\n## 新增暂存\n\n暂无。\n",
} as const
