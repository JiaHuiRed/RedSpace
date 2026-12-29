export const sessionStarters = {
  zh: {
    code: [
      { icon: "file-tree", label: "了解项目", prompt: "先用几句话说明这个项目的结构和入口，再告诉我从哪里上手。" },
      { icon: "branch", label: "梳理改动", prompt: "帮我梳理当前未提交的改动，按文件说明变化和需要注意的地方。" },
      { icon: "magnifying-glass", label: "排查问题", prompt: "我想排查一个问题。先问我复现步骤和预期结果，再给出排查顺序。" },
    ],
    chat: [
      { label: "聊聊今天", prompt: "陪我聊聊今天吧。你先问我一件想知道的事。" },
      { icon: "eye", label: "看看工作区", prompt: "帮我看看各个工作区现在在忙什么。" },
      { icon: "terminal", label: "电脑有点卡", prompt: "帮我看看这台电脑上哪些进程在占用 CPU 和内存。" },
      { icon: "arrow-undo-down", label: "回顾这段时间", prompt: "翻翻我们的聊天和最近的项目，聊聊这段时间我们一起做了些什么。" },
      { label: "一起想点子", prompt: "陪我脑暴一个新点子，先从问我想做什么开始。" },
      { label: "理理思路", prompt: "我想把手头的事理一理。你可以一个问题一个问题地问我吗？" },
    ],
  },
  en: {
    code: [
      { icon: "file-tree", label: "Understand this project", prompt: "Briefly explain this project's structure and entry points, then show me where to start." },
      { icon: "branch", label: "Review my changes", prompt: "Summarize my uncommitted changes by file and flag anything I should watch for." },
      { icon: "magnifying-glass", label: "Debug an issue", prompt: "Help me debug an issue. Ask for the reproduction steps and expected result before suggesting where to look." },
    ],
    chat: [
      { label: "Talk about today", prompt: "Let's talk about today. Start by asking me something you'd like to know." },
      { icon: "eye", label: "Visit workspaces", prompt: "What’s happening in my workspaces?" },
      { icon: "terminal", label: "Check my computer", prompt: "Which processes are using CPU and memory?" },
      { icon: "arrow-undo-down", label: "Look back", prompt: "Look through our conversations and projects. What have we worked on together lately?" },
      { label: "Brainstorm together", prompt: "Help me brainstorm a new idea. Start by asking what I'd like to do." },
      { label: "Sort out my thoughts", prompt: "Help me sort through what's on my mind. Can you ask me one question at a time?" },
    ],
  },
} as const
