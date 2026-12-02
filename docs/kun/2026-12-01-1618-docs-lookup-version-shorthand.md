# docs_lookup：保留口语查询里的版本号

状态：已实施（261202）。基线：`9cad47d`。复放了源码的分词、单文档命中与同状态排序；未跑完整工具或付费模型。

实施：`seed/tool/docs_lookup.ts` 给命中标 `versionMatch`——版本号取 `\d+(?:\.\d+)+`，前后加边界，`7.20` 不算 `7.2`；排序时该标记排在 `rank` 之前，只在 `source: "project"` 生效，`queryTerms` 未改动。测试见 `packages/redspace/test/tool/docs-lookup.test.ts`「ranks the version named in the query ahead of a filename that sorts first」。

问「7.2nova 缓存」，想查的是 7.2，不是随便一篇 Nova 笔记。当前试点分词有时会把版本切碎，最后由文件名决定先看到哪一版。**已按下方最小改法落地，负样本保留在测试里。**

## 可复放的基线

用两个状态均为 implemented、标题同为「参数」的合成文档：`a-cache.md` 正文 `Engine-7.1-Nova 缓存`，`z-cache.md` 正文 `Engine-7.2-Nova 缓存`。文件名刻意让旧版排在前面。按当前[分词](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/seed/tool/docs_lookup.ts#L110-L129)、[单文档评分](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/seed/tool/docs_lookup.ts#L152-L193)与[同分排序](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/seed/tool/docs_lookup.ts#L273-L279)复放：

| 查询 | 分词结果 | 旧版 / 新版分数（状态加分前） | 排首位 |
| --- | --- | --- | --- |
| `7.2nova 缓存` | `2nova`、`缓存` | 3 / 3 | 旧版，文件名胜出 |
| `7.2 nova 缓存` | `nova`、`缓存` | 12 / 12 | 旧版，文件名胜出 |
| `engine-7.2-nova 缓存` | `engine-7`、`2-nova`、`缓存` | 12 / 57 | 新版，原句精确命中 |

这是合成排序，不代表某份真实笔记已被选错。试点的[验收计划](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/docs/notes/proposed/architecture/2026-12-01-memory-v4-1.md#L58-L69)本来就要防旧版干扰；这对文档可以直接填进去。

## 最小改法

[Aider 的 repo map](https://github.com/Aider-AI/aider/blob/main/aider/repomap.py#L487-L501)把用户提到的精确标识符单独作为排序信号。这里只借「精确标识符单独比较」，不搬图排序，也不把更多文档塞进固定前缀。

仅在 opt-in 工具的 `source: "project"` 分支，从查询和候选证据识别完整的点分版本及相邻系列词。允许测试语料中的连写、空格和连字符变体对齐；仍展示原文与原始路径。把明确匹配的版本放在同系列其他版本前，别用裸子串，把 `7.20` 当 `7.2`。没指定明确版本时原排序不动；若只找到其他版本，别把它标成请求版本。Effect 锁文件校验、归档偏好、Chat、默认工具表和返回字节预算都不在这次改动范围内。

## 验收与停手

1. 复用[现有 docs_lookup 工具测试](https://github.com/JiaHuiRed/RedSpace/blob/9cad47dc7f6d3169869e7fd25bf38d33c5617d57/packages/redspace/test/tool/docs-lookup.test.ts#L31)，把上述一对文件放入临时工作树，从实际工具入口跑表中的三种查询，断言首条出处为 7.2；无需模型。
2. 加一个同系列 7.20 的候选，然后移去 7.2。仍可返回相关参考时，出处应保留真实版本，不能伪装成精确命中。无版本的老查询和现有 Effect 版本不匹配检查原样通过。

若完整工具原本就能稳定过，留下样本就停；若确认错排，只修这处项目文档匹配。先不加别名字典、索引服务、访问范围或后台任务。
