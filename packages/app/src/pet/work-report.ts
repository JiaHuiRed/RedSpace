import type { Lesson, WorkStamp } from "@redcode-ai/ui/token-baby"

export type Fact = {
  key: "work" | "context" | "tps" | "hit" | "total"
  label: string
  value: string
  chi: string
  bean: string
}

export const activityName = (s: WorkStamp) =>
  s.recovered ? "编辑重试" : s.activity === "coding" ? "编写" : s.activity === "searching" ? "查找" : s.tools ? "工具协作" : "对话"

const number = (n: number) => n.toLocaleString("en-US")

// The live debrief and sealed letters describe the same five measurements.
// Missing coverage is not a miss; only include facts the engine can substantiate.
export function workFacts(s: WorkStamp, tone: Lesson = "hug") {
  const voice = (hug: string, look: string, joke: string) => ({ hug, look, joke })[tone]
  const facts: Fact[] = [{
    key: "work",
    label: "本轮输出",
    value: number(s.output),
    chi: `上次${activityName(s)}，${s.tools ? `工具完成 ${s.tools} 次` : `输出 ${number(s.output)} Token`}。`,
    bean: s.recovered
      ? "编辑重试完成！测试结果还要另外看。"
      : s.tools
        ? voice("工具跑一趟，我就盖一枚爪印。", "工具次数和改了几个文件可不一样。", "我也有工具，四只爪子！")
        : voice("只聊一会儿，我也陪着。", "这是输出，不算单列的思考哦。", "这次键盘没响，尾巴倒挺忙。"),
  }]
  if (s.context !== undefined) {
    const percent = s.limit ? Math.round((s.context / s.limit) * 100) : undefined
    facts.push({
      key: "context",
      label: "末次上下文",
      value: number(s.context) + (percent === undefined ? "" : ` · ${percent}%`),
      chi: percent === undefined ? `末次上下文 ${number(s.context)} Token。` : `末次上下文占了窗口的 ${percent}%。`,
      bean: percent !== undefined && percent >= 80
        ? voice("长任务先夹好书签，记下目标和进度吧。", "压缩前，别忘了标出还没验的事。", "书包快鼓起来啦！先记好下一步。")
        : voice("这是刚摊开的那一页，不是整本书。", "我只量最后一次送去的提示词。", "这个窗口，可不是咱家那两扇窗！"),
    })
  }
  // 历史印章也有 tps，但没记录测速窗口，不能统一称为生成速度。
  if (s.tps !== undefined) facts.push({
    key: "tps",
    label: "末条速度",
    value: `${s.tps} TPS`,
    chi: `上次最后一条回复，记下了 ${s.tps} Token/秒。`,
    bean: voice("小风车只记了最后一条回复哦。", "思考也算在里面，不只数写出来的字。", "我跟着数，尾巴都摇成风车啦！"),
  })
  if (s.hit !== undefined) facts.push({
    key: "hit",
    label: "本轮缓存命中",
    value: `${s.hit}%`,
    chi: `上次收工，本轮缓存命中 ${s.hit}%。`,
    bean: s.hit === 0
      ? "这回从头读。一次没命中，不一定是故障。"
      : voice("有些开头能接着读啦。", "我把每一步的输入合在一起算。", "前面那几页，我爪子还夹着呢！"),
  })
  if (s.total !== undefined) facts.push({
    key: "total",
    label: "主会话累计",
    value: number(s.total),
    chi: `上次的主会话累计 ${number(s.total)} Token。`,
    bean: voice("这是一路的脚印，不是现在的窗口。", "含输入、解码和缓存，不含子代理。", "走了这么远，书包可没这么大！"),
  })
  return facts
}
