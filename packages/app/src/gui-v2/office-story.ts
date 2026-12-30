export type Page = { body: string; choices: string[] }
export type Chapter = Page & { action: string; note: string }

// 同一个动作在不同分支里的含义，取决于江遥听见过什么。
export function shortStory(path: readonly number[]): Page {
  const [sent, met, end] = path
  if (sent === undefined)
    return {
      body: `八月十四日，晚上十一点。江遥在电台加班，问我能不能录一声开可乐。她做的那期《夏天的声音》，还差最后两秒。

我叫林然，二十六岁了，开易拉罐前还要敲两下。小时候爸说，里面住着人，开门以前得先敲门。

我戴上耳机。录音开头，两声很轻的「笃、笃」。`,
      choices: ["剪掉前两声，只发开罐的声音", "把整段发过去", "发原声，再讲讲我爸的规矩"],
    }
  if (met === undefined)
    return {
      body:
        [
          "江遥回了个「收到」。第二天我在出租车里听见了自己的可乐。两秒，正好填满片尾。",
          "「前面有人敲门？」她问。\n\n我睡着了，没回。第二天播出的片尾里，那两声居然还在。",
          "她发来一条语音。先是两下，然后才是笑声。\n\n「请问里面的住户，介意上一次广播吗？」",
        ][sent] +
        `\n\n六周后，我在即将停运的江北轮渡上认出了她。江遥蹲在舷梯边，举着话筒等最后一声汽笛。我手里刚好有两罐可乐。`,
      choices: ["在话筒旁边，轻轻敲两下", "等她录完，递过去一罐"],
    }
  if (end === undefined)
    return {
      body:
        (met === 0
          ? [
              "她抬头往舱门看了一眼。「谁呀？」\n\n我举起手里的可乐。她盯着我看了两秒，忽然笑了。「林然？你怎么也在这儿？」",
              "她把耳机往下一拉。「破案了！那晚敲门的就是你啊。等等，为什么要敲它？」",
              "她没摘耳机，凑到罐口小声说，「您好，今天要搬去江对岸吗？」",
            ]
          : [
              "她说了声谢谢，拉开拉环，喝了一口才发现是我。「哎，林然！上回那期节目你听了吗？」",
              "她拨了一下拉环，手停住了。「对了，上次录音里敲门的那个人，你后来去给他开门了吗？」",
              "她接过罐子，先郑重其事地敲了两下。我笑出了声。六个星期，她居然还记得。",
            ])[sent] + `\n\n汽笛响了。江遥低头收线，指了指岸上拆了一半的候船室。「明天一早，渡口的牌子也要摘了。」`,
      choices: ["问她明早几点来，我带早饭", "借一下话筒，录个片尾"],
    }
  const heard = sent === 2 || met === 0
  if (end === 0)
    return {
      body: `「五点四十。我要一个糯米饭团，别放糖。」\n\n第二天我提前了十分钟。江遥已经在了，坐在石阶上，两杯豆浆中间给我空了个位置。\n\n${heard ? "她在纸杯盖上轻轻敲了两下。" : "我坐下时，她把靠江的那杯推给了我。"}\n\n「嘘，听。」\n\n岸上有个老人正一颗一颗地拧下螺丝。原来一个渡口消失的时候，声音这么小。`,
      choices: [],
    }
  return {
    body: `我把话筒贴到舱门上，敲了两下。里面的老师傅也敲了两下。\n\n我和江遥怔了一秒，一起笑起来。${sent === 2 ? "她对着话筒说，「叔叔，这回里面真的有人。」" : "她没问我为什么。她把那四下又放了一遍。"}\n\n一周后，电台寄来一盘磁带。A 面写着《最后一班船》，B 面空着，贴了一张纸条。\n\n「林然，冬天的声音，咱俩去哪儿录？」`,
    choices: [],
  }
}

export const actionLimit = 500
const bodyLimit = 1800

export function storyPrompt(chapters: readonly Chapter[], action: string) {
  // Only the current book belongs in this request. Never include chat, profiles or workspace metadata.
  const opening = chapters[0]?.action
  const previous = chapters.slice(-5).map(({ action, body }) => ({ action, body }))
  const step = action.trim().slice(0, actionLimit)
  return [
    "写一段中文互动小说。用玩家第一人称，约 200 字，只推进一个场景，不替玩家作关键决定。",
    "让人物有自己的日程和动机，只知道亲历或被告知的事。用细节回应过去的选择，不展示数值。",
    "正文后给两个不同的可选行动，每行以 > 开头。最后以 @ 开头写一行 250 字内的累计故事笔记，保留时间、承诺、物件和谁知道什么。不要输出其他格式。",
    JSON.stringify(opening ? { opening, note: chapters.at(-1)?.note, previous, action: step } : { opening: step }),
  ].join("\n")
}

export function readChapter(action: string, text: string): Chapter | undefined {
  const choices: string[] = []
  const paragraphs: string[] = []
  let note = ""
  for (const line of text
    .slice(0, 4000)
    .split(/\r?\n/)
    .map((s) => s.trim())) {
    if (!line) continue
    if (line.startsWith("@")) note = line.slice(1).trim().slice(0, 500)
    else if (line.startsWith(">")) {
      const choice = line.slice(1).trim()
      if (choice && choices.length < 3) choices.push(choice.slice(0, 100))
    } else paragraphs.push(line)
  }
  const body = paragraphs.join("\n\n").slice(0, bodyLimit)
  if (!body) return
  return { action: action.trim().slice(0, actionLimit), body, choices, note }
}
