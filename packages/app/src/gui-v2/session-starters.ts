export const sessionStarters = {
  zh: {
    code: [
      { label: "了解项目", prompt: "先用几句话说明这个项目的结构和入口，再告诉我从哪里上手。" },
      { label: "梳理改动", prompt: "帮我梳理当前未提交的改动，按文件说明变化和需要注意的地方。" },
      { label: "排查问题", prompt: "我想排查一个问题。先问我复现步骤和预期结果，再给出排查顺序。" },
    ],
    chat: [
      { label: "聊聊今天", prompt: "陪我聊聊今天吧。你先问我一件想知道的事。" },
      { label: "一起想点子", prompt: "陪我脑暴一个新点子，先从问我想做什么开始。" },
      { label: "理理思路", prompt: "我想把手头的事理一理。你可以一个问题一个问题地问我吗？" },
    ],
  },
  en: {
    code: [
      { label: "Understand this project", prompt: "Briefly explain this project's structure and entry points, then show me where to start." },
      { label: "Review my changes", prompt: "Summarize my uncommitted changes by file and flag anything I should watch for." },
      { label: "Debug an issue", prompt: "Help me debug an issue. Ask for the reproduction steps and expected result before suggesting where to look." },
    ],
    chat: [
      { label: "Talk about today", prompt: "Let's talk about today. Start by asking me something you'd like to know." },
      { label: "Brainstorm together", prompt: "Help me brainstorm a new idea. Start by asking what I'd like to do." },
      { label: "Sort out my thoughts", prompt: "Help me sort through what's on my mind. Can you ask me one question at a time?" },
    ],
  },
  ja: {
    code: [
      { label: "プロジェクトを知る", prompt: "このプロジェクトの構成と入口を簡単に説明し、どこから読めばよいか教えてください。" },
      { label: "変更を整理", prompt: "未コミットの変更をファイルごとに整理し、確認すべき点を教えてください。" },
      { label: "問題を調べる", prompt: "問題の調査を手伝ってください。調査手順を提案する前に、再現手順と期待する結果を聞いてください。" },
    ],
    chat: [
      { label: "今日の話をする", prompt: "今日のことを話しましょう。まず、聞きたいことを一つ聞いてください。" },
      { label: "アイデアを考える", prompt: "新しいアイデアを一緒に考えてください。まず、何がしたいか聞いてください。" },
      { label: "考えを整理する", prompt: "考えを整理したいです。一つずつ質問してもらえますか？" },
    ],
  },
} as const
